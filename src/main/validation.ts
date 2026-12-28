import { z } from 'zod'
import type { AccountPlan, RelayConfig, RelayEvent, RelaySnapshot, TerminalHealthState } from '../shared/types'

export const DEFAULT_RELAY_CONFIG: RelayConfig = {
  autoFailover: true,
  autoRebalance: false,
  onlyActiveWorkspace: false,
  maestroDedicatedAccountId: null,
  excludeMaestroFromPool: true,
  quotaTimeoutSeconds: 20,
  fallbackRoutingPolicy: 'score',
  min5hPercent: 12,
  minWeeklyPercent: 5,
  quotaPollIntervalSeconds: 180,
  terminalPollIntervalSeconds: 25,
  openAtLogin: true,
  minimizeToTray: true,
  excludedAccountIds: []
}

const relayConfigShape = {
  autoFailover: z.boolean(),
  autoRebalance: z.boolean(),
  onlyActiveWorkspace: z.boolean(),
  maestroDedicatedAccountId: z.string().nullable(),
  excludeMaestroFromPool: z.boolean(),
  quotaTimeoutSeconds: z.number().int().min(5).max(120),
  fallbackRoutingPolicy: z.enum(['score', 'least-loaded']),
  min5hPercent: z.number().min(1).max(50),
  minWeeklyPercent: z.number().min(1).max(50),
  quotaPollIntervalSeconds: z.number().int().min(30).max(3600),
  terminalPollIntervalSeconds: z.number().int().min(10).max(600),
  openAtLogin: z.boolean(),
  minimizeToTray: z.boolean(),
  excludedAccountIds: z.array(z.string())
}

const relayConfigLoadShape = {
  autoFailover: relayConfigShape.autoFailover.catch(DEFAULT_RELAY_CONFIG.autoFailover),
  autoRebalance: relayConfigShape.autoRebalance.catch(DEFAULT_RELAY_CONFIG.autoRebalance),
  onlyActiveWorkspace: relayConfigShape.onlyActiveWorkspace.catch(DEFAULT_RELAY_CONFIG.onlyActiveWorkspace),
  maestroDedicatedAccountId: relayConfigShape.maestroDedicatedAccountId.catch(
    DEFAULT_RELAY_CONFIG.maestroDedicatedAccountId
  ),
  excludeMaestroFromPool: relayConfigShape.excludeMaestroFromPool.catch(DEFAULT_RELAY_CONFIG.excludeMaestroFromPool),
  quotaTimeoutSeconds: relayConfigShape.quotaTimeoutSeconds.catch(DEFAULT_RELAY_CONFIG.quotaTimeoutSeconds),
  fallbackRoutingPolicy: relayConfigShape.fallbackRoutingPolicy.catch(DEFAULT_RELAY_CONFIG.fallbackRoutingPolicy),
  min5hPercent: relayConfigShape.min5hPercent.catch(DEFAULT_RELAY_CONFIG.min5hPercent),
  minWeeklyPercent: relayConfigShape.minWeeklyPercent.catch(DEFAULT_RELAY_CONFIG.minWeeklyPercent),
  quotaPollIntervalSeconds: relayConfigShape.quotaPollIntervalSeconds.catch(
    DEFAULT_RELAY_CONFIG.quotaPollIntervalSeconds
  ),
  terminalPollIntervalSeconds: relayConfigShape.terminalPollIntervalSeconds.catch(
    DEFAULT_RELAY_CONFIG.terminalPollIntervalSeconds
  ),
  openAtLogin: relayConfigShape.openAtLogin.catch(DEFAULT_RELAY_CONFIG.openAtLogin),
  minimizeToTray: relayConfigShape.minimizeToTray.catch(DEFAULT_RELAY_CONFIG.minimizeToTray),
  excludedAccountIds: relayConfigShape.excludedAccountIds.catch(DEFAULT_RELAY_CONFIG.excludedAccountIds)
}

const relayConfigSchema = z.object(relayConfigLoadShape).partial()

