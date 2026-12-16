/**
 * @jest-environment node
 *
 * Worker, scheduler and CLI processes bootstrap through `bootstrapFromAppRoot`, so the app's
 * generated rate-limit admission provider manifest must be wired and prepared there too.
 * Stock deployments (no `OM_RATE_LIMIT_ADMISSION_PROVIDER`) must never compile or import the
 * manifest.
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

jest.mock(
  '../factory.js',
  () => ({
    createBootstrap: () => () => {},
    waitForAsyncRegistration: async () => {},
  }),
  { virtual: true },
)

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import {
  getPreparedRateLimitAdmissionProvider,
  RATE_LIMIT_ADMISSION_PROVIDER_ENV_KEY,
  resetRateLimitAdmissionProviderForTests,
} from '../../ratelimit/admission'
import { resetSearchTokenProviderRegistryForTests } from '../../search/tokenProvider'
import {
  bootstrapFromAppRoot,
  loadRateLimitAdmissionProviderManifestFromAppRoot,
  prepareRateLimitAdmissionProviderFromAppRoot,
} from '../dynamicLoader'

type SourcePair = { ts: string; compiled: string }

const GENERATED_MODULES: Record<string, SourcePair> = {
  'entities.ids.generated': { ts: 'export const E = {}', compiled: 'module.exports = { E: {} }' },
  'modules.cli.generated': { ts: 'export const modules = []', compiled: 'module.exports = { modules: [] }' },
  'entities.generated': { ts: 'export const entities = []', compiled: 'module.exports = { entities: [] }' },
  'di.generated': { ts: 'export const diRegistrars = []', compiled: 'module.exports = { diRegistrars: [] }' },
}

const MANIFEST_TS = 'export const rateLimitAdmissionProviders = []'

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

function writeCompiledPair(appRoot: string, sourcePath: string, compiledPath: string, source: SourcePair) {
  fs.writeFileSync(sourcePath, source.ts)
  fs.writeFileSync(compiledPath, source.compiled)
  const sourceRelativePath = path.relative(appRoot, sourcePath).split(path.sep).join('/')
  fs.writeFileSync(`${compiledPath}.cache.json`, JSON.stringify({
    version: 6,
    buildId: 'seeded-build',
    inputHash: hash(JSON.stringify({
      version: 6,
      sourceHash: hash(source.ts),
      tsconfigHashes: { 'tsconfig.json': hash(APP_TSCONFIG) },
    })),
    outputHash: hash(source.compiled),
    dependencies: { [sourceRelativePath]: hash(source.ts) },
  }))
}

const createdAppRoots: string[] = []

function createAppRoot(manifest: SourcePair | null): string {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'om-bootstrap-admission-providers-'))
  const generatedDir = path.join(appRoot, '.mercato', 'generated')
  fs.mkdirSync(generatedDir, { recursive: true })
  fs.writeFileSync(path.join(appRoot, 'package.json'), JSON.stringify({ name: 'fixture-app' }))
  fs.writeFileSync(path.join(appRoot, 'tsconfig.json'), APP_TSCONFIG)
  for (const [baseName, source] of Object.entries(GENERATED_MODULES)) {
    writeCompiledPair(appRoot, path.join(generatedDir, `${baseName}.ts`), path.join(generatedDir, `${baseName}.mjs`), source)
  }
  if (manifest) {
    writeCompiledPair(
      appRoot,
      path.join(generatedDir, 'rate-limit-admission-providers.generated.ts'),
      path.join(generatedDir, 'rate-limit-admission-providers.compiled.mjs'),
      manifest,
    )
  }
  createdAppRoots.push(appRoot)
  return appRoot
}

const VALID_PROVIDER_MANIFEST_COMPILED = `
module.exports = {
  rateLimitAdmissionProviders: [{
    packageMetadata: {
      name: 'acme-rate-limit-admission',
      openMercato: {
        rateLimitAdmissionProvider: {
          contractVersion: 1,
          id: 'acme/edge-admission',
          edition: 'oss',
        },
      },
    },
    load: async () => ({
      contractVersion: 1,
      id: 'acme/edge-admission',
      edition: 'oss',
      create: () => ({
        id: 'acme/edge-admission',
        capabilities: {
          consistency: 'regional',
          supportsReset: false,
          supportsDynamicThreshold: false,
          supportsWeightedConsume: false,
          supportsRequireShared: false,
        },
        getPolicy: () => null,
        matchRoutePolicy: () => null,
        check: async () => ({ status: 'allowed', providerId: 'acme/edge-admission', policyId: 'p1' }),
      }),
    }),
    settings: () => ({}),
  }],
}
`

describe('bootstrapFromAppRoot — rate-limit admission provider manifest wiring', () => {
  const originalProvider = process.env[RATE_LIMIT_ADMISSION_PROVIDER_ENV_KEY]

  afterAll(() => {
    for (const root of createdAppRoots) fs.rmSync(root, { recursive: true, force: true })
  })

  beforeEach(() => {
    resetRateLimitAdmissionProviderForTests()
    resetSearchTokenProviderRegistryForTests()
    delete process.env[RATE_LIMIT_ADMISSION_PROVIDER_ENV_KEY]
  })

  afterEach(() => {
    resetRateLimitAdmissionProviderForTests()
    resetSearchTokenProviderRegistryForTests()
    if (originalProvider === undefined) delete process.env[RATE_LIMIT_ADMISSION_PROVIDER_ENV_KEY]
    else process.env[RATE_LIMIT_ADMISSION_PROVIDER_ENV_KEY] = originalProvider
  })

  it('does not touch the manifest when OM_RATE_LIMIT_ADMISSION_PROVIDER is unset', async () => {
    const appRoot = createAppRoot({ ts: MANIFEST_TS, compiled: "throw new Error('manifest must not be imported')" })

    await bootstrapFromAppRoot(appRoot)

    expect(getPreparedRateLimitAdmissionProvider()).toBeNull()
  })

  it('registers and prepares the selected admission provider during bootstrapFromAppRoot', async () => {
    process.env[RATE_LIMIT_ADMISSION_PROVIDER_ENV_KEY] = 'acme/edge-admission'
    const appRoot = createAppRoot({
      ts: MANIFEST_TS,
      compiled: VALID_PROVIDER_MANIFEST_COMPILED,
    })

    await bootstrapFromAppRoot(appRoot)

    const prepared = getPreparedRateLimitAdmissionProvider()
    expect(prepared).not.toBeNull()
    expect(prepared?.id).toBe('acme/edge-admission')
  })

  it('fails closed during bootstrapFromAppRoot when a provider is selected but not registered in the manifest', async () => {
    process.env[RATE_LIMIT_ADMISSION_PROVIDER_ENV_KEY] = 'acme/missing-admission'
    const appRoot = createAppRoot(null)

    await expect(bootstrapFromAppRoot(appRoot)).rejects.toMatchObject({
      name: 'RateLimitAdmissionProviderError',
      code: 'not_registered',
    })
  })

  it('fails closed during bootstrapFromAppRoot when the generated manifest fails to import or is malformed', async () => {
    process.env[RATE_LIMIT_ADMISSION_PROVIDER_ENV_KEY] = 'acme/edge-admission'
    const brokenAppRoot = createAppRoot({
      ts: MANIFEST_TS,
      compiled: "throw new Error('src/providers/rate-limit-admission.ts is broken')",
    })

    await expect(bootstrapFromAppRoot(brokenAppRoot)).rejects.toMatchObject({
      name: 'RateLimitAdmissionProviderError',
      code: 'load_failed',
    })

    resetRateLimitAdmissionProviderForTests()
    const malformedAppRoot = createAppRoot({
      ts: MANIFEST_TS,
      compiled: 'module.exports = { rateLimitAdmissionProviders: { broken: true } }',
    })

    await expect(bootstrapFromAppRoot(malformedAppRoot)).rejects.toMatchObject({
      name: 'RateLimitAdmissionProviderError',
      code: 'invalid_registration',
    })
  })

  it('supports direct CJS manifest loading and preparation helpers', async () => {
    const appRoot = createAppRoot(null)
    fs.writeFileSync(
      path.join(appRoot, '.mercato', 'generated', 'rate-limit-admission-providers.generated.ts'),
      'export const rateLimitAdmissionProviders = []\n',
      'utf8',
    )

    const loaded = await loadRateLimitAdmissionProviderManifestFromAppRoot(appRoot, { format: 'cjs' })
    expect(loaded).toEqual([])

    const disabled = await prepareRateLimitAdmissionProviderFromAppRoot(appRoot, { format: 'cjs' })
    expect(disabled).toEqual({ kind: 'disabled' })
  })
})
