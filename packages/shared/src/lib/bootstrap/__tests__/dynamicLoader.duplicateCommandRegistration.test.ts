/**
 * @jest-environment node
 *
 * CLI and worker processes compile every generated registry into its own bundle with app
 * sources inlined (#8634). A command file that an app module's `di.ts` or `cli.ts` imports
 * is therefore evaluated once per bundle, and its top-level `registerCommand` runs again
 * when `command-loaders.generated` loads its own copy. Outside development the registry
 * used to throw on that repeat: at bootstrap when two eagerly loaded bundles inline the
 * file, and on the first lazy resolution of a sibling command otherwise.
 *
 * The fixture is compiled with the real `compileAppSourceFile` and run in a separate Node
 * process against the real command registry, published into the fixture as the external
 * `@open-mercato/shared` package so every bundle shares one registry instance, exactly as
 * in a standalone app.
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { compileAppSourceFile } from '../dynamicLoader'

type RunResult = {
  startup: string
  'foo.update': string
  'foo.create': string
}

const GENERATED_ENTRIES = ['modules.cli.generated', 'di.generated', 'command-loaders.generated'] as const

function writeFile(root: string, relativePath: string, content: string) {
  const filePath = path.join(root, relativePath)
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, content)
}

async function publishRealCommandRegistry(appRoot: string) {
  const esbuild = await import('esbuild')
  const packageDir = path.join(appRoot, 'node_modules', '@open-mercato', 'shared')
  fs.mkdirSync(packageDir, { recursive: true })
  fs.writeFileSync(path.join(packageDir, 'package.json'), JSON.stringify({
    name: '@open-mercato/shared',
    type: 'module',
    exports: { './lib/commands/registry': './registry.mjs' },
  }))
  await esbuild.build({
    entryPoints: [path.resolve(__dirname, '../../commands/registry.ts')],
    outfile: path.join(packageDir, 'registry.mjs'),
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node18',
    logLevel: 'silent',
  })
}

function writeFixtureApp(appRoot: string, importers: Array<'di' | 'cli'>) {
  writeFile(appRoot, 'package.json', JSON.stringify({ name: 'app', type: 'module' }))
  writeFile(appRoot, 'tsconfig.json', JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'ESNext' } }))
  for (const name of ['create', 'update']) {
    writeFile(appRoot, `src/modules/foo/commands/${name}.ts`, [
      "import { registerCommand } from '@open-mercato/shared/lib/commands/registry'",
      `export const ${name}Command = { id: 'foo.${name}', async execute() { return '${name}' } }`,
      `registerCommand(${name}Command as never)`,
      '',
    ].join('\n'))
  }
  const importingSource = "import { createCommand } from './commands/create'\nexport const touched = createCommand.id\n"
  const plainSource = 'export const touched = null\n'
  writeFile(appRoot, 'src/modules/foo/di.ts', importers.includes('di') ? importingSource : plainSource)
  writeFile(appRoot, 'src/modules/foo/cli.ts', importers.includes('cli') ? importingSource : plainSource)
  writeFile(appRoot, '.mercato/generated/di.generated.ts',
    "import * as D_foo from '../../src/modules/foo/di'\nexport const diRegistrars = [D_foo.touched]\n")
  writeFile(appRoot, '.mercato/generated/modules.cli.generated.ts',
    "import * as C_foo from '../../src/modules/foo/cli'\nexport const modules = [{ id: 'foo', cli: C_foo.touched }]\n")
  writeFile(appRoot, '.mercato/generated/command-loaders.generated.ts', [
    'export const commandLoaderEntries = [',
    "  { moduleId: 'foo', id: 'foo.create', key: 'foo:commands:create', load: () => import('../../src/modules/foo/commands/create') },",
    "  { moduleId: 'foo', key: 'foo:commands:create', load: () => import('../../src/modules/foo/commands/create') },",
    "  { moduleId: 'foo', id: 'foo.update', key: 'foo:commands:update', load: () => import('../../src/modules/foo/commands/update') },",
    "  { moduleId: 'foo', key: 'foo:commands:update', load: () => import('../../src/modules/foo/commands/update') },",
    ']',
    '',
  ].join('\n'))
  writeFile(appRoot, 'run.mjs', [
    "import { commandRegistry, registerCommandLoaders } from '@open-mercato/shared/lib/commands/registry'",
    'const result = {}',
    'try {',
    "  await Promise.all([import('./.mercato/generated/modules.cli.generated.mjs'), import('./.mercato/generated/di.generated.mjs')])",
    "  result.startup = 'ok'",
    '} catch (error) {',
    '  result.startup = `threw: ${error.message}`',
    '}',
    "const { commandLoaderEntries } = await import('./.mercato/generated/command-loaders.generated.mjs')",
    'registerCommandLoaders(commandLoaderEntries)',
    "for (const id of ['foo.update', 'foo.create']) {",
    '  try {',
    '    const handler = commandRegistry.get(id) ?? await commandRegistry.load(id)',
    "    result[id] = handler ? await handler.execute() : 'missing'",
    '  } catch (error) {',
    '    result[id] = `threw: ${error.message}`',
    '  }',
    '}',
    'console.log(JSON.stringify(result))',
    '',
  ].join('\n'))
}

async function runFixture(appRoot: string): Promise<RunResult> {
  const generatedDir = path.join(appRoot, '.mercato', 'generated')
  for (const entry of GENERATED_ENTRIES) {
    await compileAppSourceFile(path.join(generatedDir, `${entry}.ts`), {
      appRoot,
      outFile: path.join(generatedDir, `${entry}.mjs`),
      silent: true,
    })
  }
  const child = spawnSync(process.execPath, [path.join(appRoot, 'run.mjs')], {
    cwd: appRoot,
    encoding: 'utf8',
    env: { ...process.env, NODE_ENV: 'production', OM_LOG_LEVEL: 'error' },
  })
  expect(child.stderr).not.toContain('ERR_MODULE_NOT_FOUND')
  expect(child.status).toBe(0)
  const lines = child.stdout.trim().split('\n')
  return JSON.parse(lines[lines.length - 1]) as RunResult
}

describe('dynamicLoader — command file inlined into several generated bundles (#8634)', () => {
  let appRoot: string

  beforeEach(async () => {
    appRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'om-duplicate-command-')))
    await publishRealCommandRegistry(appRoot)
  })

  afterEach(() => {
    fs.rmSync(appRoot, { recursive: true, force: true })
  })

  it('bootstraps when di.ts and cli.ts both import the same command file', async () => {
    writeFixtureApp(appRoot, ['di', 'cli'])

    const result = await runFixture(appRoot)

    expect(result.startup).toBe('ok')
    expect(result['foo.update']).toBe('update')
    expect(result['foo.create']).toBe('create')
  })

  it('resolves a sibling command on first use when only di.ts imports a command file', async () => {
    writeFixtureApp(appRoot, ['di'])

    const result = await runFixture(appRoot)

    expect(result.startup).toBe('ok')
    expect(result['foo.update']).toBe('update')
    expect(result['foo.create']).toBe('create')
  })
})
