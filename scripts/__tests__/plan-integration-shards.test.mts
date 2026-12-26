import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { parse } from 'yaml'
import { assignIntegrationSpecs, planIntegrationShards } from '../ci/plan-integration-shards.mts'
import {
  discoverIntegrationSpecFiles,
  filterIntegrationSpecsForModules,
  parseIntegrationModuleList,
} from '../../packages/cli/src/lib/testing/integration-discovery.ts'

const workflow = parse(readFileSync('.github/workflows/ci.yml', 'utf8'))
const integration = workflow.jobs['ephemeral-integration']
const planner = workflow.jobs.prepare.steps.find((step: { id?: string }) => step.id === 'shard-plan')
const runtimeEnv = Object.entries({ ...workflow.env, ...integration.env })
  .flatMap(([name, value]) => typeof value === 'string' && !value.includes('${{') ? [[name, value]] : [])

test('weighted shards minimize the largest contiguous slice using the historical median for new specs', () => {
  const weights = { 'a.spec.ts': 800, 'b.spec.ts': 100, 'c.spec.ts': 100 }
  const specs = ['g.spec.ts', 'c.spec.ts', 'b.spec.ts', 'a.spec.ts', 'f.spec.ts', 'd.spec.ts', 'e.spec.ts']
  const result = assignIntegrationSpecs(specs, 2, weights)
  assert.deepEqual(result.include, [
    { shard: '1/2', specs: 'a.spec.ts,b.spec.ts,c.spec.ts' },
    { shard: '2/2', specs: 'd.spec.ts,e.spec.ts,f.spec.ts,g.spec.ts' },
  ])
  assert.deepEqual(assignIntegrationSpecs(specs.reverse(), 2, weights), result)
})

test('one dominant spec leaves a nonempty slice for every remaining shard', () => {
  const specs = ['a.spec.ts', 'b.spec.ts', 'c.spec.ts', 'd.spec.ts']
  assert.deepEqual(assignIntegrationSpecs(specs, 3, { 'a.spec.ts': 10_000, 'b.spec.ts': 1 }).include, [
    { shard: '1/3', specs: 'a.spec.ts' },
    { shard: '2/3', specs: 'b.spec.ts,c.spec.ts' },
    { shard: '3/3', specs: 'd.spec.ts' },
  ])
})

test('the manifest partitions the ephemeral Playwright selection exactly once', (context) => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'ci-weighted-shards-'))
  context.after(() => rmSync(directory, { recursive: true, force: true }))
  const file = path.join(directory, 'assignments.json')
  const root = process.cwd()
  assert.deepEqual(planner.env, integration.env)
  for (const [name, value] of runtimeEnv) {
    const previous = process.env[name]
    context.after(() => {
      if (previous === undefined) delete process.env[name]
      else process.env[name] = previous
    })
    process.env[name] = value
  }
  const discovered = discoverIntegrationSpecFiles(root, path.join(root, '.ai/qa/tests/__legacy_disabled__'))
    .filter(({ path: specPath }) => !specPath.startsWith('packages/create-app/template/'))
  for (const modules of ['', 'catalog,customers']) {
    const plan = planIntegrationShards(root, modules, file)
    const { include } = JSON.parse(readFileSync(file, 'utf8')) as ReturnType<typeof assignIntegrationSpecs>
    const assigned = include.flatMap(({ specs }) => specs.split(','))
    const expected = filterIntegrationSpecsForModules(discovered, parseIntegrationModuleList(modules))
      .map(({ path: specPath }) => specPath)
    assert.deepEqual(include.map(({ shard }) => shard), plan.matrix)
    assert.equal(assigned.length, new Set(assigned).size)
    assert.deepEqual(assigned, expected.sort(new Intl.Collator('en').compare))
    if (modules === '') {
      for (const prefix of ['TC-CHANNEL-EMAIL-033', 'TC-ONB-001', 'TC-PUSH-004', 'TC-SS-001']) {
        assert.ok(assigned.some((specPath) => path.basename(specPath).startsWith(prefix)), prefix)
      }
    }
  }
  rmSync(file)
  const singleShard = planIntegrationShards(root, 'sync_shopify', file)
  assert.deepEqual(singleShard.matrix, ['1/1'])
  assert.ok(singleShard.selected > 0)
  assert.throws(() => readFileSync(file), { code: 'ENOENT' })
})

