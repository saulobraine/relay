import { Notification } from 'electron'
import type {
  AccountStatus,
  AppUpdateStatus,
  MonitoredTerminal,
  RelayConfig,
  RelayEvent,
  RelaySnapshot
} from '../../shared/types'
import {
  checkTerminal,
  listConnectedAgents,
  listLoadedFloors,
  listLoadedWorkspaces,
  workspaceKey
} from '../maestri/cliBridge'
import { discoverMaestriPipe } from '../maestri/pipeDiscovery'
import {
  readAntigravityAccounts,
  readWorkspaces,
  readMaestroPresetAccountId,
  setMaestroPresetAccountId,
  type PersistedAccount,
  type PersistedTerminalNode
} from '../maestri/workspaceReader'
import { fetchAllLiveAccountUsages, readCachedUsageStatus } from '../quota/accountCollector'
import { pickBestAccount, summarizeAccountStates } from '../quota/scorer'
import { executeTerminalFailover } from './failoverEngine'
import { detectTerminalHealth, extractRecentLines, readTerminalModel } from './terminalWatcher'
import { loadConfig, loadEvents, saveConfig, saveEvents } from '../store'
import { logDebug, logError, logInfo, logWarn, sanitizeText } from '../logger'
import { relayConfigPatchSchema } from '../validation'

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function findScanTerminal(terminals: PersistedTerminalNode[]): PersistedTerminalNode | undefined {
  return terminals.find((t) => t.isManager && !t.isUnloaded) ?? terminals.find((t) => !t.isUnloaded)
}

export class RelayScheduler {
  private config!: RelayConfig
  private events: RelayEvent[] = []
  private accounts: AccountStatus[] = []
  private persistedAccounts: PersistedAccount[] = []
  private terminals: MonitoredTerminal[] = []
  private pipePath: string | null = null
  private lastSyncAt: string | null = null
  private quotaRefresh: Promise<void> | null = null
  private lastFailoverDurationMs: number | null = null
  private eventWrite: Promise<void> = Promise.resolve()
  private currentMaestroPresetAccountId: string | null = null
  private swapLocks = new Set<string>()
  private quotaTimer: NodeJS.Timeout | null = null
  private terminalTimer: NodeJS.Timeout | null = null
  private terminalScan: { onlyActiveWorkspace: boolean; task: Promise<void> } | null = null
  private evaluatingFailover = false
  private terminalScanWarning: string | null = null
  private updateStatus: AppUpdateStatus = { state: 'idle' }
  private listeners = new Set<(snapshot: RelaySnapshot) => void>()

  async init(): Promise<void> {
    this.config = await loadConfig()
    this.events = await loadEvents()
    // Load the initial quota snapshot from disk before opening the window.
    this.pipePath = await discoverMaestriPipe()
    this.persistedAccounts = await readAntigravityAccounts()
    await this.refreshCachedQuotas()
    this.startTimers()
  }

  stop(): void {
    if (this.quotaTimer) clearInterval(this.quotaTimer)
    if (this.terminalTimer) clearInterval(this.terminalTimer)
    this.quotaTimer = null
    this.terminalTimer = null
  }

  subscribe(listener: (snapshot: RelaySnapshot) => void): () => void {
    this.listeners.add(listener)
    listener(this.getSnapshot())
    return () => this.listeners.delete(listener)
  }

  getSnapshot(): RelaySnapshot {
    return {
      pipePath: this.pipePath,
      maestriConnected: this.pipePath !== null,
      accounts: this.accounts,
      terminals: this.terminals,
      events: this.events,
      config: this.config,
      lastSyncAt: this.lastSyncAt,
      isRefreshingQuotas: this.quotaRefresh !== null,
      lastFailoverDurationMs: this.lastFailoverDurationMs,
      terminalScanWarning: this.terminalScanWarning,
      currentMaestroPresetAccountId: this.currentMaestroPresetAccountId,
      updateStatus: this.updateStatus
    }
  }

