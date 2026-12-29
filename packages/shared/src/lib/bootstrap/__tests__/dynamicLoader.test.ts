import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createContainer } from 'awilix'
import { getProcessDiRegistrar } from '../../di/process-registrar'
import { registerTelemetryRuntime } from '../../telemetry/runtime'

const generatedExports: Record<string, string> = {
  // Jest evaluates file-URL imports through its CommonJS runtime in this suite.
  'entities.ids.generated.mjs': 'exports.E = {}\n',
  'modules.cli.generated.mjs': 'exports.modules = []\n',
  'entities.generated.mjs': 'exports.entities = []\n',
  'di.generated.mjs': 'exports.diRegistrars = []\n',
  'search.generated.mjs': 'exports.searchModuleConfigs = []\n',
  'command-loaders.generated.mjs': 'exports.commandLoaderEntries = []\n',
}

type MockBuildOptions = {
  outfile?: string
  outdir?: string
  entryPoints?: Array<{ in: string; out: string }>
}

function writeGeneratedOutput(outfile: string): void {
  const output = generatedExports[path.basename(outfile)]
  if (!output) throw new Error(`Unexpected generated output: ${outfile}`)
  fs.writeFileSync(outfile, output)
}

const mockBuild = jest.fn(async ({ outfile, outdir, entryPoints }: MockBuildOptions) => {
  // compileAndImport records the bundle's inputs in its cache metadata, so the
  // double has to supply a metafile the way a real esbuild build does.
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

import { CLI_BUNDLE_LOADERS, loadBootstrapData } from '../dynamicLoader'

const generatedNames = [
  'entities.ids.generated.ts',
  'modules.cli.generated.ts',
  'entities.generated.ts',
  'di.generated.ts',
  'search.generated.ts',
  'command-loaders.generated.ts',
]

function createGeneratedApp(prefix: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const generatedDir = path.join(root, '.mercato', 'generated')
  fs.mkdirSync(generatedDir, { recursive: true })
  // compileAndImport resolves the app tsconfig and folds it into the compile
  // cache key, so a generated app without one is not loadable.
  fs.writeFileSync(
    path.join(root, 'tsconfig.json'),
    JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'ESNext' } }),
  )
  for (const name of generatedNames) {
    fs.writeFileSync(path.join(generatedDir, name), '// generated test input\n')
  }
  return root
}

