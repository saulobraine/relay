import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import type { AccountModelResult, AccountPlan, AccountStatus, AvailableAccountModel } from '../../shared/types'
import { logDebug, logError, logInfo, logWarn, truncateText } from '../logger'
import {
  getDefaultAgyCliPath,
  getMaestriLocalAccountsRoot,
  getMaestriRoot,
  type PersistedAccount
} from '../maestri/workspaceReader'
import { parseAccountPlan, parseAgyUsage, parseMaestriStatus, type MaestriStatusProvider } from '../validation'
import { classifyAccount, computeAccountScore, summarizeAccountStates } from './scorer'

const execFileAsync = promisify(execFile)
const MAX_DIAGNOSTIC_OUTPUT_CHARS = 4000

function normalizePercent(fraction: number | undefined | null): number | null {
  if (typeof fraction !== 'number' || Number.isNaN(fraction)) return null
  return Math.max(0, Math.min(100, Math.round(fraction * 1000) / 10))
}

function normalizeReset(iso: string | undefined | null): string | null {
  if (!iso || iso.startsWith('1970-01-01')) return null
  return iso
}

export async function readCachedUsageStatus(
  accounts: PersistedAccount[],
  activeCountByAccountId: Map<string, number>,
  min5hPercent: number,
  minWeeklyPercent: number
): Promise<AccountStatus[]> {
  const statusPath = path.join(getMaestriRoot(), 'usage', 'providers', '.status.json')
  let parsedStatus: unknown
  try {
    parsedStatus = JSON.parse(await fs.readFile(statusPath, 'utf8')) as unknown
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code
    if (code === 'ENOENT') {
      logDebug('accountCollector', 'Arquivo .status.json do Maestri ausente.', { statusPath })
    } else {
      logWarn('accountCollector', 'Falha ao ler/parsear .status.json do Maestri.', { statusPath, error: err })
    }
    parsedStatus = null
  }
  const status = parseMaestriStatus(parsedStatus)

  const providerMap = new Map<string, MaestriStatusProvider>()
  const flaggedProviders: Array<{ id: string; name: string; state: string | null; error: string | null }> = []
  for (const provider of status.providers ?? []) {
    providerMap.set(provider.id.toLowerCase(), provider)
    const normalizedState = provider.state?.toLowerCase() ?? null
    if (normalizedState === 'off' || normalizedState === 'failed' || normalizedState === 'error' || provider.error) {
      flaggedProviders.push({
        id: provider.id,
        name: provider.name,
        state: provider.state ?? null,
        error: provider.error ?? null
      })
    }
  }
  if (flaggedProviders.length > 0) {
    logWarn('accountCollector', 'Providers em .status.json com estado off/failed/error.', {
      count: flaggedProviders.length,
      providers: flaggedProviders
    })
  }

  return accounts.map((acc) => {
    const providerKey = `account-${acc.id.replace(/-/g, '').toLowerCase()}`
    const provider = providerMap.get(providerKey)
    const activeCount = activeCountByAccountId.get(acc.id.toLowerCase()) ?? 0

    const geminiMeter = provider?.meters?.find((meter) => meter.id === 'Gemini Models')
    const thirdPartyMeter = provider?.meters?.find((meter) => meter.id === 'Claude and GPT models')

    const g5h = geminiMeter?.windows?.find((w) => w.id === 'gemini-5h')
    const gWeekly = geminiMeter?.windows?.find((w) => w.id === 'gemini-weekly')
    const tp5h = thirdPartyMeter?.windows?.find((w) => w.id === '3p-5h')
    const tpWeekly = thirdPartyMeter?.windows?.find((w) => w.id === '3p-weekly')

    const remaining = (usedPercent: number | null | undefined): number | null =>
      usedPercent !== null && usedPercent !== undefined ? Math.max(0, Math.round((100 - usedPercent) * 10) / 10) : null

    const gemini5hRemaining = remaining(g5h?.usedPercent)
    const geminiWeeklyRemaining = remaining(gWeekly?.usedPercent)
    const thirdParty5hRemaining = remaining(tp5h?.usedPercent)
    const thirdPartyWeeklyRemaining = remaining(tpWeekly?.usedPercent)

    const hasError = provider?.state === 'failed' || Boolean(provider?.error)
    const state = classifyAccount({
      gemini5hRemaining,
      geminiWeeklyRemaining,
      hasAuthError: hasError,
      min5hPercent,
      minWeeklyPercent
    })

    const hasGemini5h = Boolean(g5h)
    const hasActive3pWindow = Boolean(
      thirdPartyMeter?.windows?.some((w) => {
        const hasValidReset = Boolean(w.resetsAt && !w.resetsAt.startsWith('1970-01-01'))
        const hasUsage = typeof w.usedPercent === 'number' && w.usedPercent > 0
        return hasValidReset || hasUsage
      })
    )

    const explicitPlan = parseAccountPlan(provider?.plan)
    const plan: AccountPlan = explicitPlan ?? (hasGemini5h || hasActive3pWindow ? 'PRO' : 'FREE')

    return {
      id: acc.id,
      name: acc.name,
      cli: acc.cli,
      plan,
      state,
      score: computeAccountScore({
        state,
        gemini5hRemaining,
        geminiWeeklyRemaining,
        activeTerminalCount: activeCount
      }),
      gemini5hRemaining,
      gemini5hResetsAt: normalizeReset(g5h?.resetsAt),
      geminiWeeklyRemaining,
      geminiWeeklyResetsAt: normalizeReset(gWeekly?.resetsAt),
      thirdParty5hRemaining,
      thirdPartyWeeklyRemaining,
      activeTerminalCount: activeCount,
      lastCheckedAt: provider?.lastSuccessAt ?? null,
      error: provider?.error ?? null
    }
  })
}