test('Playwright collects the same manifest specs, including runtime-gated tests', (context) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'ci-playwright-collection-'))
  context.after(() => rmSync(root, { recursive: true, force: true }))
  const config = '.ai/qa/tests/playwright.config.ts'
  const discovery = 'packages/cli/src/lib/testing/integration-discovery.ts'
  for (const file of [config, discovery]) {
    const target = path.join(root, file)
    mkdirSync(path.dirname(target), { recursive: true })
    copyFileSync(file, target)
  }
  symlinkSync(path.resolve('node_modules'), path.join(root, 'node_modules'), 'junction')

  const writeSpec = (location: string, metadata = '') => {
    const target = path.join(root, location)
    mkdirSync(path.dirname(target), { recursive: true })
    writeFileSync(target, `import { test } from '@playwright/test';\n${metadata}\ntest('collects', () => {});\n`)
  }
  const expected = Array.from({ length: 16 }, (_, index) => {
    const spec = `packages/core/src/modules/${index < 8 ? 'catalog' : 'customers'}/__integration__/test-${index}.spec.ts`
    writeSpec(spec, "export const integrationMeta = { requiredEnvVars: ['OM_PUSH_FAKE_PROVIDERS'], requiredAnyEnvVars: ['JWT_SECRET'] };")
    return spec
  })
  writeSpec('packages/create-app/template/src/modules/catalog/__integration__/standalone.spec.ts')
  writeSpec('packages/core/src/modules/catalog/__integration__/disabled.spec.ts',
    "export const integrationMeta = { requiredEnvVars: ['OM_FIXTURE_DISABLED'] };")
  const weights = path.join(root, 'scripts', 'ci', 'integration-shard-weights.json')
  mkdirSync(path.dirname(weights), { recursive: true })
  writeFileSync(weights, JSON.stringify({ durationsMs: { [expected[0]]: 100 } }))

  const env = {
    ...process.env,
    ...Object.fromEntries(runtimeEnv),
    OM_FIXTURE_DISABLED: '',
    OM_INTEGRATION_SPECS: '',
    OM_INTEGRATION_SKIP_METADATA_FILTERS: '',
    OM_INTEGRATION_APP_ONLY: '',
    OM_INTEGRATION_DISCOVERY_SELECTION_REPORT: '',
  }
  for (const modules of ['', 'catalog']) {
    const manifest = path.join(root, 'assignments.json')
    const planned = spawnSync(process.execPath, ['--input-type=module', '-e',
      'const { planIntegrationShards } = await import(process.argv[1]); planIntegrationShards(...process.argv.slice(2));',
      new URL('../ci/plan-integration-shards.mts', import.meta.url).href, root, modules, manifest],
    { env, encoding: 'utf8', timeout: 30000 })
    assert.equal(planned.status, 0, planned.stderr)
    const { include } = JSON.parse(readFileSync(manifest, 'utf8')) as ReturnType<typeof assignIntegrationSpecs>
    const assigned = include.flatMap(({ specs }) => specs.split(',')).sort()

    const collection = spawnSync(process.execPath, [path.resolve('node_modules/playwright/cli.js'),
      'test', '--config', config, '--list', '--reporter=json'], {
      cwd: root,
      env: { ...env, OM_INTEGRATION_MODULES: modules },
      encoding: 'utf8',
      timeout: 30000,
    })
    assert.equal(collection.status, 0, collection.stderr || collection.stdout)
    const { suites } = JSON.parse(collection.stdout) as { suites: Array<{ file: string }> }
    const collected = suites.map(({ file }) => file).sort()
    assert.deepEqual(assigned, collected)
    assert.deepEqual(collected, expected.filter((spec) => !modules || spec.includes(`/${modules}/`)).sort())
  }
})

test('invalid inputs cannot emit a partial assignment', () => {
  assert.throws(() => assignIntegrationSpecs(['test.spec.ts', 'test.spec.ts'], 2, { 'test.spec.ts': 1 }))
  assert.throws(() => assignIntegrationSpecs(['test.spec.ts'], 2, { 'test.spec.ts': 1 }))
  assert.throws(() => assignIntegrationSpecs(['test.spec.ts'], 1, { 'test.spec.ts': 0 }))
  assert.throws(() => assignIntegrationSpecs(['comma,path.spec.ts'], 1, { 'comma,path.spec.ts': 1 }))
})

const verifyManifest = workflow.jobs['integration-assignments'].steps.find((step: { id?: string }) => step.id === 'manifest')
const fallbackMatrix = ['1/2', '2/2']
const goodManifest = JSON.stringify(assignIntegrationSpecs(['a.spec.ts', 'b.spec.ts'], 2, { 'a.spec.ts': 1 }))

test('the workflow uses one verified matrix or falls back for all shards', (context) => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'ci-shard-manifest-'))
  context.after(() => rmSync(directory, { recursive: true, force: true }))
  const manifest = path.join(directory, 'shard-assignments.json')
  const output = path.join(directory, 'output')
  const sha256 = (value: string) => createHash('sha256').update(value).digest('hex')
  for (const [data, expectedSha, shouldLoad] of [
    [undefined, sha256(goodManifest), false],
    [goodManifest, sha256(goodManifest), true],
    [goodManifest, sha256('wrong content'), false],
    ['invalid json', sha256('invalid json'), false],
    ['{"include":[{"shard":"1/2","specs":"a.spec.ts"}]}', undefined, false],
  ] as const) {
    if (data !== undefined) writeFileSync(manifest, data)
    writeFileSync(output, '')
    const result = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', verifyManifest.run], {
      cwd: directory,
      env: {
        ...process.env,
        GITHUB_OUTPUT: output,
        EXPECTED_SHA: expectedSha ?? sha256(data ?? ''),
        FALLBACK_MATRIX: JSON.stringify(fallbackMatrix),
      },
      encoding: 'utf8',
      timeout: 10000,
    })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(readFileSync(output, 'utf8'), shouldLoad ? `matrix=${goodManifest}\n` : '')
    if (!shouldLoad) assert.match(result.stdout, /falling back to Playwright --shard/)
  }
  assert.match(integration.strategy.matrix, /result == 'success' && .*outputs\.matrix\) \|\|.*outputs\.shard_matrix/)
  assert.equal(workflow.jobs['ephemeral-integration'].name, 'ephemeral-integration (${{ matrix.shard }})')
})
