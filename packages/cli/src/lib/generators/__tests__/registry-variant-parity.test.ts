/**
 * Cross-implementation parity between the two module registry variants.
 *
 * `generateModuleRegistry` (modules.generated.ts / modules.runtime.generated.ts) and
 * `generateModuleRegistryApp` (modules.app.generated.ts) describe the same modules from
 * the same discovery input. Nothing asserted that they agree, which is what let the two
 * emitters drift far enough apart to need this migration in the first place.
 *
 * These tests generate every variant from one fixture, parse the emitted module entries,
 * and assert that for each module id the properties both variants are expected to carry
 * are present or absent identically. Properties only one variant is supposed to carry are
 * asserted explicitly as known, intentional divergences, so a future change that erases or
 * widens one of them fails here rather than silently.
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import ts from 'typescript-js'
import type { PackageResolver, ModuleEntry } from '../../resolver'
import { generateModuleRegistries, generateModuleRegistry, generateModuleRegistryApp, generateModuleRegistryCli } from '../module-registry'

/** Properties both registry variants must agree on, per module. */
const SHARED_PROPERTIES = [
  'id',
  'info',
  'frontendRoutes',
  'backendRoutes',
  'translations',
  'subscribers',
  'workers',
  'entityExtensions',
  'customFieldSets',
  'features',
  'customEntities',
  'setup',
  'runtime',
  'defaultEncryptionMaps',
  'upgradeActions',
  'integrations',
  'bundles',
] as const

const SERVER_REGISTRY_FILES = [
  'modules.generated.ts',
  'modules.runtime.generated.ts',
  'modules.app.generated.ts',
  'modules.bootstrap.generated.ts',
  'modules.cli.generated.ts',
]

let tmpDir: string
let outputDir: string
let fileMtimeNonce = 0

function touchFile(filePath: string, content = ''): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, content)
  const mtime = new Date(Date.now() + fileMtimeNonce)
  fileMtimeNonce += 1
  fs.utimesSync(filePath, mtime, mtime)
}

function pkgModulePath(modId: string, ...segments: string[]): string {
  return path.join(tmpDir, 'packages', 'core', 'src', 'modules', modId, ...segments)
}

function appModulePath(modId: string, ...segments: string[]): string {
  return path.join(tmpDir, 'app', 'src', 'modules', modId, ...segments)
}

function createMockResolver(enabled: ModuleEntry[], generatedDir = outputDir): PackageResolver {
  const getPackageName = (entry: ModuleEntry): string =>
    entry.from?.startsWith('@open-mercato/') ? entry.from : '@open-mercato/core'
  return {
    isMonorepo: () => true,
    getRootDir: () => tmpDir,
    getAppDir: () => path.join(tmpDir, 'app'),
    getOutputDir: () => generatedDir,
    getModulesConfigPath: () => path.join(tmpDir, 'app', 'src', 'modules.ts'),
    discoverPackages: () => [],
    loadEnabledModules: () => enabled,
    getModulePaths: (entry: ModuleEntry) => ({
      appBase: path.join(tmpDir, 'app', 'src', 'modules', entry.id),
      pkgBase: path.join(tmpDir, 'packages', getPackageName(entry).slice('@open-mercato/'.length), 'src', 'modules', entry.id),
    }),
    getModuleImportBase: (entry: ModuleEntry) => ({
      appBase: `@/modules/${entry.id}`,
      pkgBase: `${getPackageName(entry)}/modules/${entry.id}`,
    }),
    getPackageOutputDir: () => outputDir,
    getPackageRoot: () => path.join(tmpDir, 'packages', 'core'),
  } as unknown as PackageResolver
}

/**
 * A module carrying every optional property, plus a deliberately bare one, so the
 * parity assertions cover both the "present in both" and "absent in both" directions.
 */
