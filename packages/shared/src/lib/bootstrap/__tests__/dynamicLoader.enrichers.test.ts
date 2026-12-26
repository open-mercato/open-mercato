import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { getEnricherWatchedTables, registerResponseEnrichers } from '../../crud/enricher-registry'
import { applyResponseEnrichers } from '../../crud/enricher-runner'
import { registerTelemetryRuntime, resetTelemetryRuntime } from '../../telemetry/runtime'

const generatedExports: Record<string, string> = {
  'entities.ids.generated.mjs': 'exports.E = {}\n',
  'modules.cli.generated.mjs': 'exports.modules = []\n',
  'entities.generated.mjs': 'exports.entities = []\n',
  'di.generated.mjs': 'exports.diRegistrars = []\n',
  'search.generated.mjs': 'exports.searchModuleConfigs = []\n',
  'command-loaders.generated.mjs': 'exports.commandLoaderEntries = []\n',
  'enrichers.generated.mjs': `exports.enricherEntries = [
    {
      moduleId: 'shipping_carriers',
      enrichers: [
        {
          id: 'shipping_carriers.sales-shipment-carrier',
          targetEntity: 'sales.shipment',
          presenceGuard: { tables: ['carrier_shipments'] },
          enrichOne: async (record) => ({ ...record, _carrier: { providerKey: 'mock' } }),
          enrichMany: async (records) => records.map((record) => ({ ...record, _carrier: { providerKey: 'mock' } })),
        },
      ],
    },
  ]\n`,
}

let failEnrichersLoad = false

type MockBuildOptions = {
  outfile?: string
  outdir?: string
  entryPoints?: Array<{ in: string; out: string }>
}

function writeGeneratedOutput(outfile: string): void {
  const baseName = path.basename(outfile)
  if (baseName === 'enrichers.generated.mjs' && failEnrichersLoad) {
    throw new Error('enrichers build failed')
  }
  const output = generatedExports[baseName]
  if (!output) throw new Error(`Unexpected generated output: ${outfile}`)
  fs.writeFileSync(outfile, output)
}

const mockBuild = jest.fn(async ({ outfile, outdir, entryPoints }: MockBuildOptions) => {
  if (outfile) {
    writeGeneratedOutput(outfile)
    return { metafile: { inputs: {}, outputs: {} } }
  }
  const outputs: Record<string, object> = {}
  for (const entry of entryPoints ?? []) {
    const entryOutfile = path.join(outdir!, `${entry.out}.mjs`)
    writeGeneratedOutput(entryOutfile)
    outputs[entryOutfile] = {}
  }
  return { metafile: { inputs: {}, outputs } }
})
const mockStop = jest.fn()

jest.mock('esbuild', () => ({
  build: mockBuild,
  stop: mockStop,
}))

import { loadBootstrapData } from '../dynamicLoader'
import { createBootstrap } from '../factory'

function createGeneratedApp(prefix: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const generatedDir = path.join(root, '.mercato', 'generated')
  fs.mkdirSync(generatedDir, { recursive: true })
  fs.writeFileSync(
    path.join(root, 'tsconfig.json'),
    JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'ESNext' } }),
  )
  for (const name of [
    'entities.ids.generated.ts',
    'modules.cli.generated.ts',
    'entities.generated.ts',
    'di.generated.ts',
    'search.generated.ts',
    'command-loaders.generated.ts',
    'enrichers.generated.ts',
  ]) {
    fs.writeFileSync(path.join(generatedDir, name), '// generated test input\n')
  }
  return root
}

describe('loadBootstrapData enrichers.generated non-web parity', () => {
  let appRoot: string

  beforeEach(() => {
    appRoot = createGeneratedApp('open-mercato-dynamic-loader-enrichers-')
    failEnrichersLoad = false
    mockBuild.mockClear()
    mockStop.mockReset().mockResolvedValue(undefined)
    registerResponseEnrichers([])
    resetTelemetryRuntime()
  })

  afterEach(() => {
    registerResponseEnrichers([])
    resetTelemetryRuntime()
    fs.rmSync(appRoot, { recursive: true, force: true })
  })

  it('loads enrichers.generated.ts in non-web bootstrap, populates watchedTables, and executes enrichers on in-process CRUD reads', async () => {
    const data = await loadBootstrapData(appRoot)
    expect(data.enricherEntries).toHaveLength(1)

    const bootstrap = createBootstrap(data)
    bootstrap()

    expect(getEnricherWatchedTables().has('carrier_shipments')).toBe(true)

    // Verify intentional non-web CRUD-read enricher parity: in-process read executes registered enricher.
    const cacheStore = new Map<string, unknown>()
    const cache = {
      get: jest.fn(async (key: string) => (cacheStore.has(key) ? cacheStore.get(key) : null)),
      set: jest.fn(async (key: string, value: unknown) => {
        cacheStore.set(key, value)
      }),
      delete: jest.fn(async (key: string) => {
        cacheStore.delete(key)
      }),
    }
    const result = await applyResponseEnrichers([{ id: 'ship-1' }], 'sales.shipment', {
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      userId: 'worker-1',
      em: {
        getConnection: () => ({
          execute: jest.fn(async () => [{ t_0: true }]),
        }),
      },
      container: {
        resolve: (token: string) => (token === 'cache' ? cache : undefined),
      },
    })

    expect(result.items).toEqual([{ id: 'ship-1', _carrier: { providerKey: 'mock' } }])
    expect(result._meta.enrichedBy).toEqual(['shipping_carriers.sales-shipment-carrier'])
  })

  it('reports shared.response_enrichers_load_failed and rethrows when enrichers.generated.ts fails to compile', async () => {
    failEnrichersLoad = true
    const reportError = jest.fn()
    registerTelemetryRuntime({
      canUseGlobalTracePropagation: () => false,
      captureTraceContext: () => ({}),
      continueTrace: (_carrier, _name, fn) => fn(),
      recordHttpDuration: () => undefined,
      reportError,
      shutdown: async () => undefined,
    })

    await expect(loadBootstrapData(appRoot)).rejects.toThrow('enrichers build failed')
    expect(reportError).toHaveBeenCalledWith(expect.any(Error), {
      module: 'shared',
      code: 'shared.response_enrichers_load_failed',
    })
  })
})
