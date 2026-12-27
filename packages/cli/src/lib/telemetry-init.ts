import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

/**
 * `mercato telemetry init` — wire `@open-mercato/telemetry` into an app that was
 * scaffolded before telemetry existed. Deterministic, idempotent, and safe to
 * re-run: each step detects whether it is already applied and skips.
 *
 * The web-tier wiring lives in app-owned source files (a dependency bump cannot
 * touch them), so this patches them in place using the same idioms the rest of
 * the CLI uses: JSON edits, detect-before-append for `.env`, a ts-morph edit for
 * `next.config.ts`, and anchored insertion for `instrumentation.ts`, the API
 * dispatcher, `src/modules.ts`, and the backoffice layout. When a file's shape is
 * not recognized (a customized dispatcher, an unusual next.config, a rewritten
 * layout), the step degrades to printing the exact snippet and flags it as a
 * manual step rather than editing code it does not understand.
 *
 * "Already wired" is decided per capability, not per file: an app initialized
 * before browser RUM shipped has the core telemetry block and none of the RUM
 * wiring, and re-running the command is how it adopts the difference.
 *
 * Worker/scheduler telemetry is not handled here — it ships transitively via
 * `@open-mercato/cli`'s telemetry dependency once the app updates its packages.
 */

const BULLMQ_OTEL_VERSION = '^2.0.1'

type StepStatus = 'created' | 'patched' | 'skipped' | 'manual'

type StepResult = {
  file: string
  status: StepStatus
  detail: string
  /** Snippet to show when the step needs manual work. */
  manualSnippet?: string
}

type TelemetryInitOptions = {
  dryRun: boolean
}

const ENV_CORE_BLOCK = `
# --- Telemetry & Observability (vendor-neutral OTLP: traces, logs, metrics, errors) ---
# Off by default: leave TELEMETRY_BACKEND unset (or =noop) for a hard no-op
# (the OpenTelemetry SDK is never loaded). Set to 'console' for local span/metric
# output, or an OTLP backend to export: 'signoz' | 'newrelic' | 'otlp' (generic).
# All three OTLP names use the same exporter — they differ only by the endpoint +
# headers below. Any OTLP backend is a one-line swap; no code change.
# TELEMETRY_BACKEND=otlp
# Logs use the shared logger facade and its OM_LOG_LEVEL / OM_LOG_PRETTY /
# OM_LOG_DESTINATION controls. Telemetry adds remote export; it does not create
# a second local output path.
# TELEMETRY_SAMPLING_RATIO=1.0        # 0.0–1.0 (default 1.0 dev / 0.1 prod)
# TELEMETRY_TRUST_INBOUND_TRACE=false # default false: root-per-request (ignore an
#                                     # inbound traceparent from a proxy/LB). Set true
#                                     # only behind a trusted upstream whose trace continues.
#                                     # This also enables richer bullmq-otel spans;
#                                     # otherwise async queues use metadata._trace.
#
# OTLP endpoint + auth — pick ONE vendor (use your region's host):
#   SigNoz Cloud:
# OTEL_EXPORTER_OTLP_ENDPOINT=https://ingest.<region>.signoz.cloud:443
# OTEL_EXPORTER_OTLP_HEADERS=signoz-ingestion-key=<your-ingestion-key>
#   New Relic (OTLP-native; EU host shown, US is https://otlp.nr-data.net):
# OTEL_EXPORTER_OTLP_ENDPOINT=https://otlp.eu01.nr-data.net
# OTEL_EXPORTER_OTLP_HEADERS=api-key=<your-ingest-license-key>
#
# Resource identity: keep one stable service name across environments and
# separate envs via the deployment.environment resource attribute.
# OTEL_SERVICE_NAME=open-mercato
# OTEL_RESOURCE_ATTRIBUTES=deployment.environment=local
`

/**
 * Appended on its own when an app already carries the core block — an app
 * initialized before browser RUM shipped must be able to adopt it by re-running
 * the command.
 */
