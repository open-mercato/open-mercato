import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import type { PackageResolver, ModuleEntry } from '../../resolver'
import { generateModuleRegistry, generateModuleRegistryApp, generateModuleRegistryCli } from '../module-registry'

/**
 * The generator's output, not its helpers.
 *
 * A worker declaring `metadata.onJobAbandoned` makes the registry emit
 * `createLazyModuleWorkerAbandonHook(...)`, and the import for it used to be opted into per render
 * site. Forgetting it at one of the six sites produced a file referencing an undeclared name, which
 * type-checks nowhere and surfaces only at `build:app` — every unit test stayed green because no
 * fixture declared such a worker.
 *
 * These assertions are driven off the files the generators actually wrote, so a renderer added later
 * is covered without anyone remembering to extend this test.
 */

let tmpDir: string

function touchFile(filePath: string, content = ''): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, content)
}

function createMockResolver(dir: string, enabled: ModuleEntry[]): PackageResolver {
  const outputDir = path.join(dir, 'output', 'generated')
  fs.mkdirSync(outputDir, { recursive: true })
  return {
    isMonorepo: () => true,
    getRootDir: () => dir,
    getAppDir: () => path.join(dir, 'app'),
    getOutputDir: () => outputDir,
    getModulesConfigPath: () => path.join(dir, 'app', 'src', 'modules.ts'),
    discoverPackages: () => [],
    loadEnabledModules: () => enabled,
    getModulePaths: (entry: ModuleEntry) => ({
      appBase: path.join(dir, 'app', 'src', 'modules', entry.id),
      pkgBase: path.join(dir, 'packages', 'core', 'src', 'modules', entry.id),
    }),
    getModuleImportBase: (entry: ModuleEntry) => ({
      appBase: `@/modules/${entry.id}`,
      pkgBase: `@open-mercato/core/modules/${entry.id}`,
    }),
    getPackageOutputDir: () => outputDir,
    getPackageRoot: () => path.join(dir, 'packages', 'core'),
  }
}

function scaffoldWorkerModule(dir: string, modId: string, workerSource: string): void {
  touchFile(path.join(dir, 'packages', 'core', 'src', 'modules', modId, 'workers', 'sync.ts'), workerSource)
}

function generatedFiles(dir: string): Array<{ name: string; content: string }> {
  const outputDir = path.join(dir, 'output', 'generated')
  if (!fs.existsSync(outputDir)) return []
  return fs.readdirSync(outputDir)
    .filter((name) => name.endsWith('.ts'))
    .map((name) => ({ name, content: fs.readFileSync(path.join(outputDir, name), 'utf8') }))
}

const ABANDON_HOOK_FACTORY = 'createLazyModuleWorkerAbandonHook'
const CONCURRENCY_RESOLVER_FACTORY = 'createLazyModuleWorkerConcurrencyResolver'

const WORKER_WITH_DYNAMIC_CONCURRENCY = `
import { runActivity } from '../lib/activity-worker-handler'
const DEFAULT_CONCURRENCY = 5
const envConcurrency = process.env.WORKERS_DEMO_CONCURRENCY
export const metadata = {
  queue: 'demo-dynamic-queue',
  id: 'demo:dynamic-worker',
  concurrency: envConcurrency ? parseInt(envConcurrency, 10) : DEFAULT_CONCURRENCY,
}
export default async function handle() { return runActivity() }
`

const WORKER_WITH_HOOK = `
import { failAbandonedRun } from '../lib/abandoned-run'
export const metadata = {
  queue: 'demo-queue',
  id: 'demo:worker',
  concurrency: 2,
  onJobAbandoned: failAbandonedRun,
}
export default async function handle() {}
`

const WORKER_WITHOUT_HOOK = `
export const metadata = {
  queue: 'demo-queue',
  id: 'demo:worker',
  concurrency: 2,
}
export default async function handle() {}
`

async function generateAll(resolver: PackageResolver): Promise<void> {
  await generateModuleRegistry({ resolver, quiet: true })
  await generateModuleRegistryApp({ resolver, quiet: true })
  await generateModuleRegistryCli({ resolver, quiet: true })
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'generated-registry-imports-'))
})

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

