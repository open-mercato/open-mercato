/**
 * @jest-environment node
 *
 * CLI, worker and scheduler processes load the generated registries through `loadBootstrapData`.
 * An app module reached from several of them must be evaluated once per process, exactly as in
 * the Next.js runtime and in Jest; otherwise its module-level state (`AsyncLocalStorage`,
 * registries, entity classes used with `instanceof`) silently exists once per registry (#8634).
 *
 * The fixture app reaches one module (`lib/state.ts`) from `modules.cli.generated`,
 * `di.generated` and a lazily loaded command, and the loader runs in a real Node process.
 */
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync, spawn } from 'node:child_process'
import { pathToFileURL } from 'node:url'

type ProbeResult = {
  evaluations: number
  sameStore: boolean
  diSees: string | null
  commandSees: string | null
  instanceofAcrossRegistries: boolean
  revisions: { cli: number; di: number }
  eventsShareStore: boolean | null
  searchConfigCount: number
}

const TSCONFIG = {
  compilerOptions: {
    target: 'ES2022',
    module: 'ESNext',
    moduleResolution: 'Bundler',
  },
}

const STATE_SOURCE = `
  import { AsyncLocalStorage } from 'node:async_hooks'
  const counters = globalThis as unknown as { __omProbeEvaluations?: number }
  counters.__omProbeEvaluations = (counters.__omProbeEvaluations ?? 0) + 1
  export const probeStore = new AsyncLocalStorage<string>()
  export class ProbeRecord {}
  export const revision = 1
`

const COMMAND_SOURCE = `
  import { probeStore, ProbeRecord } from '../lib/state'
  export const readStore = () => probeStore.getStore() ?? null
  export const isProbeRecord = (value: unknown) => value instanceof ProbeRecord
`

const GENERATED_MODULES: Record<string, string> = {
  'entities.ids.generated': 'export const E = {}',
  'entities.generated': 'export const entities = []',
  'modules.cli.generated': `
    import { probeStore, ProbeRecord, revision } from '@/modules/probe/lib/state'
    export const modules = [{ id: 'probe', probe: { probeStore, ProbeRecord, revision } }]
  `,
  'di.generated': `
    import { probeStore, ProbeRecord, revision } from '@/modules/probe/lib/state'
    export const diRegistrars = [() => ({ probeStore, ProbeRecord, revision })]
  `,
  'command-loaders.generated': `
    export const commandLoaderEntries = [
      { moduleId: 'probe', key: 'probe:commands:probe', load: () => import('../../src/modules/probe/commands/probe') },
    ]
  `,
}

function writeFile(root: string, relativePath: string, content: string) {
  const filePath = path.join(root, relativePath)
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, content)
}

function writeFixture(): string {
  const appRoot = fs.mkdtempSync(path.join(process.cwd(), '.tmp-shared-module-graph-'))
  writeFile(appRoot, 'tsconfig.json', JSON.stringify(TSCONFIG))
  writeFile(appRoot, 'src/modules/probe/lib/state.ts', STATE_SOURCE)
  writeFile(appRoot, 'src/modules/probe/commands/probe.ts', COMMAND_SOURCE)
  for (const [baseName, source] of Object.entries(GENERATED_MODULES)) {
    writeFile(appRoot, `.mercato/generated/${baseName}.ts`, source)
  }
  return appRoot
}

const EVENTS_SOURCE = `
  import { probeStore } from '@/modules/probe/lib/state'
  export const eventModuleConfigs = [{ moduleId: 'probe', probeStore }]
`

