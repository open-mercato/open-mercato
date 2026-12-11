import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { parse as parseYaml } from 'yaml'
import {
  FULL_SUITE_SHARD_COUNT,
  TARGET_SHARD_SECONDS,
  balanceShards,
  parsePlanArgs,
  planFromSpecs,
  planIntegrationShards,
  planShardCount,
  selectSpecs,
  shardMatrix,
  specSeconds,
} from '../ci/plan-integration-shards.mts'
import { mergeSpecSeconds, readSpecDurations, specSecondsFromReport } from '../ci/integration-spec-durations.mts'
import {
  filterIntegrationSpecsForModules,
  filterIntegrationSpecsForPaths,
  parseIntegrationModuleList,
  parseIntegrationSpecList,
} from '../../packages/cli/src/lib/testing/integration-discovery.ts'

const repoRoot = fileURLToPath(new URL('../../', import.meta.url))
const FULL_SHARDS = shardMatrix(FULL_SUITE_SHARD_COUNT)

test('shardMatrix numbers shards 1..n of n', () => {
  assert.deepEqual(shardMatrix(1), ['1/1'])
  assert.deepEqual(shardMatrix(4), ['1/4', '2/4', '3/4', '4/4'])
  assert.equal(FULL_SHARDS.length, 15)
  assert.equal(FULL_SHARDS[14], '15/15')
})

test('planShardCount gives one shard per TARGET_SHARD_SECONDS of measured tests', () => {
  assert.equal(TARGET_SHARD_SECONDS, 240)
  assert.equal(planShardCount(240, 50), 1)
  assert.equal(planShardCount(241, 50), 2)
  assert.equal(planShardCount(1000, 50), 5)
})

test('planShardCount clamps to [1, min(15, selected)]', () => {
  assert.equal(planShardCount(0, 10), 1)
  assert.equal(planShardCount(100, 0), 1)
  assert.equal(planShardCount(99999, 2000), 15)
  assert.equal(planShardCount(3000, 3), 3)
})

test('balanceShards puts the slowest spec first on the least-loaded shard and keeps every spec once', () => {
  const seconds = new Map([['a', 100], ['b', 90], ['c', 60], ['d', 40], ['e', 10]])
  const shards = balanceShards(seconds, 2)
  assert.deepEqual(shards, [['a', 'd', 'e'], ['b', 'c']])
  assert.deepEqual(shards.flat().sort(), ['a', 'b', 'c', 'd', 'e'])
  assert.deepEqual(balanceShards(new Map([['a', 1]]), 3), [['a']])
})

test('specSeconds falls back to the mean measured duration for unmeasured specs', () => {
  const seconds = specSeconds(['known', 'new'], { known: 30, other: 10 })
  assert.equal(seconds.get('known'), 30)
  assert.equal(seconds.get('new'), 20)
  assert.equal(specSeconds(['new'], {}).get('new'), 5)
})

const plannable = [
  { path: 'packages/core/src/modules/catalog/__integration__/TC-CAT-001.spec.ts', moduleName: 'catalog', requiredModules: [] },
  { path: 'packages/core/src/modules/catalog/__integration__/TC-CAT-002.spec.ts', moduleName: 'catalog', requiredModules: [] },
  { path: 'packages/core/src/modules/sales/__integration__/TC-SALES-001.spec.ts', moduleName: 'sales', requiredModules: ['catalog'] },
  { path: 'packages/core/src/modules/sales/__integration__/TC-SALES-002.spec.ts', moduleName: 'sales', requiredModules: [] },
  { path: 'packages/core/src/modules/customers/__integration__/TC-CRM-001.spec.ts', moduleName: 'customers', requiredModules: [] },
  { path: 'packages/core/src/modules/customers/__integration__/TC-CRM-002.spec.ts', moduleName: 'customers', requiredModules: ['sales'] },
  { path: 'apps/mercato/__integration__/TC-APP-001.spec.ts', moduleName: null, requiredModules: [] },
]
const pathsOf = (specs: { path: string }[]) => specs.map((spec) => spec.path.split('/').pop())

test('closest selection keeps the specs owned by changed modules plus changed specs', () => {
  const { mode, specs } = selectSpecs(plannable, {
    modules: 'catalog,sales',
    closestModules: 'catalog',
    changedSpecs: 'packages/core/src/modules/sales/__integration__/TC-SALES-002.spec.ts',
  })
  assert.equal(mode, 'closest')
  assert.deepEqual(pathsOf(specs), ['TC-CAT-001.spec.ts', 'TC-CAT-002.spec.ts', 'TC-SALES-002.spec.ts'])
})