const ENV_BROWSER_BLOCK = `
# --- Browser RUM (client-side telemetry) ---
# Document-load and fetch spans exported from the backoffice through a
# same-origin proxy (/api/telemetry/browser-traces) that adds the collector
# credential server-side. Off by default; requires an active
# TELEMETRY_BACKEND + OTLP endpoint above.
# Read at request time (not NEXT_PUBLIC_*), so toggling needs no rebuild.
# Browser spans join their server spans only when TELEMETRY_TRUST_INBOUND_TRACE=true
# above; without it RUM still works, but each page yields two separate traces.
# Ingest budget: each open tab exports at most 20 batches/min (a 3s batch delay),
# and the proxy allows 400/min per authenticated user — roughly 20 concurrent tabs.
# Over that, batches are dropped with 204 rather than a retryable status, so the
# only symptom is missing spans for that one user, never a client retry storm.
# TELEMETRY_BROWSER_ENABLED=false
# TELEMETRY_BROWSER_SAMPLING_RATIO=1.0  # 0.0-1.0 (default 1.0)
# TELEMETRY_BROWSER_SERVICE_NAME=       # default: <OTEL_SERVICE_NAME>-browser
`

const ENV_BLOCK = `${ENV_CORE_BLOCK}${ENV_BROWSER_BLOCK}`

const INSTRUMENTATION_TS = `import { isTelemetryBackendEnabled } from '@open-mercato/shared/lib/telemetry/runtime'

export async function register(): Promise<void> {
  // Initialize telemetry (no-op unless TELEMETRY_BACKEND is set). OTEL's NodeSDK
  // is Node-only and incompatible with the edge runtime, so the telemetry
  // bootstrap — which can pull in the SDK — is imported only on the Node.js
  // runtime. The helper owns init + graceful degrade + shutdown flush; a
  // deliberate configuration failure bubbles here so the host exits loudly.
  if (
    process.env.NEXT_RUNTIME === 'nodejs'
    && isTelemetryBackendEnabled()
  ) {
    const { registerTelemetryForNextjs } = await import('@open-mercato/telemetry/nextjs')
    try {
      await registerTelemetryForNextjs()
    } catch (err) {
      const nodeProcess = process
      nodeProcess.stderr.write(\`\${err instanceof Error ? err.message : String(err)}\\n\`)
      nodeProcess.exit(1)
    }
  }
}
`

const MULTILINE_TELEMETRY_GUARD = `  if (
    process.env.NEXT_RUNTIME === 'nodejs'
    && isTelemetryBackendEnabled()
  ) {`
const INLINE_TELEMETRY_GUARD = `  if (process.env.NEXT_RUNTIME === 'nodejs' && isTelemetryBackendEnabled()) {`
const LEGACY_NODE_TELEMETRY_GUARD = `  if (process.env.NEXT_RUNTIME === 'nodejs') {`
const TELEMETRY_DYNAMIC_IMPORT = `    const { registerTelemetryForNextjs } = await import('@open-mercato/telemetry/nextjs')`
const BARE_TELEMETRY_REGISTRATION = `    await registerTelemetryForNextjs()`
const GUARDED_TELEMETRY_REGISTRATION = `    try {
      await registerTelemetryForNextjs()
    } catch (err) {
      const nodeProcess = process
      nodeProcess.stderr.write(\`\${err instanceof Error ? err.message : String(err)}\\n\`)
      nodeProcess.exit(1)
    }`

const DISPATCHER_SNIPPET = `  // add near the other imports:
  import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'

  // in the dispatcher's success path, just before returning the response:
  getTelemetryRuntime()?.recordHttpDuration(method, match.route.path, finalResponse.status, startedAt)

  // in the dispatcher's catch (error) block, before re-throwing:
  getTelemetryRuntime()?.reportError(error, {
    attributes: { 'http.request.method': method, 'http.route': match.route.path, 'http.response.status_code': 500 },
  })
  getTelemetryRuntime()?.recordHttpDuration(method, match.route.path, 500, startedAt)`

function parseArgs(args: string[]): TelemetryInitOptions {
  return {
    dryRun: args.includes('--dry-run') || args.includes('-n'),
  }
}

/** Read the version an app already pins its `@open-mercato/*` deps to (lockstep). */
function resolveOpenMercatoVersion(pkg: Record<string, unknown>): string {
  for (const field of ['dependencies', 'devDependencies'] as const) {
    const deps = pkg[field]
    if (deps && typeof deps === 'object') {
      for (const [name, version] of Object.entries(deps as Record<string, string>)) {
        if (name.startsWith('@open-mercato/') && typeof version === 'string') return version
      }
    }
  }
  return '*'
}

