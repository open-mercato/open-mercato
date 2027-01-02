import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import vm from 'node:vm'
import { parse } from 'yaml'

const workflow = parse(fs.readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8'))
const coverageJob = workflow.jobs['merge-coverage']

function evaluateJobCondition(job, overrides = {}, { workflowCancelled = false, shardMatrix = '["1/15","2/15"]', prepareOutputs = {} } = {}) {
  const needs = Object.fromEntries(job.needs.map((dependency) => [dependency, { result: 'success', outputs: {} }]))
  for (const [dependency, result] of Object.entries(overrides)) needs[dependency] = { ...needs[dependency], result }
  needs.prepare.outputs = { shard_matrix: shardMatrix, skip_integration: 'false', ...prepareOutputs }
  const expression = job.if.replace(/needs\.([\w-]+)/g, 'needs["$1"]')
  return vm.runInNewContext(expression, {
    needs,
    always: () => true,
    cancelled: () => workflowCancelled,
  }, { timeout: 1000 })
}

test('coverage aggregation explicitly overrides skipped-ancestor propagation', () => {
  assert.match(coverageJob.if, /\balways\(\)/)
  assert.equal(evaluateJobCondition(coverageJob, { audit: 'skipped' }), true)
})

test('coverage aggregation requires the existing test and integration jobs to succeed', () => {
  for (const dependency of coverageJob.needs.filter((job) => job !== 'integration-profile-checks')) {
    for (const result of ['failure', 'cancelled', 'skipped']) {
      assert.equal(evaluateJobCondition(coverageJob, { [dependency]: result }), false, `${dependency}: ${result}`)
    }
  }
})

test('coverage aggregation runs for every sharded integration run, PRs with one shard included', () => {
  for (const shardMatrix of ['["1/1"]', '["1/4","2/4","3/4","4/4"]', JSON.stringify(Array.from({ length: 15 }, (_, index) => `${index + 1}/15`))]) {
    assert.equal(evaluateJobCondition(coverageJob, {}, { shardMatrix }), true, shardMatrix)
  }
})

test('coverage aggregation is skipped when integration is skipped', () => {
  assert.equal(evaluateJobCondition(coverageJob, { 'ephemeral-integration': 'skipped' }, { shardMatrix: '["none"]' }), false)
})

const integrationJob = workflow.jobs['ephemeral-integration']
const integrationStep = (name) => integrationJob.steps.find((step) => step.name === name)

function runShardMeta(shard) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-shard-meta-'))
  try {
    const output = path.join(directory, 'output')
    const result = spawnSync('bash', ['-e', '-c', integrationStep('Compute shard metadata').run], { env: { ...process.env, GITHUB_OUTPUT: output, SHARD: shard }, encoding: 'utf8', timeout: 10000 })
    if (result.status !== 0) return { failed: true, stdout: result.stdout }
    return Object.fromEntries(fs.readFileSync(output, 'utf8').trim().split('\n').map((line) => line.split(/=(.*)/s).slice(0, 2)))
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
}

test('every integration shard gets an indexed artifact and its shard value', () => {
  assert.deepEqual(runShardMeta('1/1'), { artifact_name: 'integration-test-results-1', shard: '1/1', shard_index: '1' })
  assert.deepEqual(runShardMeta('3/4'), { artifact_name: 'integration-test-results-3', shard: '3/4', shard_index: '3' })
  assert.deepEqual(runShardMeta('15/15'), { artifact_name: 'integration-test-results-15', shard: '15/15', shard_index: '15' })
})

test('shard metadata rejects a malformed shard value', () => {
  for (const shard of ['', 'none', '0/3', '1/0', '1/3; echo pwned', '$(id)/3', '1/3\nartifact_name=x']) {
    const result = runShardMeta(shard)
    assert.equal(result.failed, true, JSON.stringify(shard))
    assert.match(result.stdout, /::error title=Integration shards::invalid shard value/)
  }
})

test('integration steps read the shard from env, never by interpolating it into a script', () => {
  assert.equal(integrationStep('Compute shard metadata').env.SHARD, '${{ matrix.shard }}')
  assert.equal(integrationStep('Run ephemeral integration tests with code coverage').env.SHARD, '${{ steps.shard-meta.outputs.shard }}')
  for (const step of integrationJob.steps) {
    assert.doesNotMatch(String(step.run ?? ''), /\$\{\{\s*(matrix\.shard|steps\.shard-meta\.outputs\.shard)\s*\}\}/, step.name)
  }
})

const profileChecks = workflow.jobs['integration-profile-checks']

test('profile checks can start alongside the shard matrix', () => {
  assert.deepEqual(profileChecks.needs, integrationJob.needs.filter((job) => job !== 'integration-assignments'))
  assert.equal(profileChecks.strategy, undefined)
  assert.match(profileChecks.if, /needs\.prepare\.outputs\.skip_integration != 'true'/)
  for (const [name, flag] of [
    ['Verify staff and portal auth rate limits', 'run_auth_rate_limit'],
    ['Verify Entities settings with Configs omitted', 'run_configs_omitted'],
  ]) {
    assert.equal(integrationStep(name), undefined)
    assert.equal(profileChecks.steps.find((step) => step.name === name).if, `needs.prepare.outputs.${flag} != 'false'`)
    assert.equal(evaluateJobCondition(profileChecks, {}, { prepareOutputs: { [flag]: '' } }), true)
  }
})

test('coverage fails when in-scope profile checks fail, are cancelled, or skip', () => {
  const gate = { ...coverageJob, if: coverageJob.steps[0].if }
  const skipped = { 'integration-profile-checks': 'skipped' }
  const bothOutOfScope = { run_auth_rate_limit: 'false', run_configs_omitted: 'false' }
  assert.equal(evaluateJobCondition(profileChecks, {}, { prepareOutputs: bothOutOfScope }), false)
  assert.equal(evaluateJobCondition(coverageJob, skipped, { prepareOutputs: bothOutOfScope }), true)
  assert.equal(evaluateJobCondition(gate, skipped, { prepareOutputs: bothOutOfScope }), false)
  for (const flag of Object.keys(bothOutOfScope)) {
    const prepareOutputs = { ...bothOutOfScope, [flag]: '' }
    assert.equal(evaluateJobCondition(profileChecks, {}, { prepareOutputs }), true)
    assert.equal(evaluateJobCondition(coverageJob, skipped, { prepareOutputs }), true)
    assert.equal(evaluateJobCondition(gate, skipped, { prepareOutputs }), true)
  }
  for (const result of ['failure', 'cancelled']) {
    const overrides = { 'integration-profile-checks': result, 'ephemeral-integration': 'failure' }
    assert.equal(evaluateJobCondition(coverageJob, overrides), true)
    assert.equal(evaluateJobCondition(gate, overrides), true)
  }
  assert.equal(evaluateJobCondition(gate), false)
  assert.equal(spawnSync('bash', ['-e', '-c', coverageJob.steps[0].run]).status, 1)
})

test('no integration step special-cases an unsharded run', () => {
  for (const step of integrationJob.steps) {
    assert.doesNotMatch(String(step.if ?? ''), /matrix\.shard/, step.name)
    assert.doesNotMatch(String(step.run ?? ''), /"none"/, step.name)
  }
  assert.equal(integrationStep('Stage coverage for shard merge').if, 'always()')
})

const cancellableJobNames = ['test', 'core-timezone', 'documents-multi-instance', 'ephemeral-integration', 'merge-coverage']

test('ordinary CI jobs remain eligible when audit is skipped', () => {
  for (const jobName of cancellableJobNames) {
    assert.equal(evaluateJobCondition(workflow.jobs[jobName], { audit: 'skipped' }), true, jobName)
  }
})

test('ordinary CI jobs stop when the workflow is cancelled even after successful dependencies', () => {
  for (const jobName of cancellableJobNames) {
    assert.equal(evaluateJobCondition(workflow.jobs[jobName], {}, { workflowCancelled: true }), false, jobName)
  }
})

test('package-scoped required jobs are still scheduled when prepare marks them out of scope', () => {
  const prepareOutputs = { run_core_timezone: 'false', run_documents_multi_instance: 'false' }
  for (const jobName of ['core-timezone', 'documents-multi-instance', 'merge-coverage']) {
    assert.equal(evaluateJobCondition(workflow.jobs[jobName], {}, { prepareOutputs }), true, jobName)
  }
})

const auditGatedJobNames = ['test', 'documents-multi-instance']

test('ordinary CI jobs reject unsuccessful dependencies unless handled by a gate or fallback', () => {
  for (const jobName of cancellableJobNames) {
    const job = workflow.jobs[jobName]
    for (const dependency of job.needs) {
      for (const result of ['failure', 'cancelled', 'skipped']) {
        const auditGateRuns = auditGatedJobNames.includes(jobName) && dependency === 'audit' && result !== 'skipped'
        const optionalDependency = dependency === 'integration-assignments' || (dependency === 'audit' && result === 'skipped')
        const profileGateRuns = jobName === 'merge-coverage' && dependency === 'integration-profile-checks'
        assert.equal(
          evaluateJobCondition(job, { [dependency]: result }),
          optionalDependency || auditGateRuns || profileGateRuns,
          `${jobName}: ${dependency} ${result}`,
        )
      }
    }
  }
})

test('CI orchestration changes select the full integration suite without including docs-only changes', () => {
  const scopeConfig = JSON.parse(fs.readFileSync(new URL('../../.github/ci-scope.json', import.meta.url), 'utf8'))
  const fullSuitePattern = new RegExp(scopeConfig.fullSuitePatterns.join('|'))

  assert.match('.github/workflows/ci.yml', fullSuitePattern)
  assert.match('scripts/ci/test-configs-omitted.sh', fullSuitePattern)
  for (const excludedPath of ['README.md', 'apps/docs/docs/index.mdx', '.github/workflows/community-labels.yml']) {
    assert.doesNotMatch(excludedPath, fullSuitePattern)
  }
})

function runValidationSteps({
  eventName = 'pull_request',
  changedPath = 'README.md',
  createParent = true,
  fullSuite = false,
  runFullUnitTests = false,
  areaModules = '',
  stdout = [],
} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-validation-scope-'))
  try {
    const git = (...argumentsList) => {
      const result = spawnSync('git', ['-c', 'user.name=CI Test', '-c', 'user.email=ci-test@example.invalid', ...argumentsList], {
        cwd: root,
        encoding: 'utf8',
        timeout: 10000,
      })
      assert.equal(result.status, 0, result.stderr)
    }
    git('init', '--quiet')
    fs.mkdirSync(path.join(root, '.github/workflows'), { recursive: true })
    fs.writeFileSync(path.join(root, '.github/workflows/ci.yml'), 'baseline\n')
    fs.mkdirSync(path.join(root, 'scripts/ci'), { recursive: true })
    fs.writeFileSync(
      path.join(root, 'scripts/ci/run-related-unit-tests.mts'),
      'import fs from "node:fs"\nfs.appendFileSync(process.env.YARN_CALLS_FILE, `run-related-unit-tests ${process.argv.slice(2).join(" ")}\\n`)\n',
    )
    git('add', '.')
    git('commit', '--quiet', '-m', 'initial fixture')
    if (createParent) {
      const changedFile = path.join(root, changedPath)
      fs.mkdirSync(path.dirname(changedFile), { recursive: true })
      fs.writeFileSync(changedFile, 'changed\n')
      git('add', '.')
      git('commit', '--quiet', '-m', 'changed fixture')
    }
    const binDir = path.join(root, 'bin')
    const callsFile = path.join(root, 'yarn-calls')
    fs.mkdirSync(binDir)
    fs.writeFileSync(path.join(binDir, 'yarn'), '#!/bin/sh\nprintf "%s\\n" "$*" >> "$YARN_CALLS_FILE"\n', { mode: 0o755 })
    for (const stepName of ['Checking types', 'Test']) {
      const step = workflow.jobs.test.steps.find((candidate) => candidate.name === stepName)
      const script = step.run
        .replaceAll('${{ github.event_name }}', eventName)
        .replaceAll('${{ github.base_ref }}', 'main')
      const result = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', script], {
        cwd: root,
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${binDir}${path.delimiter}${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH}`,
          YARN_CALLS_FILE: callsFile,
          FORCE_FULL_SUITE: String(fullSuite),
          RUN_FULL_UNIT_TESTS: String(runFullUnitTests),
          AREA_MODULES: areaModules,
        },
        timeout: 10000,
      })
      assert.equal(result.status, 0, `${stepName}: ${result.stderr}`)
      stdout.push(result.stdout)
    }
    return fs.readFileSync(callsFile, 'utf8').trim().split('\n')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
}

test('CI workflow edits run full typecheck and unit gates', () => {
  assert.deepEqual(runValidationSteps({ changedPath: '.github/workflows/ci.yml' }), ['typecheck', 'test'])
})

test('documentation and module PRs run affected typecheck and related unit tests', () => {
  const rootPackage = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))
  assert.match(rootPackage.scripts.typecheck, /--concurrency=1/)
  for (const changedPath of ['README.md', 'packages/core/src/modules/customers/index.ts']) {
    assert.deepEqual(runValidationSteps({ changedPath }), [
      'typecheck --filter=[HEAD^1]...',
      'run-related-unit-tests --area-modules',
    ])
  }
  assert.deepEqual(runValidationSteps({ changedPath: 'packages/core/src/modules/customers/index.ts', areaModules: 'customer_accounts,portal' }), [
    'typecheck --filter=[HEAD^1]...',
    'run-related-unit-tests --area-modules customer_accounts,portal',
  ])
})

test('RUN_FULL_UNIT_TESTS=true or empty fails open to full yarn test on scoped PRs', () => {
  for (const runFullUnitTests of [true, '']) {
    assert.deepEqual(runValidationSteps({ changedPath: 'packages/core/src/modules/customers/index.ts', runFullUnitTests }), [
      'typecheck --filter=[HEAD^1]...',
      'test',
    ])
  }
})

test('forced full-suite PRs run full typecheck and unit gates', () => {
  for (const changedPath of ['README.md', 'packages/core/src/modules/customers/index.ts']) {
    assert.deepEqual(runValidationSteps({ changedPath, fullSuite: true }), ['typecheck', 'test'])
  }
})

test('protected branch pushes run full typecheck and unit gates', () => {
  assert.deepEqual(runValidationSteps({ eventName: 'push' }), ['typecheck', 'test'])
})

test('unavailable PR comparison ancestry falls back to full validation', () => {
  const stdout = []
  assert.deepEqual(runValidationSteps({ createParent: false, stdout }), ['typecheck', 'test'])
  for (const output of stdout) assert.match(output, /::warning::PR base commit HEAD\^1 is not in the checkout/)
})

test('the test job checkout keeps the PR base commit that change detection diffs against', () => {
  const checkout = workflow.jobs.test.steps.find((step) => step.name === 'Checkout repository')
  assert.ok(Number(checkout.with?.['fetch-depth']) >= 2 || Number(checkout.with?.['fetch-depth']) === 0)
})

test('explicit full-suite scope runs full validation for documentation PRs', () => {
  assert.deepEqual(runValidationSteps({ fullSuite: true }), ['typecheck', 'test'])
})

function runCoverageMerge({ includeCoverage = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-shard-download-'))
  try {
    fs.mkdirSync(path.join(root, 'scripts'))
    fs.copyFileSync(new URL('../merge-coverage.mjs', import.meta.url), path.join(root, 'scripts/merge-coverage.mjs'))
    const download = coverageJob.steps.find((step) => step.name === 'Download shard artifacts')
    const destination = path.resolve(root, download.with.path ?? '.')
    assert.ok(destination === root || destination.startsWith(`${root}${path.sep}`))
    if (includeCoverage) {
      for (const [index, [total, covered]] of [[4, 1], [6, 3]].entries()) {
        const artifactRoot = download.with['merge-multiple']
          ? destination
          : path.join(destination, `integration-test-results-${index + 1}`)
        const directory = path.join(artifactRoot, `coverage-shard-${index + 1}`, 'code')
        fs.mkdirSync(directory, { recursive: true })
        const metrics = Object.fromEntries(['lines', 'statements', 'functions', 'branches'].map((metric) => [
          metric, { total, covered, skipped: 0, pct: (covered / total) * 100 },
        ]))
        fs.writeFileSync(path.join(directory, 'coverage-summary.json'), JSON.stringify({
          total: metrics,
          [`/fixtures/shard-${index + 1}.ts`]: metrics,
        }))
      }
    }
    const step = coverageJob.steps.find((candidate) => candidate.name === 'Merge shard coverage reports')
    const result = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', step.run], {
      cwd: root, encoding: 'utf8', timeout: 10000,
    })
    const output = path.join(root, '.ai/qa/test-results/coverage/code/coverage-summary.json')
    return { ...result, summary: fs.existsSync(output) ? JSON.parse(fs.readFileSync(output, 'utf8')) : null }
  } finally {
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()))
    fs.rmSync(root, { recursive: true, force: true })
  }
}

test('downloaded shard artifacts produce merged coverage at the required result path', () => {
  const result = runCoverageMerge()
  assert.equal(result.status, 0, result.stderr)
  assert.ok(result.summary, result.stdout)
  assert.match(result.stdout, /Merged 2 shards/)
  assert.deepEqual(result.summary.total.lines, { total: 10, covered: 4, skipped: 0, pct: 40 })
})

test('required coverage merge fails when artifacts contain no shard reports', () => {
  const result = runCoverageMerge({ includeCoverage: false })
  assert.notEqual(result.status, 0, 'Missing shard reports must fail the required job')
  assert.equal(result.summary, null)
})
