import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { ModuleEntry, PackageResolver } from '../../resolver'
import { runGenerateWatchSuite } from '../../generate-watch-runner'
import { generateOpenApi, getOpenApiGeneratorDependencies, getOpenApiWatchInputs } from '../openapi'
import { generatedDerivedCrudRouteIndex } from '../form-sections'

describe('resolveOpenApiGeneratorProjectRoot', () => {
  it('resolves the monorepo root from a POSIX module URL', async () => {
    const { resolveOpenApiGeneratorProjectRoot } = await import('../openapi-paths')

    expect(
      resolveOpenApiGeneratorProjectRoot(
        'file:///Users/test/open-mercato/packages/cli/src/lib/generators/openapi.ts',
        { windows: false },
      )
    ).toBe('/Users/test/open-mercato')
  })

  it('resolves the monorepo root from a Windows module URL', async () => {
    const { resolveOpenApiGeneratorProjectRoot } = await import('../openapi-paths')

    expect(
      resolveOpenApiGeneratorProjectRoot(
        'file:///C:/open-mercato/packages/cli/src/lib/generators/openapi.ts',
        { windows: true }
      )
    ).toBe('C:\\open-mercato')
  })

  it('resolves Windows module URLs with POSIX separators when windows is false', async () => {
    const { resolveOpenApiGeneratorProjectRoot } = await import('../openapi-paths')

    expect(
      resolveOpenApiGeneratorProjectRoot(
        'file:///C:/open-mercato/packages/cli/src/lib/generators/openapi.ts',
        { windows: false }
      )
    ).toBe('/C:/open-mercato')
  })
})