describe('loadBootstrapData esbuild lifecycle', () => {
  let appRoot: string

  beforeEach(() => {
    appRoot = createGeneratedApp('open-mercato-dynamic-loader-')
    mockBuild.mockClear()
    mockStop.mockReset()
    mockStop.mockResolvedValue(undefined)
  })

  afterEach(() => {
    fs.rmSync(appRoot, { recursive: true, force: true })
  })

  it('marks the generated app value registrar safe for process bootstrap in CLI and workers', async () => {
    const data = await loadBootstrapData(appRoot)
    expect(data.diRegistrars).toHaveLength(1)
    const registrar = getProcessDiRegistrar(data.diRegistrars[0]!)
    expect(registrar).not.toBeNull()
    const container = createContainer()
    registrar!(container)
    expect(container.resolve('webResearchAdapterEntries')).toEqual([])
  })

  it('compiles the generated registries in one shared build', async () => {
    await loadBootstrapData(appRoot)

    expect(mockBuild).toHaveBeenCalledTimes(1)
    expect(mockBuild.mock.calls[0]![0].entryPoints).toHaveLength(generatedNames.length)
    expect((mockBuild.mock.calls[0]![0] as { loader?: unknown }).loader).toBe(CLI_BUNDLE_LOADERS)
  })

  it('compiles each generated registry separately when shared chunks are switched off', async () => {
    process.env.OM_DYNAMIC_LOADER_SHARED_CHUNKS = '0'
    try {
      await loadBootstrapData(appRoot)
    } finally {
      delete process.env.OM_DYNAMIC_LOADER_SHARED_CHUNKS
    }

    expect(mockBuild).toHaveBeenCalledTimes(generatedNames.length)
    expect(mockBuild.mock.calls.every(([options]) => typeof options.outfile === 'string')).toBe(true)
    expect(mockBuild.mock.calls.every(([options]) => (options as { loader?: unknown }).loader === CLI_BUNDLE_LOADERS)).toBe(true)
  })

  it('falls back to separate builds when the shared build fails, then rejoins the shared build', async () => {
    const sharedBuildError = new Error('shared build failed')
    mockBuild.mockImplementationOnce(async () => {
      throw sharedBuildError
    })
    const reportError = jest.fn()
    const unregisterTelemetry = registerTelemetryRuntime({
      canUseGlobalTracePropagation: () => false,
      captureTraceContext: () => ({}),
      continueTrace: (_carrier, _name, fn) => fn(),
      recordHttpDuration: () => undefined,
      reportError,
      shutdown: async () => undefined,
    })

    let data: Awaited<ReturnType<typeof loadBootstrapData>>
    try {
      data = await loadBootstrapData(appRoot)
    } finally {
      unregisterTelemetry()
    }

    expect(data.modules).toEqual([])
    expect(mockBuild).toHaveBeenCalledTimes(1 + generatedNames.length)
    expect(reportError).toHaveBeenCalledWith(sharedBuildError, {
      module: 'shared',
      code: 'shared.bootstrap_shared_build_failed',
    })
    const metadataPath = path.join(appRoot, '.mercato', 'generated', 'modules.cli.generated.mjs.cache.json')
    expect(JSON.parse(fs.readFileSync(metadataPath, 'utf8')).isolated).toBe(true)

    mockBuild.mockClear()
    await loadBootstrapData(appRoot)

    expect(mockBuild).toHaveBeenCalledTimes(1)
    expect(mockBuild.mock.calls[0]![0].entryPoints).toHaveLength(generatedNames.length)
    expect(JSON.parse(fs.readFileSync(metadataPath, 'utf8')).isolated).toBeUndefined()
  })

  it('reuses the shared build output on a later unchanged load', async () => {
    await loadBootstrapData(appRoot)
    mockBuild.mockClear()

    await loadBootstrapData(appRoot)

    expect(mockBuild).not.toHaveBeenCalled()
  })

  it('stops esbuild after compilation and starts it again for a later changed load', async () => {
    await loadBootstrapData(appRoot)

    expect(mockBuild).toHaveBeenCalledTimes(1)
    expect(mockStop).toHaveBeenCalledTimes(1)

    // The compile cache keys off source content, not mtime, so the change that
    // forces a recompile has to be a real content change.
    const entityIdsPath = path.join(appRoot, '.mercato', 'generated', 'entities.ids.generated.ts')
    fs.writeFileSync(entityIdsPath, '// generated test input (changed)\n')

    await loadBootstrapData(appRoot)

    expect(mockBuild).toHaveBeenCalledTimes(2)
    expect(mockStop).toHaveBeenCalledTimes(2)
  })

  it('waits for concurrent bootstrap loads before stopping the shared service', async () => {
    const secondAppRoot = createGeneratedApp('open-mercato-dynamic-loader-concurrent-')

    try {
      await Promise.all([
        loadBootstrapData(appRoot),
        loadBootstrapData(secondAppRoot),
      ])

      expect(mockBuild).toHaveBeenCalledTimes(2)
      expect(mockStop).toHaveBeenCalledTimes(1)
    } finally {
      fs.rmSync(secondAppRoot, { recursive: true, force: true })
    }
  })

  it('waits for an asynchronous service stop before starting a later build', async () => {
    let releaseStop: () => void = () => undefined
    const stopPending = new Promise<void>((resolve) => {
      releaseStop = resolve
    })
    mockStop.mockImplementationOnce(() => stopPending)

    const firstLoad = loadBootstrapData(appRoot)
    await new Promise((resolve) => setImmediate(resolve))
    expect(mockStop).toHaveBeenCalledTimes(1)

    const entityIdsPath = path.join(appRoot, '.mercato', 'generated', 'entities.ids.generated.ts')
    fs.writeFileSync(entityIdsPath, '// generated test input (changed during stop)\n')
    const secondLoad = loadBootstrapData(appRoot)
    await new Promise((resolve) => setImmediate(resolve))

    expect(mockBuild).toHaveBeenCalledTimes(1)

    releaseStop()
    await Promise.all([firstLoad, secondLoad])
    expect(mockBuild).toHaveBeenCalledTimes(2)
  })
})
