import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { resolvePreset, generateModulesTs, applyStarterPreset } from './apply-starter-preset.js'
import { STARTER_PRESETS, VALID_PRESET_IDS, type ModuleEntry } from './starter-presets.js'
import { findMissingModuleContributions, PLATFORM_KERNEL } from '../../../cli/src/lib/module-coupling/analyze.js'
import { buildModuleIndex, missingModuleRequirements, resolveIndexedModule } from '../../../cli/src/lib/module-index.js'
import { createResolver } from '../../../cli/src/lib/resolver.js'

const __dirname = dirname(fileURLToPath(import.meta.url))

// resolvePreset tests

test('resolvePreset: classic returns isClassic=true and empty modules', () => {
  const result = resolvePreset('classic')
  assert.equal(result.isClassic, true)
  assert.equal(result.id, 'classic')
  assert.deepEqual(result.modules, [])
  assert.deepEqual(result.filesToRemove, [])
})

test('resolvePreset: empty returns 12-module list without attachments', () => {
  const result = resolvePreset('empty')
  assert.equal(result.isClassic, false)
  assert.equal(result.modules.length, 12)
  const ids = result.modules.map((m) => m.id)
  assert.deepEqual(ids, [
    'auth',
    'directory',
    'configs',
    'entities',
    'query_index',
    'api_docs',
    'audit_logs',
    'notifications',
    'dashboards',
    'events',
    'search',
    'api_keys',
  ])
  assert.equal(ids.filter((id) => id === 'attachments').length, 0)
  assert.equal(result.modules.find((m) => m.id === 'events')?.from, '@open-mercato/events')
  // search backs the Cmd+K palette the app shell renders unconditionally (issue #5164)
  assert.equal(result.modules.find((m) => m.id === 'search')?.from, '@open-mercato/search')
  // auth locks role-referencing ApiKey rows during RBAC setup, so `mercato init`
  // fails with "Metadata for entity ApiKey not found" without api_keys
  assert.equal(result.modules.find((m) => m.id === 'api_keys')?.from, '@open-mercato/core')
  assert.ok(
    result.modules
      .filter((m) => m.id !== 'events' && m.id !== 'search')
      .every((m) => m.from === '@open-mercato/core'),
  )
  // Example source stays present in every preset; it is disabled through modules.ts only.
  assert.ok(!result.filesToRemove.includes('src/modules/example'))
  assert.ok(!result.filesToRemove.includes('src/modules/example_customers_sync'))
  assert.deepEqual(result.filesToRemove, [])
})

test('resolvePreset: crm returns 26-module list extending empty (includes attachments + messages + currencies + progress + integrations + communication_channels + channel_imap + channel_gmail + channel_ms365 + scheduler + ai_assistant + search)', () => {
  const result = resolvePreset('crm')
  assert.equal(result.isClassic, false)
  assert.equal(result.modules.length, 26)
  const ids = result.modules.map((m) => m.id)
  assert.ok(ids.includes('auth'))
  assert.ok(ids.includes('directory'))
  assert.ok(ids.includes('configs'))
  assert.ok(ids.includes('entities'))
  assert.ok(ids.includes('query_index'))
  assert.ok(ids.includes('api_docs'))
  assert.ok(ids.includes('audit_logs'))
  assert.ok(ids.includes('customers'))
  assert.equal(ids.filter((id) => id === 'attachments').length, 1)
  assert.ok(ids.includes('messages'))
  assert.ok(ids.includes('dictionaries'))
  assert.ok(ids.includes('feature_toggles'))
  assert.ok(ids.includes('notifications'))
  assert.ok(ids.includes('dashboards'))
  assert.ok(ids.includes('events'))
  // currencies backs deals KPI/aggregate base-currency + FX lookups
  assert.ok(ids.includes('currencies'))
  // communication_channels backs CRM email + /backend/profile/communication-channels, but the
  // hub only persists credentials through integrations and only shows connect buttons for a
  // provider module that injects into profile:communication-channels:connect (issue #6169).
  assert.ok(ids.includes('communication_channels'))
  assert.ok(ids.includes('progress'))
  assert.ok(ids.includes('integrations'))
  assert.ok(ids.includes('channel_imap'))
  assert.equal(result.modules.find((m) => m.id === 'channel_imap')?.from, '@open-mercato/channel-imap')
  assert.ok(ids.includes('channel_gmail'))
  assert.equal(result.modules.find((m) => m.id === 'channel_gmail')?.from, '@open-mercato/channel-gmail')
  assert.ok(ids.includes('channel_ms365'))
  assert.equal(result.modules.find((m) => m.id === 'channel_ms365')?.from, '@open-mercato/channel-ms365')
  // scheduler drives the hub's mailbox poll tick and Gmail watch renewal (issue #8804)
  assert.ok(ids.includes('scheduler'))
  assert.equal(result.modules.find((m) => m.id === 'scheduler')?.from, '@open-mercato/scheduler')
  // ai_assistant must be included so customers AI widgets can register
  // (issue #1849 — CRM mode must enable AI assistant module)
  assert.ok(ids.includes('ai_assistant'))
  const aiAssistantEntry = result.modules.find((m) => m.id === 'ai_assistant')
  assert.equal(aiAssistantEntry?.from, '@open-mercato/ai-assistant')
  // search must be inherited from empty so the CRM preset gets Cmd+K next to Cmd+L
  // (issue #5164 — the palette was absent even for superadmins)
  assert.ok(ids.includes('search'))
  assert.equal(result.modules.find((m) => m.id === 'search')?.from, '@open-mercato/search')
  // Inherits filesToRemove from empty, which no longer removes the example source.
  assert.ok(!result.filesToRemove.includes('src/modules/example'))
  assert.ok(!result.filesToRemove.includes('src/modules/example_customers_sync'))
  assert.deepEqual(result.filesToRemove, [])
  // No duplicates
  const unique = new Set(ids)
  assert.equal(unique.size, ids.length)
})