function toConfigPatch(data: z.infer<typeof relayConfigSchema>): Partial<RelayConfig> {
  const patch: Partial<RelayConfig> = {}
  if (data.autoFailover !== undefined) patch.autoFailover = data.autoFailover
  if (data.autoRebalance !== undefined) patch.autoRebalance = data.autoRebalance
  if (data.onlyActiveWorkspace !== undefined) patch.onlyActiveWorkspace = data.onlyActiveWorkspace
  if (data.maestroDedicatedAccountId !== undefined) {
    patch.maestroDedicatedAccountId = data.maestroDedicatedAccountId
  }
  if (data.excludeMaestroFromPool !== undefined) {
    patch.excludeMaestroFromPool = data.excludeMaestroFromPool
  }
  if (data.quotaTimeoutSeconds !== undefined) patch.quotaTimeoutSeconds = data.quotaTimeoutSeconds
  if (data.fallbackRoutingPolicy !== undefined) {
    patch.fallbackRoutingPolicy = data.fallbackRoutingPolicy
  }
  if (data.min5hPercent !== undefined) patch.min5hPercent = data.min5hPercent
  if (data.minWeeklyPercent !== undefined) patch.minWeeklyPercent = data.minWeeklyPercent
  if (data.quotaPollIntervalSeconds !== undefined) {
    patch.quotaPollIntervalSeconds = data.quotaPollIntervalSeconds
  }
  if (data.terminalPollIntervalSeconds !== undefined) {
    patch.terminalPollIntervalSeconds = data.terminalPollIntervalSeconds
  }
  if (data.openAtLogin !== undefined) patch.openAtLogin = data.openAtLogin
  if (data.minimizeToTray !== undefined) patch.minimizeToTray = data.minimizeToTray
  if (data.excludedAccountIds !== undefined) patch.excludedAccountIds = data.excludedAccountIds
  return patch
}

export const relayConfigPatchSchema = z.object(relayConfigShape).partial().strict().transform(toConfigPatch)

export function parseRelayConfig(raw: unknown): RelayConfig {
  const parsed = relayConfigSchema.safeParse(raw)
  if (!parsed.success) return { ...DEFAULT_RELAY_CONFIG }
  return { ...DEFAULT_RELAY_CONFIG, ...toConfigPatch(parsed.data) }
}

const relayEventSchema = z.object({
  id: z.string(),
  timestamp: z.string(),
  level: z.enum(['info', 'warn', 'error', 'success']),
  message: z.string(),
  workspaceName: z.string().optional(),
  terminalName: z.string().optional(),
  fromAccount: z.string().optional(),
  toAccount: z.string().optional()
})

export function parseRelayEvents(raw: unknown): RelayEvent[] {
  const parsed = z.array(relayEventSchema).safeParse(raw)
  return parsed.success ? parsed.data : []
}

const terminalIdSchema = z.string().trim().min(1).max(512)

export function parseTerminalId(raw: unknown): string | null {
  const parsed = terminalIdSchema.safeParse(raw)
  return parsed.success ? parsed.data : null
}

export function parseAccountId(raw: unknown): string | null {
  return parseTerminalId(raw)
}

const savedTerminalSchema = z.object({
  id: z.string(),
  name: z.string(),
  accountId: z.string().nullable().optional(),
  isManager: z.boolean().optional(),
  isUnloaded: z.boolean().optional(),
  agentType: z.string().optional(),
  status: z.string().optional()
})

export interface SavedTerminal {
  id: string
  name: string
  accountId: string | null
  isManager: boolean
  isUnloaded: boolean
  agentType: string
  status: string
}

const canvasSchema = z.object({
  nodes: z
    .array(
      z.object({
        content: z
          .object({
            terminal: z.object({ _0: savedTerminalSchema }).optional()
          })
          .optional()
      })
    )
    .optional()
})

const floorSchema = canvasSchema.extend({
  id: z.string(),
  name: z.string()
})

const workspacePayloadSchema = z.object({
  payload: z.object({
    id: z.string(),
    name: z.string().optional(),
    workingDirectory: z.string().optional(),
    nodes: canvasSchema.shape.nodes,
    floors: z.array(floorSchema).optional()
  })
})

export type ParsedWorkspacePayload = z.infer<typeof workspacePayloadSchema>['payload']

export function parseWorkspaceFile(raw: unknown): ParsedWorkspacePayload | null {
  const parsed = workspacePayloadSchema.safeParse(raw)
  return parsed.success ? parsed.data.payload : null
}

export function extractCanvasTerminals(canvas: z.infer<typeof canvasSchema>): SavedTerminal[] {
  const terminals: SavedTerminal[] = []
  for (const node of canvas.nodes ?? []) {
    const terminal = node.content?.terminal?._0
    if (!terminal) continue
    terminals.push({
      id: terminal.id,
      name: terminal.name,
      accountId: terminal.accountId ?? null,
      isManager: terminal.isManager ?? false,
      isUnloaded: terminal.isUnloaded ?? false,
      agentType: terminal.agentType ?? 'unknown',
      status: terminal.status ?? 'unknown'
    })
  }
  return terminals
}

const appStateSchema = z.object({
  payload: z.object({
    activeWorkspaceId: z.string().nullable().optional()
  })
})