function buildAccountEnv(accountId: string): NodeJS.ProcessEnv {
  const accountHome = path.join(getMaestriLocalAccountsRoot(), accountId)
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    USERPROFILE: accountHome,
    HOME: accountHome,
    SSH_CONNECTION: '127.0.0.1 0 127.0.0.1 0'
  }
  delete env['JETSKI_OAUTH_TOKEN']
  delete env['AGY_ADC_AUTH']
  delete env['GEMINI_API_KEY']
  return env
}

export async function fetchAvailableAccountModels(acc: PersistedAccount): Promise<AccountModelResult> {
  try {
    const { stdout } = await execFileAsync(getDefaultAgyCliPath(), ['models'], {
      env: buildAccountEnv(acc.id),
      timeout: 15000,
      windowsHide: true,
      maxBuffer: 1024 * 1024
    })

    const models = new Map<string, AvailableAccountModel>()
    for (const line of stdout.split(/\r?\n/)) {
      // The CLI emits one model identifier and label per tab-separated line.
      const match = /^([a-z0-9][a-z0-9._-]*)\t([^\t]+)$/i.exec(line.trim())
      if (!match) continue
      const [, id, label] = match
      if (!id || !label) continue
      models.set(id, { id, label })
    }
    if (models.size === 0) {
      return { ok: false, message: 'O Antigravity não retornou uma lista de modelos para esta conta.' }
    }
    return { ok: true, models: [...models.values()] }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    if (
      /authentication required|verify your account|eligibility check failed|signin\/continue|not signed in|isn['’]t signed in|please sign in|sign[ -]in required/i.test(
        message
      )
    ) {
      return { ok: false, message: 'Autentique esta conta no Antigravity e tente novamente.' }
    }
    return { ok: false, message: 'Não foi possível consultar os modelos desta conta.' }
  }
}

