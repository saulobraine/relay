import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { flushLogger, setLogDirResolver } from '../src/main/logger'
import { RelayScheduler } from '../src/main/engine/scheduler'
import type * as CliBridgeModule from '../src/main/maestri/cliBridge'
import type { PersistedTerminalNode, PersistedWorkspace } from '../src/main/maestri/workspaceReader'
import { account, config } from './fixtures'

const mocks = vi.hoisted(() => ({
  loadConfig: vi.fn(),
  loadEvents: vi.fn(),
  saveConfig: vi.fn(),
  saveEvents: vi.fn(),
  discoverMaestriPipe: vi.fn(),
  readAntigravityAccounts: vi.fn(),
  readMaestroPresetAccountId: vi.fn(),
  readWorkspaces: vi.fn(),
  setMaestroPresetAccountId: vi.fn(),
  readCachedUsageStatus: vi.fn(),
  fetchAllLiveAccountUsages: vi.fn(),
  executeTerminalFailover: vi.fn(),
  listConnectedAgents: vi.fn(),
  checkTerminal: vi.fn(),
  listLoadedWorkspaces: vi.fn(),
  listLoadedFloors: vi.fn()
}))
vi.mock('electron', () => ({ Notification: { isSupported: () => false } }))
vi.mock('../src/main/store', () => mocks)
vi.mock('../src/main/maestri/pipeDiscovery', () => mocks)
vi.mock('../src/main/maestri/workspaceReader', () => mocks)
vi.mock('../src/main/quota/accountCollector', () => mocks)
vi.mock('../src/main/engine/failoverEngine', () => mocks)
vi.mock('../src/main/maestri/cliBridge', async (original) => ({
  ...(await original<typeof CliBridgeModule>()),
  ...mocks
}))

function node(id: string, isManager = false): PersistedTerminalNode {
  return { id, name: id, agentType: 'antigravity_cli', accountId: 'a', isManager, isUnloaded: false, status: 'running' }
}
function workspace(id: string, isActive = false): PersistedWorkspace {
  return {
    id,
    name: id,
    isActive,
    workingDirectory: '',
    terminals: [node(id + '-manager', true), node(id + '-agent')],
    floors: []
  }
}

let scheduler: RelayScheduler
beforeEach(async () => {
  vi.resetAllMocks()
  const initial = workspace('primeiro', true)
  initial.floors = [
    { id: 'f1', name: 'Aberto', terminals: [node('floor-agent')] },
    { id: 'f2', name: 'Fechado', terminals: [node('hidden-floor-agent')] }
  ]
  mocks.loadConfig.mockResolvedValue(config)
  mocks.loadEvents.mockResolvedValue([
    { id: 'log', timestamp: '2026-01-01T00:00:00Z', level: 'info', message: 'início' }
  ])
  mocks.discoverMaestriPipe.mockResolvedValue('fixture')
  mocks.readAntigravityAccounts.mockResolvedValue([{ id: 'a', name: 'Alpha', cli: 'agy' }])
  mocks.readMaestroPresetAccountId.mockResolvedValue('reserved')
  mocks.readCachedUsageStatus.mockResolvedValue([account()])
  mocks.readWorkspaces.mockResolvedValue([initial, workspace('segundo'), workspace('fechado')])
  mocks.listLoadedWorkspaces.mockResolvedValue(new Set(['primeiro\n', 'segundo\n']))
  mocks.listLoadedFloors.mockResolvedValue(new Set(['aberto']))
  mocks.listConnectedAgents.mockImplementation(({ workspaceId }) => [
    { name: workspaceId + '-agent', account: 'Alpha' }
  ])
  mocks.checkTerminal.mockResolvedValue('? for shortcuts  Gemini 3 Pro · high')
  scheduler = new RelayScheduler()
  await scheduler.init()
})
afterEach(() => scheduler.stop())

it('varre workspaces e andares abertos e permite limitar ao workspace em foco', async () => {
  await scheduler.pollTerminals(false)
  expect(scheduler.getSnapshot().terminals.map(({ id }) => id)).toEqual([
    'primeiro-manager',
    'primeiro-agent',
    'floor-agent',
    'segundo-manager',
    'segundo-agent'
  ])
  expect(scheduler.getSnapshot().terminals.find(({ id }) => id === 'segundo-agent')).toMatchObject({
    accountId: 'a',
    canSwapAccount: true,
    health: 'IDLE',
    currentModel: { name: 'Gemini 3 Pro' }
  })
  await scheduler.updateConfig({ onlyActiveWorkspace: true })
  expect(scheduler.getSnapshot().terminals.every(({ workspaceId }) => workspaceId === 'primeiro')).toBe(true)
  expect(mocks.saveConfig).toHaveBeenCalledWith(expect.objectContaining({ onlyActiveWorkspace: true }))
})

