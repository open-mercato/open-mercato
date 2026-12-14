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
import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'

type ProbeResult = {
  evaluations: number
  sameStore: boolean
  diSees: string | null
  commandSees: string | null
  instanceofAcrossRegistries: boolean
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
    import { probeStore, ProbeRecord } from '@/modules/probe/lib/state'
    export const modules = [{ id: 'probe', probe: { probeStore, ProbeRecord } }]
  `,
  'di.generated': `
    import { probeStore, ProbeRecord } from '@/modules/probe/lib/state'
    export const diRegistrars = [() => ({ probeStore, ProbeRecord })]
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

function probeInNode(appRoot: string): ProbeResult {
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
      ...seen,
    }))
  `
  return JSON.parse(execFileSync(
    process.execPath,
    ['--import', 'tsx', '--input-type=module', '-e', script, appRoot],
    {
      cwd: process.cwd(),
      encoding: 'utf8',
      env: { ...process.env, OM_LOG_DESTINATION: 'stderr' },
    },
  )) as ProbeResult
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

  it.failing('evaluates an app module reached from several registries once and shares its state', () => {
    const result = probeInNode(createAppRoot())

    expect(result).toEqual({
      evaluations: 1,
      sameStore: true,
      diSees: 'held',
      commandSees: 'held',
      instanceofAcrossRegistries: true,
    })
  })

  it.failing('keeps one module graph when the bootstrap loads from a warm cache', () => {
    const appRoot = createAppRoot()
    probeInNode(appRoot)

    const result = probeInNode(appRoot)

    expect(result.evaluations).toBe(1)
    expect(result.sameStore).toBe(true)
    expect(result.commandSees).toBe('held')
  })
})