test('resolvePreset: wms returns empty plus the WMS dependency chain', () => {
  const result = resolvePreset('wms')
  assert.equal(result.isClassic, false)
  assert.equal(result.modules.length, 23)
  const ids = result.modules.map((m) => m.id)
  assert.deepEqual(ids, [
    'auth',
    'directory',
    'configs',
    'entities',
    'query_index',
    'api_docs',
    'audit_logs',
    'notifications',
    'dashboards',
    'events',
    'search',
    'api_keys',
    'customers',
    'progress',
    'dictionaries',
    'feature_toggles',
    'attachments',
    'catalog',
    'sales',
    'wms',
    'wms_sales',
    'wms_customers',
    'currencies',
  ])
  assert.equal(ids.filter((id) => id === 'attachments').length, 1)
  assert.equal(result.modules.find((module) => module.id === 'wms')?.from, '@open-mercato/core')
  assert.equal(result.modules.find((module) => module.id === 'search')?.from, '@open-mercato/search')
})

test('resolvePreset: wms-inventory adds only WMS and the Catalog dependency chain', () => {
  const result = resolvePreset('wms-inventory')
  assert.equal(result.isClassic, false)
  assert.equal(result.modules.filter((m) => m.id === 'attachments').length, 1)
  assert.deepEqual(result.modules, [
    ...resolvePreset('empty').modules,
    ...['dictionaries', 'currencies', 'attachments', 'catalog', 'wms'].map((id) => ({ id, from: '@open-mercato/core' })),
  ])
})

test('resolvePreset: unknown preset throws', () => {
  assert.throws(() => resolvePreset('bogus'), /Unknown preset/)
})

// generateModulesTs tests

test('generateModulesTs: produces valid content for empty modules', () => {
  const emptyModules = resolvePreset('empty').modules
  const content = generateModulesTs(emptyModules)
  assert.ok(content.includes('parseBooleanWithDefault'))
  assert.ok(content.includes("id: 'auth'"))
  assert.ok(content.includes("id: 'api_docs'"))
  assert.ok(content.includes("id: 'audit_logs'"))
  assert.ok(content.includes("id: 'notifications'"))
  assert.ok(content.includes("id: 'dashboards'"))
  assert.ok(content.includes("id: 'events'"))
  assert.ok(content.includes("from: '@open-mercato/events'"))
  assert.ok(content.includes('enterpriseModulesEnabled'))
  assert.ok(!content.includes('example_customers_sync'))
  assert.ok(!content.includes("id: 'example'"))
  assert.ok(content.includes('export const enabledModules'))
  assert.ok(content.includes('export type ModuleEntry'))
})