it('mantém o inventário em falha de inspeção e avisa quando o catálogo falha', async () => {
  mocks.listLoadedWorkspaces.mockRejectedValue(new Error('offline'))
  mocks.checkTerminal.mockRejectedValue(new Error('offline'))
  await scheduler.pollTerminals(false)
  expect(scheduler.getSnapshot()).toMatchObject({ terminalScanWarning: expect.stringContaining('workspaces abertos') })
  expect(scheduler.getSnapshot().terminals.find(({ id }) => id === 'primeiro-agent')).toMatchObject({
    health: 'UNKNOWN',
    inspectionLatencyMs: null
  })
})

it('reage a 429 e escolhe uma conta elegível conforme a política, excluindo a reserva do Maestro', async () => {
  await scheduler.updateConfig({ fallbackRoutingPolicy: 'least-loaded', quotaTimeoutSeconds: 35 })
  mocks.listConnectedAgents.mockResolvedValue([{ name: 'primeiro-agent', account: 'Alpha' }])
  mocks.checkTerminal.mockResolvedValue('HTTP 429')
  mocks.fetchAllLiveAccountUsages.mockResolvedValue([
    account(),
    account({ id: 'reserved', score: 100 }),
    account({ id: 'busy', activeTerminalCount: 4, score: 98 }),
    account({ id: 'idle', score: 70 })
  ])
  mocks.executeTerminalFailover.mockResolvedValue({
    ok: true,
    fromAccount: 'Alpha',
    toAccount: 'Beta',
    handoffSent: true
  })
  await scheduler.pollTerminals()
  expect(mocks.fetchAllLiveAccountUsages).toHaveBeenCalledWith(expect.any(Array), expect.any(Map), 12, 5, 35)
  expect(mocks.executeTerminalFailover).toHaveBeenCalledOnce()
  expect(mocks.executeTerminalFailover).toHaveBeenCalledWith(
    expect.objectContaining({
      terminal: expect.objectContaining({ id: 'primeiro-agent' }),
      targetAccount: expect.objectContaining({ id: 'idle' })
    })
  )
  expect(scheduler.getSnapshot().events[0]).toMatchObject({ level: 'success', toAccount: 'Beta' })
})

it('persiste a limpeza e notifica assinantes ativos', async () => {
  const listener = vi.fn()
  const unsubscribe = scheduler.subscribe(listener)
  await scheduler.clearLogs()
  expect(mocks.saveEvents).toHaveBeenCalledWith([])
  expect(listener).toHaveBeenLastCalledWith(expect.objectContaining({ events: [] }))
  unsubscribe()
  await scheduler.clearLogs()
  expect(listener).toHaveBeenCalledTimes(2)
})

it('coalesce refreshes de cota simultâneos e libera o estado ao concluir', async () => {
  let resolveLive: (accounts: Awaited<ReturnType<typeof account>>[]) => void = () => {}
  mocks.fetchAllLiveAccountUsages.mockImplementation(
    () =>
      new Promise((resolve) => {
        resolveLive = resolve
      })
  )

  const first = scheduler.refreshQuotasLive()
  const second = scheduler.refreshQuotasLive()
  expect(scheduler.getSnapshot().isRefreshingQuotas).toBe(true)
  // collectLiveQuotas relê o inventário persistido antes de consultar a CLI
  await vi.waitFor(() => expect(mocks.fetchAllLiveAccountUsages).toHaveBeenCalledOnce())

  const live = [account({ score: 91 })]
  resolveLive(live)
  await Promise.all([first, second])

  expect(scheduler.getSnapshot().isRefreshingQuotas).toBe(false)
  expect(scheduler.getSnapshot().accounts).toEqual(live)
  expect(scheduler.getSnapshot().lastSyncAt).not.toBeNull()

  mocks.fetchAllLiveAccountUsages.mockResolvedValue([account()])
  await scheduler.refreshQuotasLive()
  expect(mocks.fetchAllLiveAccountUsages).toHaveBeenCalledTimes(2)
})