test('closest selection widens ci-area modules to owned, dependent and module-less specs', () => {
  const { specs } = selectSpecs(plannable, { modules: 'catalog,sales', closestModules: 'catalog', areaModules: 'sales' })
  assert.deepEqual(pathsOf(specs), ['TC-CAT-001.spec.ts', 'TC-CAT-002.spec.ts', 'TC-SALES-001.spec.ts', 'TC-SALES-002.spec.ts', 'TC-CRM-002.spec.ts', 'TC-APP-001.spec.ts'])
})

test('a changed module without its own specs falls back to the specs that depend on it', () => {
  const specs = [...plannable, { path: 'packages/core/src/modules/orders/__integration__/x.spec.ts', moduleName: 'orders', requiredModules: ['pricing'] }]
  assert.deepEqual(pathsOf(selectSpecs(specs, { modules: 'pricing', closestModules: 'pricing' }).specs), ['x.spec.ts'])
})

test('an empty closest selection falls back to the wide module filter', () => {
  const { mode, specs } = selectSpecs(plannable, { modules: 'unknown_module', closestModules: 'unknown_module' })
  assert.equal(mode, 'module')
  assert.deepEqual(pathsOf(specs), ['TC-APP-001.spec.ts'])
})

test('without closest input the planner keeps the wide module filter, and no modules means the full suite', () => {
  const module = selectSpecs(plannable, { modules: 'catalog' })
  assert.equal(module.mode, 'module')
  assert.deepEqual(pathsOf(module.specs), ['TC-CAT-001.spec.ts', 'TC-CAT-002.spec.ts', 'TC-SALES-001.spec.ts', 'TC-APP-001.spec.ts'])
  assert.equal(selectSpecs(plannable, { modules: '' }).mode, 'full')
  assert.equal(selectSpecs(plannable, { modules: '' }).specs.length, plannable.length)
  const exact = selectSpecs(plannable, { modules: 'catalog', specs: 'packages/core/src/modules/sales/__integration__/TC-SALES-001.spec.ts' })
  assert.equal(exact.mode, 'specs')
  assert.deepEqual(pathsOf(exact.specs), ['TC-SALES-001.spec.ts'])
})

test('planFromSpecs sizes scoped runs by duration and splits the full suite into 15 balanced shards', () => {
  const many = Array.from({ length: 60 }, (_, index) => ({ path: `packages/core/src/modules/m${index % 3}/__integration__/s${index}.spec.ts`, moduleName: `m${index % 3}`, requiredModules: [] }))
  const durations = Object.fromEntries(many.map((spec, index) => [spec.path, 10 + index]))
  const full = planFromSpecs(many, { modules: '' }, durations)
  assert.equal(full.mode, 'full')
  assert.deepEqual(full.matrix, shardMatrix(FULL_SUITE_SHARD_COUNT))
  assert.equal(full.shards.length, FULL_SUITE_SHARD_COUNT)
  assert.deepEqual(full.shards.flat().sort(), many.map((spec) => spec.path).sort())
  const loads = full.shards.map((shard) => shard.reduce((sum, spec) => sum + durations[spec], 0))
  assert.ok(Math.max(...loads) - Math.min(...loads) <= 70, JSON.stringify(loads))

  const scoped = planFromSpecs(many, { modules: 'm0', closestModules: 'm0' }, durations)
  assert.equal(scoped.selected, 20)
  assert.equal(scoped.estimatedSeconds, 20 * 10 + (0 + 57) * 20 / 2 + 0)
  assert.equal(scoped.matrix.length, Math.ceil(scoped.estimatedSeconds / TARGET_SHARD_SECONDS))
  assert.equal(scoped.shards.length, scoped.matrix.length)
})

test('parsePlanArgs reads flags and keeps the positional modules argument', () => {
  assert.deepEqual(parsePlanArgs(['catalog,sales']), { modules: 'catalog,sales' })
  assert.deepEqual(
    parsePlanArgs(['--modules', 'a,b', '--closest-modules', '', '--area-modules', 'b', '--changed-specs', 'x.spec.ts', '--specs', '']),
    { modules: 'a,b', closestModules: '', areaModules: 'b', changedSpecs: 'x.spec.ts', specs: '' },
  )
})