function probeInNode(appRoot: string, env: Record<string, string> = {}): ProbeResult {
  const loaderUrl = pathToFileURL(path.resolve(__dirname, '../dynamicLoader.ts')).href
  const script = `
    import { loadBootstrapData } from ${JSON.stringify(loaderUrl)}
    const data = await loadBootstrapData(process.argv[1])
    const fromCli = data.modules[0].probe
    const fromDi = data.diRegistrars[0]()
    const fromCommand = await data.commandLoaderEntries[0].load()
    const seen = await fromCli.probeStore.run('held', async () => ({
      diSees: fromDi.probeStore.getStore() ?? null,
      commandSees: fromCommand.readStore(),
    }))
    process.stdout.write(JSON.stringify({
      evaluations: globalThis.__omProbeEvaluations,
      sameStore: fromCli.probeStore === fromDi.probeStore,
      instanceofAcrossRegistries: fromCommand.isProbeRecord(new fromDi.ProbeRecord()),
      revisions: { cli: fromCli.revision, di: fromDi.revision },
      eventsShareStore: data.eventModuleConfigs?.[0]
        ? data.eventModuleConfigs[0].probeStore === fromCli.probeStore
        : null,
      searchConfigCount: data.searchModuleConfigs.length,
      ...seen,
    }))
  `
  return JSON.parse(execFileSync(
    process.execPath,
    ['--import', 'tsx', '--input-type=module', '-e', script, appRoot],
    {
      cwd: process.cwd(),
      encoding: 'utf8',
      env: { ...process.env, OM_LOG_DESTINATION: 'stderr', ...env },
    },
  )) as ProbeResult
}

function readCacheMetadata(appRoot: string, baseName: string): { isolated?: boolean; buildId?: string; chunks?: string[] } {
  const metadataPath = path.join(appRoot, '.mercato/generated', `${baseName}.mjs.cache.json`)
  return JSON.parse(fs.readFileSync(metadataPath, 'utf8')) as { isolated?: boolean; buildId?: string; chunks?: string[] }
}

function snapshotCompiledOutputs(appRoot: string): Record<string, number> {
  const generatedDir = path.join(appRoot, '.mercato/generated')
  const snapshot: Record<string, number> = {}
  for (const relativePath of fs.readdirSync(generatedDir, { recursive: true }) as string[]) {
    if (!relativePath.endsWith('.mjs') || relativePath.startsWith('chunks')) continue
    snapshot[relativePath] = fs.statSync(path.join(generatedDir, relativePath)).mtimeMs
  }
  return snapshot
}

const WORKFLOWS_SOURCE = `
  import { probeStore } from '@/modules/probe/lib/state'
  export const allCodeWorkflows = []
  export const workflowProbe = probeStore
`

type LazyLoadResult = { loaded: boolean; message?: string }

function startLongRunningProcess(appRoot: string, releaseFlag: string) {
  const loaderUrl = pathToFileURL(path.resolve(__dirname, '../dynamicLoader.ts')).href
  const script = `
    import fs from 'node:fs'
    import { loadBootstrapData } from ${JSON.stringify(loaderUrl)}
    const data = await loadBootstrapData(process.argv[1])
    process.stdout.write('ready\\n')
    while (!fs.existsSync(process.argv[2])) await new Promise((resolve) => setTimeout(resolve, 50))
    try {
      await data.commandLoaderEntries[0].load()
      process.stdout.write(JSON.stringify({ loaded: true }))
    } catch (error) {
      process.stdout.write(JSON.stringify({ loaded: false, message: String(error?.message ?? error) }))
    }
  `
  const child = spawn(
    process.execPath,
    ['--import', 'tsx', '--input-type=module', '-e', script, appRoot, releaseFlag],
    { cwd: process.cwd(), env: { ...process.env, OM_LOG_DESTINATION: 'stderr' } },
  )
  let stdout = ''
  const ready = new Promise<void>((resolve, reject) => {
    child.stdout.on('data', (data: Buffer) => {
      stdout += data.toString()
      if (stdout.includes('ready\n')) resolve()
    })
    child.once('close', () => reject(new Error(`long-running process exited early: ${stdout}`)))
  })
  const result = new Promise<LazyLoadResult>((resolve, reject) => {
    child.once('close', () => {
      try {
        resolve(JSON.parse(stdout.slice(stdout.indexOf('ready\n') + 'ready\n'.length)) as LazyLoadResult)
      } catch (error) {
        reject(error)
      }
    })
  })
  ready.catch(() => undefined)
  return { ready, result }
}