export function parseActiveWorkspaceId(raw: unknown): string | null {
  const parsed = appStateSchema.safeParse(raw)
  return parsed.success ? (parsed.data.payload.activeWorkspaceId ?? null) : null
}

const agentAccountSchema = z.object({
  id: z.string(),
  name: z.string(),
  cli: z.string(),
  kind: z.string().optional(),
  connection: z.unknown().optional()
})

const agentPresetSchema = z.object({
  name: z.string(),
  accountId: z.string().optional()
})

const preferencesSchema = z.object({
  payload: z.object({
    agentAccounts: z.array(agentAccountSchema).optional(),
    agentPresets: z.array(agentPresetSchema).optional()
  })
})

export interface ParsedPreferences {
  payload: {
    agentAccounts: z.infer<typeof agentAccountSchema>[]
    agentPresets: z.infer<typeof agentPresetSchema>[]
  }
}

export function parsePreferences(raw: unknown): ParsedPreferences | null {
  const parsed = preferencesSchema.safeParse(raw)
  if (!parsed.success) return null
  return {
    payload: {
      agentAccounts: parsed.data.payload.agentAccounts ?? [],
      agentPresets: parsed.data.payload.agentPresets ?? []
    }
  }
}

export function parseAntigravityAccounts(raw: unknown): Array<{
  id: string
  name: string
  cli: string
  kind: string
}> {
  const prefs = parsePreferences(raw)
  if (!prefs) return []
  return prefs.payload.agentAccounts
    .filter((account) => account.cli === 'antigravity' && (account.connection ?? null) === null)
    .map((account) => ({
      id: account.id,
      name: account.name,
      cli: account.cli,
      kind: account.kind ?? 'signIn'
    }))
}

export function parseMaestroPresetAccountId(raw: unknown): string | null {
  const prefs = parsePreferences(raw)
  if (!prefs) return null
  return prefs.payload.agentPresets.find((preset) => preset.name === 'Maestro')?.accountId ?? null
}

const maestriStatusSchema = z.object({
  providers: z
    .array(
      z.object({
        id: z.string(),
        name: z.string(),
        state: z.string().optional(),
        error: z.string().optional(),
        lastSuccessAt: z.string().optional(),
        plan: z.string().optional(),
        meters: z
          .array(
            z.object({
              id: z.string(),
              windows: z
                .array(
                  z.object({
                    id: z.string(),
                    usedPercent: z.number().nullable().optional(),
                    resetsAt: z.string().nullable().optional()
                  })
                )
                .optional()
            })
          )
          .optional()
      })
    )
    .optional()
})

export type MaestriStatus = z.infer<typeof maestriStatusSchema>
export type MaestriStatusProvider = NonNullable<MaestriStatus['providers']>[number]

export function parseMaestriStatus(raw: unknown): MaestriStatus {
  const parsed = maestriStatusSchema.safeParse(raw)
  return parsed.success ? parsed.data : {}
}

const agyBucketSchema = z.object({
  id: z.string(),
  remaining_fraction: z.number().nullable().optional(),
  reset_time: z.string().nullable().optional(),
  usedPercent: z.number().nullable().optional()
})

const agyGroupSchema = z.object({
  name: z.string().optional(),
  description: z.string().optional(),
  buckets: z.array(agyBucketSchema).optional()
})

const agyUsageSchema = z.object({
  plan: z.string().optional(),
  command: z
    .object({
      data: z
        .object({
          plan: z.string().optional(),
          groups: z.array(agyGroupSchema).optional()
        })
        .optional()
    })
    .optional()
})

export type AgyUsage = z.infer<typeof agyUsageSchema>

export function parseAgyUsage(raw: unknown): AgyUsage | null {
  const parsed = agyUsageSchema.safeParse(raw)
  return parsed.success ? parsed.data : null
}

const ACCOUNT_PLANS: readonly AccountPlan[] = ['FREE', 'PRO', 'PLUS', 'UNKNOWN']

export function parseAccountPlan(raw: unknown): AccountPlan | null {
  if (typeof raw !== 'string') return null
  const upper = raw.toUpperCase()
  return ACCOUNT_PLANS.find((plan) => plan === upper) ?? null
}

const TERMINAL_HEALTH_STATES: readonly TerminalHealthState[] = [
  'ACTIVE',
  'IDLE',
  'RATE_LIMITED',
  'AUTH_ERROR',
  'STOPPED',
  'UNKNOWN'
]

export function isTerminalHealthState(value: unknown): value is TerminalHealthState {
  return typeof value === 'string' && TERMINAL_HEALTH_STATES.some((state) => state === value)
}

export function isRelaySnapshot(value: unknown): value is RelaySnapshot {
  return typeof value === 'object' && value !== null && 'config' in value && 'accounts' in value
}
