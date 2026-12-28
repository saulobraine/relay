import { expect, it, vi } from 'vitest'
import {
  DEFAULT_RELAY_CONFIG,
  extractCanvasTerminals,
  parseAccountId,
  parseAccountPlan,
  parseActiveWorkspaceId,
  parseAgyUsage,
  parseAntigravityAccounts,
  parseMaestroPresetAccountId,
  parseMaestriStatus,
  parsePreferences,
  parseRelayConfig,
  parseRelayEvents,
  parseTerminalId,
  parseWorkspaceFile,
  relayConfigPatchSchema,
  MAX_EXCLUDED_ACCOUNTS
} from '../src/main/validation'

it('recupera campos inválidos da configuração sem descartar os válidos', () => {
  const config = parseRelayConfig({
    autoFailover: false,
    min5hPercent: 999,
    quotaTimeoutSeconds: 'vinte',
    excludedAccountIds: ['a'],
    campoInventado: true
  })
  expect(config).toMatchObject({
    autoFailover: false,
    min5hPercent: 12,
    quotaTimeoutSeconds: 20,
    excludedAccountIds: ['a']
  })
})

it('rejeita patches de configuração fora do contrato', () => {
  expect(relayConfigPatchSchema.safeParse({ autoFailover: 'sim' }).success).toBe(false)
  expect(relayConfigPatchSchema.safeParse({ quotaTimeoutSeconds: 1 }).success).toBe(false)
  expect(relayConfigPatchSchema.safeParse({ fallbackRoutingPolicy: 'aleatório' }).success).toBe(false)
  expect(relayConfigPatchSchema.safeParse({ autoOverflow: true }).success).toBe(false)
  expect(relayConfigPatchSchema.parse({ min5hPercent: 15 })).toEqual({ min5hPercent: 15 })
})

it('valida eventos persistidos e descarta registros corrompidos', () => {
  expect(parseRelayEvents([{ id: '1', timestamp: 't', level: 'info', message: 'ok' }])).toHaveLength(1)
  expect(parseRelayEvents([{ id: '1', level: 'desconhecido' }])).toEqual([])
  expect(parseRelayEvents('não é array')).toEqual([])
})

it('extrai terminais de um workspace válido e ignora payloads inválidos', () => {
  const payload = parseWorkspaceFile({
    payload: {
      id: 'ws',
      nodes: [{ content: { terminal: { _0: { id: 't1', name: 'Agente', isManager: true } } } }],
      floors: []
    }
  })
  expect(payload).not.toBeNull()
  expect(extractCanvasTerminals({ nodes: payload?.nodes })).toEqual([
    {
      id: 't1',
      name: 'Agente',
      accountId: null,
      isManager: true,
      isUnloaded: false,
      agentType: 'unknown',
      status: 'unknown'
    }
  ])
  expect(parseWorkspaceFile({ payload: { name: 'sem id' } })).toBeNull()
  expect(parseActiveWorkspaceId({ payload: { activeWorkspaceId: 'abc' } })).toBe('abc')
})

it('mantém apenas contas locais do Antigravity', () => {
  expect(
    parseAntigravityAccounts({
      payload: {
        agentAccounts: [
          { id: 'a', name: 'Alpha', cli: 'antigravity' },
          { id: 'b', name: 'Remota', cli: 'antigravity', connection: {} },
          { id: 'c', name: 'Outra', cli: 'codex' }
        ]
      }
    })
  ).toEqual([{ id: 'a', name: 'Alpha', cli: 'antigravity', kind: 'signIn' }])
})

it('valida plano de conta e saída da CLI do Antigravity', () => {
  expect(parseAccountPlan('pro')).toBe('PRO')
  expect(parseAccountPlan('turbo')).toBeNull()
  expect(parseAccountPlan(42)).toBeNull()
  expect(parseAgyUsage({ command: { data: { groups: [] } } })).not.toBeNull()
  expect(parseAgyUsage({ command: { data: { groups: 'quebrado' } } })).toBeNull()
})

it('cai para os padrões completos quando a configuração persistida é inutilizável', () => {
  expect(parseRelayConfig(null)).toEqual(DEFAULT_RELAY_CONFIG)
  expect(parseRelayConfig('corrompido')).toEqual(DEFAULT_RELAY_CONFIG)
  expect(parseRelayConfig({})).toEqual(DEFAULT_RELAY_CONFIG)
  expect(parseRelayConfig({ autoRebalance: true, fallbackRoutingPolicy: 'least-loaded' })).toMatchObject({
    autoRebalance: true,
    fallbackRoutingPolicy: 'least-loaded',
    autoFailover: DEFAULT_RELAY_CONFIG.autoFailover
  })
})

it('preserva autoRebalance ao aplicar patches válidos', () => {
  expect(relayConfigPatchSchema.parse({ autoRebalance: true })).toEqual({ autoRebalance: true })
  expect(relayConfigPatchSchema.parse({ autoRebalance: false })).toEqual({ autoRebalance: false })
  expect(relayConfigPatchSchema.safeParse({ autoRebalance: 'sim' }).success).toBe(false)
  expect(relayConfigPatchSchema.safeParse({ excludedAccountIds: [1] }).success).toBe(false)
})

it('normaliza identificadores de terminal e conta com trim e limites', () => {
  expect(parseTerminalId('  terminal-1  ')).toBe('terminal-1')
  expect(parseTerminalId('')).toBeNull()
  expect(parseTerminalId('   ')).toBeNull()
  expect(parseTerminalId('x'.repeat(513))).toBeNull()
  expect(parseTerminalId(123)).toBeNull()
  expect(parseAccountId('  conta-a ')).toBe('conta-a')
  expect(parseAccountId(null)).toBeNull()
})