test('generateModulesTs: produces valid content for crm modules', () => {
  const crmModules = resolvePreset('crm').modules
  const content = generateModulesTs(crmModules)
  assert.ok(content.includes("id: 'customers'"))
  assert.ok(content.includes("id: 'feature_toggles'"))
  assert.ok(content.includes("id: 'dictionaries'"))
  assert.ok(content.includes("id: 'currencies'"))
  assert.ok(content.includes("id: 'notifications'"))
  assert.ok(content.includes("id: 'dashboards'"))
  assert.ok(content.includes("id: 'events'"))
  assert.ok(content.includes("id: 'integrations'"))
  assert.ok(content.includes("id: 'communication_channels'"))
  assert.ok(content.includes("id: 'progress'"))
  assert.ok(content.includes("id: 'channel_imap'"))
  assert.ok(content.includes("id: 'channel_gmail'"))
  assert.ok(content.includes("id: 'channel_ms365'"))
  assert.ok(content.includes("id: 'scheduler'"))
  assert.ok(content.includes("from: '@open-mercato/scheduler'"))
  // ai_assistant must register from its own package
  assert.ok(content.includes("id: 'ai_assistant'"))
  assert.ok(content.includes("from: '@open-mercato/ai-assistant'"))
  assert.ok(!content.includes('example_customers_sync'))
})

test('generateModulesTs: produces valid content for wms modules', () => {
  const content = generateModulesTs(resolvePreset('wms').modules)
  for (const moduleId of ['catalog', 'sales', 'feature_toggles', 'wms', 'wms_sales', 'wms_customers', 'currencies']) {
    assert.ok(content.includes(`id: '${moduleId}'`))
  }
  assert.ok(!content.includes("id: 'ai_assistant'"))
  assert.ok(!content.includes("id: 'example'"))
})

// applyStarterPreset filesystem tests

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'preset-test-'))
  // Set up minimal structure matching what scaffoldTemplateApp produces
  mkdirSync(join(dir, 'src', 'modules', 'example'), { recursive: true })
  mkdirSync(join(dir, 'src', 'modules', 'example_customers_sync'), { recursive: true })
  mkdirSync(join(dir, '.mercato'), { recursive: true })
  writeFileSync(join(dir, 'src', 'modules.ts'), '// original')
  return dir
}

const tenantBoundaries = [{ id: 'tenant_boundaries', from: '@open-mercato/enterprise' }]

for (const { enterprise, rls, expectedStatus, expectedModules } of [
  { enterprise: 'off', rls: 'off', expectedStatus: 0, expectedModules: [] },
  { enterprise: 'on', rls: 'off', expectedStatus: 0, expectedModules: tenantBoundaries },
  { enterprise: 'on', rls: 'on', expectedStatus: 0, expectedModules: tenantBoundaries },
  { enterprise: 'off', rls: 'on', expectedStatus: 1 },
]) {
  test(`applyStarterPreset: enforces activation with enterprise ${enterprise} and RLS ${rls}`, (context) => {
    const dir = makeTempDir()
    context.after(() => rmSync(dir, { recursive: true, force: true }))
    applyStarterPreset('empty', dir)

    const modulesUrl = pathToFileURL(join(dir, 'src', 'modules.ts')).href
    const booleanUrl = new URL('../../../shared/src/lib/boolean.ts', import.meta.url).href
    const result = spawnSync(process.execPath, ['--input-type=module', '--eval', `
      import { registerHooks } from 'node:module'
      registerHooks({
        resolve(specifier, context, nextResolve) {
          if (specifier === '@open-mercato/shared/lib/boolean') {
            return { url: ${JSON.stringify(booleanUrl)}, shortCircuit: true }
          }
          return nextResolve(specifier, context)
        },
      })
      const { enabledModules } = await import(${JSON.stringify(modulesUrl)})
      console.log(JSON.stringify(enabledModules.filter((entry) => entry.id === 'tenant_boundaries')))
    `], {
      env: { ...process.env, OM_ENABLE_ENTERPRISE_MODULES: enterprise, OM_TENANT_RLS: rls },
      encoding: 'utf8',
      timeout: 10_000,
    })

    assert.ifError(result.error)
    assert.equal(result.status, expectedStatus, result.stderr)
    if (expectedStatus === 1) {
      assert.match(result.stderr, /OM_TENANT_RLS requires enterprise modules to be enabled/)
    } else {
      assert.deepEqual(JSON.parse(result.stdout), expectedModules)
    }
  })
}