function scaffoldFixture(): ModuleEntry[] {
  touchFile(pkgModulePath('orders', 'index.ts'), "export const metadata = { id: 'orders', label: 'Orders' }\n")
  touchFile(pkgModulePath('orders', 'frontend', 'page.tsx'), 'export default function OrdersPage() { return null }\n')
  touchFile(pkgModulePath('orders', 'backend', 'page.tsx'), 'export default function OrdersBackendPage() { return null }\n')
  touchFile(
    pkgModulePath('orders', 'api', 'orders', 'route.ts'),
    "export const metadata = { path: '/orders', GET: { requireFeatures: ['sales.orders.view'], legacyRequireFeatures: [['catalog.view']] } }\nexport function GET() { return new Response('ok') }\n",
  )
  touchFile(
    pkgModulePath('orders', 'subscribers', 'on-created.ts'),
    "export const metadata = { event: 'orders.order.created', persistent: true }\nexport default async function handler() {}\n",
  )
  touchFile(
    pkgModulePath('orders', 'workers', 'sync-job.ts'),
    "export const metadata = { queue: 'orders.sync', concurrency: 2 }\nexport default async function handler() {}\n",
  )
  touchFile(
    pkgModulePath('orders', 'data', 'extensions.ts'),
    "export const extensions = [{ sourceEntity: 'orders:sales_order', targetEntity: 'customers:person', foreignKey: 'customer_id' }]\n",
  )
  touchFile(pkgModulePath('orders', 'acl.ts'), "export const features = ['orders.view', 'orders.create']\n")
  touchFile(pkgModulePath('orders', 'setup.ts'), "export const setup = { defaultRoleFeatures: ['orders.view'] }\n")
  touchFile(
    pkgModulePath('orders', 'runtime.ts'),
    "export const runtime = { roles: ['worker'], start: async () => ({ stop: async () => {} }) }\n",
  )
  touchFile(
    pkgModulePath('orders', 'encryption.ts'),
    "export const defaultEncryptionMaps = [{ entityId: 'orders:sales_order', fields: [{ field: 'customer_email' }] }]\nexport default defaultEncryptionMaps\n",
  )
  touchFile(
    pkgModulePath('orders', 'data-exit.ts'),
    "export const dataExit = { exclude: { 'orders:order_cache': { reason: 'derived cache' } } }\nexport default dataExit\n",
  )
  touchFile(
    pkgModulePath('orders', 'privacy.ts'),
    "export const privacy = { dataClasses: [{ id: 'orders.orders', subjectKinds: ['customers:person'], tables: ['sales_orders'], handler: 'ordersPrivacyHandler', eraseMode: 'anonymize', identifierKinds: ['person_id'] }] }\nexport default privacy\n",
  )
  touchFile(
    pkgModulePath('orders', 'integration.ts'),
    "export const integration = { id: 'orders.shipping', label: 'Shipping' }\nexport const bundle = { id: 'orders.bundle', label: 'Bundle' }\n",
  )
  touchFile(pkgModulePath('orders', 'ce.ts'), "export const entities = [{ id: 'orders:custom', fields: [{ id: 'note', kind: 'text' }] }]\n")
  touchFile(pkgModulePath('orders', 'i18n', 'en.json'), JSON.stringify({ orders: { title: 'Orders' } }))
  touchFile(pkgModulePath('orders', 'cli.ts'), 'export default { command: "orders", run: async () => {} }\n')
  touchFile(
    pkgModulePath('orders', 'upgrades.ts'),
    "import action from './upgrades/0.1.0-backfill'\nexport const upgradeActions = [action]\nexport default upgradeActions\n",
  )
  touchFile(
    pkgModulePath('orders', 'upgrades', '0.1.0-backfill.ts'),
    "export default { id: 'orders.backfill', version: '0.1.0', messageKey: 'm', ctaKey: 'c', successKey: 's', run: async () => {} }\n",
  )
  touchFile(appModulePath('shop', 'index.ts'), "export const metadata = { id: 'shop', label: 'Shop' }\n")
  touchFile(
    appModulePath('shop', 'upgrades.ts'),
    "export const upgradeActions = [{ id: 'shop.seed', version: '0.1.0', messageKey: 'm', ctaKey: 'c', successKey: 's', run: async () => {} }]\n",
  )

  touchFile(pkgModulePath('bare', 'index.ts'), "export const metadata = { id: 'bare', label: 'Bare' }\n")
  touchFile(
    path.join(tmpDir, 'packages', 'upgrade-actions', 'src', 'modules', 'upgrade_actions', 'index.ts'),
    "export const metadata = { id: 'upgrade_actions', label: 'Upgrade actions' }\n",
  )

  return [
    { id: 'orders', from: '@open-mercato/core' },
    { id: 'bare', from: '@open-mercato/core' },
    { id: 'shop', from: '@app' },
    { id: 'upgrade_actions', from: '@open-mercato/upgrade-actions' },
  ]
}