describe('generateOpenApi', () => {
  let tmpDir: string

  const sharedGeneratorSource = `
export function buildOpenApiDocument(modules: any[], options: any) {
  const paths: Record<string, any> = {}
  for (const module of modules) {
    for (const api of module.apis ?? []) {
      const methods: Record<string, any> = {}
      for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) {
        if (typeof api.handlers[method] !== 'function') continue
        methods[method.toLowerCase()] = api.handlers.openApi?.[method] ?? {}
      }
      const key = api.path.replace(/\\[([^\\]]+)\\]/g, '{$1}')
      paths[key] = { ...paths[key], ...methods }
    }
  }
  return {
    openapi: '3.1.0',
    info: { title: options.title, version: options.version, description: options.description },
    servers: options.servers,
    paths,
  }
}
`

  function touchFile(filePath: string, content: string): void {
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    fs.writeFileSync(filePath, content)
  }

  function createMockResolver(enabled: ModuleEntry[]): PackageResolver {
    const outputDir = path.join(tmpDir, 'output', 'generated')
    fs.mkdirSync(outputDir, { recursive: true })

    return {
      isMonorepo: () => true,
      getRootDir: () => tmpDir,
      getAppDir: () => path.join(tmpDir, 'app'),
      getOutputDir: () => outputDir,
      getModulesConfigPath: () => path.join(tmpDir, 'app', 'src', 'modules.ts'),
      discoverPackages: () => [],
      loadEnabledModules: () => enabled,
      getModulePaths: (entry: ModuleEntry) => ({
        appBase: path.join(tmpDir, 'app', 'src', 'modules', entry.id),
        pkgBase: path.join(tmpDir, 'packages', 'core', 'src', 'modules', entry.id),
      }),
      getModuleImportBase: (entry: ModuleEntry) => ({
        appBase: `@/modules/${entry.id}`,
        pkgBase: `@open-mercato/core/modules/${entry.id}`,
      }),
      getPackageOutputDir: () => outputDir,
      getPackageRoot: (from?: string) => {
        if (!from || from === '@open-mercato/core') {
          return path.join(tmpDir, 'packages', 'core')
        }
        return path.join(tmpDir, 'packages', from.replace('@open-mercato/', ''))
      },
    }
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openapi-generator-test-'))
    touchFile(
      path.join(tmpDir, 'packages', 'shared', 'src', 'lib', 'openapi', 'generator.ts'),
      sharedGeneratorSource,
    )
    touchFile(path.join(tmpDir, 'package.json'), '{"private":true}\n')
    touchFile(path.join(tmpDir, 'yarn.lock'), '# test lockfile\n')
    touchFile(path.join(tmpDir, 'app', 'package.json'), '{"private":true}\n')
    touchFile(path.join(tmpDir, 'app', 'tsconfig.json'), '{"compilerOptions":{}}\n')
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('loads generated section-policy docs and fails closed when the qualified route cannot load', async () => {
    const resolver = createMockResolver([{ id: 'example', from: '@app' }])
    const outputDir = resolver.getOutputDir()
    const fileName = 'crud-form-section-route-0123456789abcdef.generated.ts'
    touchFile(path.join(outputDir, generatedDerivedCrudRouteIndex), JSON.stringify([{
      moduleId: 'example', routePath: '/example/records/section-policy', fileName, methods: ['PUT'],
    }]))
    const routePath = path.join(outputDir, fileName)
    touchFile(routePath, `
      export const metadata = { PUT: { requireAuth: true } }
      export const PUT = () => new Response()
      export const openApi = { PUT: { summary: 'Update the bound record', requestBody: { required: true } } }
    `)
    await generateOpenApi({ resolver, quiet: true })
    const generated = JSON.parse(fs.readFileSync(path.join(outputDir, 'openapi.generated.json'), 'utf8'))
    expect(generated.paths['/api/example/records/section-policy']).toEqual({
      put: { summary: 'Update the bound record', requestBody: { required: true } },
    })
    touchFile(routePath, "throw new Error('Cannot derive CrudForm section host: fixture qualifier failed')")
    await expect(generateOpenApi({ resolver, quiet: true })).rejects.toThrow(/fixture qualifier failed/)
  })

  it('watches transitive sources, including deleted inputs, without watching generated outputs', () => {
    const delegate = createMockResolver([{ id: 'demo', from: '@open-mercato/core' }])
    const packageGeneratedRoot = path.join(tmpDir, 'packages', 'core', 'generated')
    const resolver: PackageResolver = {
      ...delegate,
      getPackageOutputDir: () => packageGeneratedRoot,
    }
    const deletedSource = path.join(tmpDir, 'packages', 'shared', 'src', 'deleted-schema.ts')
    const source = path.join(tmpDir, 'packages', 'shared', 'src', 'schema.ts')
    const similarlyNamedSource = path.join(tmpDir, 'packages', 'core', 'generated-sources', 'schema.ts')
    touchFile(source, 'export const schema = {}')
    touchFile(path.join(resolver.getOutputDir(), 'openapi.generated.inputs.json'), JSON.stringify({
      version: 2,
      inputPaths: [
        source,
        path.join(resolver.getOutputDir(), 'entities.generated.ts'),
        path.join(packageGeneratedRoot, 'entities', 'demo', 'index.ts'),
        deletedSource,
        source,
        similarlyNamedSource,
      ],
    }))

    expect(getOpenApiWatchInputs(resolver)).toEqual(
      [deletedSource, source, similarlyNamedSource].sort((left, right) => left.localeCompare(right)),
    )
  })

  it('does not expose stale inputs from missing or invalid dependency manifests', () => {
    const resolver = createMockResolver([])
    const manifestPath = path.join(resolver.getOutputDir(), 'openapi.generated.inputs.json')
    expect(getOpenApiWatchInputs(resolver)).toEqual([])
    expect(getOpenApiGeneratorDependencies(resolver)).toBeNull()
    touchFile(manifestPath, '{')
    expect(getOpenApiWatchInputs(resolver)).toEqual([])
    touchFile(manifestPath, JSON.stringify({ version: 1, inputPaths: ['/stale.ts'] }))
    expect(getOpenApiWatchInputs(resolver)).toEqual([])
    touchFile(manifestPath, JSON.stringify({ version: 2, inputPaths: [123] }))
    expect(getOpenApiWatchInputs(resolver)).toEqual([])
    expect(getOpenApiGeneratorDependencies(resolver)).toBeNull()
    touchFile(manifestPath, JSON.stringify({ version: 2, inputPaths: [] }))
    expect(getOpenApiGeneratorDependencies(resolver)).toEqual([])
  })

  it('documents plain api files and legacy per-method files served by the route manifest', async () => {
    const pkgApi = path.join(tmpDir, 'packages', 'core', 'src', 'modules', 'demo', 'api')
    touchFile(path.join(pkgApi, 'records.ts'), [
      "import { after } from 'next/server'",
      "const deferredResponse = after(() => undefined)",
      "export const metadata = { GET: { requireAuth: true }, POST: { requireAuth: true } }",
      'export async function GET() { return new Response(String(deferredResponse)) }',
      'export async function POST() { return new Response("created") }',
      "export const openApi = { GET: { summary: 'list records' }, POST: { summary: 'create record' } }",
      '',
    ].join('\n'))
    touchFile(path.join(pkgApi, 'definitions', 'index.ts'), [
      "export const metadata = { path: '/demo/definitions', GET: { requireAuth: true } }",
      'export const GET = async () => new Response("definitions")',
      "export const openApi = { GET: { summary: 'list definitions' } }",
      '',
    ].join('\n'))
    touchFile(path.join(pkgApi, 'helpers.ts'), 'export const buildFilter = () => ({})\n')
    touchFile(path.join(pkgApi, 'get', 'locales.ts'), [
      "export const metadata = { path: '/demo/locales', requireAuth: true }",
      'const GET = async () => new Response("locales")',
      "export const openApi = { GET: { summary: 'list locales' } }",
      'export default GET',
      '',
    ].join('\n'))
    touchFile(path.join(pkgApi, 'put', 'locales.ts'), [
      "export const metadata = { path: '/demo/locales', requireAuth: true }",
      'export async function PUT() { return new Response("saved") }',
      "export const openApi = { PUT: { summary: 'save locales' } }",
      'export default PUT',
      '',
    ].join('\n'))

    const resolver = createMockResolver([{ id: 'demo', from: '@open-mercato/core' }])
    const result = await generateOpenApi({ resolver, quiet: true })
    expect(result.errors).toEqual([])

    const openApiDoc = JSON.parse(
      fs.readFileSync(path.join(resolver.getOutputDir(), 'openapi.generated.json'), 'utf8'),
    ) as { paths: Record<string, Record<string, { summary?: string }>> }

    expect(openApiDoc.paths['/api/demo/records']).toEqual({
      get: { summary: 'list records' },
      post: { summary: 'create record' },
    })
    expect(openApiDoc.paths['/api/demo/definitions']).toEqual({ get: { summary: 'list definitions' } })
    expect(openApiDoc.paths['/api/demo/locales']).toEqual({
      get: { summary: 'list locales' },
      put: { summary: 'save locales' },
    })
    expect(openApiDoc.paths['/api/demo/helpers']).toBeUndefined()
    expect(openApiDoc.paths['/api/demo/get/locales']).toBeUndefined()
  })

  it('keeps plain and legacy api files in the static fallback when bundling fails', async () => {
    const pkgApi = path.join(tmpDir, 'packages', 'core', 'src', 'modules', 'demo', 'api')
    touchFile(path.join(pkgApi, 'records.ts'), [
      "import { missing } from './does-not-exist'",
      'export async function GET() { return new Response(String(missing)) }',
      "export const openApi = { GET: { summary: 'list records' } }",
      '',
    ].join('\n'))
    touchFile(path.join(pkgApi, 'get', 'locales.ts'), [
      "export const metadata = { path: '/demo/locales' }",
      'export default async function handler() { return new Response("locales") }',
      '',
    ].join('\n'))
    touchFile(path.join(pkgApi, 'put', 'locales.ts'), [
      "export const metadata = { path: '/demo/locales' }",
      'export default async function handler() { return new Response("saved") }',
      '',
    ].join('\n'))

    const resolver = createMockResolver([{ id: 'demo', from: '@open-mercato/core' }])
    await generateOpenApi({ resolver, quiet: true })

    const openApiDoc = JSON.parse(
      fs.readFileSync(path.join(resolver.getOutputDir(), 'openapi.generated.json'), 'utf8'),
    ) as { paths: Record<string, Record<string, { summary?: string }>> }

    expect(openApiDoc.paths['/api/demo/records']?.get?.summary).toBe('list records')
    expect(Object.keys(openApiDoc.paths['/api/demo/locales'] ?? {}).sort()).toEqual(['get', 'put'])
  })

  it('lets app route files override package route files while preserving package-only routes', async () => {
    touchFile(
      path.join(tmpDir, 'packages', 'core', 'src', 'modules', 'demo', 'api', 'health', 'route.ts'),
      [
        'export async function GET() { return new Response("pkg-health") }',
        'export const openApi = {',
        "  GET: { summary: 'package health' }",
        '}',
        '',
      ].join('\n'),
    )
    touchFile(
      path.join(tmpDir, 'packages', 'core', 'src', 'modules', 'demo', 'api', 'details', 'route.ts'),
      [
        'export async function GET() { return new Response("pkg-details") }',
        'export const openApi = {',
        "  GET: { summary: 'package details' }",
        '}',
        '',
      ].join('\n'),
    )
    touchFile(
      path.join(tmpDir, 'app', 'src', 'modules', 'demo', 'api', 'health', 'route.ts'),
      [
        'export async function GET() { return new Response("app-health") }',
        'export const openApi = {',
        "  GET: { summary: 'app health' }",
        '}',
        '',
      ].join('\n'),
    )

    const resolver = createMockResolver([{ id: 'demo', from: '@open-mercato/core' }])
    const result = await generateOpenApi({ resolver, quiet: true })

    expect(result.errors).toEqual([])

    const generatedPath = path.join(tmpDir, 'output', 'generated', 'openapi.generated.json')
    const openApiDoc = JSON.parse(fs.readFileSync(generatedPath, 'utf8')) as {
      paths: Record<string, { get?: { summary?: string } }>
    }

    expect(openApiDoc.paths['/api/demo/health']?.get?.summary).toBe('app health')
    expect(openApiDoc.paths['/api/demo/details']?.get?.summary).toBe('package details')
  })

  it('uses the runtime metadata path for routes published outside their module prefix', async () => {
    touchFile(
      path.join(tmpDir, 'packages', 'core', 'src', 'modules', 'demo', 'api', 'policy', 'route.ts'),
      [
        'export async function POST() { return new Response() }',
        "export const metadata = { path: '/extensions/example/resolve', POST: { requireAuth: true } }",
        "export const openApi = { POST: { summary: 'resolve example policy' } }",
      ].join('\n'),
    )
    const resolver = createMockResolver([{ id: 'demo', from: '@open-mercato/core' }])
    const result = await generateOpenApi({ resolver, quiet: true })
    expect(result.errors).toEqual([])
    const generatedPath = path.join(tmpDir, 'output', 'generated', 'openapi.generated.json')
    const document = JSON.parse(fs.readFileSync(generatedPath, 'utf8')) as {
      paths: Record<string, { post?: { summary?: string } }>
    }
    expect(document.paths['/api/extensions/example/resolve']?.post?.summary).toBe('resolve example policy')
    expect(document.paths['/api/demo/policy']).toBeUndefined()
  })

  it('bundles from generated output and leaves the protected dependency cache untouched', async () => {
    const dependency = path.join(tmpDir, 'node_modules', 'openapi-fixture')
    touchFile(path.join(dependency, 'package.json'), '{"type":"module","exports":"./index.js"}')
    touchFile(path.join(dependency, 'index.js'), "export const summary = 'package health'\n")
    touchFile(
      path.join(tmpDir, 'packages', 'core', 'src', 'modules', 'demo', 'api', 'health', 'route.ts'),
      [
        "import { summary } from 'openapi-fixture'",
        'export async function GET() { return new Response("pkg-health") }',
        'export const openApi = { GET: { summary } }',
        '',
      ].join('\n'),
    )
    const dependencyCache = path.join(tmpDir, 'node_modules', '.cache')
    touchFile(dependencyCache, 'protected dependency cache')
    const resolver = createMockResolver([{ id: 'demo', from: '@open-mercato/core' }])

    const result = await generateOpenApi({ resolver, quiet: true })

    expect(result.errors).toEqual([])
    const openApiDoc = JSON.parse(
      fs.readFileSync(path.join(resolver.getOutputDir(), 'openapi.generated.json'), 'utf8'),
    ) as { paths: Record<string, { get?: { summary?: string } }> }
    expect(openApiDoc.paths['/api/demo/health']?.get?.summary).toBe('package health')
    expect(fs.readFileSync(dependencyCache, 'utf8')).toBe('protected dependency cache')
    expect(fs.readdirSync(resolver.getOutputDir()).filter((name) => name.startsWith('.openapi-'))).toEqual([])
  })

  it('keeps import attributes on external JSON imports so the bundle loads natively', async () => {
    const dependency = path.join(tmpDir, 'node_modules', 'openapi-json-fixture')
    touchFile(path.join(dependency, 'package.json'), '{"type":"module"}')
    touchFile(path.join(dependency, 'data.json'), '{"summary":"summary from json"}')
    touchFile(
      path.join(tmpDir, 'packages', 'core', 'src', 'modules', 'demo', 'api', 'health', 'route.ts'),
      [
        "import data from 'openapi-json-fixture/data.json' with { type: 'json' }",
        'export async function GET() { return new Response("pkg-health") }',
        'export const openApi = { GET: { summary: data.summary } }',
        '',
      ].join('\n'),
    )
    const resolver = createMockResolver([{ id: 'demo', from: '@open-mercato/core' }])

    const result = await generateOpenApi({ resolver, quiet: true })

    expect(result.errors).toEqual([])
    const openApiDoc = JSON.parse(
      fs.readFileSync(path.join(resolver.getOutputDir(), 'openapi.generated.json'), 'utf8'),
    ) as { paths: Record<string, { get?: { summary?: string } }> }
    expect(openApiDoc.paths['/api/demo/health']?.get?.summary).toBe('summary from json')
  })

  it('skips route discovery and bundling when all tracked inputs are unchanged', async () => {
    touchFile(
      path.join(tmpDir, 'packages', 'core', 'src', 'modules', 'demo', 'api', 'health', 'route.ts'),
      [
        'export async function GET() { return new Response("ok") }',
        "export const openApi = { GET: { summary: 'health' } }",
        '',
      ].join('\n'),
    )
    const resolver = createMockResolver([{ id: 'demo', from: '@open-mercato/core' }])

    await generateOpenApi({ resolver, quiet: true })
    const consoleSpy = jest.spyOn(console, 'log').mockImplementation()
    const result = await generateOpenApi({ resolver, quiet: false })

    const generatedPath = path.join(tmpDir, 'output', 'generated', 'openapi.generated.json')
    expect(result.filesWritten).toEqual([])
    expect(result.filesUnchanged).toEqual([generatedPath])
    expect(consoleSpy).toHaveBeenCalledWith(`[OpenAPI] Skipped (inputs unchanged): ${generatedPath}`)
    expect(consoleSpy).not.toHaveBeenCalledWith(expect.stringContaining('[OpenAPI] Found'))
    consoleSpy.mockRestore()
  })

  it('invalidates the early cache when a transitive route dependency changes', async () => {
    const moduleRoot = path.join(tmpDir, 'packages', 'core', 'src', 'modules', 'demo')
    const schemaPath = path.join(moduleRoot, 'schema.ts')
    touchFile(schemaPath, "export const summary = 'first schema'\n")
    touchFile(
      path.join(moduleRoot, 'api', 'health', 'route.ts'),
      [
        "import { summary } from '../../schema'",
        'export async function GET() { return new Response("ok") }',
        'export const openApi = { GET: { summary } }',
        '',
      ].join('\n'),
    )
    const resolver = createMockResolver([{ id: 'demo', from: '@open-mercato/core' }])
    await generateOpenApi({ resolver, quiet: true })
    expect(getOpenApiWatchInputs(resolver)).toEqual(expect.arrayContaining([schemaPath]))

    touchFile(schemaPath, "export const summary = 'second schema'\n")
    const result = await generateOpenApi({ resolver, quiet: true })
    const generatedPath = path.join(tmpDir, 'output', 'generated', 'openapi.generated.json')
    const openApiDoc = JSON.parse(fs.readFileSync(generatedPath, 'utf8')) as {
      paths: Record<string, { get?: { summary?: string } }>
    }

    expect(result.filesWritten).toEqual([generatedPath])
    expect(openApiDoc.paths['/api/demo/health']?.get?.summary).toBe('second schema')
  })

  it('cascades a selected entity producer into OpenAPI when its generated dependency changes', async () => {
    const resolver = createMockResolver([{ id: 'demo', from: '@app' }])
    const moduleRoot = path.join(resolver.getAppDir(), 'src', 'modules', 'demo')
    const entitiesFile = path.join(moduleRoot, 'data', 'entities.ts')
    const generatedInput = path.join(resolver.getOutputDir(), 'entities.ids.generated.ts')
    const generatedPath = path.join(resolver.getOutputDir(), 'openapi.generated.json')
    touchFile(entitiesFile, 'export class SalesOrder { id!: string }\n')
    touchFile(
      path.join(moduleRoot, 'api', 'route.ts'),
      [
        `import { E } from ${JSON.stringify(generatedInput)}`,
        'export async function GET() { return new Response("ok") }',
        "export const openApi = { GET: { summary: Object.keys(E.demo).sort().join(', ') } }",
      ].join('\n'),
    )
    await runGenerateWatchSuite(true, {
      mode: 'incremental',
      groups: ['entity-ids', 'openapi'],
      registryOutputs: [],
      changes: [],
      reasons: [],
    }, resolver)
    const initialDocument = JSON.parse(fs.readFileSync(generatedPath, 'utf8')) as {
      paths: Record<string, { get?: { summary?: string } }>
    }
    expect(initialDocument.paths['/api/demo']?.get?.summary).toBe('sales_order')
    expect(getOpenApiWatchInputs(resolver)).not.toContain(generatedInput)
    expect(getOpenApiGeneratorDependencies(resolver)).toContain(generatedInput)

    touchFile(entitiesFile, 'export class SalesOrder { id!: string }\nexport class SalesLine { id!: string }\n')
    await runGenerateWatchSuite(true, {
      mode: 'incremental',
      groups: ['entity-ids'],
      registryOutputs: [],
      changes: [],
      reasons: [],
    }, resolver)
    const updatedDocument = JSON.parse(fs.readFileSync(generatedPath, 'utf8')) as {
      paths: Record<string, { get?: { summary?: string } }>
    }
    expect(updatedDocument.paths['/api/demo']?.get?.summary).toBe('sales_line, sales_order')
  })

  it('invalidates the early cache when enabled modules change', async () => {
    touchFile(
      path.join(tmpDir, 'packages', 'core', 'src', 'modules', 'first', 'api', 'route.ts'),
      "export async function GET() {}\nexport const openApi = { GET: { summary: 'first' } }\n",
    )
    touchFile(
      path.join(tmpDir, 'packages', 'core', 'src', 'modules', 'second', 'api', 'route.ts'),
      "export async function GET() {}\nexport const openApi = { GET: { summary: 'second' } }\n",
    )
    let enabled: ModuleEntry[] = [{ id: 'first', from: '@open-mercato/core' }]
    const delegate = createMockResolver(enabled)
    const resolver: PackageResolver = {
      ...delegate,
      loadEnabledModules: () => enabled,
    }
    await generateOpenApi({ resolver, quiet: true })

    enabled = [{ id: 'second', from: '@open-mercato/core' }]
    await generateOpenApi({ resolver, quiet: true })
    const generatedPath = path.join(tmpDir, 'output', 'generated', 'openapi.generated.json')
    const openApiDoc = JSON.parse(fs.readFileSync(generatedPath, 'utf8')) as {
      paths: Record<string, unknown>
    }

    expect(openApiDoc.paths['/api/first']).toBeUndefined()
    expect(openApiDoc.paths['/api/second']).toBeDefined()
  })

  it('rebuilds when the generated document is missing or tampered with', async () => {
    touchFile(
      path.join(tmpDir, 'packages', 'core', 'src', 'modules', 'demo', 'api', 'health', 'route.ts'),
      "export async function GET() {}\nexport const openApi = { GET: { summary: 'health' } }\n",
    )
    const resolver = createMockResolver([{ id: 'demo', from: '@open-mercato/core' }])
    const generatedPath = path.join(tmpDir, 'output', 'generated', 'openapi.generated.json')
    await generateOpenApi({ resolver, quiet: true })

    fs.unlinkSync(generatedPath)
    const restored = await generateOpenApi({ resolver, quiet: true })
    expect(restored.filesWritten).toEqual([generatedPath])

    fs.writeFileSync(generatedPath, '{"tampered":true}')
    const repaired = await generateOpenApi({ resolver, quiet: true })
    expect(repaired.filesWritten).toEqual([generatedPath])
    expect(JSON.parse(fs.readFileSync(generatedPath, 'utf8'))).toHaveProperty('openapi', '3.1.0')
  })

  it('invalidates the early cache when the generated server URL changes', async () => {
    const originalAppUrl = process.env.NEXT_PUBLIC_APP_URL
    touchFile(
      path.join(tmpDir, 'packages', 'core', 'src', 'modules', 'demo', 'api', 'route.ts'),
      "export async function GET() {}\nexport const openApi = { GET: { summary: 'demo' } }\n",
    )
    const resolver = createMockResolver([{ id: 'demo', from: '@open-mercato/core' }])
    const generatedPath = path.join(tmpDir, 'output', 'generated', 'openapi.generated.json')

    try {
      process.env.NEXT_PUBLIC_APP_URL = 'https://first.example.test'
      await generateOpenApi({ resolver, quiet: true })
      process.env.NEXT_PUBLIC_APP_URL = 'https://second.example.test'
      const result = await generateOpenApi({ resolver, quiet: true })
      const openApiDoc = JSON.parse(fs.readFileSync(generatedPath, 'utf8')) as {
        servers: Array<{ url: string }>
      }

      expect(result.filesWritten).toEqual([generatedPath])
      expect(openApiDoc.servers[0]?.url).toBe('https://second.example.test')
    } finally {
      if (originalAppUrl === undefined) delete process.env.NEXT_PUBLIC_APP_URL
      else process.env.NEXT_PUBLIC_APP_URL = originalAppUrl
    }
  })

  it('keeps bundled schemas when a route statically imports a next/* export the stub does not list', async () => {
    touchFile(
      path.join(tmpDir, 'packages', 'core', 'src', 'modules', 'demo', 'api', 'badge', 'route.ts'),
      [
        "import { ImageResponse } from 'next/og'",
        "import { NextResponse } from 'next/server'",
        'export async function GET() { return new ImageResponse(null as any) }',
        'export async function POST() { return NextResponse.json({ ok: true }) }',
        "export const openApi = { GET: { summary: 'badge image' }, POST: { summary: 'badge json' } }",
        '',
      ].join('\n'),
    )
    touchFile(
      path.join(tmpDir, 'packages', 'core', 'src', 'modules', 'demo', 'api', 'health', 'route.ts'),
      [
        'export async function GET() { return new Response("ok") }',
        "export const openApi = { GET: { summary: 'health', requestBody: { required: true } } }",
        '',
      ].join('\n'),
    )
    const resolver = createMockResolver([{ id: 'demo', from: '@open-mercato/core' }])

    const result = await generateOpenApi({ resolver, quiet: true })

    expect(result.errors).toEqual([])
    const openApiDoc = JSON.parse(
      fs.readFileSync(path.join(resolver.getOutputDir(), 'openapi.generated.json'), 'utf8'),
    ) as { paths: Record<string, Record<string, { summary?: string; requestBody?: unknown }>> }
    expect(openApiDoc.paths['/api/demo/badge']?.get?.summary).toBe('badge image')
    expect(openApiDoc.paths['/api/demo/badge']?.post?.summary).toBe('badge json')
    expect(openApiDoc.paths['/api/demo/health']?.get?.requestBody).toEqual({ required: true })
  })

  it('names the failing route file by its path when bundling fails', async () => {
    const moduleRoot = path.join(tmpDir, 'packages', 'core', 'src', 'modules', 'demo')
    touchFile(path.join(moduleRoot, 'schema.ts'), "export const summary = 'demo'\n")
    touchFile(
      path.join(moduleRoot, 'api', 'broken', 'route.ts'),
      [
        "import { missingExport } from '../../schema'",
        'export async function GET() { return new Response(String(missingExport)) }',
        '',
      ].join('\n'),
    )
    const resolver = createMockResolver([{ id: 'demo', from: '@open-mercato/core' }])
    const consoleSpy = jest.spyOn(console, 'log').mockImplementation()
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation()

    try {
      await generateOpenApi({ resolver, quiet: false })
      const messages = consoleSpy.mock.calls.map(([message]) => String(message))
      expect(messages).toContainEqual(expect.stringContaining(
        `(${path.join('packages', 'core', 'src', 'modules', 'demo', 'api', 'broken', 'route.ts')})`,
      ))
    } finally {
      consoleSpy.mockRestore()
      warnSpy.mockRestore()
    }
  })

  it('does not cache a static fallback after a bundle failure', async () => {
    touchFile(
      path.join(tmpDir, 'packages', 'core', 'src', 'modules', 'demo', 'api', 'route.ts'),
      "export async function GET() {}\nexport const openApi = { GET: { summary: 'demo' } }\n",
    )
    const resolver = createMockResolver([{ id: 'demo', from: '@open-mercato/core' }])
    const generatorPath = path.join(tmpDir, 'packages', 'shared', 'src', 'lib', 'openapi', 'generator.ts')
    const manifestPath = path.join(tmpDir, 'output', 'generated', 'openapi.generated.inputs.json')
    await generateOpenApi({ resolver, quiet: true })

    fs.unlinkSync(generatorPath)
    const consoleSpy = jest.spyOn(console, 'log').mockImplementation()
    await generateOpenApi({ resolver, quiet: false })
    await generateOpenApi({ resolver, quiet: false })

    expect(consoleSpy.mock.calls.filter(([message]) =>
      typeof message === 'string' && message.startsWith('[OpenAPI] Found'),
    )).toHaveLength(2)
    expect(fs.existsSync(manifestPath)).toBe(false)
    expect(getOpenApiWatchInputs(resolver)).toEqual([])
    consoleSpy.mockRestore()
  })
})
