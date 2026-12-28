import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  extractCanvasTerminals,
  parseActiveWorkspaceId,
  parseAntigravityAccounts,
  parseMaestroPresetAccountId,
  parseWorkspaceFile
} from '../validation'

export interface PersistedAccount {
  id: string
  name: string
  cli: string
  kind: string
}

export interface PersistedTerminalNode {
  id: string
  name: string
  accountId: string | null
  isManager: boolean
  isUnloaded: boolean
  agentType: string
  status: string
}

export interface PersistedFloor {
  id: string
  name: string
  terminals: PersistedTerminalNode[]
}

export interface PersistedWorkspace {
  id: string
  name: string
  workingDirectory: string
  isActive: boolean
  terminals: PersistedTerminalNode[]
  floors: PersistedFloor[]
}

export function getMaestriRoot(): string {
  return path.join(os.homedir(), '.maestri')
}

export function getMaestriLocalAccountsRoot(): string {
  return path.join(os.homedir(), '.maestri-local', 'accounts')
}

export function getDefaultMaestriCliPath(): string {
  return (
    process.env['RELAY_MAESTRI_CLI'] ??
    path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'Maestri', 'resources', 'cli', 'maestri.exe')
  )
}

export function getDefaultAgyCliPath(): string {
  return process.env['RELAY_AGY_CLI'] ?? path.join(os.homedir(), 'AppData', 'Local', 'agy', 'bin', 'agy.exe')
}

async function readJsonFile(filePath: string): Promise<unknown | null> {
  try {
    const raw = await fs.readFile(filePath, 'utf8')
    return JSON.parse(raw) as unknown
  } catch {
    return null
  }
}

export async function readAntigravityAccounts(): Promise<PersistedAccount[]> {
  const prefsPath = path.join(getMaestriRoot(), 'preferences.json')
  return parseAntigravityAccounts(await readJsonFile(prefsPath))
}

export async function readActiveWorkspaceId(): Promise<string | null> {
  const appStatePath = path.join(getMaestriRoot(), 'app-state.json')
  return parseActiveWorkspaceId(await readJsonFile(appStatePath))
}

export async function readMaestroPresetAccountId(): Promise<string | null> {
  const prefsPath = path.join(getMaestriRoot(), 'preferences.json')
  return parseMaestroPresetAccountId(await readJsonFile(prefsPath))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export async function setMaestroPresetAccountId(targetAccountId: string): Promise<boolean> {
  const prefsPath = path.join(getMaestriRoot(), 'preferences.json')
  try {
    const raw = await fs.readFile(prefsPath, 'utf8')
    const prefs: unknown = JSON.parse(raw)
    if (!isRecord(prefs) || !isRecord(prefs['payload'])) return false
    const presets = prefs['payload']['agentPresets']
    if (!Array.isArray(presets)) return false

    const maestro = presets.find((preset: unknown) => isRecord(preset) && preset['name'] === 'Maestro')
    if (!isRecord(maestro)) return false

    maestro['accountId'] = targetAccountId
    await fs.writeFile(prefsPath, JSON.stringify(prefs, null, 2), 'utf8')
    return true
  } catch {
    return false
  }
}

export async function readWorkspaces(): Promise<PersistedWorkspace[]> {
  const workspacesDir = path.join(getMaestriRoot(), 'workspaces')
  const activeId = await readActiveWorkspaceId()

  let dirs: string[]
  try {
    const entries = await fs.readdir(workspacesDir, { withFileTypes: true })
    dirs = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name)
  } catch {
    return []
  }

  const results: PersistedWorkspace[] = []
  for (const dirName of dirs) {
    const wsPath = path.join(workspacesDir, dirName, 'workspace.json')
    const payload = parseWorkspaceFile(await readJsonFile(wsPath))
    if (!payload) continue

    results.push({
      id: payload.id,
      name: payload.name ?? dirName,
      workingDirectory: payload.workingDirectory ?? '',
      isActive: payload.id.toLowerCase() === activeId?.toLowerCase(),
      terminals: extractCanvasTerminals({ nodes: payload.nodes }),
      floors: (payload.floors ?? []).map((floor) => ({
        id: floor.id,
        name: floor.name,
        terminals: extractCanvasTerminals({ nodes: floor.nodes })
      }))
    })
  }

  return results
}
