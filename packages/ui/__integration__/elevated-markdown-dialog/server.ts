import * as fs from 'node:fs'
import * as http from 'node:http'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import esbuild from 'esbuild'
import postcss from 'postcss'
import tailwindcss from '@tailwindcss/postcss'

const HARNESS_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HARNESS_DIR, '../../../..')
const ENTRY_FILE = path.join(HARNESS_DIR, 'harness.tsx')
const GLOBALS_CSS_PATH = path.join(REPO_ROOT, 'apps/mercato/src/app/globals.css')
const I18N_DIR = path.join(REPO_ROOT, 'apps/mercato/src/i18n')

export type ElevatedMarkdownServer = {
  url: string
  close: () => Promise<void>
}

function loadMarkdownDict(locale: string): Record<string, string> {
  const filePath = path.join(I18N_DIR, `${locale}.json`)
  if (!fs.existsSync(filePath)) return {}
  const full = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, string>
  return Object.fromEntries(
    Object.entries(full).filter(([key]) => key.startsWith('ui.forms.markdown.') || key.startsWith('ui.dialog.')),
  )
}

async function compileAppStyles(): Promise<string> {
  const rawGlobals = fs.readFileSync(GLOBALS_CSS_PATH, 'utf8')
  const preparedGlobals = rawGlobals
    .replace('@import "../../.mercato/generated/module-package-sources.css";', '')
    .replace('@import "tailwindcss";', '@import "tailwindcss" source(none);')
    .replace(
      /@source\s+"[^"]+";\s*/g,
      '',
    )
    .replace(
      '@import "tw-animate-css";',
      [
        '@import "tw-animate-css";',
        `@source "${path.join(REPO_ROOT, 'packages/ui/src/**/*.{ts,tsx}')}";`,
        `@source "${path.join(HARNESS_DIR, '**/*.{ts,tsx}')}";`,
      ].join('\n'),
    )

  const result = await postcss([tailwindcss()]).process(preparedGlobals, {
    from: path.join(REPO_ROOT, 'apps/mercato/src/app/globals.css'),
  })
  return result.css
}

export async function startElevatedMarkdownServer(): Promise<ElevatedMarkdownServer> {
  const [bundle, appCss] = await Promise.all([
    esbuild.build({
      entryPoints: [ENTRY_FILE],
      alias: {
        '@open-mercato/shared': path.join(REPO_ROOT, 'packages/shared/src'),
      },
      bundle: true,
      write: false,
      outdir: path.join(HARNESS_DIR, '.virtual-out'),
      platform: 'browser',
      format: 'iife',
      jsx: 'automatic',
      target: 'es2020',
      define: {
        'process.env.NODE_ENV': '"production"',
        'process.env': '{}',
      },
      logLevel: 'silent',
    }),
    compileAppStyles(),
  ])

  const jsFile = bundle.outputFiles.find((file) => file.path.endsWith('.js'))
  const vendorCssFile = bundle.outputFiles.find((file) => file.path.endsWith('.css'))
  if (!jsFile) {
    throw new Error('Missing bundled JS output for elevated Markdown dialog harness')
  }
  const script = jsFile.text.replace(/<\/script/gi, '<\\/script')
  const vendorCss = vendorCssFile?.text ?? ''

  const server = http.createServer((request, response) => {
    const requestUrl = new URL(request.url ?? '/', 'http://127.0.0.1')
    if (requestUrl.pathname === '/vendor.css') {
      response.writeHead(200, { 'content-type': 'text/css; charset=utf-8' })
      response.end(vendorCss)
      return
    }
    if (requestUrl.pathname === '/app.css') {
      response.writeHead(200, { 'content-type': 'text/css; charset=utf-8' })
      response.end(appCss)
      return
    }
    if (requestUrl.pathname === '/harness.js') {
      response.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' })
      response.end(script)
      return
    }

    const locale = requestUrl.searchParams.get('locale') === 'pl' ? 'pl' : 'en'
    const configJson = JSON.stringify({ locale, dict: loadMarkdownDict(locale) }).replace(/</g, '\\u003c')
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    response.end(`<!doctype html>
<html lang="${locale}">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <link rel="stylesheet" href="/vendor.css" />
    <link rel="stylesheet" href="/app.css" />
  </head>
  <body>
    <div id="app"></div>
    <script>window.__ELEVATED_MD_HARNESS__ = ${configJson};</script>
    <script src="/harness.js"></script>
  </body>
</html>`)
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') {
    throw new Error('Failed to bind ephemeral port for elevated Markdown dialog harness')
  }

  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => {
      server.closeAllConnections?.()
      server.close((error) => (error ? reject(error) : resolve()))
    }),
  }
}