describe('dynamic loader — one module graph across bootstrap registries (#8634)', () => {
  const appRoots: string[] = []

  afterAll(() => {
    for (const appRoot of appRoots) fs.rmSync(appRoot, { recursive: true, force: true })
  })

  function createAppRoot(): string {
    const appRoot = writeFixture()
    appRoots.push(appRoot)
    return appRoot
  }

  it('evaluates an app module reached from several registries once and shares its state', () => {
    const result = probeInNode(createAppRoot())

    expect(result).toEqual({
      evaluations: 1,
      sameStore: true,
      diSees: 'held',
      commandSees: 'held',
      instanceofAcrossRegistries: true,
      revisions: { cli: 1, di: 1 },
      eventsShareStore: null,
      searchConfigCount: 0,
    })
  })

  it('keeps one module graph when the bootstrap loads from a warm cache', () => {
    const appRoot = createAppRoot()
    probeInNode(appRoot)

    const result = probeInNode(appRoot)

    expect(result.evaluations).toBe(1)
    expect(result.sameStore).toBe(true)
    expect(result.commandSees).toBe('held')
  })

  it('reuses the shared build when nothing changed', () => {
    const appRoot = createAppRoot()
    probeInNode(appRoot)
    const before = snapshotCompiledOutputs(appRoot)

    const buildIdBefore = readCacheMetadata(appRoot, 'modules.cli.generated').buildId
    probeInNode(appRoot)

    expect(snapshotCompiledOutputs(appRoot)).toEqual(before)
    expect(readCacheMetadata(appRoot, 'modules.cli.generated').buildId).toBe(buildIdBefore)
  })

  it('rebuilds every entry against the new chunk when a shared app module changes', () => {
    const appRoot = createAppRoot()
    probeInNode(appRoot)
    const statePath = path.join(appRoot, 'src/modules/probe/lib/state.ts')
    fs.writeFileSync(statePath, STATE_SOURCE.replace('revision = 1', 'revision = 2'))

    const result = probeInNode(appRoot)

    expect(result.revisions).toEqual({ cli: 2, di: 2 })
    expect(result.evaluations).toBe(1)
    expect(result.sameStore).toBe(true)
  })

  it('adds an optional registry that appears later to the shared module graph', () => {
    const appRoot = createAppRoot()
    expect(probeInNode(appRoot).eventsShareStore).toBeNull()
    writeFile(appRoot, '.mercato/generated/events.generated.ts', EVENTS_SOURCE)

    const result = probeInNode(appRoot)

    expect(result.eventsShareStore).toBe(true)
    expect(result.evaluations).toBe(1)
    expect(readCacheMetadata(appRoot, 'events.generated').isolated).toBeUndefined()
  })

  it('prunes only chunks that the current build no longer uses and no bootstrap loaded for a week', () => {
    const appRoot = createAppRoot()
    probeInNode(appRoot)
    const chunkDir = path.join(appRoot, '.mercato/generated/chunks')
    const staleChunk = path.join(chunkDir, 'chunk-STALE.mjs')
    const recentChunk = path.join(chunkDir, 'chunk-RECENT.mjs')
    fs.writeFileSync(staleChunk, 'export {}\n')
    fs.writeFileSync(recentChunk, 'export {}\n')
    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000)
    fs.utimesSync(staleChunk, eightDaysAgo, eightDaysAgo)
    const statePath = path.join(appRoot, 'src/modules/probe/lib/state.ts')
    fs.writeFileSync(statePath, STATE_SOURCE.replace('revision = 1', 'revision = 3'))

    const result = probeInNode(appRoot)

    expect(result.revisions).toEqual({ cli: 3, di: 3 })
    expect(fs.existsSync(staleChunk)).toBe(false)
    expect(fs.existsSync(recentChunk)).toBe(true)
  })

  it('keeps a lazy chunk that a running process has not imported yet when another process rebuilds', async () => {
    const appRoot = createAppRoot()
    probeInNode(appRoot)
    const chunkDir = path.join(appRoot, '.mercato/generated/chunks')
    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000)
    for (const chunk of fs.readdirSync(chunkDir)) fs.utimesSync(path.join(chunkDir, chunk), eightDaysAgo, eightDaysAgo)
    const releaseFlag = path.join(appRoot, 'release-long-running-process')
    const longRunning = startLongRunningProcess(appRoot, releaseFlag)
    await longRunning.ready
    const commandPath = path.join(appRoot, 'src/modules/probe/commands/probe.ts')
    fs.writeFileSync(commandPath, `${COMMAND_SOURCE}\nexport const edited = true\n`)

    probeInNode(appRoot)
    fs.writeFileSync(releaseFlag, '')

    expect(await longRunning.result).toEqual({ loaded: true })
  })

  it('rebuilds an entry left over from an older build when it reappears', () => {
    const appRoot = createAppRoot()
    writeFile(appRoot, '.mercato/generated/events.generated.ts', EVENTS_SOURCE)
    expect(probeInNode(appRoot).eventsShareStore).toBe(true)
    fs.rmSync(path.join(appRoot, '.mercato/generated/events.generated.ts'))
    writeFile(appRoot, '.mercato/generated/workflows.generated.ts', WORKFLOWS_SOURCE)
    expect(probeInNode(appRoot).eventsShareStore).toBeNull()
    writeFile(appRoot, '.mercato/generated/events.generated.ts', EVENTS_SOURCE)

    const result = probeInNode(appRoot)

    expect(result.eventsShareStore).toBe(true)
    expect(result.evaluations).toBe(1)
    expect(readCacheMetadata(appRoot, 'events.generated').buildId)
      .toBe(readCacheMetadata(appRoot, 'modules.cli.generated').buildId)
  })

  it('falls back to separate builds and still loads every other registry when an optional registry does not compile', () => {
    const appRoot = createAppRoot()
    writeFile(appRoot, '.mercato/generated/search.generated.ts', 'export const searchModuleConfigs = [\n')

    const result = probeInNode(appRoot)

    expect(result.searchConfigCount).toBe(0)
    expect(result.revisions).toEqual({ cli: 1, di: 1 })
    expect(result.evaluations).toBe(3)
    expect(readCacheMetadata(appRoot, 'modules.cli.generated').isolated).toBe(true)
  })

  it('switches between separate and shared builds with OM_DYNAMIC_LOADER_SHARED_CHUNKS, whatever the cache holds', () => {
    const appRoot = createAppRoot()

    const isolated = probeInNode(appRoot, { OM_DYNAMIC_LOADER_SHARED_CHUNKS: 'false' })

    expect(isolated.evaluations).toBe(3)
    expect(isolated.sameStore).toBe(false)
    expect(readCacheMetadata(appRoot, 'modules.cli.generated').isolated).toBe(true)
    expect(fs.existsSync(path.join(appRoot, '.mercato/generated/chunks'))).toBe(false)

    const shared = probeInNode(appRoot)

    expect(shared.evaluations).toBe(1)
    expect(shared.sameStore).toBe(true)
    expect(readCacheMetadata(appRoot, 'modules.cli.generated').isolated).toBeUndefined()

    const switchedOffAgain = probeInNode(appRoot, { OM_DYNAMIC_LOADER_SHARED_CHUNKS: 'false' })

    expect(switchedOffAgain.evaluations).toBe(3)
    expect(readCacheMetadata(appRoot, 'modules.cli.generated').isolated).toBe(true)
  })

  it('tracks only chunk outputs when loadBootstrapData receives a relative appRoot', () => {
    const appRoot = createAppRoot()
    const relativeAppRoot = path.relative(process.cwd(), appRoot)

    const result = probeInNode(relativeAppRoot)

    expect(result.evaluations).toBe(1)
    expect(result.sameStore).toBe(true)
    const chunks = readCacheMetadata(appRoot, 'modules.cli.generated').chunks ?? []
    expect(chunks.length).toBeGreaterThan(0)
    expect(chunks.every((chunk) => chunk.startsWith('chunks/'))).toBe(true)
  })
})
