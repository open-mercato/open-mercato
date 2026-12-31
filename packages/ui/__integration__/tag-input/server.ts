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
const SALES_I18N_DIR = path.join(REPO_ROOT, 'packages/core/src/modules/sales/i18n')

export type TagInputHarnessServer = {
  url: string
  close: () => Promise<void>
}

function loadDict(locale: string): Record<string, string> {
  const uiPath = path.join(I18N_DIR, `${locale}.json`)
  const salesPath = path.join(SALES_I18N_DIR, `${locale}.json`)
  const uiFull = fs.existsSync(uiPath) ? (JSON.parse(fs.readFileSync(uiPath, 'utf8')) as Record<string, string>) : {}
  const salesFull = fs.existsSync(salesPath) ? (JSON.parse(fs.readFileSync(salesPath, 'utf8')) as Record<string, string>) : {}
  return {
    ...Object.fromEntries(Object.entries(uiFull).filter(([key]) => key.startsWith('ui.tagInput.'))),
    ...Object.fromEntries(Object.entries(salesFull).filter(([key]) => key.startsWith('sales.quotes.send.cc'))),
  }
}

async function compileAppStyles(): Promise<string> {
  const rawGlobals = fs.readFileSync(GLOBALS_CSS_PATH, 'utf8')
  const preparedGlobals = rawGlobals
    .replace('@import "../../.mercato/generated/module-package-sources.css";', '')
    .replace('@import "tailwindcss";', '@import "tailwindcss" source(none);')
    .replace(/@source\s+"[^"]+";\s*/g, '')
    .replace(
      '@import "tw-animate-css";',
      [
        '@import "tw-animate-css";',
        `@source "${path.join(REPO_ROOT, 'packages/ui/src/**/*.{ts,tsx}')}";`,
        `@source "${path.join(HARNESS_DIR, '**/*.{ts,tsx}')}";`,
      ].join('\n'),
    )

  const result = await postcss([tailwindcss()]).process(preparedGlobals, {
    from: GLOBALS_CSS_PATH,
  })
  return result.css
}

export async function startTagInputHarnessServer(): Promise<TagInputHarnessServer> {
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
  if (!jsFile) {
    throw new Error('Missing bundled JS output for TagInput harness')
  }
  const script = jsFile.text.replace(/<\/script/gi, '<\\/script')

  const server = http.createServer((request, response) => {
    const requestUrl = new URL(request.url ?? '/', 'http://127.0.0.1')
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
    const mode = requestUrl.searchParams.get('mode') === 'quote-cc' ? 'quote-cc' : 'default'
    const initialCount = Number.parseInt(requestUrl.searchParams.get('initialCount') ?? '8', 10)
    const maxTags = Number.parseInt(requestUrl.searchParams.get('maxTags') ?? '10', 10)
    const config = {
      locale,
      mode,
      initialCount: Number.isFinite(initialCount) ? Math.max(0, initialCount) : 8,
      maxTags: Number.isFinite(maxTags) ? Math.max(1, maxTags) : 10,
      dict: loadDict(locale),
    }
    const configJson = JSON.stringify(config).replace(/</g, '\\u003c')
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    response.end(`<!doctype html>
<html lang="${locale}">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <link rel="stylesheet" href="/app.css" />
  </head>
  <body class="bg-background text-foreground p-page">
    <div id="app"></div>
    <script>window.__TAG_INPUT_HARNESS__ = ${configJson};</script>
    <script src="/harness.js"></script>
  </body>
</html>`)
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') {
    throw new Error('Failed to bind ephemeral port for TagInput harness')
  }

  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections?.()
        server.close((error) => (error ? reject(error) : resolve()))
      }),
  }
}
