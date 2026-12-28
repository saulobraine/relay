import { resolve } from 'path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'
import { stripContentSecurityPolicyMeta } from './src/shared/csp'

/**
 * Em dev o renderer é servido pelo Vite dev server, que injeta um script inline
 * (preamble do react-refresh). O <meta> CSP estrito de index.html bloquearia esse
 * script e o app não montaria. Em produção (build/loadFile) o <meta> permanece intacto.
 */
const devCspPlugin = {
  name: 'relay-dev-csp',
  apply: 'serve' as const,
  transformIndexHtml: (html: string): string => stripContentSecurityPolicyMeta(html)
}

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()]
  },
  preload: {
    plugins: [externalizeDepsPlugin()]
  },
  renderer: {
    resolve: {
      alias: {
        '@renderer': resolve('src/renderer/src'),
        '@shared': resolve('src/shared')
      }
    },
    plugins: [react(), devCspPlugin]
  }
})