function extractExampleModuleEntry(content: string): string {
  const startMarker = "  {\n    id: 'example',"
  const endMarker = '\n]'
  const start = content.indexOf(startMarker)
  const end = content.indexOf(endMarker, start)

  assert.notEqual(start, -1, 'expected the Example module entry')
  assert.notEqual(end, -1, 'expected the module entry after Example')

  return content.slice(start, end)
}

test('applyStarterPreset: classic is a no-op', () => {
  const dir = makeTempDir()
  try {
    applyStarterPreset('classic', dir)
    const content = readFileSync(join(dir, 'src', 'modules.ts'), 'utf-8')
    assert.equal(content, '// original')
    assert.ok(existsSync(join(dir, 'src', 'modules', 'example')))
    assert.ok(!existsSync(join(dir, '.mercato', 'starter-preset.json')))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('applyStarterPreset: empty writes 12-module modules.ts without attachments and keeps example source present', () => {
  const dir = makeTempDir()
  try {
    applyStarterPreset('empty', dir)
    const content = readFileSync(join(dir, 'src', 'modules.ts'), 'utf-8')
    assert.ok(content.includes("id: 'auth'"))
    assert.ok(content.includes("id: 'api_docs'"))
    assert.ok(content.includes("id: 'audit_logs'"))
    assert.ok(content.includes("id: 'notifications'"))
    assert.ok(content.includes("id: 'dashboards'"))
    assert.ok(content.includes("id: 'events'"))
    assert.ok(content.includes("id: 'search'"))
    assert.ok(content.includes("from: '@open-mercato/search'"))
    assert.ok(!content.includes("id: 'attachments'"))
    assert.ok(!content.includes("id: 'customers'"))
    assert.ok(!content.includes('example_customers_sync'))
    assert.ok(existsSync(join(dir, 'src', 'modules', 'example')))
    assert.ok(existsSync(join(dir, 'src', 'modules', 'example_customers_sync')))
    const marker = JSON.parse(readFileSync(join(dir, '.mercato', 'starter-preset.json'), 'utf-8'))
    assert.equal(marker.preset, 'empty')
    assert.ok(typeof marker.generatedAt === 'string')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('applyStarterPreset: crm writes 26-module modules.ts and keeps example source present', () => {
  const dir = makeTempDir()
  try {
    applyStarterPreset('crm', dir)
    const content = readFileSync(join(dir, 'src', 'modules.ts'), 'utf-8')
    assert.ok(content.includes("id: 'auth'"))
    assert.ok(content.includes("id: 'customers'"))
    assert.ok(content.includes("id: 'attachments'"))
    assert.ok(content.includes("id: 'messages'"))
    assert.ok(content.includes("id: 'dictionaries'"))
    assert.ok(content.includes("id: 'feature_toggles'"))
    assert.ok(content.includes("id: 'currencies'"))
    assert.ok(content.includes("id: 'notifications'"))
    assert.ok(content.includes("id: 'dashboards'"))
    assert.ok(content.includes("id: 'events'"))
    // integrations + a connect-widget provider must register so the Communications Hub
    // can persist credentials and the profile page has connect buttons (issue #6169)
    assert.ok(content.includes("id: 'integrations'"))
    assert.ok(content.includes("id: 'communication_channels'"))
    assert.ok(content.includes("id: 'progress'"))
    assert.ok(content.includes("id: 'channel_imap'"))
    assert.ok(content.includes("from: '@open-mercato/channel-imap'"))
    assert.ok(content.includes("id: 'channel_gmail'"))
    assert.ok(content.includes("from: '@open-mercato/channel-gmail'"))
    assert.ok(content.includes("id: 'channel_ms365'"))
    assert.ok(content.includes("from: '@open-mercato/channel-ms365'"))
    // scheduler must register so connected mailboxes are polled without "Poll now"
    // (regression coverage for issue #8804)
    assert.ok(content.includes("id: 'scheduler'"))
    assert.ok(content.includes("from: '@open-mercato/scheduler'"))
    // ai_assistant must register so customers AI widgets work in the CRM preset
    // (regression coverage for issue #1849)
    assert.ok(content.includes("id: 'ai_assistant'"))
    assert.ok(content.includes("from: '@open-mercato/ai-assistant'"))
    // search must register so Cmd+K sits beside Cmd+L (regression coverage for issue #5164)
    assert.ok(content.includes("id: 'search'"))
    assert.ok(content.includes("from: '@open-mercato/search'"))
    assert.ok(!content.includes('example_customers_sync'))
    assert.ok(existsSync(join(dir, 'src', 'modules', 'example')))
    assert.ok(existsSync(join(dir, 'src', 'modules', 'example_customers_sync')))
    const marker = JSON.parse(readFileSync(join(dir, '.mercato', 'starter-preset.json'), 'utf-8'))
    assert.equal(marker.preset, 'crm')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('applyStarterPreset: wms writes the WMS dependency chain and keeps example source present', () => {
  const dir = makeTempDir()
  try {
    applyStarterPreset('wms', dir)
    const content = readFileSync(join(dir, 'src', 'modules.ts'), 'utf-8')
    for (const moduleId of ['customers', 'progress', 'dictionaries', 'feature_toggles', 'catalog', 'sales', 'wms', 'wms_sales', 'wms_customers', 'currencies']) {
      assert.ok(content.includes(`id: '${moduleId}'`))
    }
    // catalog's product media manager uploads through POST /api/attachments, which only
    // the inherited attachments module registers (issue #5897)
    assert.ok(content.includes("id: 'attachments'"))
    assert.ok(!content.includes("id: 'ai_assistant'"))
    assert.ok(existsSync(join(dir, 'src', 'modules', 'example')))
    const marker = JSON.parse(readFileSync(join(dir, '.mercato', 'starter-preset.json'), 'utf-8'))
    assert.equal(marker.preset, 'wms')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// Drift guard: the app shell's topbar renders each affordance on an ACL feature, and
// `filterGrantsByEnabledModules` strips any feature whose owning module is not in the
// enabled-modules registry — for every role, superadmin included. A preset that omits
// such a module therefore ships an app where the affordance is silently absent rather
// than 403-ing, which is exactly how issue #5164 escaped review.

function readTopbarGatedModuleIds(): string[] {
  const chrome = readFileSync(
    join(__dirname, '..', '..', 'template', 'src', 'components', 'BackendHeaderChrome.tsx'),
    'utf-8',
  )
  const featureIds = [...chrome.matchAll(/hasFeature\(grantedFeatures,\s*'([^']+)'\)/g)].map((m) => m[1])
  assert.ok(
    featureIds.length >= 3,
    'expected the template topbar to gate at least the AI assistant, global search and notification affordances',
  )
  // Every feature id in this codebase is `<moduleId>.<rest>`, so the owning module is
  // the segment before the first dot.
  return [...new Set(featureIds.map((featureId) => featureId.split('.')[0]))]
}

test('every non-classic preset enables the modules the template topbar gates on', () => {
  const requiredModuleIds = readTopbarGatedModuleIds()
  assert.ok(requiredModuleIds.includes('search'))
  assert.ok(requiredModuleIds.includes('notifications'))

  for (const presetId of VALID_PRESET_IDS.filter((id) => id !== 'classic')) {
    const enabledIds = new Set(resolvePreset(presetId).modules.map((m) => m.id))
    for (const moduleId of requiredModuleIds) {
      // ai_assistant is a CRM capability rather than baseline chrome, so the empty
      // and WMS presets are allowed to omit it; every other gated module must be present.
      if (moduleId === 'ai_assistant' && presetId !== 'crm') continue
      assert.ok(
        enabledIds.has(moduleId),
        `preset "${presetId}" must enable module "${moduleId}" — the topbar gates an affordance on one of its features`,
      )
    }
  }
})

// Drift guard: a preset that enables a module whose UI uploads through
// `POST /api/attachments` without also enabling `attachments` ships an app where the
// route is simply not registered, so the upload answers 404 while the rest of the page
// keeps working. That silent failure is how issue #5897 escaped review — the baseline
// `directory` branding page has always uploaded the organization logo that way.

const PACKAGES_DIR = join(__dirname, '..', '..', '..')

// Every module a preset can enable lives at `packages/<pkg>/src/modules/<id>`, so the
// owning package is derivable from the entry's `from` — scanning only `@open-mercato/core`
// would leave a preset that enables an uploader from `search`, `events` or `ai-assistant`
// unguarded.
function moduleSourceDir(entry: ModuleEntry): string {
  return join(PACKAGES_DIR, entry.from.replace('@open-mercato/', ''), 'src', 'modules', entry.id)
}

function collectSourceFiles(dir: string): string[] {
  const skipped = new Set(['__tests__', '__integration__', 'migrations', 'node_modules'])
  const files: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (skipped.has(entry.name)) continue
      files.push(...collectSourceFiles(join(dir, entry.name)))
      continue
    }
    if (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) files.push(join(dir, entry.name))
  }
  return files
}

const attachmentUploaderCache = new Map<string, boolean>()

function moduleUploadsToAttachments(entry: ModuleEntry): boolean {
  const cached = attachmentUploaderCache.get(entry.id)
  if (cached !== undefined) return cached
  const moduleDir = moduleSourceDir(entry)
  const uploads =
    existsSync(moduleDir) &&
    collectSourceFiles(moduleDir).some((file) =>
      readFileSync(file, 'utf-8').includes("'/api/attachments'"),
    )
  attachmentUploaderCache.set(entry.id, uploads)
  return uploads
}

test('every non-classic preset enabling an unguarded attachment uploader also enables attachments', () => {
  // Directory is an optional consumer of attachments: its server wrapper gates the upload UI
  // on `isModuleEnabled('attachments')` and keeps URL-based branding working without it.
  // Assert that server gate stays in place so removing it turns this test red.
  assert.ok(
    moduleUploadsToAttachments({ id: 'directory', from: '@open-mercato/core' }),
    'expected the directory branding client to upload the organization logo to /api/attachments when enabled',
  )
  const brandingPage = readFileSync(
    join(moduleSourceDir({ id: 'directory', from: '@open-mercato/core' }), 'backend', 'directory', 'branding', 'page.tsx'),
    'utf-8',
  )
  assert.ok(
    brandingPage.includes("isModuleEnabled('attachments')"),
    'expected directory branding page.tsx to gate upload availability via isModuleEnabled(\'attachments\')',
  )

  const optionalAttachmentConsumers = new Set(['directory'])

  for (const presetId of VALID_PRESET_IDS.filter((id) => id !== 'classic')) {
    const modules = resolvePreset(presetId).modules
    const enabledIds = new Set(modules.map((m) => m.id))
    const uploaders = modules
      .filter((m) => m.id !== 'attachments' && !optionalAttachmentConsumers.has(m.id))
      .filter(moduleUploadsToAttachments)
      .map((m) => m.id)
    if (uploaders.length === 0) continue
    assert.ok(
      enabledIds.has('attachments'),
      `preset "${presetId}" enables ${uploaders.join(', ')} — module(s) uploading through POST /api/attachments — but not the attachments module that registers the route`,
    )
  }
})

test('any preset enabling ai_assistant also enables search', () => {
  for (const presetId of VALID_PRESET_IDS) {
    const resolved = resolvePreset(presetId)
    if (resolved.isClassic) continue
    const ids = new Set(resolved.modules.map((m) => m.id))
    if (!ids.has('ai_assistant')) continue
    assert.ok(
      ids.has('search'),
      `preset "${presetId}" enables ai_assistant (Cmd+L) but not search (Cmd+K); the two palettes ship as a pair`,
    )
  }
})

test('every reduced preset closes hard dependencies and satisfies required extension hosts', () => {
  const repository = join(__dirname, '..', '..', '..', '..')
  const installed = buildModuleIndex(createResolver(repository))
  for (const presetId of Object.keys(STARTER_PRESETS)) {
    const preset = resolvePreset(presetId)
    if (preset.isClassic) continue
    const byId = new Map(preset.modules.map((entry) => [entry.id, entry.from]))
    const modules = installed.map((entry) => ({
      ...entry,
      enabled: byId.get(entry.id) === entry.packageName,
    }))
    for (const entry of preset.modules) {
      assert.ok(resolveIndexedModule(entry.id, modules)?.enabled, `${presetId} has no metadata for ${entry.id}`)
    }

    const missingKernel = PLATFORM_KERNEL.filter((id) => !byId.has(id))
    assert.deepEqual(missingKernel, [], `${presetId} is missing kernel modules`)
    const missingHard = modules.filter((entry) => entry.enabled)
      .flatMap((entry) => missingModuleRequirements(entry, modules).map(({ path }) => path.join(' → ')))
    assert.deepEqual(missingHard, [], `${presetId} is missing hard dependencies`)
    const missingContributions = findMissingModuleContributions(modules)
    assert.deepEqual(missingContributions, [], `${presetId} is missing required extension contributions`)
  }
})

test('removing attachments from a catalog-enabled selection reports the missing hard dependency', () => {
  const repository = join(__dirname, '..', '..', '..', '..')
  const installed = buildModuleIndex(createResolver(repository))
  const wmsWithoutAttachments = resolvePreset('wms-inventory').modules.filter((entry) => entry.id !== 'attachments')
  const byId = new Map(wmsWithoutAttachments.map((entry) => [entry.id, entry.from]))
  const modules = installed.map((entry) => ({
    ...entry,
    enabled: byId.get(entry.id) === entry.packageName,
  }))
  const missingHard = modules
    .filter((entry) => entry.enabled)
    .flatMap((entry) => missingModuleRequirements(entry, modules).map(({ path }) => path.join(' → ')))
  assert.ok(
    missingHard.some((chain) => chain.includes('catalog') && chain.includes('attachments')),
    `expected catalog → attachments missing-dependency diagnostic, got: ${missingHard.join(', ')}`,
  )
})

// Drift guard: `communication_channels` polls connected mailboxes and renews Gmail push
// watches only through schedules it registers with `schedulerService`, and its setup skips
// that registration silently when the scheduler module is absent. A preset enabling the hub
// without `scheduler` ships mailboxes that never sync on their own — issue #8804.
test('any preset enabling communication_channels also enables scheduler', () => {
  const setupSource = readFileSync(
    join(moduleSourceDir({ id: 'communication_channels', from: '@open-mercato/core' }), 'setup.ts'),
    'utf-8',
  )
  assert.ok(
    setupSource.includes('schedulerService.register('),
    'expected communication_channels setup to register its polling schedules through schedulerService',
  )

  for (const presetId of Object.keys(STARTER_PRESETS)) {
    const ids = new Set(resolvePreset(presetId).modules.map((m) => m.id))
    if (!ids.has('communication_channels')) continue
    assert.ok(
      ids.has('scheduler'),
      `preset "${presetId}" enables communication_channels but not scheduler — connected mailboxes are never polled automatically`,
    )
  }
})

test('template baseline modules keep example and design_system unregistered for classic', () => {
  const content = readFileSync(join(__dirname, '..', '..', 'template', 'src', 'modules.ts'), 'utf-8')

  assert.ok(!content.includes("id: 'example',"))
  assert.ok(!content.includes("id: 'design_system'"))
  // example_customers_sync stays behind the example guard, so it is inert too.
  assert.ok(content.includes("enabledModules.some((entry) => entry.id === 'example')"))
  assert.ok(content.includes("enabledModules.push({ id: 'example_customers_sync', from: '@app' })"))
})

test('template baseline installs every enabled Documents package', () => {
  const templateRoot = join(__dirname, '..', '..', 'template')
  const modulesSource = readFileSync(join(templateRoot, 'src', 'modules.ts'), 'utf-8')
  const nextConfigSource = readFileSync(join(templateRoot, 'next.config.ts'), 'utf-8')
  const packageTemplate = JSON.parse(readFileSync(join(templateRoot, 'package.json.template'), 'utf-8')) as {
    dependencies?: Record<string, string>
    scripts?: Record<string, string>
  }
  const environmentTemplate = readFileSync(join(templateRoot, '.env.example'), 'utf-8')
  const dockerfile = readFileSync(join(templateRoot, 'Dockerfile'), 'utf-8')
  const fullAppCompose = readFileSync(join(templateRoot, 'docker-compose.fullapp.yml'), 'utf-8')

  assert.ok(modulesSource.includes("{ id: 'documents', from: '@open-mercato/documents' }"))
  assert.equal(packageTemplate.dependencies?.['@open-mercato/documents'], '{{PACKAGE_VERSION}}')
  assert.equal(
    packageTemplate.scripts?.['documents:collab'],
    'node ./node_modules/@open-mercato/documents/dist/server/documents-collab-server.js',
  )
  assert.match(nextConfigSource, /serverExternalPackages:[\s\S]*'puppeteer-core'/)
  assert.match(nextConfigSource, /serverExternalPackages:[\s\S]*'jszip'/)
  assert.match(nextConfigSource, /serverExternalPackages:[\s\S]*'pdfjs-dist'/)
  assert.match(environmentTemplate, /^NEXT_PUBLIC_DOCUMENTS_COLLAB_URL=/m)
  assert.match(environmentTemplate, /^DOCUMENTS_COLLAB_JWT_SECRET_V2=$/m)
  assert.match(environmentTemplate, /^DOCUMENTS_COLLAB_ALLOWED_ORIGINS=/m)
  assert.match(dockerfile, /^ARG NEXT_PUBLIC_DOCUMENTS_COLLAB_URL$/m)
  assert.doesNotMatch(dockerfile, /RUN node -e '[^']*NEXT_PUBLIC_DOCUMENTS_COLLAB_URL/)
  assert.doesNotMatch(dockerfile, /ARG NEXT_PUBLIC_DOCUMENTS_COLLAB_URL=ws:\/\/localhost:4101/)
  assert.match(dockerfile, /ENV NEXT_PUBLIC_DOCUMENTS_COLLAB_URL=\$\{NEXT_PUBLIC_DOCUMENTS_COLLAB_URL\}/)
  assert.match(dockerfile, /EXPOSE \$\{CONTAINER_PORT\} \$\{DOCUMENTS_COLLAB_PORT\}/)
  assert.match(dockerfile, /PUPPETEER_EXECUTABLE_PATH=\/usr\/bin\/chromium/)
  assert.match(dockerfile, /ARG INSTALL_CHROMIUM=0/)
  assert.match(dockerfile, /if \[ "\$INSTALL_CHROMIUM" = "1" \]/)
  assert.match(dockerfile, /apk add --no-cache ca-certificates chromium openssl/)
  assert.match(
    fullAppCompose,
    /NEXT_PUBLIC_DOCUMENTS_COLLAB_URL=\$\{NEXT_PUBLIC_DOCUMENTS_COLLAB_URL:-\}/,
  )
  assert.doesNotMatch(fullAppCompose, /NEXT_PUBLIC_DOCUMENTS_COLLAB_URL[^\n]*:-ws:\/\/localhost/)
  assert.match(
    fullAppCompose,
    /DOCUMENTS_COLLAB_JWT_SECRET_V2: \$\{DOCUMENTS_COLLAB_JWT_SECRET_V2:-\}/,
  )
  assert.doesNotMatch(fullAppCompose, /change-me-documents-collab-v2-secret/)
  assert.doesNotMatch(fullAppCompose, /DOCUMENTS_COLLAB[^\n]*\$\{[^}]*:\?/)
  assert.match(fullAppCompose, /APP_URL: \$\{APP_URL:-http:\/\/localhost:3000\}/)
  assert.match(
    fullAppCompose,
    /DOCUMENTS_COLLAB_ALLOWED_ORIGINS: \$\{DOCUMENTS_COLLAB_ALLOWED_ORIGINS:-\$\{APP_URL\}\}/,
  )
  assert.doesNotMatch(fullAppCompose, /DOCUMENTS_COLLAB_ALLOWED_ORIGINS[^\n]*localhost/)
  assert.match(fullAppCompose, /documents-collab:[\s\S]*command: \["yarn", "documents:collab"\]/)
  assert.match(fullAppCompose, /documents-collab:\s*\n\s+profiles:\s*\n\s+- documents-collab/)
  assert.match(fullAppCompose, /INSTALL_CHROMIUM=\$\{INSTALL_CHROMIUM:-0\}/)
})

test('production image does not abort for a misconfigured collaboration endpoint', () => {
  const dockerfile = readFileSync(
    join(__dirname, '..', '..', 'template', 'Dockerfile'),
    'utf-8',
  )

  assert.match(dockerfile, /^ARG NEXT_PUBLIC_DOCUMENTS_COLLAB_URL$/m)
  assert.match(dockerfile, /ENV NEXT_PUBLIC_DOCUMENTS_COLLAB_URL=\$\{NEXT_PUBLIC_DOCUMENTS_COLLAB_URL\}/)
  assert.doesNotMatch(dockerfile, /RUN node -e '[^']*NEXT_PUBLIC_DOCUMENTS_COLLAB_URL/)
})

test('monorepo keeps the applied Example nav override integration-only', () => {
  const monorepoContent = readFileSync(join(__dirname, '..', '..', '..', '..', 'apps', 'mercato', 'src', 'modules.ts'), 'utf-8')
  const monorepoEntry = extractExampleModuleEntry(monorepoContent)

  assert.match(
    monorepoEntry,
    /nav:\s*parseBooleanWithDefault\(process\.env\.OM_INTEGRATION_TEST, false\)\s*\?\s*\{ groupOrder: \['example\.nav\.group'\] \}\s*:\s*undefined/,
  )
  assert.doesNotMatch(monorepoEntry, /nav:\s*\{\s*groupOrder:/)
})
