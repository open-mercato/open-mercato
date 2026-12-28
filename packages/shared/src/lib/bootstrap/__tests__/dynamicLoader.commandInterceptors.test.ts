/**
 * @jest-environment node
 *
 * Regression guard for #4327: the CLI/queue-worker bootstrap path
 * (loadBootstrapData) must load command-interceptors.generated.ts and expose
 * `commandInterceptorEntries` in its BootstrapData. The interceptor registry is
 * per-process, so a worker that omits the field silently no-ops every command
 * interceptor while the Next.js runtime applies them — split behavior between
 * web and queued execution of the same command.
 *
 * The test authors both the generated .ts sources and fresh compiled .mjs
 * siblings, so compileAndImport takes its cache path and never invokes esbuild.
 * The .mjs stubs use module.exports because Jest's CJS runtime handles the
 * dynamic import() and does not transform .mjs files; the loader consumes the
 * named exports identically either way.
 *
 * The third case guards #4491: the compatibility fallback to an empty list must
 * stay silent for an absent registry, but must report a registry that exists and
 * fails to load — otherwise the #4327 condition can recur with no diagnostics.
 */
jest.mock('../../logger', () => {
  const logger = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    child: () => logger,
  }
  return { createLogger: () => logger }
})

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createLogger } from '../../logger'
import crypto from 'node:crypto'
import { loadBootstrapData } from '../dynamicLoader'
import { createBootstrap, resetBootstrapState } from '../factory'
import { getApiInterceptorsForRoute, registerApiInterceptors } from '../../crud/interceptor-registry'

const mockedLogger = createLogger('shared') as unknown as {
  debug: jest.Mock
  error: jest.Mock
}

const GENERATED_MODULES: Record<string, { ts: string; compiled: string }> = {
  'entities.ids.generated': { ts: 'export const E = {}', compiled: 'module.exports = { E: {} }' },
  'modules.cli.generated': { ts: 'export const modules = []', compiled: 'module.exports = { modules: [] }' },
  'entities.generated': { ts: 'export const entities = []', compiled: 'module.exports = { entities: [] }' },
  'di.generated': { ts: 'export const diRegistrars = []', compiled: 'module.exports = { diRegistrars: [] }' },
  'command-interceptors.generated': {
    ts: 'export const commandInterceptorEntries = []',
    compiled: `module.exports = { commandInterceptorEntries: [
      { moduleId: 'example', interceptors: [{ id: 'example.adjust-probability' }] },
    ] }`,
  },
  'interceptors.generated': {
    ts: 'export const interceptorEntries = []',
    compiled: `module.exports = { interceptorEntries: [
      {
        moduleId: 'example',
        interceptors: [{
          id: 'example.scope-deals',
          targetRoute: 'customers/deals',
          methods: ['GET'],
          before: async () => ({ ok: true, modifiedQuery: { ownerUserId: 'caller-1' } }),
        }],
      },
    ] }`,
  },
}

const APP_TSCONFIG = JSON.stringify({
  compilerOptions: {
    experimentalDecorators: true,
    emitDecoratorMetadata: true,
    useDefineForClassFields: false,
    target: 'ES2022',
  },
})

function hash(content: string): string {
  return crypto.createHash('sha256').update(content).digest('hex')
}

function writeGeneratedModule(generatedDir: string, baseName: string, source: { ts: string; compiled: string }) {
  const sourcePath = path.join(generatedDir, `${baseName}.ts`)
  const compiledPath = path.join(generatedDir, `${baseName}.mjs`)
  const sourceRelativePath = path.relative(
    path.dirname(path.dirname(generatedDir)),
    sourcePath,
  ).split(path.sep).join('/')
  fs.writeFileSync(sourcePath, source.ts)
  fs.writeFileSync(compiledPath, source.compiled)
  fs.writeFileSync(`${compiledPath}.cache.json`, JSON.stringify({
    version: 6,
    buildId: 'seeded-build',
    inputHash: hash(JSON.stringify({
      version: 6,
      sourceHash: hash(source.ts),
      tsconfigHashes: {
        'tsconfig.json': hash(APP_TSCONFIG),
      },
    })),
    outputHash: hash(source.compiled),
    dependencies: {
      [sourceRelativePath]: hash(source.ts),
    },
  }))
}

const createdAppRoots: string[] = []

function createAppRoot(overrides: Record<string, { ts: string; compiled: string }> = {}): string {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'om-bootstrap-4327-'))
  const generatedDir = path.join(appRoot, '.mercato', 'generated')
  fs.mkdirSync(generatedDir, { recursive: true })
  fs.writeFileSync(path.join(appRoot, 'tsconfig.json'), APP_TSCONFIG)
  for (const [baseName, source] of Object.entries({ ...GENERATED_MODULES, ...overrides })) {
    writeGeneratedModule(generatedDir, baseName, source)
  }
  createdAppRoots.push(appRoot)
  return appRoot
}

