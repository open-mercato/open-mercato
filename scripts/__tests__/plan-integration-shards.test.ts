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
  planIntegrationShards,
  planShardCount,
  shardMatrix,
} from '../ci/plan-integration-shards.mts'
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

test('planShardCount keeps a module-scoped shard about as large as a full-suite shard', () => {
  assert.equal(planShardCount(531, 2066), 4)
  assert.equal(planShardCount(555, 2140), 4)
  assert.equal(planShardCount(2066, 2066), 15)
  assert.equal(planShardCount(140, 2100), 1)
  assert.equal(planShardCount(141, 2100), 2)
})

test('planShardCount clamps to [1, 15]', () => {
  assert.equal(planShardCount(1, 2066), 1)
  assert.equal(planShardCount(0, 2066), 1)
  assert.equal(planShardCount(10, 0), 1)
  assert.equal(planShardCount(9999, 2066), 15)
  assert.equal(planShardCount(3, 3), 3)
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

test('planIntegrationShards counts the specs the module filter selects', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-integration-shards-'))
  try {
    writeSpecs(root, 'catalog', 300)
    writeSpecs(root, 'customers', 10)
    writeSpecs(root, 'sales', 1190)
    assert.deepEqual(planIntegrationShards(root, 'catalog'), { selected: 300, total: 1500, specsPerShard: 100, matrix: shardMatrix(3) })
    assert.deepEqual(planIntegrationShards(root, 'customers'), { selected: 10, total: 1500, specsPerShard: 100, matrix: ['1/1'] })
    assert.deepEqual(planIntegrationShards(root, ''), { selected: 1500, total: 1500, specsPerShard: 100, matrix: FULL_SHARDS })
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

const workflow = parseYaml(fs.readFileSync(path.join(repoRoot, '.github/workflows/ci.yml'), 'utf8'))
const shardPlanStep = workflow.jobs.prepare.steps.find((step: { id?: string }) => step.id === 'shard-plan')

function runShardPlanStep({ modules, scopeMatrix = '["none"]', cwd = repoRoot }: { modules: string; scopeMatrix?: string; cwd?: string }) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-shard-plan-'))
  try {
    const output = path.join(directory, 'output')
    const summary = path.join(directory, 'summary')
    const result = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', shardPlanStep.run], {
      cwd,
      env: { ...process.env, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary, SCOPE_MODULES: modules, SCOPE_SHARD_MATRIX: scopeMatrix },
      encoding: 'utf8',
      timeout: 60000,
    })
    assert.equal(result.status, 0, result.stderr)
    const matrixLine = fs.readFileSync(output, 'utf8').split('\n').find((line) => line.startsWith('shard_matrix='))
    return {
      matrix: JSON.parse(matrixLine!.slice('shard_matrix='.length)) as string[],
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
  const dependencies = stepIds.indexOf('Setup Yarn dependencies')
  assert.ok(dependencies >= 0 && stepIds.indexOf('shard-plan') > dependencies)
})

test('shard-plan passes a full-suite matrix through untouched', () => {
  assert.deepEqual(runShardPlanStep({ modules: '', scopeMatrix: JSON.stringify(FULL_SHARDS) }).matrix, FULL_SHARDS)
})

test('shard-plan sizes a module-scoped PR from the repository specs', () => {
  const { matrix, summary } = runShardPlanStep({ modules: 'catalog,customers' })
  assert.ok(matrix.length > 1 && matrix.length < FULL_SUITE_SHARD_COUNT, JSON.stringify(matrix))
  assert.deepEqual(matrix, shardMatrix(matrix.length))
  assert.match(summary, /Integration shards: \d+ of \d+ specs · \d+ shard\(s\)/)
})

test('shard-plan falls back to one shard when the planner cannot run', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-shard-plan-missing-'))
  try {
    const { matrix, stdout } = runShardPlanStep({ modules: 'catalog', cwd })
    assert.deepEqual(matrix, ['1/1'])
    assert.match(stdout, /::warning title=Integration shards::planner failed/)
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

test('shard-plan accepts a valid planner matrix', () => {
  const { matrix, summary } = runShardPlanStepWithPlannerOutput(JSON.stringify({ selected: 300, total: 1500, specsPerShard: 100, matrix: shardMatrix(3) }))
  assert.deepEqual(matrix, shardMatrix(3))
  assert.match(summary, /Integration shards: 300 of 1500 specs · 3 shard\(s\) at ~100 specs\/shard · modules catalog/)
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
  ]
  for (const output of invalidOutputs) {
    const { matrix, stdout } = runShardPlanStepWithPlannerOutput(output)
    assert.deepEqual(matrix, ['1/1'], output)
    assert.match(stdout, /::warning title=Integration shards::planner failed or returned an invalid plan/, output)
  }
})