export async function fetchLiveAccountUsage(
  acc: PersistedAccount,
  activeTerminalCount: number,
  min5hPercent: number,
  minWeeklyPercent: number,
  timeoutSeconds: number
): Promise<AccountStatus> {
  const agyPath = getDefaultAgyCliPath()
  const startedAt = performance.now()
  const now = new Date().toISOString()
  let lastStdout: string | null = null
  let lastStderr: string | null = null

  logDebug('accountCollector', 'Iniciando coleta ao vivo da conta.', {
    accountId: acc.id,
    accountName: acc.name,
    cli: acc.cli,
    activeTerminalCount,
    timeoutSeconds,
    agyPath
  })

  try {
    const result = await execFileAsync(agyPath, ['-p', '/usage', '--output-format', 'json'], {
      env: buildAccountEnv(acc.id),
      timeout: timeoutSeconds * 1000,
      windowsHide: true,
      maxBuffer: 1024 * 1024
    })
    const stdout = result.stdout
    lastStdout = stdout
    lastStderr = result.stderr ?? null

    const parsed = JSON.parse(stdout) as unknown
    const data = parseAgyUsage(parsed)
    if (!data) {
      throw new Error('Saída inválida da CLI do Antigravity (/usage).')
    }
    const groups = data.command?.data?.groups ?? []
    const geminiGroup = groups.find((group) => group.name === 'Gemini Models')
    const tpGroup = groups.find((group) => group.name === 'Claude and GPT models')

    const g5h = geminiGroup?.buckets?.find((bucket) => bucket.id === 'gemini-5h')
    const gWeekly = geminiGroup?.buckets?.find((bucket) => bucket.id === 'gemini-weekly')
    const tp5h = tpGroup?.buckets?.find((bucket) => bucket.id === '3p-5h')
    const tpWeekly = tpGroup?.buckets?.find((bucket) => bucket.id === '3p-weekly')

    // When 5h bucket is absent from Gemini Models, the 5h window hasn't been consumed yet (100% free)
    const geminiWeeklyRemaining = normalizePercent(gWeekly?.remaining_fraction)
    const gemini5hRemaining = g5h ? normalizePercent(g5h.remaining_fraction) : 100

    const hasGemini5hBucket = Boolean(g5h)
    const hasActive3pBucket = Boolean(
      tpGroup?.buckets &&
      tpGroup.buckets.length > 0 &&
      tpGroup.buckets.some((bucket) => {
        const hasValidReset = Boolean(bucket.reset_time && !bucket.reset_time.startsWith('1970-01-01'))
        const hasUsedPercent = typeof bucket.usedPercent === 'number' && bucket.usedPercent > 0
        return hasValidReset || hasUsedPercent
      })
    )

    const proModelsRegex = /Gemini 4|Neon|Carbon|Argon|Orchestrator|5\.5/i
    const hasProModelDescription = Boolean(
      groups.some((group) => {
        const desc = group.description ?? ''
        const name = group.name ?? ''
        return proModelsRegex.test(desc) || proModelsRegex.test(name)
      }) || proModelsRegex.test(stdout)
    )

    const explicitLivePlan = parseAccountPlan(data.plan ?? data.command?.data?.plan)
    const isPro = hasGemini5hBucket || hasActive3pBucket || hasProModelDescription
    const plan: AccountPlan = explicitLivePlan ?? (isPro ? 'PRO' : 'FREE')

    const state = classifyAccount({
      gemini5hRemaining,
      geminiWeeklyRemaining,
      hasAuthError: false,
      min5hPercent,
      minWeeklyPercent
    })

    const status: AccountStatus = {
      id: acc.id,
      name: acc.name,
      cli: acc.cli,
      plan,
      state,
      score: computeAccountScore({
        state,
        gemini5hRemaining,
        geminiWeeklyRemaining,
        activeTerminalCount
      }),
      gemini5hRemaining,
      gemini5hResetsAt: normalizeReset(g5h?.reset_time),
      geminiWeeklyRemaining,
      geminiWeeklyResetsAt: normalizeReset(gWeekly?.reset_time),
      thirdParty5hRemaining: tp5h ? normalizePercent(tp5h.remaining_fraction) : 100,
      thirdPartyWeeklyRemaining: normalizePercent(tpWeekly?.remaining_fraction),
      activeTerminalCount,
      lastCheckedAt: now,
      error: null
    }

    logInfo('accountCollector', 'Coleta ao vivo da conta concluída.', {
      accountId: acc.id,
      accountName: acc.name,
      durationMs: Math.round(performance.now() - startedAt),
      plan,
      state,
      score: status.score,
      gemini5hRemaining: status.gemini5hRemaining,
      geminiWeeklyRemaining: status.geminiWeeklyRemaining,
      thirdParty5hRemaining: status.thirdParty5hRemaining,
      thirdPartyWeeklyRemaining: status.thirdPartyWeeklyRemaining,
      gemini5hResetsAt: status.gemini5hResetsAt,
      geminiWeeklyResetsAt: status.geminiWeeklyResetsAt
    })

    return status
  } catch (err) {
    const durationMs = Math.round(performance.now() - startedAt)
    const message = err instanceof Error ? err.message : String(err)
    const errDetails = err as Error & {
      code?: unknown
      signal?: unknown
      killed?: unknown
      stdout?: unknown
      stderr?: unknown
    }
    const rawStdout =
      errDetails?.stdout !== undefined && errDetails.stdout !== null ? String(errDetails.stdout) : lastStdout
    const rawStderr =
      errDetails?.stderr !== undefined && errDetails.stderr !== null ? String(errDetails.stderr) : lastStderr
    const combinedOutput = `${message}\n${rawStdout ?? ''}\n${rawStderr ?? ''}`
    const isAuthErr = /Eligibility check failed|Verify your account|signin\/continue/i.test(combinedOutput)
    const isTimeout =
      Boolean(errDetails?.killed) || errDetails?.code === 'ETIMEDOUT' || /timed out|timeout/i.test(message)
    const isParseError = err instanceof SyntaxError || /Saída inválida da CLI do Antigravity/i.test(message)
    const nextState: AccountStatus['state'] = isAuthErr ? 'AUTH_ERROR' : 'UNKNOWN'

    logError('accountCollector', 'Falha na coleta ao vivo da conta.', {
      accountId: acc.id,
      accountName: acc.name,
      durationMs,
      state: nextState,
      isAuthError: isAuthErr,
      isTimeout,
      isParseError,
      errorName: err instanceof Error ? err.name : typeof err,
      errorMessage: message,
      code: errDetails?.code ?? null,
      signal: errDetails?.signal ?? null,
      killed: Boolean(errDetails?.killed),
      stdout: rawStdout ? truncateText(rawStdout, MAX_DIAGNOSTIC_OUTPUT_CHARS) : null,
      stderr: rawStderr ? truncateText(rawStderr, MAX_DIAGNOSTIC_OUTPUT_CHARS) : null,
      stack: err instanceof Error && err.stack ? truncateText(err.stack, 2000) : null
    })

    return {
      id: acc.id,
      name: acc.name,
      cli: acc.cli,
      plan: 'UNKNOWN',
      state: nextState,
      score: -1,
      gemini5hRemaining: null,
      gemini5hResetsAt: null,
      geminiWeeklyRemaining: null,
      geminiWeeklyResetsAt: null,
      thirdParty5hRemaining: null,
      thirdPartyWeeklyRemaining: null,
      activeTerminalCount,
      lastCheckedAt: now,
      error: message.slice(0, 300)
    }
  }
}

export async function fetchAllLiveAccountUsages(
  accounts: PersistedAccount[],
  activeCountByAccountId: Map<string, number>,
  min5hPercent: number,
  minWeeklyPercent: number,
  timeoutSeconds: number
): Promise<AccountStatus[]> {
  const startedAt = performance.now()
  logInfo('accountCollector', 'Iniciando coleta ao vivo em paralelo de todas as contas.', {
    totalAccounts: accounts.length,
    timeoutSeconds,
    min5hPercent,
    minWeeklyPercent
  })
  const results = await Promise.all(
    accounts.map((acc) =>
      fetchLiveAccountUsage(
        acc,
        activeCountByAccountId.get(acc.id.toLowerCase()) ?? 0,
        min5hPercent,
        minWeeklyPercent,
        timeoutSeconds
      )
    )
  )
  const summary = summarizeAccountStates(results)
  const hasFailures = summary.AUTH_ERROR > 0 || summary.UNKNOWN > 0
  const log = hasFailures ? logWarn : logInfo
  log('accountCollector', 'Coleta ao vivo em paralelo finalizada.', {
    durationMs: Math.round(performance.now() - startedAt),
    ...summary
  })
  return results
}
