/**
 * @jest-environment node
 *
 * Regression guard for #7361: standalone worker/CLI processes bootstrap through
 * `loadBootstrapData` / `bootstrapFromAppRoot`, never through the Next.js API catch-all
 * dispatcher, so `api-routes.generated.ts` must be loaded (outside the shared bootstrap
 * graph) and registered into `getApiRouteManifests()`.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const mockBuild = jest.fn()
const mockStop = jest.fn(async () => undefined)

jest.mock('esbuild', () => ({
  build: (...args: unknown[]) => mockBuild(...args),
  stop: () => mockStop(),
}))

import { loadBootstrapData } from '../dynamicLoader'
import { registerTelemetryRuntime } from '../../telemetry/runtime'

const baseGeneratedExports: Record<string, string> = {
  'entities.ids.generated.mjs': 'exports.E = {}\n',
  'modules.cli.generated.mjs': 'exports.modules = []\n',
  'entities.generated.mjs': 'exports.entities = []\n',
  'di.generated.mjs': 'exports.diRegistrars = []\n',
}

const baseGeneratedNames = [
  'entities.ids.generated.ts',
  'modules.cli.generated.ts',
  'entities.generated.ts',
  'di.generated.ts',
]

function createAppFixture(withApiRoutes: boolean): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'open-mercato-dynamic-loader-api-routes-'))
  const generatedDir = path.join(root, '.mercato', 'generated')
  fs.mkdirSync(generatedDir, { recursive: true })
  fs.writeFileSync(
    path.join(root, 'tsconfig.json'),
    JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'ESNext' } }),
  )
  for (const name of baseGeneratedNames) {
    fs.writeFileSync(path.join(generatedDir, name), '// generated fixture\n')
  }
  if (withApiRoutes) {
    fs.writeFileSync(path.join(generatedDir, 'api-routes.generated.ts'), '// api routes fixture\n')
  }
  return root
}

describe('loadBootstrapData api-routes.generated loading (#7361)', () => {
  const tempRoots: string[] = []

  beforeEach(() => {
    mockBuild.mockReset()
    mockStop.mockReset()
    mockStop.mockResolvedValue(undefined)
  })

  afterEach(() => {
    for (const root of tempRoots.splice(0)) {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('loads api-routes.generated.ts in its own code-split bundle outside the shared bootstrap build', async () => {
    const appRoot = createAppFixture(true)
    tempRoots.push(appRoot)

    mockBuild.mockImplementation(async ({ outfile, outdir, entryPoints, splitting }: {
      outfile?: string
      outdir?: string
      entryPoints?: Array<{ in: string; out: string }>
      splitting?: boolean
    }) => {
      const outputs: Record<string, object> = {}
      const isApiRoutesBuild = (entryPoints ?? []).length === 1 && entryPoints![0].out === 'api-routes.generated'
      if (isApiRoutesBuild) {
        expect(splitting).toBe(true)
        expect(path.basename(outdir!)).toBe('api-routes-worker')
        const entryOutfile = path.join(outdir!, 'api-routes.generated.mjs')
        fs.writeFileSync(
          entryOutfile,
          'exports.apiRoutes = [{ moduleId: "customers", kind: "route-file", path: "/customers/people", methods: ["GET"], load: async () => ({}) }]\n',
        )
        outputs[entryOutfile] = {}
        return { metafile: { inputs: {}, outputs } }
      }
      if (outfile) {
        fs.writeFileSync(outfile, baseGeneratedExports[path.basename(outfile)] ?? '')
        outputs[outfile] = {}
        return { metafile: { inputs: {}, outputs } }
      }
      for (const entry of entryPoints ?? []) {
        const entryOutfile = path.join(outdir!, `${entry.out}.mjs`)
        fs.writeFileSync(entryOutfile, baseGeneratedExports[path.basename(entryOutfile)] ?? '')
        outputs[entryOutfile] = {}
      }
      return { metafile: { inputs: {}, outputs } }
    })

    const data = await loadBootstrapData(appRoot)

    expect(data.apiRoutes).toHaveLength(1)
    expect(data.apiRoutes?.[0]).toMatchObject({
      moduleId: 'customers',
      kind: 'route-file',
      path: '/customers/people',
      methods: ['GET'],
    })
    const entryLists = mockBuild.mock.calls.map(([options]) =>
      (options.entryPoints as Array<string | { out: string }>).map((entry) => (typeof entry === 'string' ? path.basename(entry) : entry.out)),
    )
    const modulesEntries = entryLists.find((entries) => entries.includes('modules.cli.generated.ts'))
    expect(modulesEntries).toBeDefined()
    expect(modulesEntries).not.toContain('api-routes.generated')
    expect(entryLists.filter((entries) => entries.includes('api-routes.generated'))).toEqual([['api-routes.generated']])
  })

  it('returns an empty apiRoutes array when api-routes.generated.ts is absent', async () => {
    const appRoot = createAppFixture(false)
    tempRoots.push(appRoot)

    mockBuild.mockImplementation(async ({ outfile, outdir, entryPoints }: {
      outfile?: string
      outdir?: string
      entryPoints?: Array<{ in: string; out: string }>
    }) => {
      const outputs: Record<string, object> = {}
      if (outfile) {
        fs.writeFileSync(outfile, baseGeneratedExports[path.basename(outfile)] ?? '')
        outputs[outfile] = {}
        return { metafile: { inputs: {}, outputs } }
      }
      for (const entry of entryPoints ?? []) {
        const entryOutfile = path.join(outdir!, `${entry.out}.mjs`)
        fs.writeFileSync(entryOutfile, baseGeneratedExports[path.basename(entryOutfile)] ?? '')
        outputs[entryOutfile] = {}
      }
      return { metafile: { inputs: {}, outputs } }
    })

    const data = await loadBootstrapData(appRoot)

    expect(data.apiRoutes).toEqual([])
    expect(mockBuild.mock.calls.some(([options]) =>
      (options.entryPoints as Array<string | { out: string }>).some((entry) => typeof entry !== 'string' && entry.out === 'api-routes.generated'),
    )).toBe(false)
  })

  it('reports and falls back to empty apiRoutes when api-routes.generated.ts fails to compile', async () => {
    const appRoot = createAppFixture(true)
    tempRoots.push(appRoot)
    const compileError = new Error('broken app route')
    const reportError = jest.fn()
    const unregisterTelemetry = registerTelemetryRuntime({
      canUseGlobalTracePropagation: () => false,
      captureTraceContext: () => ({}),
      continueTrace: (_carrier, _name, fn) => fn(),
      recordHttpDuration: () => undefined,
      reportError,
      shutdown: async () => undefined,
    })

    mockBuild.mockImplementation(async ({ outfile, outdir, entryPoints }: {
      outfile?: string
      outdir?: string
      entryPoints?: Array<{ in: string; out: string }>
    }) => {
      if ((entryPoints ?? []).length === 1 && entryPoints![0].out === 'api-routes.generated') {
        throw compileError
      }
      const outputs: Record<string, object> = {}
      if (outfile) {
        fs.writeFileSync(outfile, baseGeneratedExports[path.basename(outfile)] ?? '')
        outputs[outfile] = {}
        return { metafile: { inputs: {}, outputs } }
      }
      for (const entry of entryPoints ?? []) {
        const entryOutfile = path.join(outdir!, `${entry.out}.mjs`)
        fs.writeFileSync(entryOutfile, baseGeneratedExports[path.basename(entryOutfile)] ?? '')
        outputs[entryOutfile] = {}
      }
      return { metafile: { inputs: {}, outputs } }
    })

    try {
      const data = await loadBootstrapData(appRoot)
      expect(data.modules).toEqual([])
      expect(data.apiRoutes).toEqual([])
      expect(reportError).toHaveBeenCalledWith(compileError, {
        module: 'shared',
        code: 'shared.api_routes_load_failed',
      })
    } finally {
      unregisterTelemetry()
    }
  })

  it('coerces non-array apiRoutes exports to an empty array', async () => {
    const appRoot = createAppFixture(true)
    tempRoots.push(appRoot)

    mockBuild.mockImplementation(async ({ outfile, outdir, entryPoints }: {
      outfile?: string
      outdir?: string
      entryPoints?: Array<{ in: string; out: string }>
    }) => {
      const outputs: Record<string, object> = {}
      if ((entryPoints ?? []).length === 1 && entryPoints![0].out === 'api-routes.generated') {
        const entryOutfile = path.join(outdir!, 'api-routes.generated.mjs')
        fs.writeFileSync(entryOutfile, 'exports.apiRoutes = "not-an-array"\n')
        outputs[entryOutfile] = {}
        return { metafile: { inputs: {}, outputs } }
      }
      if (outfile) {
        fs.writeFileSync(outfile, baseGeneratedExports[path.basename(outfile)] ?? '')
        outputs[outfile] = {}
        return { metafile: { inputs: {}, outputs } }
      }
      for (const entry of entryPoints ?? []) {
        const entryOutfile = path.join(outdir!, `${entry.out}.mjs`)
        fs.writeFileSync(entryOutfile, baseGeneratedExports[path.basename(entryOutfile)] ?? '')
        outputs[entryOutfile] = {}
      }
      return { metafile: { inputs: {}, outputs } }
    })

    const data = await loadBootstrapData(appRoot)

    expect(data.apiRoutes).toEqual([])
  })

  it('reuses the cached code-split bundle on a subsequent unchanged load', async () => {
    const appRoot = createAppFixture(true)
    tempRoots.push(appRoot)

    mockBuild.mockImplementation(async ({ outfile, outdir, entryPoints }: {
      outfile?: string
      outdir?: string
      entryPoints?: Array<{ in: string; out: string }>
    }) => {
      const outputs: Record<string, object> = {}
      const isApiRoutesBuild = (entryPoints ?? []).length === 1 && entryPoints![0].out === 'api-routes.generated'
      if (isApiRoutesBuild) {
        const entryOutfile = path.join(outdir!, 'api-routes.generated.mjs')
        fs.writeFileSync(
          entryOutfile,
          'exports.apiRoutes = [{ moduleId: "customers", kind: "route-file", path: "/customers/people", methods: ["GET"], load: async () => ({}) }]\n',
        )
        outputs[entryOutfile] = {}
        return { metafile: { inputs: {}, outputs } }
      }
      if (outfile) {
        fs.writeFileSync(outfile, baseGeneratedExports[path.basename(outfile)] ?? '')
        outputs[outfile] = {}
        return { metafile: { inputs: {}, outputs } }
      }
      for (const entry of entryPoints ?? []) {
        const entryOutfile = path.join(outdir!, `${entry.out}.mjs`)
        fs.writeFileSync(entryOutfile, baseGeneratedExports[path.basename(entryOutfile)] ?? '')
        outputs[entryOutfile] = {}
      }
      return { metafile: { inputs: {}, outputs } }
    })

    const first = await loadBootstrapData(appRoot)
    expect(first.apiRoutes).toHaveLength(1)
    mockBuild.mockClear()

    const second = await loadBootstrapData(appRoot)
    expect(second.apiRoutes).toHaveLength(1)
    expect(mockBuild).not.toHaveBeenCalled()
  })

  it('deduplicates concurrent api-routes.generated builds and records chunk metadata', async () => {
    const appRoot = createAppFixture(true)
    tempRoots.push(appRoot)
    let apiBuilds = 0
    let staleChunkPath = ''

    mockBuild.mockImplementation(async ({ outfile, outdir, entryPoints }: {
      outfile?: string
      outdir?: string
      entryPoints?: Array<{ in: string; out: string }>
    }) => {
      const outputs: Record<string, object> = {}
      const isApiRoutesBuild = (entryPoints ?? []).length === 1 && entryPoints![0].out === 'api-routes.generated'
      if (isApiRoutesBuild) {
        apiBuilds += 1
        await new Promise((resolve) => setTimeout(resolve, 25))
        const entryOutfile = path.join(outdir!, 'api-routes.generated.mjs')
        const chunkDir = path.join(outdir!, 'chunks')
        fs.mkdirSync(chunkDir, { recursive: true })
        const chunkOutfile = path.join(chunkDir, 'chunk-HELPER.mjs')
        staleChunkPath = path.join(chunkDir, 'chunk-STALE.mjs')
        fs.writeFileSync(chunkOutfile, 'export const helper = true\n')
        fs.writeFileSync(staleChunkPath, 'export const stale = true\n')
        const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000)
        fs.utimesSync(staleChunkPath, eightDaysAgo, eightDaysAgo)
        fs.writeFileSync(
          entryOutfile,
          'exports.apiRoutes = [{ moduleId: "customers", kind: "route-file", path: "/customers/people", methods: ["GET"], load: async () => ({}) }]\n',
        )
        outputs[path.relative(appRoot, entryOutfile)] = {}
        outputs[path.relative(appRoot, chunkOutfile)] = {}
        return { metafile: { inputs: {}, outputs } }
      }
      if (outfile) {
        fs.writeFileSync(outfile, baseGeneratedExports[path.basename(outfile)] ?? '')
        outputs[outfile] = {}
        return { metafile: { inputs: {}, outputs } }
      }
      for (const entry of entryPoints ?? []) {
        const entryOutfile = path.join(outdir!, `${entry.out}.mjs`)
        fs.writeFileSync(entryOutfile, baseGeneratedExports[path.basename(entryOutfile)] ?? '')
        outputs[entryOutfile] = {}
      }
      return { metafile: { inputs: {}, outputs } }
    })

    const [first, second] = await Promise.all([
      loadBootstrapData(appRoot),
      loadBootstrapData(appRoot),
    ])

    expect(apiBuilds).toBe(1)
    expect(first.apiRoutes).toHaveLength(1)
    expect(second.apiRoutes).toHaveLength(1)
    const meta = JSON.parse(
      fs.readFileSync(path.join(appRoot, '.mercato', 'generated', 'api-routes-worker', 'api-routes.generated.mjs.cache.json'), 'utf8'),
    )
    expect(meta.chunks).toEqual(['chunks/chunk-HELPER.mjs'])
    expect(fs.existsSync(staleChunkPath)).toBe(false)
  })

  it('keeps splitting enabled for api-routes.generated when OM_DYNAMIC_LOADER_SHARED_CHUNKS=0', async () => {
    const appRoot = createAppFixture(true)
    tempRoots.push(appRoot)
    const previous = process.env.OM_DYNAMIC_LOADER_SHARED_CHUNKS
    process.env.OM_DYNAMIC_LOADER_SHARED_CHUNKS = '0'

    mockBuild.mockImplementation(async ({ outfile, outdir, entryPoints, splitting }: {
      outfile?: string
      outdir?: string
      entryPoints?: Array<{ in: string; out: string }>
      splitting?: boolean
    }) => {
      if (outfile) {
        fs.writeFileSync(outfile, baseGeneratedExports[path.basename(outfile)] ?? '')
        return { metafile: { inputs: {}, outputs: {} } }
      }
      expect(entryPoints?.map((entry) => entry.out)).toEqual(['api-routes.generated'])
      expect(splitting).toBe(true)
      const entryOutfile = path.join(outdir!, 'api-routes.generated.mjs')
      fs.writeFileSync(entryOutfile, 'exports.apiRoutes = []\n')
      return { metafile: { inputs: {}, outputs: { [path.relative(appRoot, entryOutfile)]: {} } } }
    })

    try {
      const data = await loadBootstrapData(appRoot)
      expect(data.apiRoutes).toEqual([])
    } finally {
      if (previous === undefined) delete process.env.OM_DYNAMIC_LOADER_SHARED_CHUNKS
      else process.env.OM_DYNAMIC_LOADER_SHARED_CHUNKS = previous
    }
  })
})