describe('generated registries — emitted identifiers are imported', () => {
  it('imports the abandon-hook helper in every file that calls it', async () => {
    scaffoldWorkerModule(tmpDir, 'demo', WORKER_WITH_HOOK)
    const resolver = createMockResolver(tmpDir, [{ id: 'demo', from: 'pkg' } as ModuleEntry])

    await generateAll(resolver)

    const files = generatedFiles(tmpDir)
    const callers = files.filter(({ content }) => content.includes(`${ABANDON_HOOK_FACTORY}(`))
    // The fixture must actually exercise the path, or this test passes vacuously — which is exactly
    // how the missing import survived every existing suite.
    expect(callers.length).toBeGreaterThan(0)

    for (const { name, content } of callers) {
      expect(`${name}: ${content.includes(`import { `) && new RegExp(`import \\{[^}]*\\b${ABANDON_HOOK_FACTORY}\\b[^}]*\\} from`, 's').test(content)}`)
        .toBe(`${name}: true`)
    }
  })

  it('leaves output untouched for a module set whose workers declare no hook', async () => {
    scaffoldWorkerModule(tmpDir, 'demo', WORKER_WITHOUT_HOOK)
    const resolver = createMockResolver(tmpDir, [{ id: 'demo', from: 'pkg' } as ModuleEntry])

    await generateAll(resolver)

    for (const { name, content } of generatedFiles(tmpDir)) {
      expect(`${name}: ${content.includes(ABANDON_HOOK_FACTORY)}`).toBe(`${name}: false`)
      expect(`${name}: ${content.includes(CONCURRENCY_RESOLVER_FACTORY)}`).toBe(`${name}: false`)
    }
  })

  it('imports the runtime concurrency resolver in every file that calls it', async () => {
    scaffoldWorkerModule(tmpDir, 'demo', WORKER_WITH_DYNAMIC_CONCURRENCY)
    const resolver = createMockResolver(tmpDir, [{ id: 'demo', from: 'pkg' } as ModuleEntry])

    await generateAll(resolver)

    const files = generatedFiles(tmpDir)
    const callers = files.filter(({ content }) => content.includes(`${CONCURRENCY_RESOLVER_FACTORY}(`))
    expect(callers.length).toBeGreaterThan(0)

    for (const { name, content } of callers) {
      expect(`${name}: ${content.includes('concurrency: 1')}`).toBe(`${name}: true`)
      expect(`${name}: ${content.includes(`import { `) && new RegExp(`import \\{[^}]*\\b${CONCURRENCY_RESOLVER_FACTORY}\\b[^}]*\\} from`, 's').test(content)}`)
        .toBe(`${name}: true`)
    }
  })
})

describe('typed module API route authentication', () => {
  function writeAuthRoutes() {
    const api = path.join(tmpDir, 'packages', 'core', 'src', 'modules', 'test_auth', 'api')
    touchFile(path.join(api, 'portal', 'account.ts'), `
import type { CustomerAuthContext } from '@open-mercato/core/modules/customer_accounts/lib/customerAuth'
export const metadata = { GET: { requireAuth: 'customer' }, POST: { requireAuth: false } } as const
export function GET(_req: Request, _ctx: { customerAuth: CustomerAuthContext }) {}
export function POST() {}
`)
    touchFile(path.join(api, 'scim', 'route.ts'), `
export const metadata = { requireAuth: 'scim' } as const
export function GET() {}
`)
    touchFile(path.join(api, 'get', 'legacy.ts'), `
export const metadata = { requireAuth: 'custom' } as const
export default function handle() {}
`)
    return createMockResolver(tmpDir, [{ id: 'test_auth', from: '@open-mercato/core' }])
  }

  it('audits both layouts and the legacy method directory and preserves typed metadata in generation', async () => {
    const { auditApiRouteAuth } = await import('../module-registry')
    const resolver = writeAuthRoutes()
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      await expect(auditApiRouteAuth(resolver)).resolves.toEqual([
        { path: '/test_auth/legacy', method: 'GET', mode: 'custom' },
        { path: '/test_auth/portal/account', method: 'GET', mode: 'customer' },
        { path: '/test_auth/portal/account', method: 'POST', mode: false },
        { path: '/test_auth/scim', method: 'GET', mode: 'scim' },
      ])
      expect(generatedFiles(tmpDir)).toEqual([])
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('POST /test_auth/portal/account'))
      await generateModuleRegistry({ resolver, quiet: true })
      const runtime = generatedFiles(tmpDir).find((file) => file.name === 'modules.runtime.generated.ts')
      expect(runtime?.content).toMatch(/["']requireAuth["']:\s*["']customer["']/)
      expect(runtime?.content).toMatch(/["']requireAuth["']:\s*["']scim["']/)
      expect(runtime?.content).toMatch(/["']requireAuth["']:\s*["']custom["']/)
    } finally {
      warn.mockRestore()
    }
  })

  it('accepts a source-relative import of customer authentication', async () => {
    const { auditApiRouteAuth } = await import('../module-registry')
    const moduleRoot = path.join(tmpDir, 'packages', 'core', 'src', 'modules', 'customer_accounts')
    touchFile(path.join(moduleRoot, 'lib', 'customerAuth.ts'), 'export type CustomerAuthContext = { sub: string }')
    touchFile(path.join(moduleRoot, 'api', 'portal', 'account.ts'), `
import type { CustomerAuthContext } from '../../lib/customerAuth'
export const metadata = { requireAuth: 'customer' } as const
export function GET(_req: Request, _ctx: { customerAuth: CustomerAuthContext }) {}
`)
    const resolver = createMockResolver(tmpDir, [{ id: 'customer_accounts', from: '@open-mercato/core' }])
    await expect(auditApiRouteAuth(resolver)).resolves.toEqual([
      { path: '/customer_accounts/portal/account', method: 'GET', mode: 'customer' },
    ])
  })

  it.each([
    ["{requireAuth: 'customer'}", 'must import customer auth'],
    ["{requireAuth: 'scim', requireFeatures: ['staff.view']}", 'Staff authorization metadata'],
    ["{requireAuth: 'other'}", 'Invalid requireAuth'],
  ])('rejects invalid declarations during normal generation: %s', async (metadata, diagnostic) => {
    touchFile(path.join(tmpDir, 'packages', 'core', 'src', 'modules', 'test_auth', 'api', 'route.ts'), `
export const metadata = ${metadata}
export function GET() {}
`)
    const resolver = createMockResolver(tmpDir, [{ id: 'test_auth', from: '@open-mercato/core' }])
    await expect(generateModuleRegistry({ resolver, quiet: true })).rejects.toThrow(diagnostic)
  })
})
