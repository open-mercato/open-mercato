/**
 * @jest-environment node
 *
 * Regression guard: the worker/CLI bootstrap path (bootstrapFromAppRoot) must fill the notification
 * type registry the way the Next.js runtime does in `src/bootstrap-common.ts`. Without it the queue
 * worker's `deliver-notification` subscriber sees no type definition (default channels and
 * `nonOptOut` are ignored) and notification actions cannot find the commands a type declares.
 *
 * Uses the same compiled-pair fixtures as dynamicLoader.appDi.test.ts, so compileAndImport takes its
 * cache path and never invokes esbuild.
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

jest.mock('../../telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: () => {} }),
}))

jest.mock(
  '../factory.js',
  () => ({
    createBootstrap: () => () => {},
    waitForAsyncRegistration: async () => {},
  }),
  { virtual: true },
)

const registerNotificationTypesMock = jest.fn()

jest.mock(
  '@open-mercato/core/modules/notifications/lib/notification-type-registry',
  () => ({
    registerNotificationTypes: (...args: unknown[]) => registerNotificationTypesMock(...args),
  }),
  { virtual: true },
)

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { DYNAMIC_LOADER_CACHE_VERSION, bootstrapFromAppRoot } from '../dynamicLoader'

const GENERATED_MODULES: Record<string, { ts: string; compiled: string }> = {
  'entities.ids.generated': { ts: 'export const E = {}', compiled: 'module.exports = { E: {} }' },
  'modules.cli.generated': { ts: 'export const modules = []', compiled: 'module.exports = { modules: [] }' },
  'entities.generated': { ts: 'export const entities = []', compiled: 'module.exports = { entities: [] }' },
  'di.generated': { ts: 'export const diRegistrars = []', compiled: 'module.exports = { diRegistrars: [] }' },
  'bootstrap-registrations.generated': {
    ts: 'export function runBootstrapRegistrations() {}',
    compiled: 'module.exports = { runBootstrapRegistrations: () => {} }',
  },
}

const NOTIFICATIONS_MODULE = {
  ts: 'export const notificationTypes = []',
  compiled: `module.exports = { notificationTypes: [
    { type: 'example.digest', module: 'example', titleKey: 'example.digest.title', channels: ['in_app'], nonOptOut: true, actions: [] },
  ] }`,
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

function writeCompiledPair(
  appRoot: string,
  sourcePath: string,
  compiledPath: string,
  source: { ts: string; compiled: string },
  marker: { isolated?: boolean } = {},
) {
  fs.writeFileSync(sourcePath, source.ts)
  fs.writeFileSync(compiledPath, source.compiled)
  const sourceRelativePath = path.relative(appRoot, sourcePath).split(path.sep).join('/')
  fs.writeFileSync(`${compiledPath}.cache.json`, JSON.stringify({
    version: DYNAMIC_LOADER_CACHE_VERSION,
    buildId: 'seeded-build',
    ...(marker.isolated ? { isolated: true } : {}),
    inputHash: hash(JSON.stringify({
      version: DYNAMIC_LOADER_CACHE_VERSION,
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

function createAppRoot(notifications: { ts: string; compiled: string } | null): string {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'om-bootstrap-notification-types-'))
  const generatedDir = path.join(appRoot, '.mercato', 'generated')
  fs.mkdirSync(generatedDir, { recursive: true })
  fs.writeFileSync(path.join(appRoot, 'tsconfig.json'), APP_TSCONFIG)

  for (const [baseName, source] of Object.entries(GENERATED_MODULES)) {
    writeCompiledPair(
      appRoot,
      path.join(generatedDir, `${baseName}.ts`),
      path.join(generatedDir, `${baseName}.mjs`),
      source,
    )
  }

  if (notifications) {
    writeCompiledPair(
      appRoot,
      path.join(generatedDir, 'notifications.generated.ts'),
      path.join(generatedDir, 'notifications.generated.mjs'),
      notifications,
      // Not one of the shared bootstrap entries, so the loader compiles it on its own and
      // accepts only a sidecar that carries the isolated marker.
      { isolated: true },
    )
  }

  createdAppRoots.push(appRoot)
  return appRoot
}

describe('bootstrapFromAppRoot — notification types reach worker/CLI processes', () => {
  afterAll(() => {
    for (const root of createdAppRoots) {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  beforeEach(() => {
    registerNotificationTypesMock.mockClear()
  })

  it('registers the generated notification types', async () => {
    await bootstrapFromAppRoot(createAppRoot(NOTIFICATIONS_MODULE))

    expect(registerNotificationTypesMock).toHaveBeenCalledTimes(1)
    const [types, options] = registerNotificationTypesMock.mock.calls[0] as [Array<{ type: string }>, unknown]
    expect(types.map((definition) => definition.type)).toEqual(['example.digest'])
    expect(options).toEqual({ replace: true })
  })

  it('leaves the registry alone when the app has no generated notification types', async () => {
    await expect(bootstrapFromAppRoot(createAppRoot(null))).resolves.toBeDefined()

    expect(registerNotificationTypesMock).not.toHaveBeenCalled()
  })
})
