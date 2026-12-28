import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { expect, it, vi } from 'vitest'
import { CONTENT_SECURITY_POLICY, stripContentSecurityPolicyMeta } from '../src/shared/csp'
import type { RelayConfig } from '../src/shared/types'
import { config, snapshot } from './fixtures'

it('inicializa o Electron e conecta o preload aos comandos do processo principal', async () => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  const pollTerminals = vi.fn()
  const refreshCachedQuotas = vi.fn()
  const refreshQuotasLive = vi.fn().mockResolvedValue(undefined)
  const swapTerminalToBest = vi.fn()
  const updateConfig = vi.fn().mockResolvedValue({ ...config, openAtLogin: false })
  const setLoginItemSettings = vi.fn()
  const installUpdate = vi.fn()
  const checkForUpdates = vi.fn()
  const getSnapshot = vi.fn(() => snapshot())
  const logEvent = vi.fn()
  let webPreferences: Record<string, unknown> | null = null
  const win = {
    on: vi.fn(),
    loadFile: vi.fn(),
    loadURL: vi.fn(),
    webContents: { send: vi.fn() }
  }
  const tray = { setToolTip: vi.fn(), on: vi.fn(), setContextMenu: vi.fn() }

  vi.doMock('electron', () => ({
    app: {
      requestSingleInstanceLock: () => true,
      whenReady: () => Promise.resolve(),
      on: vi.fn(),
      isPackaged: true,
      setLoginItemSettings,
      getVersion: () => '0.1.0'
    },
    BrowserWindow: class {
      constructor(options: { webPreferences?: Record<string, unknown> }) {
        webPreferences = options.webPreferences ?? null
        return win
      }
    },
    Tray: class {
      constructor() {
        return tray
      }
    },
    Menu: { buildFromTemplate: vi.fn() },
    nativeImage: { createFromPath: () => ({ resize: vi.fn() }) },
    ipcMain: { handle: (channel: string, handler: (...args: unknown[]) => unknown) => handlers.set(channel, handler) },
    ipcRenderer: { invoke: (channel: string, ...args: unknown[]) => handlers.get(channel)!(undefined, ...args) },
    contextBridge: { exposeInMainWorld: vi.fn() }
  }))
  vi.doMock('../src/main/engine/scheduler', () => ({
    RelayScheduler: class {
      init = vi.fn()
      subscribe = vi.fn((listener) => listener(getSnapshot()))
      getSnapshot = getSnapshot
      pollTerminals = pollTerminals
      refreshCachedQuotas = refreshCachedQuotas
      refreshQuotasLive = refreshQuotasLive
      swapTerminalToBest = swapTerminalToBest
      updateConfig = updateConfig
      logEvent = logEvent
    }
  }))
  vi.doMock('../src/main/engine/autoUpdater', () => ({
    initAutoUpdater: vi.fn(),
    installUpdate,
    checkForUpdates
  }))
  vi.doMock('../src/main/maestri/workspaceReader', () => ({
    readAntigravityAccounts: async () => [{ id: 'a' }]
  }))
  vi.doMock('../src/main/quota/accountCollector', () => ({
    fetchAvailableAccountModels: async () => ({ ok: true, models: [{ id: 'm', label: 'Modelo' }] })
  }))

  await import('../src/main/index')
  const { relayApi } = await import('../src/preload')
  expect(win.webContents.send).toHaveBeenCalledWith('relay:snapshot', expect.objectContaining({ config }))
  expect(handlers.size).toBe(13)
  expect(await relayApi.getSnapshot()).toMatchObject({ config })
  await relayApi.refreshQuotas()
  expect(refreshQuotasLive).toHaveBeenCalledOnce()
  await relayApi.refreshTerminals()
  expect(pollTerminals).toHaveBeenNthCalledWith(2, false)
  await relayApi.swapTerminal('t', 'a')
  expect(swapTerminalToBest).toHaveBeenCalledWith('t', 'a')
  expect(await relayApi.getAccountModels('a')).toMatchObject({ ok: true, models: [{ id: 'm' }] })
  expect(await relayApi.getAccountModels('ausente')).toMatchObject({ ok: false })
  expect(await relayApi.updateConfig({ openAtLogin: false })).toMatchObject({ openAtLogin: false })
  await relayApi.installUpdate()
  expect(installUpdate).toHaveBeenCalledOnce()
  await relayApi.checkForUpdates()
  expect(checkForUpdates).toHaveBeenCalledOnce()
  expect(setLoginItemSettings).toHaveBeenLastCalledWith({ openAtLogin: false, args: ['--minimized'] })

  // webPreferences endurecidas
  expect(webPreferences).toMatchObject({
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    webSecurity: true
  })

  // Rejeições de IPC: id de terminal inválido
  expect(await relayApi.swapTerminal('   ')).toEqual({ ok: false, message: 'Identificador de terminal inválido.' })
  // Rejeições de IPC: id de conta explícito inválido nunca cai no auto-pick
  const callsBefore = swapTerminalToBest.mock.calls.length
  expect(await relayApi.swapTerminal('t', '   ')).toEqual({ ok: false, message: 'Identificador de conta inválido.' })
  expect(await relayApi.swapTerminal('t', 42 as unknown as string)).toEqual({
    ok: false,
    message: 'Identificador de conta inválido.'
  })
  expect(await relayApi.swapTerminal('t', {} as unknown as string)).toEqual({
    ok: false,
    message: 'Identificador de conta inválido.'
  })
  expect(swapTerminalToBest).toHaveBeenCalledTimes(callsBefore)

  // Rejeições de IPC: patch de configuração inválido é ignorado e registrado
  const updatedBefore = updateConfig.mock.calls.length
  const invalidPatch = { quotaTimeoutSeconds: 9999, autoFailover: 'sim' } as unknown as Partial<RelayConfig>
  expect(await relayApi.updateConfig(invalidPatch)).toMatchObject({ quotaTimeoutSeconds: config.quotaTimeoutSeconds })
  expect(updateConfig).toHaveBeenCalledTimes(updatedBefore)
  expect(logEvent).toHaveBeenCalledWith('warn', 'Pedido de configuração inválido foi ignorado.')
})

it('mantém CSP estrita no HTML de produção e a remove apenas no HTML servido em dev', () => {
  const html = fs.readFileSync(fileURLToPath(new URL('../src/renderer/index.html', import.meta.url)), 'utf8')
  expect(html).toContain('http-equiv="Content-Security-Policy"')
  expect(html).toContain(CONTENT_SECURITY_POLICY)
  expect(CONTENT_SECURITY_POLICY).toContain("script-src 'self'")
  expect(CONTENT_SECURITY_POLICY).not.toContain('unsafe-eval')
  expect(CONTENT_SECURITY_POLICY).not.toContain("script-src 'self' 'unsafe-inline'")

  const devHtml = stripContentSecurityPolicyMeta(html)
  expect(devHtml).not.toContain('Content-Security-Policy')
  expect(devHtml).toContain('<script type="module" src="/src/main.tsx"></script>')
})