it('lê preferências com listas padrão vazias e rejeita payloads inválidos', () => {
  expect(parsePreferences({ payload: {} })).toEqual({ payload: { agentAccounts: [], agentPresets: [] } })
  expect(parsePreferences({})).toBeNull()
  expect(parseMaestroPresetAccountId({ payload: { agentPresets: [{ name: 'Maestro', accountId: 'res' }] } })).toBe(
    'res'
  )
  expect(parseMaestroPresetAccountId({ payload: { agentPresets: [{ name: 'Outro' }] } })).toBeNull()
  expect(parseMaestroPresetAccountId('quebrado')).toBeNull()
})

it('extrai terminais de canvas ausente ou parcial sem lançar', () => {
  expect(extractCanvasTerminals({})).toEqual([])
  expect(
    extractCanvasTerminals({ nodes: [{ content: { terminal: { _0: { id: 't2', name: 'Sem extras' } } } }, {}] })
  ).toEqual([
    {
      id: 't2',
      name: 'Sem extras',
      accountId: null,
      isManager: false,
      isUnloaded: false,
      agentType: 'unknown',
      status: 'unknown'
    }
  ])
  expect(parseActiveWorkspaceId({ payload: {} })).toBeNull()
  expect(parseActiveWorkspaceId(null)).toBeNull()
})

it('valida status do Maestri e retorna objeto vazio em payload inválido', () => {
  const status = parseMaestriStatus({
    providers: [
      {
        id: 'p1',
        name: 'Antigravity',
        state: 'ready',
        meters: [{ id: 'm1', windows: [{ id: 'w1', usedPercent: 12 }] }]
      }
    ]
  })
  expect(status.providers?.[0]).toMatchObject({ id: 'p1', state: 'ready' })
})

it('descarta payload do Maestri fora do schema e avisa no log', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  expect(parseMaestriStatus({ providers: 'quebrado' })).toEqual({})
  expect(warn).toHaveBeenCalledOnce()
  expect(warn.mock.calls[0]?.[0]).toContain('Status do Maestri descartado')
  warn.mockClear()
  // ausência do arquivo de status não é mismatch de schema e não deve gerar ruído
  expect(parseMaestriStatus(null)).toEqual({})
  expect(warn).not.toHaveBeenCalled()
  warn.mockRestore()
})

it('aceita campos nulos no status do Maestri e preserva os demais providers', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const status = parseMaestriStatus({
    providers: [
      {
        id: 'p1',
        name: 'Antigravity',
        state: null,
        error: null,
        lastSuccessAt: null,
        plan: null,
        meters: null
      },
      { id: 'sem-nome' },
      {
        id: 'p2',
        name: 'Outra',
        state: 'ready',
        meters: [{ id: 'Gemini Models', windows: [{ id: 'gemini-5h', usedPercent: 30, resetsAt: null }] }]
      }
    ]
  })
  expect(status.providers?.map((provider) => provider.id)).toEqual(['p1', 'p2'])
  expect(status.providers?.[1]).toMatchObject({ state: 'ready', meters: [{ id: 'Gemini Models' }] })
  expect(warn).toHaveBeenCalledOnce()
  expect(warn.mock.calls[0]?.[0]).toContain('1 provider(s) do Maestri descartado(s)')
  warn.mockRestore()
})

it('descarta apenas a conta inválida nas preferências e preserva o preset do Maestro', () => {
  const prefs = parsePreferences({
    payload: {
      agentAccounts: [
        { id: 'a', name: 'Alpha', cli: 'antigravity' },
        { name: 'Sem id', cli: 'antigravity' },
        'lixo',
        { id: 'c', name: 'Charlie', cli: 'antigravity' }
      ],
      agentPresets: [{ name: 'Maestro', accountId: 'a' }, { accountId: 'sem-nome' }]
    }
  })
  expect(prefs?.payload.agentAccounts.map((account) => account.id)).toEqual(['a', 'c'])
  expect(prefs?.payload.agentPresets).toEqual([{ name: 'Maestro', accountId: 'a' }])
  expect(
    parseAntigravityAccounts({
      payload: {
        agentAccounts: [
          { name: 'Sem id', cli: 'antigravity' },
          { id: 'a', name: 'Alpha', cli: 'antigravity' }
        ]
      }
    })
  ).toEqual([{ id: 'a', name: 'Alpha', cli: 'antigravity', kind: 'signIn' }])
})

it('aplica limites de tamanho e quantidade aos identificadores da configuração', () => {
  expect(relayConfigPatchSchema.safeParse({ maestroDedicatedAccountId: 'x'.repeat(129) }).success).toBe(false)
  expect(relayConfigPatchSchema.safeParse({ maestroDedicatedAccountId: '' }).success).toBe(false)
  expect(relayConfigPatchSchema.safeParse({ maestroDedicatedAccountId: 'conta-1' }).success).toBe(true)
  expect(relayConfigPatchSchema.safeParse({ maestroDedicatedAccountId: null }).success).toBe(true)
  const tooMany = Array.from({ length: MAX_EXCLUDED_ACCOUNTS + 1 }, (_, index) => `conta-${index}`)
  expect(relayConfigPatchSchema.safeParse({ excludedAccountIds: tooMany }).success).toBe(false)
  expect(relayConfigPatchSchema.safeParse({ excludedAccountIds: [''] }).success).toBe(false)
  // load tolera excesso caindo no padrão sem derrubar o resto
  expect(parseRelayConfig({ excludedAccountIds: tooMany, autoFailover: false })).toMatchObject({
    excludedAccountIds: [],
    autoFailover: false
  })
})
