import type { AccountModelResult, RelayConfig, RelaySnapshot, SwapResult } from './types'

export interface RelayApi {
  getSnapshot: () => Promise<RelaySnapshot>
  refreshQuotas: () => Promise<void>
  refreshTerminals: () => Promise<void>
  clearLogs: () => Promise<void>
  getAccountModels: (accountId: string) => Promise<AccountModelResult>
  swapTerminal: (terminalId: string, explicitAccountId?: string) => Promise<SwapResult>
  updateConfig: (patch: Partial<RelayConfig>) => Promise<RelayConfig>
  onSnapshot: (callback: (snapshot: RelaySnapshot) => void) => () => void
  windowMinimize: () => Promise<void>
  windowToggleMaximize: () => Promise<boolean>
  windowClose: () => Promise<void>
  windowIsMaximized: () => Promise<boolean>
  installUpdate: () => Promise<void>
  checkForUpdates: () => Promise<void>
  onWindowMaximized: (callback: (maximized: boolean) => void) => () => void
}
