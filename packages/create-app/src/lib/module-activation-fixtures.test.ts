import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { after, before } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { buildSync } from 'esbuild'
import {
  DESIGN_SYSTEM_ACTIVATION_ENTRY,
  EXAMPLE_ACTIVATION_ENTRY,
  assertDesignSystemActivation,
  assertExampleActivation,
  assertModulesUnregistered,
  runActivationFixture,
  type ModuleActivationEntry,
} from '../../../../scripts/lib/module-activation-fixtures.ts'

// Disabled-by-default delivery contract, activation half: every preset ships the
// `example` and `design_system` sources without registering them, so both must
// still work when a developer explicitly enables one — and neither may drag the
// other in. `starter-preset-example-delivery.test.ts` owns the disabled half.
//
// This fixture drives the real scaffolder and the real generator suite against a
// generated app. It stages `node_modules/@open-mercato/*` from the workspace
// build output instead of installing from a registry. The resolver discovers
// non-symlinked package directories exposing `dist/modules`. The OpenAPI bundle
// also needs the installed runtime dependencies, which this fixture links from
// the workspace. `scripts/test-create-app.ts` tests a real Verdaccio install.
//
// Both fixtures share one scaffolded app, which additionally proves each fixture
// restores the shipped module set instead of leaking it into the next one.

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PACKAGE_ROOT = path.resolve(__dirname, '..', '..')
const REPO_ROOT = path.resolve(PACKAGE_ROOT, '..', '..')
const CLI_ENTRY = path.join(PACKAGE_ROOT, 'src', 'index.ts')
const CLI_SCAFFOLD_TIMEOUT_MS = 120_000
const DISABLED_BY_DEFAULT_MODULE_IDS = ['example', 'example_customers_sync', 'design_system']

type ActivationFixtureApp = {
  appDir: string
  generate: () => Promise<void>
}

let fixtureRoot: string | undefined
let fixtureApp: ActivationFixtureApp

function stageInstalledPackages(appDir: string): void {
  const appNodeModules = path.join(appDir, 'node_modules')
  const scopeDir = path.join(appNodeModules, '@open-mercato')
  fs.mkdirSync(scopeDir, { recursive: true })

  const workspaceNodeModules = path.join(REPO_ROOT, 'node_modules')
  for (const entry of fs.readdirSync(workspaceNodeModules)) {
    if (entry.startsWith('.') || entry === '@open-mercato') continue
    fs.symlinkSync(path.join(workspaceNodeModules, entry), path.join(appNodeModules, entry), 'junction')
  }

  const packagesDir = path.join(REPO_ROOT, 'packages')
  let staged = 0
  for (const dirent of fs.readdirSync(packagesDir, { withFileTypes: true })) {
    if (!dirent.isDirectory()) continue
    const packageDir = path.join(packagesDir, dirent.name)
    const manifestPath = path.join(packageDir, 'package.json')
    const distDir = path.join(packageDir, 'dist')
    if (!fs.existsSync(manifestPath) || !fs.existsSync(distDir)) continue

    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
      name?: string
      version?: string
      main?: string
      type?: string
      exports?: unknown
    }
    if (!manifest.name?.startsWith('@open-mercato/')) continue

    const installedDir = path.join(scopeDir, manifest.name.slice('@open-mercato/'.length))
    fs.mkdirSync(installedDir, { recursive: true })
    fs.writeFileSync(
      path.join(installedDir, 'package.json'),
      `${JSON.stringify({
        name: manifest.name,
        version: manifest.version,
        main: manifest.main,
        type: manifest.type,
        exports: manifest.exports,
      }, null, 2)}\n`,
    )
    fs.symlinkSync(distDir, path.join(installedDir, 'dist'), 'dir')
    staged += 1
  }

  assert.ok(
    staged > 0,
    'No built @open-mercato packages found; run `yarn build:packages` before the activation fixtures',
  )
}

function scaffoldApp(targetRoot: string): string {
  const appDir = path.join(targetRoot, 'activation-app')
  const result = spawnSync(
    process.execPath,
    ['--import', 'tsx', CLI_ENTRY, appDir, '--skip-agentic-setup', '--preset', 'classic'],
    {
      cwd: PACKAGE_ROOT,
      encoding: 'utf8',
      env: process.env,
      timeout: CLI_SCAFFOLD_TIMEOUT_MS,
    },
  )
  assert.equal(
    result.status,
    0,
    `expected CLI scaffold to succeed\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
  )

  stageInstalledPackages(appDir)
  return appDir
}

async function createGenerator(appDir: string): Promise<() => Promise<void>> {
  const { createResolver } = await import(path.join(REPO_ROOT, 'packages', 'cli', 'src', 'lib', 'resolver.ts'))
  const generators = await import(
    path.join(REPO_ROOT, 'packages', 'cli', 'src', 'lib', 'generators', 'index.ts')
  )

  return async () => {
    const resolver = createResolver(appDir)
    assert.equal(
      resolver.isMonorepo(),
      false,
      'The scaffolded fixture app must resolve in standalone mode',
    )
    await generators.generateEntityIds({ resolver, quiet: true })
    await generators.generateModuleRegistries({ resolver, quiet: true })
    await generators.generateModuleEntities({ resolver, quiet: true })
    await generators.generateModuleDi({ resolver, quiet: true })
    await generators.generateModuleInstrumentation({ resolver, quiet: true })
    await generators.generateModulePackageSources({ resolver, quiet: true })
    await generators.generateOpenApi({ resolver, quiet: true })
  }
}

function assertAppModulesEvaluate(appDir: string): void {
  const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'activation-modules-evaluation-'))
  const outputPath = path.join(outputDir, 'modules.mjs')
  try {
    buildSync({
      entryPoints: [path.join(appDir, 'src', 'modules.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      outfile: outputPath,
      logLevel: 'silent',
    })
    const result = spawnSync(process.execPath, [outputPath], {
      cwd: appDir,
      encoding: 'utf8',
      env: process.env,
      timeout: CLI_SCAFFOLD_TIMEOUT_MS,
    })
    assert.equal(
      result.status,
      0,
      `expected activated src/modules.ts to evaluate\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
    )
  } finally {
    fs.rmSync(outputDir, { recursive: true, force: true })
  }
}