function patchPackageJson(appDir: string, options: TelemetryInitOptions): StepResult {
  const file = 'package.json'
  const path = join(appDir, file)
  const raw = readFileSync(path, 'utf8')
  const pkg = JSON.parse(raw) as {
    dependencies?: Record<string, string>
    optionalDependencies?: Record<string, string>
  }
  const version = resolveOpenMercatoVersion(pkg)
  const hasTelemetry = Boolean(pkg.dependencies?.['@open-mercato/telemetry'])
  const hasBullmqOtel = Boolean(pkg.optionalDependencies?.['bullmq-otel'])
  if (hasTelemetry && hasBullmqOtel) {
    return { file, status: 'skipped', detail: '@open-mercato/telemetry already installed' }
  }

  const deps = { ...(pkg.dependencies ?? {}) }
  if (!hasTelemetry) deps['@open-mercato/telemetry'] = version
  const optDeps = { ...(pkg.optionalDependencies ?? {}) }
  if (!hasBullmqOtel) optDeps['bullmq-otel'] = BULLMQ_OTEL_VERSION

  const next = {
    ...pkg,
    dependencies: sortRecord(deps),
    optionalDependencies: sortRecord(optDeps),
  }
  if (!options.dryRun) writeFileSync(path, `${JSON.stringify(next, null, 2)}\n`)
  return {
    file,
    status: 'patched',
    detail: `+@open-mercato/telemetry@${version}${hasBullmqOtel ? '' : ` +bullmq-otel@${BULLMQ_OTEL_VERSION} (optional)`} — run \`yarn install\``,
  }
}

function sortRecord(record: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(record).sort(([a], [b]) => a.localeCompare(b)))
}

function patchEnvFile(appDir: string, relativePath: string, options: TelemetryInitOptions): StepResult | null {
  const path = join(appDir, relativePath)
  if (!existsSync(path)) return null
  const content = readFileSync(path, 'utf8')
  // Checked key by key, not block by block: an app initialized before browser RUM
  // shipped has the core keys and none of the browser ones, and re-running the
  // command is how it adopts them.
  const hasCore = content.includes('TELEMETRY_BACKEND')
  const hasBrowser = content.includes('TELEMETRY_BROWSER_ENABLED')
  if (hasCore && hasBrowser) {
    return { file: relativePath, status: 'skipped', detail: 'TELEMETRY_* block already present' }
  }
  const next = `${content.replace(/\s*$/, '')}\n${hasCore ? ENV_BROWSER_BLOCK : ENV_BLOCK}`
  if (!options.dryRun) writeFileSync(path, next)
  return {
    file: relativePath,
    status: 'patched',
    detail: hasCore
      ? 'appended the missing TELEMETRY_BROWSER_* block'
      : 'appended commented TELEMETRY_* / OTEL_* block',
  }
}

const MODULES_SNIPPET = `  // in the enabledModules array:
  { id: 'telemetry', from: '@open-mercato/telemetry' },`

/**
 * Register the `telemetry` module, which owns the same-origin OTLP proxy the
 * browser exporter posts to. Without it `TELEMETRY_BROWSER_ENABLED` produces a
 * client that exports into a 404.
 */