it('reconsulta as contas persistidas quando o refresh ao vivo começa sem inventário', async () => {
  mocks.readAntigravityAccounts.mockClear()
  mocks.readAntigravityAccounts.mockResolvedValue([])
  mocks.readCachedUsageStatus.mockResolvedValue([])
  mocks.fetchAllLiveAccountUsages.mockResolvedValue([account()])
  const fresh = new RelayScheduler()
  await fresh.init()
  expect(fresh.getSnapshot().accounts).toEqual([])
  mocks.readAntigravityAccounts.mockClear()

  await fresh.refreshQuotasLive()
  expect(mocks.readAntigravityAccounts).toHaveBeenCalledOnce()
  expect(mocks.fetchAllLiveAccountUsages).toHaveBeenCalledWith([], expect.any(Map), 12, 5, 20)
  expect(fresh.getSnapshot().accounts).toEqual([account()])
  fresh.stop()
})

it('reequilibra terminais ociosos quando autoRebalance está ativo', async () => {
  await scheduler.updateConfig({ autoFailover: false, autoRebalance: true, onlyActiveWorkspace: true })
  const overloaded = account({ id: 'a', score: 60, activeTerminalCount: 2 })
  const candidate = account({ id: 'idle', name: 'Beta', score: 90, activeTerminalCount: 1 })
  mocks.readCachedUsageStatus.mockResolvedValue([overloaded, candidate])
  mocks.fetchAllLiveAccountUsages.mockResolvedValue([overloaded, candidate])
  mocks.executeTerminalFailover.mockResolvedValue({
    ok: true,
    fromAccount: 'Alpha',
    toAccount: 'Beta',
    handoffSent: true
  })
  await scheduler.refreshCachedQuotas()

  await scheduler.pollTerminals()

  expect(mocks.executeTerminalFailover).toHaveBeenCalledOnce()
  expect(mocks.executeTerminalFailover).toHaveBeenCalledWith(
    expect.objectContaining({
      terminal: expect.objectContaining({ id: 'primeiro-agent' }),
      targetAccount: expect.objectContaining({ id: 'idle' })
    })
  )
})

it('não reequilibra quando o ganho é marginal ou o recurso está desligado', async () => {
  const current = account({ id: 'a', score: 80, activeTerminalCount: 2 })
  const marginal = account({ id: 'idle', name: 'Beta', score: 90, activeTerminalCount: 1 })
  mocks.readCachedUsageStatus.mockResolvedValue([current, marginal])
  mocks.fetchAllLiveAccountUsages.mockResolvedValue([current, marginal])

  await scheduler.updateConfig({ autoFailover: false, autoRebalance: true, onlyActiveWorkspace: true })
  await scheduler.refreshCachedQuotas()
  await scheduler.pollTerminals()
  expect(mocks.executeTerminalFailover).not.toHaveBeenCalled()

  const strong = account({ id: 'idle', name: 'Beta', score: 100, activeTerminalCount: 1 })
  mocks.readCachedUsageStatus.mockResolvedValue([current, strong])
  mocks.fetchAllLiveAccountUsages.mockResolvedValue([current, strong])
  await scheduler.updateConfig({ autoRebalance: false, onlyActiveWorkspace: true })
  await scheduler.refreshCachedQuotas()
  await scheduler.pollTerminals()
  expect(mocks.executeTerminalFailover).not.toHaveBeenCalled()
})

it('protege a conta escolhida no Relay mesmo se o Maestri não gravar o preset', async () => {
  mocks.setMaestroPresetAccountId.mockResolvedValue(false)
  await scheduler.updateConfig({ maestroDedicatedAccountId: 'nova-reserva' })
  await scheduler.pollTerminals(false)
  mocks.fetchAllLiveAccountUsages.mockResolvedValue([
    account(),
    account({ id: 'nova-reserva', score: 100 }),
    account({ id: 'reserved', score: 90 })
  ])
  mocks.executeTerminalFailover.mockResolvedValue({ ok: true, fromAccount: 'Alpha', toAccount: 'Beta' })

  await scheduler.swapTerminalToBest('primeiro-agent')

  expect(scheduler.getSnapshot()).toMatchObject({
    config: { maestroDedicatedAccountId: 'nova-reserva' },
    currentMaestroPresetAccountId: 'reserved'
  })
  expect(mocks.executeTerminalFailover).toHaveBeenCalledWith(
    expect.objectContaining({
      targetAccount: expect.objectContaining({ id: 'reserved' })
    })
  )
})

