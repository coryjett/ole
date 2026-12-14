import { resolve } from 'node:path'
import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

// Ole (#200): the built-in Google Calendar OAuth client, from the build's environment (scripts/ole-release.sh reads it
// from the login keychain); empty when unset, as in dev and CI builds. Main process only, never committed.
const oleGoogle = (name: string) => JSON.stringify((process.env[name] ?? '').trim())
// Ole: the PostHog project key and host for opt-in usage stats, the same way (ole-release.sh reads the key from the
// keychain). No key: the build has no stats and never offers them.
const olePosthogHost = JSON.stringify((process.env.OLE_POSTHOG_HOST ?? '').trim() || 'https://us.i.posthog.com')

export default defineConfig({
  main: {
    define: { __OLE_GOOGLE_CLIENT_ID__: oleGoogle('OLE_GOOGLE_CLIENT_ID'), __OLE_GOOGLE_CLIENT_SECRET__: oleGoogle('OLE_GOOGLE_CLIENT_SECRET'),
      __OLE_POSTHOG_KEY__: JSON.stringify((process.env.OLE_POSTHOG_KEY ?? '').trim()), __OLE_POSTHOG_HOST__: olePosthogHost },
    build: {
      // yauzl, yazl and zod are bundled in, so their licences go next to the bundle
      license: { fileName: 'LICENSES.txt' },
      externalizeDeps: { exclude: ['@yogurt/picker'] },
      rollupOptions: { input: { index: resolve('src/main/index.ts'), engine: resolve('src/engine/worker.ts'), voices: resolve('src/main/voices/worker.ts'), search: resolve('src/main/searchThread.ts') } },
    },
  },
  preload: {
    build: { rollupOptions: { input: { index: resolve('src/preload/index.ts') }, output: { format: 'cjs' } } },
  },
  renderer: {
    root: 'src/renderer',
    // minified: every window loads this bundle, about 23% smaller (Eric's audit: 5.2 MB → 4.0 MB)
    build: { minify: 'esbuild', license: { fileName: 'LICENSES.txt' }, rollupOptions: { input: resolve('src/renderer/index.html') } },
    plugins: [
      react(),
      tailwindcss(),
      {
        // Strict CSP for shipped builds; dev needs inline scripts for hot reload.
        name: 'yogurt-csp',
        apply: 'build',
        transformIndexHtml: (html: string) =>
          html.replace('<head>', `<head>\n    <meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; connect-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; media-src 'self' blob: yogurt-audio:" />`),
      },
    ],
  },
})