describe('loadBootstrapData — command interceptors reach worker/CLI bootstrap (#4327)', () => {
  let appRoot: string

  beforeAll(() => {
    appRoot = createAppRoot()
  })

  afterAll(() => {
    for (const root of createdAppRoots) {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  beforeEach(() => {
    mockedLogger.debug.mockClear()
    mockedLogger.error.mockClear()
  })

  it('returns commandInterceptorEntries from command-interceptors.generated', async () => {
    const data = await loadBootstrapData(appRoot)

    expect(data.commandInterceptorEntries).toEqual([
      { moduleId: 'example', interceptors: [{ id: 'example.adjust-probability' }] },
    ])
  })

  it('loads interceptorEntries from interceptors.generated and registers them on bootstrap', async () => {
    const data = await loadBootstrapData(appRoot)

    expect(data.interceptorEntries).toHaveLength(1)
    expect(data.interceptorEntries?.[0]).toMatchObject({
      moduleId: 'example',
      interceptors: [expect.objectContaining({ id: 'example.scope-deals', targetRoute: 'customers/deals' })],
    })

    resetBootstrapState()
    registerApiInterceptors([])
    try {
      const bootstrap = createBootstrap(data, { registrationKey: 'test-mcp-interceptors', skipUiRegistries: true })
      bootstrap()
      const matched = getApiInterceptorsForRoute('customers/deals', 'GET')
      expect(matched.map((entry) => entry.interceptor.id)).toContain('example.scope-deals')
    } finally {
      registerApiInterceptors([])
      resetBootstrapState()
    }
  })

  it('loads server form-section declarations for workers without loading a client runtime registry', async () => {
    const root = createAppRoot({
      'crud-form-section-facts.generated': {
        ts: 'export const crudFormSectionServerModules = []',
        compiled: 'module.exports = { crudFormSectionServerModules: [{ moduleId: "example", sections: { sinks: [] } }] }',
      },
      'crud-form-section-runtime.generated': {
        ts: 'export const crudFormSectionRuntimeEntries = []',
        compiled: 'throw Error("workers must not load the browser registry")',
      },
    })
    const data = await loadBootstrapData(root)
    expect(data.crudFormSectionServerModules).toEqual([{ moduleId: 'example', sections: { sinks: [] } }])
    expect(mockedLogger.error).not.toHaveBeenCalled()
  })

  it('registers the same entity constructor exported with a worker sink', async () => {
    const root = createAppRoot({
      'entities.generated': {
        ts: 'export const entities = []',
        compiled: 'throw Error("workers must use the constructor bundled with the sink")',
      },
      'crud-form-section-facts.generated': {
        ts: 'export const crudFormSectionServerModules = []; export const crudFormSectionOrmEntities = []',
        compiled: `class OwnedMirror {}
          module.exports = {
            crudFormSectionOrmEntities: [OwnedMirror],
            crudFormSectionServerModules: [{ moduleId: 'example', sections: { entity: OwnedMirror } }],
          }`,
      },
    })

    const data = await loadBootstrapData(root)
    expect(data.entities).toHaveLength(1)
    expect(data.crudFormSectionServerModules?.[0]?.sections).toMatchObject({ entity: data.entities[0] })
    expect(mockedLogger.error).not.toHaveBeenCalled()
  })

  it('loads declared events for persistent failure reports', async () => {
    const root = createAppRoot({
      'events.generated': {
        ts: 'export const eventModuleConfigs = []',
        compiled: `module.exports = { eventModuleConfigs: [
          { moduleId: 'example', events: [{ id: 'example.mirror.sync_failed' }] },
        ] }`,
      },
    })

    const data = await loadBootstrapData(root)
    expect(data.eventModuleConfigs).toEqual([{ moduleId: 'example', events: [{ id: 'example.mirror.sync_failed' }] }])
    expect(mockedLogger.error).not.toHaveBeenCalled()
  })

  it('falls back to an empty array (not undefined) when the generated file is absent', async () => {
    const generatedDir = path.join(appRoot, '.mercato', 'generated')
    fs.rmSync(path.join(generatedDir, 'command-interceptors.generated.ts'))
    fs.rmSync(path.join(generatedDir, 'command-interceptors.generated.mjs'))
    fs.rmSync(path.join(generatedDir, 'interceptors.generated.ts'))
    fs.rmSync(path.join(generatedDir, 'interceptors.generated.mjs'))

    const data = await loadBootstrapData(appRoot)

    expect(data.commandInterceptorEntries).toEqual([])
    expect(data.interceptorEntries).toEqual([])
    expect(data.commandLoaderEntries).toEqual([])
    expect(data.crudFormSectionServerModules).toEqual([])
    expect(data.eventModuleConfigs).toBeUndefined()
    expect(mockedLogger.error).not.toHaveBeenCalled()
  })

  it('rejects bootstrap when interceptors.generated exists but fails to import', async () => {
    const brokenAppRoot = createAppRoot({
      'interceptors.generated': {
        ts: 'export const interceptorEntries = []',
        compiled: "throw new Error('interceptors.generated is broken')",
      },
    })

    await expect(loadBootstrapData(brokenAppRoot)).rejects.toThrow('interceptors.generated is broken')
    expect(mockedLogger.error).toHaveBeenCalledTimes(1)
    const [message, fields] = mockedLogger.error.mock.calls[0] as [string, Record<string, unknown>]
    expect(message).toContain('Failed to load generated registry')
    expect(fields.file).toBe('interceptors.generated.ts')
    expect((fields.err as Error).message).toContain('interceptors.generated is broken')
  })

  it('logs an error when the generated file exists but fails to import (#4491)', async () => {
    const brokenAppRoot = createAppRoot({
      'command-interceptors.generated': {
        ts: 'export const commandInterceptorEntries = []',
        compiled: "throw new Error('command-interceptors.generated is broken')",
      },
    })

    const data = await loadBootstrapData(brokenAppRoot)

    expect(data.commandInterceptorEntries).toEqual([])
    expect(mockedLogger.error).toHaveBeenCalledTimes(1)
    const [message, fields] = mockedLogger.error.mock.calls[0] as [string, Record<string, unknown>]
    expect(message).toContain('Failed to load generated registry')
    expect(fields.file).toBe('command-interceptors.generated.ts')
    expect((fields.err as Error).message).toContain('command-interceptors.generated is broken')
  })
})
