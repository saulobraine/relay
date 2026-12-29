import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  flushLogger,
  getLogFilePath,
  logDebug,
  logError,
  logInfo,
  logWarn,
  sanitizeText,
  sanitizeValue,
  setLogDirResolver,
  truncateText
} from '../src/main/logger'

const FIVE_MB = 5 * 1024 * 1024

describe('logger persistente', () => {
  let dir: string

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(tmpdir(), 'relay-logger-test-'))
    setLogDirResolver(() => dir)
  })

  afterEach(async () => {
    await flushLogger()
    setLogDirResolver(null)
    vi.restoreAllMocks()
    await fs.rm(dir, { recursive: true, force: true })
  })

  it('grava linhas em relay.log com timestamp ISO, nível, escopo e contexto estruturado', async () => {
    logDebug('scopeA', 'mensagem debug', { step: 1 })
    logInfo('scopeB', 'mensagem info', { ok: true, count: 3 })
    logWarn('scopeC', 'mensagem warn', { reason: 'timeout' })
    logError('scopeD', 'mensagem error\nsegunda linha', { code: 'ETIMEDOUT' })
    await flushLogger()

    const logPath = getLogFilePath()
    expect(logPath).toBe(path.join(dir, 'relay.log'))

    const lines = (await fs.readFile(logPath!, 'utf8')).trim().split('\n')
    expect(lines).toHaveLength(4)

    expect(lines[0]).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z \[DEBUG\] \[scopeA\] mensagem debug \{"step":1\}$/
    )
    expect(lines[1]).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z \[INFO\] \[scopeB\] mensagem info \{"ok":true,"count":3\}$/
    )
    expect(lines[2]).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z \[WARN\] \[scopeC\] mensagem warn \{"reason":"timeout"\}$/
    )
    expect(lines[3]).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z \[ERROR\] \[scopeD\] mensagem error\\nsegunda linha \{"code":"ETIMEDOUT"\}$/
    )
  })

  it('sanitiza tokens, chaves, credenciais e cabeçalhos sensíveis em textos e objetos', async () => {
    const rawText = [
      'Authorization: Bearer abc.def.ghi',
      'token=ya29.a0AfH6SMBxSecretTokenValue',
      'jwt=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturePart123',
      'google=AIzaSyDummyKeyValue1234567890abcd',
      'openai=sk-proj1234567890abcdef1234',
      'github=ghp_1234567890abcdefghij123456',
      'JETSKI_OAUTH_TOKEN=super-secret-oauth',
      'https://example.com/auth?access_token=tok123&refresh_token=ref456&ok=1',
      'Cookie: session=cookie-secret-val; theme=dark',
      'Set-Cookie: sid=set-cookie-secret-val; HttpOnly',
      'refresh=1//0gAbCdEfGhIjKlMnOpQrStUvWxYz123456',
      'payload={"access_token":"json-secret-tok","other":"visible"}',
      'https://example.com/callback#access_token=frag-secret-tok&state=ok'
    ].join('\n')

    const cleaned = sanitizeText(rawText)
    expect(cleaned).not.toContain('abc.def.ghi')
    expect(cleaned).not.toContain('ya29.a0AfH6SMBxSecretTokenValue')
    expect(cleaned).not.toContain('eyJhbGciOiJIUzI1NiJ9')
    expect(cleaned).not.toContain('AIzaSyDummyKeyValue1234567890abcd')
    expect(cleaned).not.toContain('sk-proj1234567890abcdef1234')
    expect(cleaned).not.toContain('ghp_1234567890abcdefghij123456')
    expect(cleaned).not.toContain('super-secret-oauth')
    expect(cleaned).not.toContain('tok123')
    expect(cleaned).not.toContain('ref456')
    expect(cleaned).not.toContain('cookie-secret-val')
    expect(cleaned).not.toContain('set-cookie-secret-val')
    expect(cleaned).not.toContain('0gAbCdEfGhIjKlMnOpQrStUvWxYz123456')
    expect(cleaned).not.toContain('json-secret-tok')
    expect(cleaned).not.toContain('frag-secret-tok')
    expect(cleaned).toContain('Bearer [REDACTED]')
    expect(cleaned).toContain('[REDACTED_TOKEN]')
    expect(cleaned).toContain('[REDACTED_JWT]')
    expect(cleaned).toContain('[REDACTED_KEY]')
    expect(cleaned).toContain('JETSKI_OAUTH_TOKEN=[REDACTED]')
    expect(cleaned).toContain('access_token=[REDACTED]&refresh_token=[REDACTED]&ok=1')
    expect(cleaned).toContain('Cookie: [REDACTED]')
    expect(cleaned).toContain('Set-Cookie: [REDACTED]')
    expect(cleaned).toContain('refresh=[REDACTED_REFRESH_TOKEN]')
    expect(cleaned).toContain('{"access_token":"[REDACTED]","other":"visible"}')
    expect(cleaned).toContain('#access_token=[REDACTED]&state=ok')

    const err = Object.assign(new Error('Falha com Bearer secret999'), {
      code: 'EFAIL',
      stderr: 'GEMINI_API_KEY=my-gemini-secret'
    })
    const circular: Record<string, unknown> = { label: 'node' }
    circular['self'] = circular

    logError('auth', 'erro de coleta', {
      accessToken: 'raw-access-token',
      apiKey: 'raw-api-key',
      authorization: 'Bearer header-secret',
      password: 'raw-password',
      clientSecret: 'raw-client-secret',
      nested: { cookie: 'sid=xyz', visible: 'ok' },
      nullSecret: null,
      circular,
      error: err
    })
    await flushLogger()

    const content = await fs.readFile(path.join(dir, 'relay.log'), 'utf8')
    expect(content).not.toContain('raw-access-token')
    expect(content).not.toContain('raw-api-key')
    expect(content).not.toContain('header-secret')
    expect(content).not.toContain('raw-password')
    expect(content).not.toContain('raw-client-secret')
    expect(content).not.toContain('sid=xyz')
    expect(content).not.toContain('secret999')
    expect(content).not.toContain('my-gemini-secret')
    expect(content).toContain('"accessToken":"[REDACTED]"')
    expect(content).toContain('"nullSecret":null')
    expect(content).toContain('"visible":"ok"')
    expect(content).toContain('"[Circular]"')
    expect(content).toContain('"code":"EFAIL"')
  })

  it('trunca textos longos e limita profundidade em objetos aninhados', () => {
    expect(truncateText('abcdef', 4)).toBe('abcd...[truncated 2 chars]')
    expect(truncateText('abcd', 4)).toBe('abcd')

    const deep = { a: { b: { c: { d: { e: { f: { g: 'fundo' } } } } } } }
    expect(sanitizeValue(deep)).toEqual({
      a: { b: { c: { d: { e: { f: '[MaxDepth]' } } } } }
    })
  })

  it('rotaciona relay.log para relay.log.1 ao atingir ou ultrapassar 5 MB', async () => {
    const logPath = path.join(dir, 'relay.log')
    const backupPath = path.join(dir, 'relay.log.1')

    // Backup anterior deve ser substituído pela nova rotação
    await fs.writeFile(backupPath, 'backup-antigo', 'utf8')
    await fs.writeFile(logPath, Buffer.alloc(FIVE_MB, 'A'))

    logInfo('rotation', 'primeira linha pós-rotação')
    await flushLogger()

    const backupStat = await fs.stat(backupPath)
    expect(backupStat.size).toBe(FIVE_MB)

    const currentContent = await fs.readFile(logPath, 'utf8')
    expect(currentContent).toContain('[INFO] [rotation] primeira linha pós-rotação')
    expect(currentContent.length).toBeLessThan(1024)
  })

  it('não rotaciona relay.log quando está abaixo de 5 MB', async () => {
    const logPath = path.join(dir, 'relay.log')
    const backupPath = path.join(dir, 'relay.log.1')

    await fs.writeFile(logPath, 'linha-existente\n', 'utf8')
    logInfo('rotation', 'linha-nova')
    await flushLogger()

    await expect(fs.stat(backupPath)).rejects.toThrow()
    const current = await fs.readFile(logPath, 'utf8')
    expect(current).toContain('linha-existente')
    expect(current).toContain('linha-nova')
  })

  it('opera em modo best-effort sem lançar erro quando a escrita ou resolver falham', async () => {
    setLogDirResolver(null)
    expect(getLogFilePath()).toBeNull()
    expect(() => logInfo('noop', 'sem resolver')).not.toThrow()
    await expect(flushLogger()).resolves.toBeUndefined()

    setLogDirResolver(() => {
      throw new Error('app indisponível')
    })
    expect(getLogFilePath()).toBeNull()
    expect(() => logWarn('boom', 'resolver falhou')).not.toThrow()
    await expect(flushLogger()).resolves.toBeUndefined()

    setLogDirResolver(() => dir)
    vi.spyOn(fs, 'appendFile').mockRejectedValueOnce(new Error('EACCES: permission denied'))
    expect(() => logError('fs', 'falha de escrita')).not.toThrow()
    await expect(flushLogger()).resolves.toBeUndefined()

    // Fila continua funcional após falha transitória
    logInfo('fs', 'recuperado')
    await flushLogger()
    const content = await fs.readFile(path.join(dir, 'relay.log'), 'utf8')
    expect(content).toContain('[INFO] [fs] recuperado')
  })
})