before(async () => {
  fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'create-mercato-app-activation-'))
  const appDir = scaffoldApp(fixtureRoot)
  const generate = await createGenerator(appDir)
  await generate()
  await assertModulesUnregistered(appDir, DISABLED_BY_DEFAULT_MODULE_IDS)
  fixtureApp = { appDir, generate }
}, { timeout: CLI_SCAFFOLD_TIMEOUT_MS })

async function runFixture(
  entry: ModuleActivationEntry,
  assertActivation: (appDir: string) => Promise<void>,
): Promise<void> {
  const { appDir, generate } = fixtureApp
  await runActivationFixture({
    appDir,
    entry,
    generate,
    assertActivation: async (activatedAppDir) => {
      assertAppModulesEvaluate(activatedAppDir)
      await assertActivation(activatedAppDir)
    },
  })
  await assertModulesUnregistered(appDir, DISABLED_BY_DEFAULT_MODULE_IDS)
}

after(() => {
  if (fixtureRoot) fs.rmSync(fixtureRoot, { recursive: true, force: true })
})

test('native Node can load the built Messages process DI registrar', () => {
  const registrar = pathToFileURL(path.join(
    fixtureApp.appDir, 'node_modules', '@open-mercato', 'core', 'dist', 'modules', 'messages', 'di.js',
  )).href
  const result = spawnSync(process.execPath, [
    '--input-type=module',
    '--eval',
    `import assert from 'node:assert/strict'
     import { register } from ${JSON.stringify(registrar)}
     const services = {}
     register({ register(entries) { Object.assign(services, entries) } })
     assert.equal(typeof services.externalEmailBudget?.resolve, 'function')`,
  ], {
    cwd: fixtureApp.appDir,
    encoding: 'utf8',
    timeout: 15_000,
  })
  assert.equal(result.status, 0, result.stderr || result.error?.message)
})

test('enabling the example module in a generated app registers the Todo surface only', async () => {
  await runFixture(EXAMPLE_ACTIVATION_ENTRY, async (appDir) => {
    await assertExampleActivation(appDir)

    const openApiPath = path.join(appDir, '.mercato', 'generated', 'openapi.generated.json')
    type JsonSchemaContent = { content?: { 'application/json'?: { schema?: unknown } } }
    const openApi = JSON.parse(fs.readFileSync(openApiPath, 'utf8')) as {
      paths: Record<string, Record<string, {
        requestBody?: JsonSchemaContent
        responses?: Record<string, JsonSchemaContent>
      }>>
    }
    const update = openApi.paths['/api/example/todos/section-policy']?.put
    assert.ok(update?.requestBody?.content?.['application/json']?.schema, 'Missing typed Todo section-policy request')
    assert.ok(update.responses?.['422']?.content?.['application/json']?.schema, 'Missing typed Todo section-policy validation response')
  })
})

test('enabling the design_system module in a generated app registers the gallery only', async () => {
  await runFixture(DESIGN_SYSTEM_ACTIVATION_ENTRY, assertDesignSystemActivation)
})

test('standalone integration preparation registers the example and test-app component overrides', async () => {
  const { appDir, generate } = fixtureApp
  const modulesPath = path.join(appDir, 'src', 'modules.ts')
  const baselineSource = fs.readFileSync(modulesPath, 'utf8')
  const cardFixturePath = path.join(appDir, 'src', 'modules', 'deal_card_reference')
  assert.ok(!fs.existsSync(cardFixturePath), 'The scaffold should omit the test-app component fixture')
  try {
    const prepared = spawnSync(process.execPath, [
      '--import', 'tsx', 'scripts/prepare-standalone-example-integration.ts', appDir,
    ], { cwd: REPO_ROOT, encoding: 'utf8' })
    assert.equal(prepared.status, 0, prepared.stderr)
    await generate()
    assertAppModulesEvaluate(appDir)

    const source = fs.readFileSync(modulesPath, 'utf8')
    assert.match(source, /features: \{ 'example\.manage': null \}/)
    assert.doesNotMatch(source, /exampleCalendarOverrides/)
    assert.match(source, /groupOrder: \['example\.nav\.group'\]/)
    assert.match(source, /injection: \{ 'example:override-probe:widget': null \}/)
    assert.match(source, /'GET \/api\/example\/override-probe'/)
    assert.match(source, /source: 'modules\.ts override'/)
    const registry = fs.readFileSync(path.join(appDir, '.mercato/generated/component-overrides.generated.ts'), 'utf8')
    assert.match(registry, /modules\/deal_card_reference\/widgets\/components["']/)
  } finally {
    fs.writeFileSync(modulesPath, baselineSource)
    fs.rmSync(cardFixturePath, { recursive: true, force: true })
    await generate()
  }
})