function patchModules(appDir: string, options: TelemetryInitOptions): StepResult {
  const file = 'src/modules.ts'
  const path = join(appDir, file)
  const content = readFileSync(path, 'utf8')
  if (/id:\s*'telemetry'/.test(content)) {
    return { file, status: 'skipped', detail: 'telemetry module already enabled' }
  }
  const anchor = content.match(/export\s+const\s+enabledModules[^=]*=\s*\[/)
  if (!anchor || anchor.index === undefined) {
    return {
      file,
      status: 'manual',
      detail: 'enabledModules array not found — add the entry by hand',
      manualSnippet: MODULES_SNIPPET,
    }
  }
  const insertAt = anchor.index + anchor[0].length
  const block =
    `\n  // Same-origin OTLP proxy for browser RUM spans; inert unless` +
    `\n  // TELEMETRY_BROWSER_ENABLED is set alongside an active telemetry backend.` +
    `\n  { id: 'telemetry', from: '@open-mercato/telemetry' },`
  if (!options.dryRun) writeFileSync(path, content.slice(0, insertAt) + block + content.slice(insertAt))
  return { file, status: 'patched', detail: "enabled the 'telemetry' module (browser-traces proxy route)" }
}

const LAYOUT_FILE = 'src/app/(backend)/backend/layout.tsx'

const LAYOUT_SNIPPET = `  // add near the other imports:
  import { BrowserTelemetry } from '@open-mercato/telemetry/browser'
  import { resolveBrowserTelemetryConfig } from '@open-mercato/telemetry/browser/server'

  // in the component body, before the returned JSX:
  // pass the request's Cookie header when the layout already reads cookies
  // (only consulted by the integration-test opt-in; production is env-only):
  const browserTelemetryConfig = resolveBrowserTelemetryConfig({ cookieHeader: cookieStore.toString() })

  // as the last child of <AppShell>:
  <BrowserTelemetry config={browserTelemetryConfig} />`

/**
 * The config resolver takes the request's `Cookie` header so an integration spec can opt one page
 * into browser RUM; production resolution is env-only and never reads it. A scaffolded layout
 * already awaits `cookies()`, so reuse that binding — but an app that removed it must still get a
 * layout that compiles, hence the argument-free fallback. Both forms behave identically outside an
 * `OM_TEST_MODE` environment.
 */
function resolveArgument(layout: string): string {
  const binding = layout.match(/const\s+(\w+)\s*=\s*await\s+cookies\(\)/)
  return binding ? `{ cookieHeader: ${binding[1]}.toString() }` : ''
}

/**
 * Render the client bootstrap in the backoffice shell. The config is resolved
 * per request (the layout is `force-dynamic`), so RUM toggles per environment
 * without a rebuild.
 *
 * A backoffice layout is the file apps customize most, so this only edits one
 * that still matches the scaffold shape; anything else gets the snippet.
 */
function patchBackendLayout(appDir: string, options: TelemetryInitOptions): StepResult {
  const path = join(appDir, LAYOUT_FILE)
  if (!existsSync(path)) {
    return { file: LAYOUT_FILE, status: 'manual', detail: 'backend layout not found', manualSnippet: LAYOUT_SNIPPET }
  }
  const content = readFileSync(path, 'utf8')
  if (content.includes('<BrowserTelemetry')) {
    return { file: LAYOUT_FILE, status: 'skipped', detail: 'BrowserTelemetry already rendered' }
  }
  const closingShell = content.lastIndexOf('</AppShell>')
  const returnMatch = content.match(/^([ \t]*)return \(\s*$/m)
  const lastImport = [...content.matchAll(/^import[^\n]*$/gm)].at(-1)
  if (closingShell === -1 || !returnMatch || returnMatch.index === undefined || !lastImport) {
    return {
      file: LAYOUT_FILE,
      status: 'manual',
      detail: 'layout shape not recognized — apply the snippet by hand',
      manualSnippet: LAYOUT_SNIPPET,
    }
  }

  // Edit back to front so each earlier anchor's offset stays valid.
  const shellIndent = content.slice(0, closingShell).match(/\n([ \t]*)$/)?.[1] ?? '        '
  let next =
    content.slice(0, closingShell) +
    `<BrowserTelemetry config={browserTelemetryConfig} />\n${shellIndent}` +
    content.slice(closingShell)

  const returnIndent = returnMatch[1]
  next =
    next.slice(0, returnMatch.index) +
    `${returnIndent}// Resolved per request (this layout is force-dynamic), so browser RUM can be\n` +
    `${returnIndent}// toggled per environment without a rebuild. Null keeps the SDK chunk from\n` +
    `${returnIndent}// ever being requested.\n` +
    `${returnIndent}const browserTelemetryConfig = resolveBrowserTelemetryConfig(${resolveArgument(content)})\n\n` +
    next.slice(returnMatch.index)

  const importInsertAt = (lastImport.index ?? 0) + lastImport[0].length
  next =
    next.slice(0, importInsertAt) +
    `\nimport { BrowserTelemetry } from '@open-mercato/telemetry/browser'` +
    `\nimport { resolveBrowserTelemetryConfig } from '@open-mercato/telemetry/browser/server'` +
    next.slice(importInsertAt)

  if (!options.dryRun) writeFileSync(path, next)
  return { file: LAYOUT_FILE, status: 'patched', detail: 'rendered <BrowserTelemetry /> in the backoffice shell' }
}

function patchInstrumentation(appDir: string, options: TelemetryInitOptions): StepResult {
  const file = 'src/instrumentation.ts'
  const path = join(appDir, file)
  if (!existsSync(path)) {
    if (!options.dryRun) {
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, INSTRUMENTATION_TS)
    }
    return { file, status: 'created', detail: 'Node-runtime-guarded registerTelemetryForNextjs() bootstrap' }
  }
  const content = readFileSync(path, 'utf8')
  if (content.includes('registerTelemetryForNextjs')) {
    const guardedBootstraps = [MULTILINE_TELEMETRY_GUARD, INLINE_TELEMETRY_GUARD]
    const safeBootstrap = guardedBootstraps
      .map((guard) => `${guard}\n${TELEMETRY_DYNAMIC_IMPORT}\n${GUARDED_TELEMETRY_REGISTRATION}`)
      .find((bootstrap) => content.includes(bootstrap))
    if (safeBootstrap) {
      return { file, status: 'skipped', detail: 'telemetry already wired' }
    }
    const guardedLegacyBootstrap = guardedBootstraps
      .map((guard) => `${guard}\n${TELEMETRY_DYNAMIC_IMPORT}\n${BARE_TELEMETRY_REGISTRATION}`)
      .find((bootstrap) => content.includes(bootstrap))
    if (guardedLegacyBootstrap) {
      const migrated = content.replace(
        guardedLegacyBootstrap,
        guardedLegacyBootstrap.replace(BARE_TELEMETRY_REGISTRATION, GUARDED_TELEMETRY_REGISTRATION),
      )
      if (!options.dryRun) writeFileSync(path, migrated)
      return { file, status: 'patched', detail: 'wrapped OTLP dependency failures with host termination' }
    }
    const nodeOnlyLegacyBootstrap = `${LEGACY_NODE_TELEMETRY_GUARD}\n${TELEMETRY_DYNAMIC_IMPORT}\n${BARE_TELEMETRY_REGISTRATION}`
    if (content.includes(nodeOnlyLegacyBootstrap)) {
      const guardedBootstrap = nodeOnlyLegacyBootstrap
        .replace(LEGACY_NODE_TELEMETRY_GUARD, INLINE_TELEMETRY_GUARD)
        .replace(BARE_TELEMETRY_REGISTRATION, GUARDED_TELEMETRY_REGISTRATION)
      const importLine = `import { isTelemetryBackendEnabled } from '@open-mercato/shared/lib/telemetry/runtime'\n`
      const withBootstrap = content.replace(nodeOnlyLegacyBootstrap, guardedBootstrap)
      const migrated = withBootstrap.includes(importLine) ? withBootstrap : importLine + withBootstrap
      if (!options.dryRun) writeFileSync(path, migrated)
      return {
        file,
        status: 'patched',
        detail: 'added the explicit backend guard and wrapped OTLP dependency failures with host termination',
      }
    }
    return {
      file,
      status: 'manual',
      detail: 'existing telemetry bootstrap needs the canonical Node guard and fail-closed host wrapper',
      manualSnippet: INSTRUMENTATION_TS,
    }
  }
  const anchor = content.match(/export\s+async\s+function\s+register\s*\([^)]*\)\s*:\s*Promise<void>\s*\{/)
  if (!anchor || anchor.index === undefined) {
    return {
      file,
      status: 'manual',
      detail: 'register() not found — add the telemetry bootstrap manually',
      manualSnippet: INSTRUMENTATION_TS,
    }
  }
  const insertAt = anchor.index + anchor[0].length
  const block =
    `\n  // Initialize telemetry (no-op unless TELEMETRY_BACKEND is set); Node-only.` +
    `\n  if (process.env.NEXT_RUNTIME === 'nodejs' && isTelemetryBackendEnabled()) {` +
    `\n    const { registerTelemetryForNextjs } = await import('@open-mercato/telemetry/nextjs')` +
    `\n    try {` +
    `\n      await registerTelemetryForNextjs()` +
    `\n    } catch (err) {` +
    `\n      const nodeProcess = process` +
    `\n      nodeProcess.stderr.write(\`\${err instanceof Error ? err.message : String(err)}\\n\`)` +
    `\n      nodeProcess.exit(1)` +
    `\n    }` +
    `\n  }`
  const importLine = `import { isTelemetryBackendEnabled } from '@open-mercato/shared/lib/telemetry/runtime'\n`
  const withImport = content.includes('isTelemetryBackendEnabled')
    ? content
    : importLine + content
  const shiftedInsertAt = insertAt + (withImport.length - content.length)
  const next = withImport.slice(0, shiftedInsertAt) + block + withImport.slice(shiftedInsertAt)
  if (!options.dryRun) writeFileSync(path, next)
  return { file, status: 'patched', detail: 'inserted registerTelemetryForNextjs() into register()' }
}

async function patchNextConfig(appDir: string, options: TelemetryInitOptions): Promise<StepResult> {
  const file = 'next.config.ts'
  const path = join(appDir, file)
  if (!existsSync(path)) {
    return { file, status: 'manual', detail: 'next.config.ts not found', manualSnippet: nextConfigSnippet() }
  }
  // Use ts-morph to *detect* the real `serverExternalPackages` array literal
  // (robust against a match inside a comment/string), then do the *insertion*
  // via a formatting-preserving text splice so the user's config stays tidy.
  const { Project, SyntaxKind } = await import('ts-morph')
  const project = new Project({ skipAddingFilesFromTsConfig: true, skipFileDependencyResolution: true })
  const sf = project.addSourceFileAtPath(path)

  const telemetryConfigImport = sf
    .getImportDeclarations()
    .find((decl) => [
      '@open-mercato/telemetry/nextjs',
      '@open-mercato/telemetry/nextjs-config',
    ].includes(decl.getModuleSpecifierValue()))
  const hasImport = Boolean(telemetryConfigImport)
  const hasCanonicalImport =
    telemetryConfigImport?.getModuleSpecifierValue() === '@open-mercato/telemetry/nextjs-config'

  const arrayProp = sf
    .getDescendantsOfKind(SyntaxKind.PropertyAssignment)
    .find((prop) => prop.getName() === 'serverExternalPackages')
  const arrayInit = arrayProp?.getInitializerIfKind(SyntaxKind.ArrayLiteralExpression)
  if (!arrayInit) {
    return {
      file,
      status: 'manual',
      detail: 'serverExternalPackages array not found',
      manualSnippet: nextConfigSnippet(),
    }
  }
  const hasSpread = arrayInit.getElements().some((el) => el.getText().includes('telemetryServerExternalPackages'))
  if (hasCanonicalImport && hasSpread) {
    return { file, status: 'skipped', detail: 'telemetryServerExternalPackages already wired' }
  }

  let text = readFileSync(path, 'utf8')
  // Splice the array first, using the AST node's byte offsets (formatting-agnostic:
  // handles both single-line and multi-line arrays). Do this before modifying
  // imports, because either an inserted import or the legacy import migration
  // shifts the array offsets captured from the original source.
  if (!hasSpread) {
    const start = arrayInit.getStart()
    const end = arrayInit.getEnd()
    text = text.slice(0, start) + insertSpread(text.slice(start, end)) + text.slice(end)
  }
  text = text.replace(
    "from '@open-mercato/telemetry/nextjs'",
    "from '@open-mercato/telemetry/nextjs-config'",
  )
  if (!hasImport) {
    const importRegex = /^import[^\n]*$/gm
    let lastImport: RegExpExecArray | null = null
    let match: RegExpExecArray | null
    while ((match = importRegex.exec(text)) !== null) lastImport = match
    const insertAt = lastImport ? lastImport.index + lastImport[0].length : 0
    text =
      text.slice(0, insertAt) +
      `\nimport { telemetryServerExternalPackages } from '@open-mercato/telemetry/nextjs-config'` +
      text.slice(insertAt)
  }
  if (!options.dryRun) writeFileSync(path, text)
  return { file, status: 'patched', detail: 'spread telemetryServerExternalPackages into serverExternalPackages' }
}

/** Add `...telemetryServerExternalPackages` as the last element of an array literal, preserving its style. */
function insertSpread(arrayText: string): string {
  const inner = arrayText.slice(1, -1)
  if (inner.includes('\n')) {
    const elementIndent = inner.match(/\n([ \t]+)\S/)?.[1] ?? '  '
    const closeIndent = arrayText.match(/\n([ \t]*)\]$/)?.[1] ?? ''
    const trimmed = inner.replace(/\s*$/, '')
    const separator = trimmed === '' || trimmed.endsWith(',') ? '' : ','
    return `[${trimmed}${separator}\n${elementIndent}...telemetryServerExternalPackages,\n${closeIndent}]`
  }
  const flat = inner.trim()
  return flat === '' ? '[...telemetryServerExternalPackages]' : `[${flat}, ...telemetryServerExternalPackages]`
}

