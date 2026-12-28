import fs from 'node:fs/promises'
import path from 'node:path'

const PIPE_DIR = '\\\\.\\pipe\\'

interface PipeCandidate {
  name: string
  mtimeMs: number
}

async function candidateMtimeMs(pipePath: string): Promise<number> {
  try {
    const stats = await fs.stat(pipePath)
    return stats.mtimeMs
  } catch {
    return 0
  }
}

/**
 * Discovers the active Maestri named pipe on Windows.
 * Uses MAESTRI_PIPE when present and, with multiple instances, picks the newest pipe.
 */
export async function discoverMaestriPipe(): Promise<string | null> {
  const fromEnv = process.env['MAESTRI_PIPE']
  if (fromEnv) {
    try {
      await fs.stat(fromEnv)
      return fromEnv
    } catch {
      // Fall back to directory discovery when the env pipe is gone.
    }
  }

  try {
    const entries = await fs.readdir(PIPE_DIR)
    const names = entries.filter((name) => /^maestri-[a-z0-9]+$/i.test(name))
    if (names.length === 0) return null

    const candidates: PipeCandidate[] = await Promise.all(
      names.map(async (name) => {
        const fullPath = path.join(PIPE_DIR, name)
        return { name: fullPath, mtimeMs: await candidateMtimeMs(fullPath) }
      })
    )
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name))
    return candidates[0]?.name ?? null
  } catch {
    return null
  }
}