it('recusa troca manual para a conta blindada do Maestro', async () => {
  await scheduler.pollTerminals(false)
  mocks.fetchAllLiveAccountUsages.mockResolvedValue([account(), account({ id: 'reserved', name: 'Reservada' })])

  const result = await scheduler.swapTerminalToBest('primeiro-agent', 'reserved')

  expect(result.ok).toBe(false)
  expect(result.message).toContain('blindada para o Maestro')
  expect(mocks.executeTerminalFailover).not.toHaveBeenCalled()
  expect(scheduler.getSnapshot().events[0]).toMatchObject({
    level: 'warn',
    message: expect.stringContaining('blindada para o Maestro')
  })
  // a conta dedicada configurada no Relay também é protegida (case-insensitive)
  await scheduler.updateConfig({ maestroDedicatedAccountId: 'Dedicada' })
  const dedicated = await scheduler.swapTerminalToBest('primeiro-agent', 'dedicada')
  expect(dedicated.ok).toBe(false)
  expect(mocks.executeTerminalFailover).not.toHaveBeenCalled()
  // e a blindagem pode ser desligada pela preferência
  await scheduler.updateConfig({ excludeMaestroFromPool: false })
  mocks.fetchAllLiveAccountUsages.mockResolvedValue([account(), account({ id: 'dedicada', name: 'Dedicada' })])
  mocks.executeTerminalFailover.mockResolvedValue({ ok: true, fromAccount: 'Alpha', toAccount: 'Dedicada' })
  const allowed = await scheduler.swapTerminalToBest('primeiro-agent', 'dedicada')
  expect(allowed.ok).toBe(true)
})

it('relê as contas persistidas a cada refresh ao vivo', async () => {
  await scheduler.pollTerminals(false)
  mocks.readAntigravityAccounts.mockClear()
  mocks.fetchAllLiveAccountUsages.mockResolvedValue([account()])

  await scheduler.refreshQuotasLive()

  expect(mocks.readAntigravityAccounts).toHaveBeenCalledOnce()
  expect(mocks.readMaestroPresetAccountId).toHaveBeenCalled()
})

it('deduplica e limita os avisos do escaneamento de terminais', async () => {
  mocks.listLoadedWorkspaces.mockRejectedValue(new Error('offline'))
  mocks.checkTerminal.mockRejectedValue(new Error('offline'))

  await scheduler.pollTerminals(false)

  const warning = scheduler.getSnapshot().terminalScanWarning ?? ''
  const parts = warning.split(/(?<=: offline) /).filter(Boolean)
  expect(new Set(parts).size).toBe(parts.length)
  expect(parts.length).toBeLessThanOrEqual(5)
})

it('registra resumo no logger e apenas falhas individuais em relay-events quando collectLiveQuotas encontra falhas', async () => {
  const logDir = await fs.mkdtemp(path.join(tmpdir(), 'relay-scheduler-log-'))
  setLogDirResolver(() => logDir)
  try {
    mocks.saveEvents.mockClear()
    mocks.fetchAllLiveAccountUsages.mockResolvedValue([
      account({ id: 'ok', name: 'Ok', state: 'READY', error: null }),
      account({ id: 'auth', name: 'AuthFail', state: 'AUTH_ERROR', error: 'Eligibility check failed' }),
      account({ id: 'unk', name: 'TimeoutFail', state: 'UNKNOWN', error: 'ETIMEDOUT' })
    ])

    await scheduler.refreshQuotasLive()
    await flushLogger()

    const latestEvents = scheduler.getSnapshot().events
    expect(latestEvents.some((ev) => ev.message.includes('Sync ao vivo concluído'))).toBe(false)
    expect(latestEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          level: 'error',
          message: expect.stringContaining(
            'Falha na coleta ao vivo de "AuthFail" (AUTH_ERROR): Eligibility check failed'
          )
        }),
        expect.objectContaining({
          level: 'warn',
          message: expect.stringContaining('Falha na coleta ao vivo de "TimeoutFail" (UNKNOWN): ETIMEDOUT')
        })
      ])
    )
    expect(mocks.saveEvents).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ level: 'error', message: expect.stringContaining('AuthFail') }),
        expect.objectContaining({ level: 'warn', message: expect.stringContaining('TimeoutFail') })
      ])
    )

    const logContent = await fs.readFile(path.join(logDir, 'relay.log'), 'utf8')
    expect(logContent).toContain('[INFO] [scheduler] Iniciando sincronização ao vivo de cotas.')
    expect(logContent).toContain('[WARN] [scheduler] Sync ao vivo concluído')
    expect(logContent).toContain('AUTH_ERROR=1, UNKNOWN=1')
    expect(logContent).toContain(
      '[ERROR] [scheduler:event] Falha na coleta ao vivo de "AuthFail" (AUTH_ERROR): Eligibility check failed'
    )
    expect(logContent).toContain(
      '[WARN] [scheduler:event] Falha na coleta ao vivo de "TimeoutFail" (UNKNOWN): ETIMEDOUT'
    )
  } finally {
    await flushLogger()
    setLogDirResolver(null)
    await fs.rm(logDir, { recursive: true, force: true })
  }
})
