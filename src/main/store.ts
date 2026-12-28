import { app } from 'electron'
import fs from 'node:fs/promises'
import path from 'node:path'
import type { RelayConfig, RelayEvent } from '../shared/types'
import { DEFAULT_RELAY_CONFIG, parseRelayConfig, parseRelayEvents, relayConfigPatchSchema } from './validation'

function getConfigPath(): string {
  return path.join(app.getPath('userData'), 'relay-config.json')
}

function getEventsPath(): string {
  return path.join(app.getPath('userData'), 'relay-events.json')
}

export async function loadConfig(): Promise<RelayConfig> {
  try {
    const raw = await fs.readFile(getConfigPath(), 'utf8')
    return parseRelayConfig(JSON.parse(raw) as unknown)
  } catch {
    return { ...DEFAULT_RELAY_CONFIG }
  }
}

export async function saveConfig(config: RelayConfig): Promise<void> {
  const validated = relayConfigPatchSchema.parse(config)
  await fs.mkdir(app.getPath('userData'), { recursive: true })
  await fs.writeFile(getConfigPath(), JSON.stringify({ ...DEFAULT_RELAY_CONFIG, ...validated }, null, 2), 'utf8')
}

export async function loadEvents(): Promise<RelayEvent[]> {
  try {
    const raw = await fs.readFile(getEventsPath(), 'utf8')
    return parseRelayEvents(JSON.parse(raw) as unknown).slice(0, 150)
  } catch {
    return []
  }
}

export async function saveEvents(events: RelayEvent[]): Promise<void> {
  await fs.mkdir(app.getPath('userData'), { recursive: true })
  await fs.writeFile(getEventsPath(), JSON.stringify(events.slice(0, 150), null, 2), 'utf8')
}