test('spec durations come from Playwright report windows, averaged across runs', () => {
  const report = {
    suites: [{
      file: 'a.spec.ts',
      specs: [
        { file: 'a.spec.ts', tests: [{ results: [{ startTime: '2026-01-01T00:00:00.000Z', duration: 4000 }, { startTime: '2026-01-01T00:00:05.000Z', duration: 5000 }] }] },
      ],
      suites: [{ specs: [{ tests: [{ results: [{ startTime: '2026-01-01T00:00:10.000Z', duration: 2000 }] }] }] }],
    }],
  }
  const seconds = specSecondsFromReport(report)
  assert.equal(seconds.get('a.spec.ts'), 12)
  assert.deepEqual(mergeSpecSeconds([seconds, new Map([['a.spec.ts', 8], ['b.spec.ts', 3]])]), { 'a.spec.ts': 10, 'b.spec.ts': 3 })
})

test('the committed durations file is readable and covers most discovered specs', () => {
  const durations = readSpecDurations(repoRoot)
  assert.ok(durations, 'scripts/ci/integration-spec-durations.json must parse')
  assert.ok(Object.keys(durations!.specs).length > 1000)
})

test('parseIntegrationModuleList trims, lowercases and drops empty entries', () => {
  assert.deepEqual([...parseIntegrationModuleList(' Catalog, customers ,,')], ['catalog', 'customers'])
  assert.equal(parseIntegrationModuleList(undefined).size, 0)
  assert.equal(parseIntegrationModuleList('').size, 0)
})

test('filterIntegrationSpecsForModules keeps owned, dependent and module-less specs', () => {
  const specs = [
    { path: 'a', moduleName: 'catalog', requiredModules: [] },
    { path: 'b', moduleName: 'Customers', requiredModules: [] },
    { path: 'c', moduleName: 'sales', requiredModules: ['CATALOG'] },
    { path: 'd', moduleName: 'sales', requiredModules: ['currencies'] },
    { path: 'e', moduleName: null, requiredModules: [] },
  ]
  assert.deepEqual(filterIntegrationSpecsForModules(specs, parseIntegrationModuleList('catalog,customers')).map((spec) => spec.path), ['a', 'b', 'c', 'e'])
  assert.deepEqual(filterIntegrationSpecsForModules(specs, new Set()).map((spec) => spec.path), ['a', 'b', 'c', 'd', 'e'])
})

test('parseIntegrationSpecList trims, normalizes slashes and leading ./, and drops empty entries', () => {
  assert.deepEqual(
    [...parseIntegrationSpecList(' ./packages/core/src/modules/configs/__integration__/TC-CONF-011.spec.ts , .\\packages\\core\\src\\modules\\auth\\__integration__\\TC-AUTH-001.spec.ts ,, ./ , ')],
    [
      'packages/core/src/modules/configs/__integration__/TC-CONF-011.spec.ts',
      'packages/core/src/modules/auth/__integration__/TC-AUTH-001.spec.ts',
    ],
  )
  assert.equal(parseIntegrationSpecList(undefined).size, 0)
  assert.equal(parseIntegrationSpecList('').size, 0)
  assert.equal(parseIntegrationSpecList(' , , ').size, 0)
})

test('filterIntegrationSpecsForPaths filters by exact normalized spec path and preserves input when empty', () => {
  const specs = [
    { path: 'packages/core/src/modules/configs/__integration__/TC-CONF-011.spec.ts', moduleName: 'configs', requiredModules: [] },
    { path: 'packages/core/src/modules/configs/__integration__/TC-CONF-012.spec.ts', moduleName: 'configs', requiredModules: [] },
    { path: 'packages/core/src/modules/auth/__integration__/TC-AUTH-001.spec.ts', moduleName: 'auth', requiredModules: [] },
  ]
  assert.equal(filterIntegrationSpecsForPaths(specs, new Set()), specs)
  assert.deepEqual(
    filterIntegrationSpecsForPaths(
      specs,
      parseIntegrationSpecList('./packages\\core\\src\\modules\\configs\\__integration__\\TC-CONF-011.spec.ts'),
    ).map((spec) => spec.path),
    ['packages/core/src/modules/configs/__integration__/TC-CONF-011.spec.ts'],
  )
  assert.deepEqual(
    filterIntegrationSpecsForPaths(
      specs,
      parseIntegrationSpecList('packages/core/src/modules/configs/__integration__/TC-CONF-999.spec.ts'),
    ),
    [],
  )
})

function writeSpecs(root: string, moduleName: string, count: number): void {
  const directory = path.join(root, 'packages', 'core', 'src', 'modules', moduleName, '__integration__')
  fs.mkdirSync(directory, { recursive: true })
  fs.writeFileSync(path.join(root, 'packages', 'core', 'src', 'modules', moduleName, 'index.ts'), 'export {}\n')
  for (let index = 0; index < count; index += 1) {
    fs.writeFileSync(path.join(directory, `TC-${moduleName}-${index}.spec.ts`), 'export {}\n')
  }
}

