import { app } from 'electron'
import fs from 'node:fs/promises'
import path from 'node:path'
import type { RelayConfig, RelayEvent } from '../shared/types'
import { logDebug, logError, logWarn, setLogDirResolver } from './logger'
import { DEFAULT_RELAY_CONFIG, parseRelayConfig, parseRelayEvents, relayConfigPatchSchema } from './validation'

setLogDirResolver(() => app.getPath('userData'))

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function getConfigPath(): string {
  return path.join(app.getPath('userData'), 'relay-config.json')
}

function getEventsPath(): string {
  return path.join(app.getPath('userData'), 'relay-events.json')
}

export async function loadConfig(): Promise<RelayConfig> {
  const configPath = getConfigPath()
  try {
    const raw = await fs.readFile(configPath, 'utf8')
    return parseRelayConfig(JSON.parse(raw) as unknown)
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    if (code === 'ENOENT') {
      logDebug('store', 'Arquivo de configuração não encontrado; usando padrões.', { configPath })
    } else {
      logWarn('store', 'Falha ao carregar configuração; usando padrões.', { configPath, error })
    }
    return { ...DEFAULT_RELAY_CONFIG }
  }
}

export async function saveConfig(config: RelayConfig): Promise<void> {
  const parsed = relayConfigPatchSchema.safeParse(config)
  let validated: Partial<RelayConfig>
  if (parsed.success) {
    validated = parsed.data
  } else {
    // Persistência é best-effort: nunca lança para o IPC. Campos inválidos caem no padrão,
    // os válidos continuam sendo gravados (parseRelayConfig aplica .catch por campo).
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join(' | ')
    console.warn(
      '[relay] Configuração com campos inválidos ao persistir; valores inválidos serão gravados como padrão:',
      issues
    )
    logWarn('store', 'Configuração com campos inválidos ao persistir; valores inválidos gravados como padrão.', {
      issues
    })
    validated = parseRelayConfig(config)
  }
  const configPath = getConfigPath()
  try {
    await fs.mkdir(app.getPath('userData'), { recursive: true })
    await fs.writeFile(configPath, JSON.stringify({ ...DEFAULT_RELAY_CONFIG, ...validated }, null, 2), 'utf8')
    logDebug('store', 'Configuração persistida.', { configPath })
  } catch (error: unknown) {
    const message = errorMessage(error)
    console.warn(`[relay] Falha ao gravar a configuração: ${message}`)
    logError('store', 'Falha ao gravar a configuração.', { configPath, error })
  }
}

export async function loadEvents(): Promise<RelayEvent[]> {
  const eventsPath = getEventsPath()
  try {
    const raw = await fs.readFile(eventsPath, 'utf8')
    return parseRelayEvents(JSON.parse(raw) as unknown).slice(0, 150)
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    if (code === 'ENOENT') {
      logDebug('store', 'Arquivo de eventos não encontrado; iniciando vazio.', { eventsPath })
    } else {
      logWarn('store', 'Falha ao carregar histórico de eventos; iniciando vazio.', { eventsPath, error })
    }
    return []
  }
}

export async function saveEvents(events: RelayEvent[]): Promise<void> {
  const eventsPath = getEventsPath()
  try {
    await fs.mkdir(app.getPath('userData'), { recursive: true })
    await fs.writeFile(eventsPath, JSON.stringify(events.slice(0, 150), null, 2), 'utf8')
  } catch (error: unknown) {
    logError('store', 'Falha ao gravar histórico de eventos.', { eventsPath, count: events.length, error })
    throw error
  }
}
