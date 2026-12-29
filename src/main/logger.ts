import fs from 'node:fs/promises'
import path from 'node:path'

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

const MAX_LOG_BYTES = 5 * 1024 * 1024
const MAX_PENDING_LOGS = 500
const DEFAULT_MAX_STRING_LENGTH = 4000
const LOG_FILENAME = 'relay.log'
const ROTATED_LOG_FILENAME = 'relay.log.1'

const SENSITIVE_KEY_PATTERN =
  /(token|secret|password|passwd|api[_-]?key|authorization|cookie|credential|oauth|bearer|session[_-]?id|private[_-]?key)/i

const REDACTION_PATTERNS: ReadonlyArray<{ pattern: RegExp; replacement: string }> = [
  // Authorization headers (Bearer, Basic, Token, Digest, etc.) in free text
  {
    pattern: /\b(Authorization\s*:\s*(?:Bearer|Basic|Token|Digest|Negotiate|OAuth)\s+)[^\s"',;]+/gi,
    replacement: '$1[REDACTED]'
  },
  {
    pattern: /\b(Authorization:)(?!\s*(?:Bearer|Basic|Token|Digest|Negotiate|OAuth)\b)([ \t]*)[^\r\n"',;]+/gi,
    replacement: '$1$2[REDACTED]'
  },
  { pattern: /\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/gi, replacement: '$1 [REDACTED]' },
  // Cookie / Set-Cookie headers in free text
  { pattern: /\b((?:Set-)?Cookie\s*:\s*)[^\r\n]+/gi, replacement: '$1[REDACTED]' },
  // Google OAuth access & refresh tokens, JWTs and common API key prefixes
  { pattern: /\bya29\.[A-Za-z0-9._-]+/g, replacement: '[REDACTED_TOKEN]' },
  { pattern: /\b1\/\/[0-9A-Za-z._-]{20,}/g, replacement: '[REDACTED_REFRESH_TOKEN]' },
  { pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]*/g, replacement: '[REDACTED_JWT]' },
  { pattern: /\bAIza[0-9A-Za-z_-]{20,}/g, replacement: '[REDACTED_KEY]' },
  { pattern: /\bsk-[A-Za-z0-9_-]{16,}/g, replacement: '[REDACTED_KEY]' },
  { pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}/g, replacement: '[REDACTED_KEY]' },
  // JSON-serialized sensitive fields inside raw strings (e.g. CLI stdout/stderr)
  {
    pattern:
      /("(?:access_token|refresh_token|id_token|token|client_secret|api_key|apikey|secret|password|passwd|authorization|cookie|session_id|private_key)"\s*:\s*")[^"]*(")/gi,
    replacement: '$1[REDACTED]$2'
  },
  // Environment variable assignments
  {
    pattern: /\b(JETSKI_OAUTH_TOKEN|AGY_ADC_AUTH|GEMINI_API_KEY|OPENAI_API_KEY|ANTHROPIC_API_KEY)=([^\s&"'`]+)/gi,
    replacement: '$1=[REDACTED]'
  },
  // URL query (? / &) and fragment (#) parameters
  {
    pattern:
      /([?&#](?:access_token|id_token|refresh_token|token|api_key|apikey|client_secret|plt|key|code|auth|sig|x-goog-signature)=)[^&#\s"'`]+/gi,
    replacement: '$1[REDACTED]'
  }
]

let logDirResolver: (() => string | null) | null = null
let writeQueue: Promise<void> = Promise.resolve()
let pendingWrites = 0

export function setLogDirResolver(resolver: (() => string | null) | null): void {
  logDirResolver = resolver
}

export function getLogFilePath(): string | null {
  if (!logDirResolver) return null
  try {
    const dir = logDirResolver()
    return dir ? path.join(dir, LOG_FILENAME) : null
  } catch {
    return null
  }
}

export function truncateText(text: string, maxLength = DEFAULT_MAX_STRING_LENGTH): string {
  if (text.length <= maxLength) return text
  const omitted = text.length - maxLength
  return `${text.slice(0, maxLength)}...[truncated ${omitted} chars]`
}

export function sanitizeText(text: string, maxLength = DEFAULT_MAX_STRING_LENGTH): string {
  let sanitized = text
  for (const { pattern, replacement } of REDACTION_PATTERNS) {
    sanitized = sanitized.replace(pattern, replacement)
  }
  return truncateText(sanitized, maxLength)
}

function serializeError(error: Error, seen: WeakSet<object>): Record<string, unknown> {
  const details: Record<string, unknown> = {
    name: error.name,
    message: sanitizeText(error.message)
  }
  const errRecord = error as Error & {
    code?: unknown
    signal?: unknown
    killed?: unknown
    cmd?: unknown
    stdout?: unknown
    stderr?: unknown
    cause?: unknown
  }
  if (errRecord.code !== undefined) details['code'] = sanitizeValue(errRecord.code, seen)
  if (errRecord.signal !== undefined) details['signal'] = sanitizeValue(errRecord.signal, seen)
  if (errRecord.killed !== undefined) details['killed'] = Boolean(errRecord.killed)
  if (typeof errRecord.cmd === 'string') details['cmd'] = sanitizeText(errRecord.cmd, 500)
  if (errRecord.stdout !== undefined && errRecord.stdout !== null && errRecord.stdout !== '') {
    details['stdout'] = sanitizeText(String(errRecord.stdout))
  }
  if (errRecord.stderr !== undefined && errRecord.stderr !== null && errRecord.stderr !== '') {
    details['stderr'] = sanitizeText(String(errRecord.stderr))
  }
  if (errRecord.cause !== undefined) details['cause'] = sanitizeValue(errRecord.cause, seen)
  if (typeof error.stack === 'string') details['stack'] = sanitizeText(error.stack, 2000)
  return details
}

export function sanitizeValue(value: unknown, seen = new WeakSet<object>(), depth = 0): unknown {
  if (value === null || value === undefined) return value
  if (typeof value === 'string') return sanitizeText(value)
  if (typeof value === 'number' || typeof value === 'boolean') return value
  if (typeof value === 'bigint') return value.toString()
  if (typeof value === 'function') return `[Function ${value.name || 'anonymous'}]`
  if (typeof value === 'symbol') return value.toString()
  if (depth >= 6) return '[MaxDepth]'
  if (typeof value !== 'object') return String(value)

  if (seen.has(value)) return '[Circular]'
  seen.add(value)

  if (value instanceof Error) return serializeError(value, seen)
  if (value instanceof Date) return value.toISOString()
  if (Buffer.isBuffer(value)) return sanitizeText(value.toString('utf8'))
  if (Array.isArray(value)) return value.map((item) => sanitizeValue(item, seen, depth + 1))

  const result: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEY_PATTERN.test(key) && entry !== null && entry !== undefined) {
      result[key] = '[REDACTED]'
    } else {
      result[key] = sanitizeValue(entry, seen, depth + 1)
    }
  }
  return result
}

function formatLogLine(level: LogLevel, scope: string, message: string, context?: Record<string, unknown>): string {
  const timestamp = new Date().toISOString()
  const safeMessage = sanitizeText(message, 2000).replace(/\r?\n/g, '\\n')
  let contextSuffix = ''
  if (context && Object.keys(context).length > 0) {
    try {
      contextSuffix = ` ${JSON.stringify(sanitizeValue(context))}`
    } catch {
      contextSuffix = ' {"contextError":"failed to serialize context"}'
    }
  }
  return `${timestamp} [${level.toUpperCase()}] [${scope}] ${safeMessage}${contextSuffix}\n`
}

async function rotateIfNeeded(filePath: string): Promise<void> {
  try {
    const stat = await fs.stat(filePath)
    if (stat.size < MAX_LOG_BYTES) return
    const backupPath = path.join(path.dirname(filePath), ROTATED_LOG_FILENAME)
    // Rename directly without deleting backupPath first so a locked target on Windows
    // preserves the previous backup (Node/libuv uses MoveFileExW with replace-existing).
    await fs.rename(filePath, backupPath)
  } catch {
    // Missing file, external lock, or transient filesystem error: skip rotation.
  }
}

async function appendLine(line: string): Promise<void> {
  const filePath = getLogFilePath()
  if (!filePath) return
  try {
    await fs.mkdir(path.dirname(filePath), { recursive: true })
    await rotateIfNeeded(filePath)
    await fs.appendFile(filePath, line, 'utf8')
  } catch {
    // Logging is strictly best-effort and must never break the main flow.
  }
}

export function writeLog(level: LogLevel, scope: string, message: string, context?: Record<string, unknown>): void {
  if (pendingWrites >= MAX_PENDING_LOGS) return
  pendingWrites += 1
  const line = formatLogLine(level, scope, message, context)
  writeQueue = writeQueue
    .then(() => appendLine(line))
    .catch(() => {})
    .finally(() => {
      pendingWrites = Math.max(0, pendingWrites - 1)
    })
}

export function logDebug(scope: string, message: string, context?: Record<string, unknown>): void {
  writeLog('debug', scope, message, context)
}

export function logInfo(scope: string, message: string, context?: Record<string, unknown>): void {
  writeLog('info', scope, message, context)
}

export function logWarn(scope: string, message: string, context?: Record<string, unknown>): void {
  writeLog('warn', scope, message, context)
}

export function logError(scope: string, message: string, context?: Record<string, unknown>): void {
  writeLog('error', scope, message, context)
}

export function flushLogger(): Promise<void> {
  return writeQueue
}