  setUpdateStatus(status: AppUpdateStatus): void {
    this.updateStatus = status
    this.emit()
  }

  getUpdateStatus(): AppUpdateStatus {
    return this.updateStatus
  }

  private emit(): void {
    const snap = this.getSnapshot()
    for (const listener of this.listeners) {
      listener(snap)
    }
  }

  private async pushEvent(level: RelayEvent['level'], message: string, extra?: Partial<RelayEvent>): Promise<void> {
    const ev: RelayEvent = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      timestamp: new Date().toISOString(),
      level,
      message,
      ...extra
    }
    const logContext: Record<string, unknown> = {
      eventId: ev.id,
      eventLevel: level
    }
    if (extra?.workspaceName) logContext['workspaceName'] = extra.workspaceName
    if (extra?.terminalName) logContext['terminalName'] = extra.terminalName
    if (extra?.fromAccount) logContext['fromAccount'] = extra.fromAccount
    if (extra?.toAccount) logContext['toAccount'] = extra.toAccount
    if (level === 'error') {
      logError('scheduler:event', message, logContext)
    } else if (level === 'warn') {
      logWarn('scheduler:event', message, logContext)
    } else {
      logInfo('scheduler:event', message, logContext)
    }
    await this.updateEvents((events) => [ev, ...events].slice(0, 150))
  }

  clearLogs(): Promise<void> {
    return this.updateEvents(() => [])
  }

  logEvent(level: RelayEvent['level'], message: string, extra?: Partial<RelayEvent>): Promise<void> {
    return this.pushEvent(level, message, extra)
  }

  private updateEvents(update: (events: RelayEvent[]) => RelayEvent[]): Promise<void> {
    const write = this.eventWrite.then(async () => {
      const events = update(this.events)
      await saveEvents(events)
      this.events = events
      this.emit()
    })
    this.eventWrite = write.catch(() => {})
    return write
  }

  private notify(title: string, body: string): void {
    if (Notification.isSupported()) {
      new Notification({ title, body }).show()
    }
  }

  private startTimers(): void {
    if (this.quotaTimer) clearInterval(this.quotaTimer)
    if (this.terminalTimer) clearInterval(this.terminalTimer)

    this.quotaTimer = setInterval(
      () => {
        // Maestri already writes quota snapshots. Reading them here avoids
        // launching an Antigravity CLI process for every account on each tick.
        if (!this.quotaRefresh) {
          void this.refreshCachedQuotas().catch((error: unknown) => {
            void this.pushEvent('warn', `Falha ao atualizar cotas em cache: ${errorMessage(error)}`)
          })
        }
      },
      Math.max(30, this.config.quotaPollIntervalSeconds) * 1000
    )

    this.terminalTimer = setInterval(
      () => {
        void this.pollTerminals().catch((error: unknown) => {
          void this.pushEvent('warn', `Falha ao escanear terminais: ${errorMessage(error)}`)
        })
      },
      Math.max(10, this.config.terminalPollIntervalSeconds) * 1000
    )
  }

  async updateConfig(patch: Partial<RelayConfig>): Promise<RelayConfig> {
    const parsedPatch = relayConfigPatchSchema.safeParse(patch)
    if (!parsedPatch.success) {
      await this.pushEvent('warn', 'Configuração inválida ignorada pelo Relay.')
      return this.config
    }
    patch = parsedPatch.data
    const previousWorkspaceFilter = this.config.onlyActiveWorkspace
    if (
      patch.maestroDedicatedAccountId !== undefined &&
      patch.maestroDedicatedAccountId !== this.currentMaestroPresetAccountId
    ) {
      if (patch.maestroDedicatedAccountId) {
        const ok = await setMaestroPresetAccountId(patch.maestroDedicatedAccountId)
        if (ok) {
          this.currentMaestroPresetAccountId = patch.maestroDedicatedAccountId
          await this.pushEvent('info', `Preset do Maestro atualizado para a conta: ${patch.maestroDedicatedAccountId}`)
        } else {
          await this.pushEvent(
            'warn',
            'Conta blindada no Relay. Não foi possível atualizar o preset do Maestro no Maestri.'
          )
        }
      }
    }
    this.config = { ...this.config, ...patch }
    await saveConfig(this.config)
    this.startTimers()
    if (previousWorkspaceFilter !== this.config.onlyActiveWorkspace) {
      await this.pollTerminals(false)
    }
    await this.refreshCachedQuotas()
    this.emit()
    return this.config
  }

  private getActiveCountByAccountId(): Map<string, number> {
    const map = new Map<string, number>()
    for (const t of this.terminals) {
      if (t.canSwapAccount && t.accountId) {
        const key = t.accountId.toLowerCase()
        map.set(key, (map.get(key) ?? 0) + 1)
      }
    }
    return map
  }

  async refreshCachedQuotas(): Promise<void> {
    const startedAt = performance.now()
    this.persistedAccounts = await readAntigravityAccounts()
    this.currentMaestroPresetAccountId = await readMaestroPresetAccountId()
    this.accounts = await readCachedUsageStatus(
      this.persistedAccounts,
      this.getActiveCountByAccountId(),
      this.config.min5hPercent,
      this.config.minWeeklyPercent
    )
    this.lastSyncAt = new Date().toISOString()
    const summary = summarizeAccountStates(this.accounts)
    const problematic = this.accounts
      .filter((acc) => acc.state === 'AUTH_ERROR' || Boolean(acc.error))
      .map((acc) => ({ id: acc.id, name: acc.name, state: acc.state, error: acc.error }))
    const log = problematic.length > 0 ? logWarn : logDebug
    log('scheduler', 'Cotas em cache atualizadas.', {
      durationMs: Math.round(performance.now() - startedAt),
      ...summary,
      ...(problematic.length > 0 ? { problematicAccounts: problematic } : {})
    })
    this.emit()
  }

  refreshQuotasLive(): Promise<void> {
    if (!this.quotaRefresh) {
      this.quotaRefresh = this.collectLiveQuotas().finally(() => {
        this.quotaRefresh = null
        this.emit()
      })
      this.emit()
    } else {
      logDebug('scheduler', 'Refresh ao vivo já em andamento; aguardando coleta atual.')
    }
    return this.quotaRefresh
  }

  private async collectLiveQuotas(): Promise<void> {
    const startedAt = performance.now()
    // Sempre relê o inventário persistido (mesma semântica de refreshCachedQuotas):
    // contas criadas/removidas no Maestri entram no refresh ao vivo.
    this.persistedAccounts = await readAntigravityAccounts()
    this.currentMaestroPresetAccountId = await readMaestroPresetAccountId()
    logInfo('scheduler', 'Iniciando sincronização ao vivo de cotas.', {
      totalAccounts: this.persistedAccounts.length,
      timeoutSeconds: this.config.quotaTimeoutSeconds,
      min5hPercent: this.config.min5hPercent,
      minWeeklyPercent: this.config.minWeeklyPercent
    })
    this.accounts = await fetchAllLiveAccountUsages(
      this.persistedAccounts,
      this.getActiveCountByAccountId(),
      this.config.min5hPercent,
      this.config.minWeeklyPercent,
      this.config.quotaTimeoutSeconds
    )
    const durationMs = Math.round(performance.now() - startedAt)
    this.lastSyncAt = new Date().toISOString()

    const summary = summarizeAccountStates(this.accounts)
    const failedAccounts = this.accounts.filter(
      (acc) => acc.state === 'AUTH_ERROR' || acc.state === 'UNKNOWN' || Boolean(acc.error)
    )
    const summaryMsg =
      `Sync ao vivo concluído (${durationMs}ms): ${summary.total} conta(s) — ` +
      `READY=${summary.READY}, COOLDOWN_5H=${summary.COOLDOWN_5H}, ` +
      `EXHAUSTED_WEEKLY=${summary.EXHAUSTED_WEEKLY}, AUTH_ERROR=${summary.AUTH_ERROR}, UNKNOWN=${summary.UNKNOWN}`
    if (failedAccounts.length > 0) {
      logWarn('scheduler', summaryMsg)
    } else {
      logInfo('scheduler', summaryMsg)
    }

    for (const acc of failedAccounts) {
      const level: RelayEvent['level'] = acc.state === 'AUTH_ERROR' ? 'error' : 'warn'
      const detail = sanitizeText(acc.error ?? 'sem detalhe retornado', 300)
      await this.pushEvent(level, `Falha na coleta ao vivo de "${acc.name}" (${acc.state}): ${detail}`)
    }
  }

  async pollTerminals(evaluateFailover = true): Promise<void> {
    const onlyActiveWorkspace = this.config.onlyActiveWorkspace
    await this.scanForWorkspaceScope(onlyActiveWorkspace)
    if (this.config.onlyActiveWorkspace !== onlyActiveWorkspace) return

    if (
      evaluateFailover &&
      (this.config.autoFailover || this.config.autoRebalance) &&
      this.pipePath &&
      !this.evaluatingFailover
    ) {
      this.evaluatingFailover = true
      try {
        if (this.config.autoFailover) await this.evaluateAutoFailover()
        if (this.config.autoRebalance) await this.evaluateAutoRebalance()
      } finally {
        this.evaluatingFailover = false
      }
    }
  }

  private async scanForWorkspaceScope(onlyActiveWorkspace: boolean): Promise<void> {
    if (this.terminalScan) {
      const running = this.terminalScan
      await running.task
      if (running.onlyActiveWorkspace === onlyActiveWorkspace) return
      return this.scanForWorkspaceScope(onlyActiveWorkspace)
    }

    const task = this.scanTerminals(onlyActiveWorkspace).finally(() => {
      this.terminalScan = null
    })
    this.terminalScan = { onlyActiveWorkspace, task }
    await task
  }

  private async scanTerminals(onlyActiveWorkspace: boolean): Promise<void> {
    const pipePath = await discoverMaestriPipe()
    const workspaces = await readWorkspaces()
    const accountsByName = new Map(this.persistedAccounts.map((a) => [a.name.toLowerCase(), a]))
    const accountsById = new Map(this.persistedAccounts.map((a) => [a.id.toLowerCase(), a]))

    const activeWorkspace = workspaces.find((ws) => ws.isActive)
    const catalogContexts = pipePath
      ? workspaces
          .slice()
          .sort((a, b) => Number(b.isActive) - Number(a.isActive))
          .flatMap((ws) => {
            const terminal = findScanTerminal(ws.terminals)
            return terminal ? [{ pipePath, workspaceId: ws.id, terminalId: terminal.id }] : []
          })
      : []
    const warnings: string[] = []
    let loadedWorkspaces: Set<string> | null = null
    if (!onlyActiveWorkspace) {
      // Use the focused canvas first, then an available local context if it is empty.
      for (const ctx of catalogContexts) {
        try {
          loadedWorkspaces = await listLoadedWorkspaces(ctx)
          break
        } catch (error) {
          // The candidate may belong to an unloaded workspace.
          warnings.push(`Falha ao listar workspaces abertos: ${errorMessage(error)}`)
        }
      }
    }

    const catalogKeys = new Set(workspaces.map((ws) => workspaceKey(ws.name, ws.workingDirectory)))
    const incompleteInventory =
      !onlyActiveWorkspace && (!loadedWorkspaces || [...loadedWorkspaces].some((key) => !catalogKeys.has(key)))
    if (incompleteInventory) {
      warnings.push(
        loadedWorkspaces
          ? 'Há workspaces sem inventário disponível nesta instalação do Maestri.'
          : 'Não foi possível obter a lista de workspaces abertos do Maestri.'
      )
    }
    const visibleWorkspaces = workspaces.filter(
      (ws) =>
        ws === activeWorkspace ||
        (!onlyActiveWorkspace && loadedWorkspaces?.has(workspaceKey(ws.name, ws.workingDirectory)))
    )
    const nextTerminals: MonitoredTerminal[] = []

    for (const ws of visibleWorkspaces) {
      const groundTerminal = findScanTerminal(ws.terminals)
      const floorTerminal = ws.floors.map((floor) => findScanTerminal(floor.terminals)).find(Boolean)
      const floorContext = groundTerminal ?? floorTerminal
      let loadedFloors = new Set<string>()
      if (ws.floors.length && pipePath && floorContext) {
        try {
          loadedFloors = await listLoadedFloors({ pipePath, workspaceId: ws.id, terminalId: floorContext.id })
        } catch (error) {
          warnings.push(`Não foi possível confirmar os andares abertos de ${ws.name}: ${errorMessage(error)}`)
        }
      } else if (ws.floors.length) {
        warnings.push(`Não foi possível confirmar os andares abertos de ${ws.name}.`)
      }

      const canvases = [
        { name: null, terminals: ws.terminals },
        ...ws.floors.filter((floor) => loadedFloors.has(floor.name.toLowerCase()))
      ]
      for (const canvas of canvases) {
        const manager = canvas.terminals.find((t) => t.isManager && !t.isUnloaded)
        const source = manager ?? findScanTerminal(canvas.terminals)
        const ctx = pipePath && source ? { pipePath, workspaceId: ws.id, terminalId: source.id } : null
        let connected = new Map<string, string | null>()
        if (ctx && canvas.terminals.some((t) => t.id !== source?.id && !t.isUnloaded)) {
          try {
            const agents = await listConnectedAgents(ctx)
            connected = new Map(agents.map((agent) => [agent.name.toLowerCase(), agent.account]))
          } catch (error) {
            // Keep the inventory visible even when live inspection fails.
            warnings.push(`Falha ao inspecionar agentes de ${ws.name}: ${errorMessage(error)}`)
          }
        }

        // The CLI can only inspect peers, so the Maestro needs a different
        // terminal as the caller when it is the source of the scan.
        const managerPeer =
          manager &&
          canvas.terminals.find((t) => t.id !== manager.id && !t.isUnloaded && connected.has(t.name.toLowerCase()))
        const managerContext = ctx && managerPeer ? { ...ctx, terminalId: managerPeer.id } : null

        for (const t of canvas.terminals) {
          const terminalKey = t.name.toLowerCase()
          const isReachable = Boolean(ctx && t.id !== source?.id && !t.isUnloaded && connected.has(terminalKey))
          const liveAccountName = isReachable ? (connected.get(terminalKey) ?? null) : null
          const savedAccount = t.accountId ? accountsById.get(t.accountId.toLowerCase()) : undefined
          const liveAccount =
            t.agentType === 'antigravity_cli' && liveAccountName
              ? accountsByName.get(liveAccountName.toLowerCase())
              : undefined
          const isStopped = t.isUnloaded || (t.isManager && t.status === 'stopped')
          let health: MonitoredTerminal['health'] = isStopped ? 'STOPPED' : 'UNKNOWN'
          let currentModel: MonitoredTerminal['currentModel'] = null
          let lastSnippet = ''
          let inspectionLatencyMs: number | null = null

          const inspectionContext = t.id === manager?.id ? managerContext : isReachable ? ctx : null
          if (inspectionContext) {
            try {
              const startedAt = performance.now()
              const buffer = await checkTerminal(inspectionContext, t.name)
              inspectionLatencyMs = Math.round(performance.now() - startedAt)
              health = detectTerminalHealth(buffer)
              currentModel = readTerminalModel(buffer, t.agentType)
              lastSnippet = extractRecentLines(buffer, 25)
            } catch (error) {
              // Keep the state inferred from the saved inventory.
              warnings.push(`Falha ao ler o terminal ${t.name}: ${errorMessage(error)}`)
            }
          }

          nextTerminals.push({
            id: t.id,
            name: t.name,
            workspaceId: ws.id,
            workspaceName: ws.name,
            floorName: canvas.name,
            managerTerminalId: manager?.id ?? null,
            agentType: t.agentType,
            isManager: t.isManager,
            canSwapAccount: Boolean(manager && isReachable && !t.isManager && t.agentType === 'antigravity_cli'),
            currentModel,
            accountId: liveAccount?.id ?? t.accountId,
            accountName: liveAccount?.name ?? liveAccountName ?? savedAccount?.name ?? 'Desconhecida',
            health,
            lastSnippet,
            lastCheckedAt: inspectionLatencyMs === null ? null : new Date().toISOString(),
            inspectionLatencyMs,
            isSwapping: this.swapLocks.has(t.id)
          })
        }
      }
    }

    this.pipePath = pipePath
    this.terminals = nextTerminals
    const uniqueWarnings = [...new Set(warnings)].slice(0, 5)
    this.terminalScanWarning = uniqueWarnings.length > 0 ? uniqueWarnings.join(' ') : null
    if (uniqueWarnings.length > 0) {
      logWarn('scheduler', 'Escaneamento de terminais concluído com avisos.', {
        onlyActiveWorkspace,
        pipeConnected: pipePath !== null,
        visibleWorkspaces: visibleWorkspaces.length,
        totalTerminals: nextTerminals.length,
        swappableTerminals: nextTerminals.filter((t) => t.canSwapAccount).length,
        warnings: uniqueWarnings
      })
    } else {
      logDebug('scheduler', 'Escaneamento de terminais concluído.', {
        onlyActiveWorkspace,
        pipeConnected: pipePath !== null,
        visibleWorkspaces: visibleWorkspaces.length,
        totalTerminals: nextTerminals.length,
        swappableTerminals: nextTerminals.filter((t) => t.canSwapAccount).length
      })
    }
    this.emit()
  }
  private async evaluateAutoFailover(): Promise<void> {
    if (!this.pipePath) return

    const accountMap = new Map(this.accounts.map((a) => [a.id.toLowerCase(), a]))

    for (const terminal of this.terminals) {
      if (!terminal.canSwapAccount || terminal.inspectionLatencyMs === null) continue
      if (this.swapLocks.has(terminal.id)) continue
      if (terminal.health === 'STOPPED') continue

      const currentAcc = terminal.accountId ? accountMap.get(terminal.accountId.toLowerCase()) : undefined

      const quotaCritical =
        currentAcc &&
        (currentAcc.state === 'COOLDOWN_5H' ||
          currentAcc.state === 'EXHAUSTED_WEEKLY' ||
          currentAcc.state === 'AUTH_ERROR' ||
          currentAcc.state === 'DRAINING')

      const terminalBlocked = terminal.health === 'RATE_LIMITED' || terminal.health === 'AUTH_ERROR'

      if (!quotaCritical && !terminalBlocked) continue
      // Wait for idle/blocked state before interrupting an active turn unless already rate-limited
      if (!terminalBlocked && terminal.health === 'ACTIVE') {
        logDebug('scheduler', 'Auto-failover adiado: terminal ativo com cota crítica.', {
          terminalId: terminal.id,
          terminalName: terminal.name,
          workspaceName: terminal.workspaceName,
          accountName: terminal.accountName,
          accountState: currentAcc?.state ?? null,
          terminalHealth: terminal.health
        })
        continue
      }

      logInfo('scheduler', 'Auto-failover disparado.', {
        terminalId: terminal.id,
        terminalName: terminal.name,
        workspaceName: terminal.workspaceName,
        accountName: terminal.accountName,
        accountState: currentAcc?.state ?? null,
        terminalHealth: terminal.health,
        quotaCritical: Boolean(quotaCritical),
        terminalBlocked
      })
      await this.swapTerminalToBest(terminal.id)
    }
  }

  private async evaluateAutoRebalance(): Promise<void> {
    if (!this.pipePath) return

    const accountMap = new Map(this.accounts.map((account) => [account.id.toLowerCase(), account]))
    const excludedSet = new Set(this.config.excludedAccountIds.map((id) => id.toLowerCase()))
    const reservedAccountId = this.config.maestroDedicatedAccountId ?? this.currentMaestroPresetAccountId
    if (this.config.excludeMaestroFromPool && reservedAccountId) {
      excludedSet.add(reservedAccountId.toLowerCase())
    }
    const excluded = Array.from(excludedSet)

    for (const terminal of this.terminals) {
      if (!terminal.canSwapAccount || terminal.health !== 'IDLE') continue
      if (this.swapLocks.has(terminal.id)) continue
      const current = terminal.accountId ? accountMap.get(terminal.accountId.toLowerCase()) : undefined
      if (!current || current.state !== 'READY') continue
      if (current.activeTerminalCount <= 1) continue

      const candidate = pickBestAccount(this.accounts, excluded, terminal.accountId, this.config.fallbackRoutingPolicy)
      if (!candidate) {
        logDebug('scheduler', 'Auto-rebalance ignorado: nenhuma conta candidata disponível.', {
          terminalName: terminal.name,
          currentAccount: current.name,
          currentActiveCount: current.activeTerminalCount
        })
        continue
      }
      if (candidate.activeTerminalCount >= current.activeTerminalCount) {
        logDebug('scheduler', 'Auto-rebalance ignorado: candidata não reduz carga.', {
          terminalName: terminal.name,
          currentAccount: current.name,
          currentActiveCount: current.activeTerminalCount,
          candidateAccount: candidate.name,
          candidateActiveCount: candidate.activeTerminalCount
        })
        continue
      }
      if (candidate.score < current.score + 15) {
        logDebug('scheduler', 'Auto-rebalance ignorado: ganho de score insuficiente.', {
          terminalName: terminal.name,
          currentAccount: current.name,
          currentScore: current.score,
          candidateAccount: candidate.name,
          candidateScore: candidate.score
        })
        continue
      }

      logInfo('scheduler', 'Auto-rebalance disparado.', {
        terminalId: terminal.id,
        terminalName: terminal.name,
        workspaceName: terminal.workspaceName,
        currentAccount: current.name,
        currentScore: current.score,
        currentActiveCount: current.activeTerminalCount,
        candidateAccount: candidate.name,
        candidateScore: candidate.score,
        candidateActiveCount: candidate.activeTerminalCount
      })
      await this.swapTerminalToBest(terminal.id)
    }
  }

  async swapTerminalToBest(terminalId: string, explicitAccountId?: string): Promise<{ ok: boolean; message: string }> {
    if (!this.pipePath) {
      logWarn('scheduler', 'Swap recusado: Maestri pipe não encontrado.', { terminalId, explicitAccountId })
      return { ok: false, message: 'Maestri pipe não encontrado.' }
    }

    const terminal = this.terminals.find((t) => t.id === terminalId)
    if (!terminal) {
      logWarn('scheduler', 'Swap recusado: terminal não encontrado.', { terminalId, explicitAccountId })
      return { ok: false, message: 'Terminal não encontrado.' }
    }

    if (!terminal.canSwapAccount) {
      logWarn('scheduler', 'Swap recusado: terminal não permite troca de conta.', {
        terminalId,
        terminalName: terminal.name,
        workspaceName: terminal.workspaceName,
        agentType: terminal.agentType,
        isManager: terminal.isManager
      })
      return { ok: false, message: 'A troca exige um agente Antigravity conectado ao Maestro.' }
    }

    if (this.swapLocks.has(terminalId)) {
      logDebug('scheduler', 'Swap ignorado: troca já em andamento.', {
        terminalId,
        terminalName: terminal.name
      })
      return { ok: false, message: 'Troca já está em andamento para este terminal.' }
    }

    const reservedAccountId = this.config.maestroDedicatedAccountId ?? this.currentMaestroPresetAccountId
    if (
      explicitAccountId &&
      reservedAccountId &&
      this.config.excludeMaestroFromPool &&
      explicitAccountId.toLowerCase() === reservedAccountId.toLowerCase()
    ) {
      // Defesa em profundidade: a blindagem do Maestro não é só de UI.
      const msg = `A conta "${explicitAccountId}" está blindada para o Maestro e não pode receber trocas manuais.`
      await this.pushEvent('warn', msg, {
        workspaceName: terminal.workspaceName,
        terminalName: terminal.name
      })
      return { ok: false, message: msg }
    }

    this.swapLocks.add(terminalId)
    this.terminals = this.terminals.map((t) => (t.id === terminalId ? { ...t, isSwapping: true } : t))
    this.emit()

    try {
      await this.refreshQuotasLive()

      const excludedSet = new Set(this.config.excludedAccountIds.map((id) => id.toLowerCase()))
      const reservedAccountId = this.config.maestroDedicatedAccountId ?? this.currentMaestroPresetAccountId
      if (this.config.excludeMaestroFromPool && reservedAccountId) {
        excludedSet.add(reservedAccountId.toLowerCase())
      }
      const effectiveExcluded = Array.from(excludedSet)

      const target = explicitAccountId
        ? (this.accounts.find((a) => a.id === explicitAccountId) ?? null)
        : pickBestAccount(this.accounts, effectiveExcluded, terminal.accountId, this.config.fallbackRoutingPolicy)

      if (!target) {
        logWarn('scheduler', 'Nenhuma conta saudável disponível para troca.', {
          terminalId,
          terminalName: terminal.name,
          workspaceName: terminal.workspaceName,
          fromAccount: terminal.accountName,
          explicitAccountId: explicitAccountId ?? null,
          routingPolicy: this.config.fallbackRoutingPolicy,
          excludedCount: effectiveExcluded.length,
          summary: summarizeAccountStates(this.accounts)
        })
        const msg = `Nenhuma conta saudável disponível para substituir "${terminal.accountName}".`
        await this.pushEvent('warn', msg, {
          workspaceName: terminal.workspaceName,
          terminalName: terminal.name
        })
        this.notify('Relay — Sem conta disponível', msg)
        return { ok: false, message: msg }
      }

      logInfo('scheduler', 'Executando troca de conta do terminal.', {
        terminalId,
        terminalName: terminal.name,
        workspaceName: terminal.workspaceName,
        fromAccount: terminal.accountName,
        toAccount: target.name,
        toAccountId: target.id,
        toAccountScore: target.score,
        explicit: Boolean(explicitAccountId),
        routingPolicy: this.config.fallbackRoutingPolicy
      })

      const startedAt = performance.now()
      const result = await executeTerminalFailover({
        pipePath: this.pipePath,
        terminal,
        targetAccount: target,
        sendHandoff: true
      })

      if (result.ok) {
        this.lastFailoverDurationMs = Math.round(performance.now() - startedAt)
        const msg = `Trocado "${terminal.name}" (${terminal.workspaceName}): ${result.fromAccount} → ${result.toAccount}${result.handoffSent ? ' (handoff enviado)' : ''}`
        await this.pushEvent('success', msg, {
          workspaceName: terminal.workspaceName,
          terminalName: terminal.name,
          fromAccount: result.fromAccount,
          toAccount: result.toAccount
        })
        this.notify('Relay — Conta trocada', msg)
        await this.pollTerminals(false)
        return { ok: true, message: msg }
      }

      const errMsg = `Falha ao trocar "${terminal.name}": ${result.error ?? 'erro desconhecido'}`
      await this.pushEvent('error', errMsg, {
        workspaceName: terminal.workspaceName,
        terminalName: terminal.name
      })
      return { ok: false, message: errMsg }
    } finally {
      this.swapLocks.delete(terminalId)
      this.terminals = this.terminals.map((t) => (t.id === terminalId ? { ...t, isSwapping: false } : t))
      this.emit()
    }
  }
}