test('planIntegrationShards plans the discovered specs with explicit per-shard lists', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-integration-shards-'))
  try {
    writeSpecs(root, 'catalog', 300)
    writeSpecs(root, 'customers', 10)
    writeSpecs(root, 'sales', 1190)
    const catalog = planIntegrationShards(root, { modules: 'catalog', closestModules: 'catalog' })
    assert.equal(catalog.mode, 'closest')
    assert.equal(catalog.selected, 300)
    assert.equal(catalog.total, 1500)
    assert.equal(catalog.matrix.length, Math.ceil((300 * 5) / TARGET_SHARD_SECONDS))
    assert.equal(catalog.shards.flat().length, 300)
    const customers = planIntegrationShards(root, 'customers')
    assert.equal(customers.mode, 'module')
    assert.deepEqual(customers.matrix, ['1/1'])
    assert.equal(customers.shards[0].length, 10)
    const full = planIntegrationShards(root, '')
    assert.deepEqual(full.matrix, FULL_SHARDS)
    assert.equal(full.shards.flat().length, 1500)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

const workflow = parseYaml(fs.readFileSync(path.join(repoRoot, '.github/workflows/ci.yml'), 'utf8'))
const shardPlanStep = workflow.jobs.prepare.steps.find((step: { id?: string }) => step.id === 'shard-plan')

function runShardPlanStep({ modules, scopeMatrix = '["none"]', cwd = repoRoot, env = {} }: { modules: string; scopeMatrix?: string; cwd?: string; env?: Record<string, string> }) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-shard-plan-'))
  try {
    const output = path.join(directory, 'output')
    const summary = path.join(directory, 'summary')
    const runnerTemp = path.join(directory, 'runner-temp')
    fs.mkdirSync(runnerTemp)
    const result = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', shardPlanStep.run], {
      cwd,
      env: { ...process.env, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary, RUNNER_TEMP: runnerTemp, SCOPE_MODULES: modules, SCOPE_SHARD_MATRIX: scopeMatrix, ...env },
      encoding: 'utf8',
      timeout: 60000,
    })
    assert.equal(result.status, 0, result.stderr)
    const values = Object.fromEntries(fs.readFileSync(output, 'utf8').split('\n').filter(Boolean).map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]))
    const planFile = path.join(runnerTemp, 'integration-shard-plan', 'plan.json')
    return {
      matrix: JSON.parse(values.shard_matrix) as string[],
      plan: values.plan,
      planFile: fs.existsSync(planFile) ? JSON.parse(fs.readFileSync(planFile, 'utf8')) as { shards: Record<string, string[]> } : null,
      stdout: result.stdout,
      summary: fs.existsSync(summary) ? fs.readFileSync(summary, 'utf8') : '',
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
}

test('prepare exposes the planned matrix and only plans when integration runs', () => {
  assert.equal(shardPlanStep.if, "steps.integration-scope.outputs.skip != 'true'")
  assert.match(workflow.jobs.prepare.outputs.shard_matrix, /steps\.shard-plan\.outputs\.shard_matrix/)
  const stepIds = workflow.jobs.prepare.steps.map((step: { id?: string; name?: string }) => step.id ?? step.name)
  assert.ok(stepIds.indexOf('shard-plan') > stepIds.indexOf('Install dependencies'))
})

test('shard-plan splits the full suite into 15 explicit spec lists', () => {
  const { matrix, plan, planFile } = runShardPlanStep({ modules: '', scopeMatrix: JSON.stringify(FULL_SHARDS) })
  assert.deepEqual(matrix, FULL_SHARDS)
  assert.equal(plan, 'true')
  assert.deepEqual(Object.keys(planFile!.shards), FULL_SHARDS)
  const all = Object.values(planFile!.shards).flat()
  assert.equal(new Set(all).size, all.length, 'no spec runs on two shards')
  assert.ok(all.length > 1000)
})

test('shard-plan sizes a module-scoped PR from the repository specs', () => {
  const { matrix, summary, planFile } = runShardPlanStep({ modules: 'currencies' })
  assert.ok(matrix.length >= 1 && matrix.length <= FULL_SUITE_SHARD_COUNT, JSON.stringify(matrix))
  assert.deepEqual(matrix, shardMatrix(matrix.length))
  assert.deepEqual(Object.keys(planFile!.shards), matrix)
  assert.match(summary, /Integration shards: \d+ of \d+ specs \(module selection\) · \d+ shard\(s\)/)
})

