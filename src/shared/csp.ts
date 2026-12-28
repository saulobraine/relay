/**
 * Política de segurança de conteúdo estrita usada em produção (renderer carregado via file://).
 * O CSP é declarado no <meta> de src/renderer/index.html; em desenvolvimento esse <meta> é
 * removido pelo plugin do Vite (ver electron.vite.config.ts) porque o @vitejs/plugin-react
 * injeta um script inline (preamble do react-refresh) que seria bloqueado por script-src 'self'.
 */
export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self' data:",
  "connect-src 'self' ws:",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'none'"
].join('; ')

const CSP_META_PATTERN = /<meta\s+http-equiv="Content-Security-Policy"[\s\S]*?\/>\s*/gi

/**
 * Remove o <meta http-equiv="Content-Security-Policy"> do HTML servido pelo Vite dev server.
 * Usado somente em `serve` (dev); o build de produção mantém a política estrita.
 */
export function stripContentSecurityPolicyMeta(html: string): string {
  return html.replace(CSP_META_PATTERN, '')
}