function nextConfigSnippet(): string {
  return (
    `import { telemetryServerExternalPackages } from '@open-mercato/telemetry/nextjs-config'\n` +
    `// serverExternalPackages: [ ...existing, ...telemetryServerExternalPackages ]`
  )
}

/**
 * Auto-patch the catch-all API dispatcher — but only when it still matches the
 * known scaffold shape (all anchors present, telemetry not yet wired). On any
 * mismatch, print the snippet and mark it manual rather than editing an
 * unrecognized (customized) handler.
 */
function patchDispatcher(appDir: string, options: TelemetryInitOptions): StepResult {
  const file = 'src/app/api/[...slug]/route.ts'
  const path = join(appDir, file)
  if (!existsSync(path)) {
    return { file, status: 'manual', detail: 'dispatcher not found', manualSnippet: DISPATCHER_SNIPPET }
  }
  let content = readFileSync(path, 'utf8')
  if (
    /import\s*\{\s*createApiDispatcher\s*\}\s*from\s*['"]@open-mercato\/core\/api\/dispatcher['"]/.test(content)
    && /\bcreateApiDispatcher\s*\(/.test(content)
  ) {
    return { file, status: 'skipped', detail: 'telemetry provided by the core API dispatcher' }
  }
  if (
    content.includes("from '@open-mercato/shared/lib/telemetry/runtime'")
    && content.includes('getTelemetryRuntime()?.recordHttpDuration')
  ) {
    return { file, status: 'skipped', detail: 'telemetry already wired' }
  }
  if (
    content.includes("import { reportError } from '@open-mercato/telemetry'")
    && content.includes("import { recordHttpDuration } from '@open-mercato/telemetry/nextjs'")
  ) {
    content = content
      .replace(
        "import { reportError } from '@open-mercato/telemetry'\nimport { recordHttpDuration } from '@open-mercato/telemetry/nextjs'",
        "import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'",
      )
      .replace(/\brecordHttpDuration\(/g, 'getTelemetryRuntime()?.recordHttpDuration(')
      .replace(/\breportError\(/g, 'getTelemetryRuntime()?.reportError(')
    if (!options.dryRun) writeFileSync(path, content)
    return { file, status: 'patched', detail: 'migrated dispatcher to the default-off runtime bridge' }
  }

  const importAnchor = "import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'"
  const returnMatch = content.match(/^([ \t]*)return finalResponse\s*$/m)
  // The handleRequest catch is the first `} catch (error) {` after the success return.
  const catchRegex = /^([ \t]*)\}\s*catch\s*\(error\)\s*\{[ \t]*$/gm
  const catchMatch = findCatchAfter(content, catchRegex, returnMatch?.index ?? -1)

  if (!content.includes(importAnchor) || !returnMatch || returnMatch.index === undefined || !catchMatch) {
    return {
      file,
      status: 'manual',
      detail: 'dispatcher shape not recognized — apply the snippet by hand',
      manualSnippet: DISPATCHER_SNIPPET,
    }
  }

  // 1) imports
  content = content.replace(
    importAnchor,
    `${importAnchor}\nimport { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'`,
  )

  // 2) success-path metric (re-match after the import edit shifted offsets)
  const ret = content.match(/^([ \t]*)return finalResponse\s*$/m)
  if (!ret || ret.index === undefined) {
    return { file, status: 'manual', detail: 'success-path anchor lost', manualSnippet: DISPATCHER_SNIPPET }
  }
  const retIndent = ret[1]
  content =
    content.slice(0, ret.index) +
    `${retIndent}getTelemetryRuntime()?.recordHttpDuration(method, match.route.path, finalResponse.status, startedAt)\n` +
    content.slice(ret.index)

  // 3) catch-block error funnel + 500 metric
  const catch2 = findCatchAfter(content, /^([ \t]*)\}\s*catch\s*\(error\)\s*\{[ \t]*$/gm, content.indexOf('return finalResponse'))
  if (!catch2) {
    return { file, status: 'manual', detail: 'catch anchor lost', manualSnippet: DISPATCHER_SNIPPET }
  }
  const bodyIndent = `${catch2.indent}  `
  const insertAt = catch2.index + catch2.length
  const block =
    `\n${bodyIndent}getTelemetryRuntime()?.reportError(error, {` +
    `\n${bodyIndent}  attributes: { 'http.request.method': method, 'http.route': match.route.path, 'http.response.status_code': 500 },` +
    `\n${bodyIndent}})` +
    `\n${bodyIndent}getTelemetryRuntime()?.recordHttpDuration(method, match.route.path, 500, startedAt)`
  content = content.slice(0, insertAt) + block + content.slice(insertAt)

  if (!options.dryRun) writeFileSync(path, content)
  return { file, status: 'patched', detail: 'wired reportError (5xx) + http.server.request.duration metric' }
}

function findCatchAfter(
  content: string,
  regex: RegExp,
  afterIndex: number,
): { index: number; length: number; indent: string } | null {
  regex.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = regex.exec(content)) !== null) {
    if (match.index > afterIndex) {
      return { index: match.index, length: match[0].length, indent: match[1] }
    }
  }
  return null
}

export async function runTelemetryInit(args: string[]): Promise<number> {
  const appDir = resolve('.')
  const options = parseArgs(args)

  if (!existsSync(join(appDir, 'src', 'modules.ts'))) {
    console.error('❌  Not an Open Mercato app directory (src/modules.ts not found)')
    return 1
  }
  if (!existsSync(join(appDir, 'package.json'))) {
    console.error('❌  package.json not found')
    return 1
  }

  console.log('')
  console.log(options.dryRun ? '🔭 Telemetry init (dry run — no files written)\n' : '🔭 Wiring @open-mercato/telemetry into this app\n')

  const results: StepResult[] = []
  results.push(patchPackageJson(appDir, options))
  const envExample = patchEnvFile(appDir, '.env.example', options)
  if (envExample) results.push(envExample)
  const env = patchEnvFile(appDir, '.env', options)
  if (env) results.push(env)
  results.push(patchInstrumentation(appDir, options))
  results.push(await patchNextConfig(appDir, options))
  results.push(patchDispatcher(appDir, options))
  results.push(patchModules(appDir, options))
  results.push(patchBackendLayout(appDir, options))

  const icon: Record<StepStatus, string> = { created: '✍️ ', patched: '✅', skipped: '⏭️ ', manual: '⚠️ ' }
  for (const result of results) {
    console.log(`${icon[result.status]} ${result.file} — ${result.detail}`)
  }

  const manual = results.filter((result) => result.status === 'manual')
  for (const result of manual) {
    if (!result.manualSnippet) continue
    console.log('')
    console.log(`── manual step for ${result.file} ──`)
    console.log(result.manualSnippet)
  }

  console.log('')
  const changed = results.some((result) => result.status === 'patched' || result.status === 'created')
  if (options.dryRun) {
    console.log('Dry run complete — re-run without --dry-run to apply.')
  } else if (changed) {
    console.log('Next steps:')
    console.log('  1. yarn install                 (resolve @open-mercato/telemetry + the OTEL SDK)')
    console.log('  2. set TELEMETRY_BACKEND + OTEL_EXPORTER_OTLP_* in .env')
    console.log('  3. yarn typecheck && yarn build (verify the wiring)')
  } else {
    console.log('Nothing to do — telemetry is already wired.')
  }
  if (manual.length > 0) {
    console.log('')
    console.log(`⚠️  ${manual.length} file(s) need a manual edit (shown above) — the rest were applied automatically.`)
  }
  return 0
}