test('shard-plan runs only the closest specs when the resolver reports a closest selection', () => {
  const wide = runShardPlanStep({ modules: 'catalog' })
  const closest = runShardPlanStep({ modules: 'catalog', env: { SCOPE_SELECTION: 'closest', SCOPE_CLOSEST_MODULES: 'catalog' } })
  assert.match(closest.summary, /closest selection/)
  const closestSpecs = Object.values(closest.planFile!.shards).flat()
  const wideSpecs = Object.values(wide.planFile!.shards).flat()
  assert.ok(closestSpecs.length > 0 && closestSpecs.length < wideSpecs.length, `${closestSpecs.length} < ${wideSpecs.length}`)
  for (const spec of closestSpecs) assert.match(spec, /\/modules\/catalog\//)
})

test('shard-plan falls back to one shard when the planner cannot run', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-shard-plan-missing-'))
  try {
    const { matrix, stdout, plan, planFile } = runShardPlanStep({ modules: 'catalog', cwd })
    assert.deepEqual(matrix, ['1/1'])
    assert.equal(plan, 'false')
    assert.equal(planFile, null)
    assert.match(stdout, /::warning title=Integration shards::planner failed/)
    assert.deepEqual(runShardPlanStep({ modules: '', scopeMatrix: JSON.stringify(FULL_SHARDS), cwd }).matrix, FULL_SHARDS, 'the full suite keeps 15 --shard shards')
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

function runShardPlanStepWithPlannerOutput(plannerOutput: string) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-shard-plan-stub-'))
  try {
    fs.mkdirSync(path.join(cwd, 'scripts', 'ci'), { recursive: true })
    fs.writeFileSync(path.join(cwd, 'scripts', 'ci', 'plan-integration-shards.mts'), `process.stdout.write(${JSON.stringify(plannerOutput)})\n`)
    return runShardPlanStep({ modules: 'catalog', cwd })
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true })
  }
}

const stubShards = [['a/__integration__/x.spec.ts'], ['a/__integration__/y.spec.ts'], ['a/__integration__/z.spec.ts']]

test('shard-plan accepts a valid planner plan', () => {
  const { matrix, summary, planFile } = runShardPlanStepWithPlannerOutput(JSON.stringify({ mode: 'closest', selected: 3, total: 1500, estimatedSeconds: 600, matrix: shardMatrix(3), shards: stubShards }))
  assert.deepEqual(matrix, shardMatrix(3))
  assert.deepEqual(planFile, { shards: { '1/3': stubShards[0], '2/3': stubShards[1], '3/3': stubShards[2] } })
  assert.match(summary, /Integration shards: 3 of 1500 specs \(closest selection\) · 3 shard\(s\) · ~10 min of tests · modules catalog/)
})

test('shard-plan falls back to one shard when the planner succeeds with malformed or invalid output', () => {
  const invalidOutputs = [
    'debug: planning shards\n{"matrix":["1/2","2/2"]}',
    '',
    'null',
    '{}',
    JSON.stringify({ matrix: [] }),
    JSON.stringify({ matrix: '1/1' }),
    JSON.stringify({ matrix: ['0/1'] }),
    JSON.stringify({ matrix: ['1/2', '2/3'] }),
    JSON.stringify({ matrix: ['2/2', '1/2'] }),
    JSON.stringify({ matrix: ['1/2'] }),
    JSON.stringify({ matrix: shardMatrix(16) }),
    JSON.stringify({ matrix: ['1/1"; echo pwned; "'] }),
    JSON.stringify({ matrix: [1] }),
    JSON.stringify({ matrix: shardMatrix(3) }),
    JSON.stringify({ matrix: shardMatrix(3), shards: stubShards.slice(0, 2) }),
    JSON.stringify({ matrix: shardMatrix(2), shards: [['a.spec.ts'], []] }),
    JSON.stringify({ matrix: shardMatrix(2), shards: [['a.spec.ts'], ['a.spec.ts']] }),
    JSON.stringify({ matrix: shardMatrix(1), shards: [['a.spec.ts,b.spec.ts']] }),
    JSON.stringify({ matrix: shardMatrix(1), shards: [['$(touch pwned).spec.ts']] }),
    JSON.stringify({ matrix: shardMatrix(1), shards: [['not-a-spec.ts']] }),
  ]
  for (const output of invalidOutputs) {
    const { matrix, stdout } = runShardPlanStepWithPlannerOutput(output)
    assert.deepEqual(matrix, ['1/1'], output)
    assert.match(stdout, /::warning title=Integration shards::planner failed or returned an invalid plan/, output)
  }
})