function readGenerated(fileName: string, generatedDir = outputDir): string {
  const filePath = path.join(generatedDir, fileName)
  if (!fs.existsSync(filePath)) throw new Error(`Expected generated file not found: ${fileName}`)
  return fs.readFileSync(filePath, 'utf8')
}

/** Maps module id → the set of property names that module's entry declares. */
function parseModulePropertiesById(content: string, fileName: string): Map<string, Set<string>> {
  const sourceFile = ts.createSourceFile(fileName, content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)

  let modulesArray: ts.ArrayLiteralExpression | null = null
  const visit = (node: ts.Node): void => {
    if (
      !modulesArray
      && ts.isVariableDeclaration(node)
      && ts.isIdentifier(node.name)
      && node.name.text === 'modules'
      && node.initializer
      && ts.isArrayLiteralExpression(node.initializer)
    ) {
      modulesArray = node.initializer
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  if (!modulesArray) throw new Error(`No exported "modules" array literal found in ${fileName}`)

  const byId = new Map<string, Set<string>>()
  for (const element of (modulesArray as ts.ArrayLiteralExpression).elements) {
    if (!ts.isObjectLiteralExpression(element)) {
      throw new Error(`Non-object module entry in ${fileName}`)
    }
    const names = new Set<string>()
    let moduleId: string | null = null
    for (const property of element.properties) {
      if (!ts.isPropertyAssignment(property)) continue
      const name = ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name)
        ? property.name.text
        : null
      if (!name) continue
      names.add(name)
      if (name === 'id' && ts.isStringLiteralLike(property.initializer)) {
        moduleId = property.initializer.text
      }
    }
    if (!moduleId) throw new Error(`Module entry without a literal id in ${fileName}`)
    byId.set(moduleId, names)
  }
  return byId
}

function restrictTo(names: Set<string>, allowed: readonly string[]): string[] {
  return allowed.filter((name) => names.has(name)).sort()
}

describe('module registry variant parity', () => {
  let enabledModules: ModuleEntry[]
  let mainVariant: Map<string, Set<string>>
  let runtimeVariant: Map<string, Set<string>>
  let appVariant: Map<string, Set<string>>

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'registry-parity-'))
    outputDir = path.join(tmpDir, 'app', '.mercato', 'generated')
    fs.mkdirSync(outputDir, { recursive: true })

    enabledModules = scaffoldFixture()
    const resolver = createMockResolver(enabledModules)
    const mainResult = await generateModuleRegistry({ resolver, quiet: true })
    const appResult = await generateModuleRegistryApp({ resolver, quiet: true })
    const cliResult = await generateModuleRegistryCli({ resolver, quiet: true })
    expect(mainResult.errors).toEqual([])
    expect(appResult.errors).toEqual([])
    expect(cliResult.errors).toEqual([])

    mainVariant = parseModulePropertiesById(readGenerated('modules.generated.ts'), 'modules.generated.ts')
    runtimeVariant = parseModulePropertiesById(
      readGenerated('modules.runtime.generated.ts'),
      'modules.runtime.generated.ts',
    )
    appVariant = parseModulePropertiesById(readGenerated('modules.app.generated.ts'), 'modules.app.generated.ts')
  })

  afterAll(() => {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('discovers the same module ids in every variant', () => {
    const ids = [...mainVariant.keys()].sort()
    expect(ids).toEqual(['bare', 'orders', 'shop', 'upgrade_actions'])
    expect([...runtimeVariant.keys()].sort()).toEqual(ids)
    expect([...appVariant.keys()].sort()).toEqual(ids)
  })

  it('preserves the method-specific legacy feature alternatives in the lazy runtime registry', () => {
    const metadata = { GET: { requireFeatures: ['sales.orders.view'], legacyRequireFeatures: [['catalog.view']] } }
    expect(readGenerated('modules.runtime.generated.ts')).toContain(JSON.stringify(metadata))
  })

  it.each(['orders', 'bare'])('main and app variants agree on the shared properties of "%s"', (moduleId) => {
    const main = mainVariant.get(moduleId)
    const app = appVariant.get(moduleId)
    expect(main).toBeDefined()
    expect(app).toBeDefined()
    expect(restrictTo(main!, SHARED_PROPERTIES)).toEqual(restrictTo(app!, SHARED_PROPERTIES))
  })

  it.each(['orders', 'bare'])('main and runtime variants agree on the shared properties of "%s"', (moduleId) => {
    const main = mainVariant.get(moduleId)
    const runtime = runtimeVariant.get(moduleId)
    expect(main).toBeDefined()
    expect(runtime).toBeDefined()
    expect(restrictTo(main!, SHARED_PROPERTIES)).toEqual(restrictTo(runtime!, SHARED_PROPERTIES))
  })

  it('carries every optional property for the fully-featured module', () => {
    expect(restrictTo(mainVariant.get('orders')!, SHARED_PROPERTIES)).toEqual([...SHARED_PROPERTIES].sort())
  })

  it('omits every optional property for the bare module', () => {
    expect(restrictTo(mainVariant.get('bare')!, SHARED_PROPERTIES)).toEqual(['customFieldSets', 'id', 'info'])
  })

  // The worker wiring reads `getCliModules()` — modules.cli.generated.ts — while the web tier
  // reads the app and bootstrap registries. A convention file that reaches only some of them is a
  // runtime that starts in some processes and not others, with nothing to say so.
  it('emits the module runtime only in server registries', () => {
    const carriesRuntime = SERVER_REGISTRY_FILES.map((fileName) => {
      const byId = parseModulePropertiesById(readGenerated(fileName), fileName)
      return [fileName, byId.get('orders')?.has('runtime'), byId.get('bare')?.has('runtime')]
    })

    expect(carriesRuntime).toEqual(SERVER_REGISTRY_FILES.map((fileName) => [fileName, true, false]))
    const otherArtifacts = fs.readdirSync(outputDir).filter((name) => name.endsWith('.ts') && !SERVER_REGISTRY_FILES.includes(name))
    for (const name of otherArtifacts) {
      expect(readGenerated(name)).not.toContain('modules/orders/runtime')
    }
  })

  it('typechecks and resolves runtime exports in every generated server registry', async () => {
    const generatedDir = path.join(path.dirname(outputDir), 'runtime-generated')
    const named = "export const runtime = { source: 'named', start: async () => {} }"
    const preferred = "export default { source: 'default', start: async () => {} }"
    const fixtures = {
      missing_runtime: null,
      named_runtime: named,
      default_runtime: preferred,
      both_runtimes: [named, preferred].join('\n'),
      falsy_runtime: [named, 'export default false'].join('\n'),
    }
    for (const [id, runtime] of Object.entries(fixtures)) {
      touchFile(appModulePath(id, 'index.ts'), `export const metadata = { id: '${id}' }\n`)
      if (runtime !== null) touchFile(appModulePath(id, 'runtime.ts'), runtime)
    }
    const resolver = createMockResolver(Object.keys(fixtures).map((id) => ({ id, from: '@app' })), generatedDir)
    const results = await generateModuleRegistries({ resolver, quiet: true })
    expect(results.map((result) => result.errors)).toEqual([[], [], []])

    const declarations = path.join(tmpDir, 'runtime-consumer.d.ts')
    touchFile(declarations, `
      declare module 'react' { export function createElement(): unknown }
      declare module '@open-mercato/shared/modules/registry' {
        export interface Module {
          id: string
          info?: { id?: string }
          runtime?: { start(): Promise<void> }
          customFieldSets?: unknown[]
          dashboardWidgets?: unknown[]
        }
        export function createLazyModuleSubscriber(): void
        export function createLazyModuleWorker(): void
      }
    `)
    const program = ts.createProgram([declarations, ...SERVER_REGISTRY_FILES.map((name) => path.join(generatedDir, name))], {
      strict: true,
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.Node16,
      rootDir: tmpDir,
      types: [],
    })
    const diagnostics = ts.getPreEmitDiagnostics(program)
    expect(diagnostics.map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'))).toEqual([])
    expect(program.emit().emitSkipped).toBe(false)

    for (const fileName of SERVER_REGISTRY_FILES) {
      const registryPath = path.join(generatedDir, fileName.replace(/\.ts$/, '.js'))
      const { modules }: { modules: { id: string; runtime?: { source: string } | false }[] } = require(registryPath)
      const byId = Object.fromEntries(modules.map((entry) => [entry.id, entry]))
      expect(byId.missing_runtime).not.toHaveProperty('runtime')
      expect(byId.named_runtime.runtime).toMatchObject({ source: 'named' })
      expect(byId.default_runtime.runtime).toMatchObject({ source: 'default' })
      expect(byId.both_runtimes.runtime).toMatchObject({ source: 'default' })
      const legacy = fileName === 'modules.generated.ts' || fileName === 'modules.runtime.generated.ts'
      expect(byId.falsy_runtime).toHaveProperty('runtime', legacy ? undefined : false)
    }
  })

  it('emits module-owned upgrade actions in every server registry when the consumer is registered', () => {
    const carriesUpgradeActions = SERVER_REGISTRY_FILES.map((fileName) => {
      const byId = parseModulePropertiesById(readGenerated(fileName), fileName)
      return [
        fileName,
        byId.get('orders')?.has('upgradeActions'),
        byId.get('shop')?.has('upgradeActions'),
        byId.get('bare')?.has('upgradeActions'),
      ]
    })

    expect(carriesUpgradeActions).toEqual(SERVER_REGISTRY_FILES.map((fileName) => [fileName, true, true, false]))
    expect(readGenerated('modules.cli.generated.ts')).toMatch(/import \* as UPGRADES_orders from ["']@open-mercato\/core\/modules\/orders\/upgrades["']/)
    expect(readGenerated('modules.cli.generated.ts')).toMatch(/import \* as UPGRADES_shop from ["'][./]*\/?.*modules\/shop\/upgrades["']/)
  })

  it('omits upgrade action registrations and imports when the installed consumer is disabled', async () => {
    const disabledOutputDir = path.join(path.dirname(outputDir), 'disabled-generated')
    fs.cpSync(outputDir, disabledOutputDir, { recursive: true })
    const resolver = createMockResolver(enabledModules.filter((entry) => entry.id !== 'upgrade_actions'), disabledOutputDir)
    const results = await generateModuleRegistries({ resolver, quiet: true })
    expect(results.map((result) => result.errors)).toEqual([[], [], []])

    for (const fileName of SERVER_REGISTRY_FILES) {
      const content = readGenerated(fileName, disabledOutputDir)
      const byId = parseModulePropertiesById(content, fileName)
      expect(byId.get('orders')?.has('upgradeActions')).toBe(false)
      expect(byId.get('shop')?.has('upgradeActions')).toBe(false)
      expect(byId.has('upgrade_actions')).toBe(false)
      expect(content).not.toMatch(/UPGRADES_|@open-mercato\/upgrade-actions/)
    }
  })

  it('keeps upgrade action handlers out of client, route-manifest and i18n artifacts', () => {
    const serverRegistries = new Set(SERVER_REGISTRY_FILES)
    const leaking = fs
      .readdirSync(outputDir)
      .filter((fileName) => fileName.endsWith('.ts') && !serverRegistries.has(fileName))
      .filter((fileName) => /modules\/(orders|shop)\/upgrades/.test(fs.readFileSync(path.join(outputDir, fileName), 'utf8')))
    expect(leaking).toEqual([])
  })

  it('does not renumber existing convention imports when a module adds upgrades.ts', () => {
    const content = readGenerated('modules.app.generated.ts')
    expect(content).toContain('UPGRADES_orders')
    expect(content).not.toMatch(/UPGRADES_orders_\d/)
  })

  describe('known, intentional divergences', () => {
    it('only the main variant carries eager api handlers and the cli entry point', () => {
      expect(mainVariant.get('orders')!.has('apis')).toBe(true)
      expect(mainVariant.get('orders')!.has('cli')).toBe(true)
      expect(appVariant.get('orders')!.has('apis')).toBe(false)
      expect(appVariant.get('orders')!.has('cli')).toBe(false)
    })

    it('the runtime variant carries api handlers but not the cli entry point', () => {
      expect(runtimeVariant.get('orders')!.has('apis')).toBe(true)
      expect(runtimeVariant.get('orders')!.has('cli')).toBe(false)
    })

    it('only the main and app variants carry dashboardWidgets, and only the app variant emits it unconditionally', () => {
      expect(mainVariant.get('bare')!.has('dashboardWidgets')).toBe(false)
      expect(appVariant.get('bare')!.has('dashboardWidgets')).toBe(true)
      expect(runtimeVariant.get('orders')!.has('dashboardWidgets')).toBe(false)
    })
  })
})
