import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  CiScopeError,
  ROOT_UNIT_TEST_INFRA_PATHS,
  SCOPE_CONTROL_PATHS,
  extractChangedModules,
  globToRegExp,
  isIntegrationSpecPath,
  isScopeLabel,
  isTypecheckRelevantPath,
  parseCiScopeConfig,
  resolveCiScope,
  resolveJobScope,
  resolveStepScope,
  resolveIntegrationLane,
  MERGE_QUEUE_LABEL,
  type CiScopeConfig,
  type CiScopeInput,
} from '../ci/resolve-ci-scope.mts'
import { parse as parseYaml } from 'yaml'
import { REPOSITORY, jobScopeStep, runCiScopeStep, runJobScopeStep, runShardPlanStep, scopeStep, shardPlanStep, turboLsOutput } from './fixtures/ci-scope-step.mjs'

type RealPr = {
  number: number
  title: string
  headRef: string
  isFork: boolean
  labels: string[]
  files: string[]
}

type Expected = { level: string; modules: string[]; skip: boolean; lane?: 'code' | 'docs' }

const readJson = (relative: string): unknown => JSON.parse(fs.readFileSync(new URL(relative, import.meta.url), 'utf8'))

const rawConfig = readJson('../../.github/ci-scope.json') as Record<string, unknown>
const schema = readJson('../../.github/ci-scope.schema.json') as { required: string[]; properties: Record<string, unknown> }
const config: CiScopeConfig = parseCiScopeConfig(rawConfig)
const realPrs = readJson('./fixtures/resolve-ci-scope-prs.json') as RealPr[]

const legacyScopeScript = fs.readFileSync(new URL('./fixtures/legacy-prepare-scope.sh', import.meta.url), 'utf8')
const FULL_SHARDS = Array.from({ length: 15 }, (_, index) => `${index + 1}/15`)

function todayForcesFullSuite(input: CiScopeInput): boolean {
  return (input.event ?? 'pull_request') === 'pull_request' && !input.isFork && (input.headRef.toLowerCase().startsWith('stabilize/') || input.labels.some((label) => label.toLowerCase() === 'ci-full'))
}

const gnuGrepAvailable = spawnSync('bash', ['-c', "echo packages/a/src/modules/b/x | grep -oP 'src/modules/\\K[^/]+'"], { encoding: 'utf8' }).stdout.trim() === 'b'

function runTodayPrepareScope(input: CiScopeInput): Expected {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'resolve-ci-scope-'))
  try {
    const output = path.join(directory, 'output')
    const script = `git() { printf '%s\\n' "$CHANGED_LIST"; }\n${legacyScopeScript.replaceAll('${{ github.event_name }}', input.event ?? 'pull_request')}`
    const result = spawnSync('bash', ['-e', '-c', script], {
      env: {
        ...process.env,
        GITHUB_OUTPUT: output,
        FORCE_FULL_SUITE: String(todayForcesFullSuite(input)),
        CHANGED_LIST: input.changedFiles.join('\n'),
      },
      encoding: 'utf8',
      timeout: 5000,
    })
    assert.equal(result.status, 0, result.stderr)
    const values = Object.fromEntries(fs.readFileSync(output, 'utf8').trim().split('\n').map((line) => {
      const separator = line.indexOf('=')
      return [line.slice(0, separator), line.slice(separator + 1)]
    }))
    const full = JSON.stringify(JSON.parse(values.shard_matrix)) === JSON.stringify(FULL_SHARDS)
    return {
      level: full ? 'full' : 'scoped',
      modules: values.modules ? values.modules.split(',') : [],
      skip: values.skip === 'true',
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
}

function resolve(overrides: Partial<CiScopeInput> & { changedFiles: string[] }) {
  return resolveCiScope({ labels: [], headRef: 'fix/example', baseRef: 'main', isFork: false, ...overrides }, config)
}

function assertParity(input: CiScopeInput, expected: Expected, t: { skip: (message: string) => void }) {
  const result = resolveCiScope(input, config)
  assert.equal(result.level, expected.level, result.summary)
  assert.deepEqual(result.modules, expected.modules)
  assert.equal(result.skipIntegration, expected.skip)
  if (expected.lane) assert.equal(result.lane, expected.lane)
  if (!gnuGrepAvailable) {
    t.skip('GNU grep -P unavailable: compared against the recorded expectation only')
    return
  }
  assert.deepEqual(runTodayPrepareScope(input), { level: expected.level, modules: expected.modules, skip: expected.skip })
}

function runWorkflowStep(input: CiScopeInput) {
  return runCiScopeStep({
    eventName: input.event ?? 'pull_request',
    changedFiles: [...input.changedFiles],
    labels: [...input.labels],
    headRef: input.headRef,
    baseRef: input.baseRef,
    headRepo: input.isFork ? 'contributor/open-mercato' : REPOSITORY,
  })
}

function assertWorkflowStep(input: CiScopeInput, expected: Expected) {
  const step = runWorkflowStep(input)
  assert.equal(step.status, 0, step.stderr)
  assert.deepEqual(
    { level: step.full ? 'full' : 'scoped', modules: step.values.modules ? step.values.modules.split(',') : [], skip: step.values.skip === 'true' },
    { level: expected.level, modules: expected.modules, skip: expected.skip },
  )
  if (!step.full) assert.deepEqual(JSON.parse(step.values.shard_matrix), ['none'])
  const summaryLines = step.summary.trim().split('\n')
  assert.equal(summaryLines.length, 1, step.summary)
  assert.match(summaryLines[0], new RegExp(`^CI scope: ${expected.level} · `))
  return step
}

test('ci-scope.json parses and matches its schema keys', () => {
  const keys = Object.keys(rawConfig).filter((key) => key !== '$schema').sort()
  assert.deepEqual(keys, [...schema.required].sort())
  assert.deepEqual(Object.keys(schema.properties).filter((key) => key !== '$schema').sort(), keys)
  assert.equal(config.default, 'scoped')
  assert.deepEqual(config.levels, ['ci-targeted', 'ci-full'])
})

test('fullSuitePatterns keep FULL_SUITE_PATTERN from the pre-resolver prepare job and add only reviewed runners', () => {
  const match = /FULL_SUITE_PATTERN='([^']+)'/.exec(legacyScopeScript)
  assert.ok(match, 'FULL_SUITE_PATTERN not found in the frozen pre-resolver script')
  const legacyPatterns = match[1].split('|^').map((pattern, index) => (index === 0 ? pattern : `^${pattern}`))
  assert.deepEqual(config.fullSuitePatterns.slice(0, legacyPatterns.length), legacyPatterns)
  assert.deepEqual(config.fullSuitePatterns.slice(legacyPatterns.length), ['^scripts/ci/test-configs-omitted\\.sh$'])
})

test('the prepare job no longer carries inline scope rules', () => {
  const run = String(scopeStep.run)
  assert.doesNotMatch(run, /FULL_SUITE_PATTERN|FORCE_FULL_SUITE|\$\{\{/)
  assert.equal(scopeStep.env.FORCE_FULL_SUITE, undefined)
})

test('the prepare job loads the resolver and scope file from the PR base commit, not the checkout', () => {
  const run = String(scopeStep.run)
  assert.equal(scopeStep.env.BASE_SHA, '${{ github.event.pull_request.base.sha }}')
  assert.match(run, /git show "\$\{SCOPE_SOURCE\}:\$\{RESOLVER_PATH\}"/)
  assert.match(run, /git show "\$\{SCOPE_SOURCE\}:\$\{SCOPE_FILE_PATH\}"/)
  assert.match(run, /RESOLVER_PATH=scripts\/ci\/resolve-ci-scope\.mts\n/)
  assert.match(run, /SCOPE_FILE_PATH=\.github\/ci-scope\.json\n/)
  assert.doesNotMatch(run, /\.\/scripts\/ci\/resolve-ci-scope|import .*['"]\.\.?\/scripts/)
  const step = runCiScopeStep({ changedFiles: ['packages/core/src/modules/sales/a.ts'] })
  assert.equal(step.status, 0, step.stderr)
  assert.ok(step.calls.includes('git show base-sha:scripts/ci/resolve-ci-scope.mts'), step.calls.join('\n'))
  assert.ok(step.calls.includes('git show base-sha:.github/ci-scope.json'), step.calls.join('\n'))
  assert.ok(!step.calls.some((call) => call.startsWith('git fetch')), step.calls.join('\n'))
})

test('a base that predates the scope rules uses the default branch copy and says so', () => {
  const step = runCiScopeStep({ changedFiles: ['packages/core/src/modules/sales/a.ts'], baseRef: 'release/v0.10.x', scopeRulesAtBase: false })
  assert.equal(step.status, 0, step.stderr)
  assert.ok(step.calls.includes('git fetch --no-tags --depth=1 origin refs/heads/main'), step.calls.join('\n'))
  assert.ok(step.calls.includes('git show default-branch-tip:scripts/ci/resolve-ci-scope.mts'), step.calls.join('\n'))
  assert.equal(step.values.modules, 'sales')
  assert.equal(step.summary, 'CI scope: scoped · sales (changed) · scope rules from main (base release/v0.10.x predates them)\n')
})

test('the step env maps every input from the event, so fork detection compares the real head and base repos', () => {
  assert.deepEqual(scopeStep.env, {
    EVENT_NAME: '${{ github.event_name }}',
    GH_TOKEN: '${{ github.token }}',
    REPOSITORY: '${{ github.repository }}',
    DEFAULT_BRANCH: '${{ github.event.repository.default_branch }}',
    PR_NUMBER: '${{ github.event.pull_request.number }}',
    BASE_SHA: '${{ github.event.pull_request.base.sha }}',
    BASE_REF: '${{ github.base_ref }}',
    HEAD_REF: '${{ github.head_ref }}',
    HEAD_REPO: '${{ github.event.pull_request.head.repo.full_name }}',
  })
})

test('a fork PR is detected from HEAD_REPO and keeps its scope despite ci-full', () => {
  const step = runCiScopeStep({ changedFiles: ['packages/core/src/modules/catalog/a.ts'], labels: ['ci-full'], headRepo: 'contributor/open-mercato' })
  assert.equal(step.status, 0, step.stderr)
  assert.equal(step.full, false)
  assert.equal(step.values.modules, 'catalog')
})

test('a base commit missing from the shallow checkout is fetched by SHA before the scope files are read', () => {
  const step = runCiScopeStep({ changedFiles: ['packages/core/src/modules/sales/a.ts'], baseCommitPresent: false })
  assert.equal(step.status, 0, step.stderr)
  const fetchIndex = step.calls.indexOf('git fetch --no-tags --depth=1 origin base-sha')
  assert.ok(fetchIndex >= 0, step.calls.join('\n'))
  assert.ok(step.calls.indexOf('git show base-sha:scripts/ci/resolve-ci-scope.mts') > fetchIndex, step.calls.join('\n'))
  assert.equal(step.values.modules, 'sales')
})

test('a failing fetch of the base commit fails the step without running the resolver', () => {
  const step = runCiScopeStep({ changedFiles: ['packages/core/src/modules/sales/a.ts'], baseCommitPresent: false, fetchFails: true })
  assert.notEqual(step.status, 0)
  assert.ok(step.calls.includes('git fetch --no-tags --depth=1 origin base-sha'), step.calls.join('\n'))
  assert.ok(!step.calls.some((call) => call.startsWith('git show')), step.calls.join('\n'))
  assert.deepEqual(step.values, {})
  assert.equal(step.summary, '')
})

test('an empty diff runs the full suite in the step (the pre-resolver script skipped integration)', (t) => {
  const step = runCiScopeStep({ changedFiles: [] })
  assert.equal(step.status, 0, step.stderr)
  assert.equal(step.full, true)
  assert.equal(step.values.skip, 'false')
  assert.equal(step.values.modules, '')
  assert.match(step.summary, /^CI scope: full · no changed files reported/)
  if (!gnuGrepAvailable) return t.skip('GNU grep -P unavailable: pre-resolver comparison skipped')
  assert.deepEqual(runTodayPrepareScope({ changedFiles: [], labels: [], headRef: 'fix/example', baseRef: 'main', isFork: false }), { level: 'scoped', modules: [], skip: true })
})

test('risk-high on a same-repo scripts-only PR runs the full suite in the step (the pre-resolver script skipped integration)', (t) => {
  const input: CiScopeInput = { changedFiles: ['scripts/dev.mjs', 'package.json'], labels: ['risk-high'], headRef: 'fix/example', baseRef: 'main', isFork: false }
  const step = runCiScopeStep({ changedFiles: [...input.changedFiles], labels: [...input.labels] })
  assert.equal(step.status, 0, step.stderr)
  assert.equal(step.full, true)
  assert.deepEqual(JSON.parse(step.values.shard_matrix), FULL_SHARDS)
  assert.match(step.summary, /^CI scope: full · .*label risk-high implies ci-targeted; targeted requested but no module changed and no ci-area label/)
  if (!gnuGrepAvailable) return t.skip('GNU grep -P unavailable: pre-resolver comparison skipped')
  assert.deepEqual(runTodayPrepareScope(input), { level: 'scoped', modules: [], skip: true })
})

test('the prepare job reads labels from the API at job time, not from the event payload', () => {
  assert.doesNotMatch(JSON.stringify(scopeStep), /pull_request\.labels/)
  const step = runCiScopeStep({ changedFiles: ['README.md'], labels: ['ci-full'] })
  assert.equal(step.status, 0, step.stderr)
  assert.ok(step.calls.includes(`gh api repos/${REPOSITORY}/pulls/4242 --jq .labels[].name`), step.calls.join('\n'))
  assert.equal(step.full, true)
  assert.equal(step.summary, 'CI scope: full · label ci-full\n')
})

test('push events run the full suite without the diff, the API or the resolver', () => {
  const step = runCiScopeStep({ eventName: 'push' })
  assert.equal(step.status, 0, step.stderr)
  assert.equal(step.full, true)
  assert.equal(step.values.skip, 'false')
  assert.equal(step.values.modules, '')
  assert.deepEqual(step.calls, [])
  assert.equal(step.summary, 'CI scope: full · push event\n')
})

test('the prepare job turns area labels into a single-runner module list', () => {
  const step = runCiScopeStep({ changedFiles: ['packages/core/src/modules/sales/a.ts'], labels: ['ci-area:portal', 'bug'] })
  assert.equal(step.status, 0, step.stderr)
  assert.equal(step.values.skip, 'false')
  assert.equal(step.values.modules, 'customer_accounts,portal,sales')
  assert.deepEqual(JSON.parse(step.values.shard_matrix), ['none'])
  assert.equal(step.summary, 'CI scope: targeted · sales (changed) + portal area (label)\n')
})

test('an unknown ci-* label fails the prepare job with a clear error and summary', () => {
  const step = runCiScopeStep({ changedFiles: ['packages/core/src/modules/sales/a.ts'], labels: ['ci-fulll'] })
  assert.notEqual(step.status, 0)
  assert.match(step.stdout, /::error title=CI scope::Unknown CI label "ci-fulll"/)
  assert.match(step.summary, /^CI scope: error · Unknown CI label "ci-fulll"/)
  assert.equal(step.values.shard_matrix, undefined)
})

test('a failing diff fails the prepare job before the API or the resolver runs', () => {
  const step = runCiScopeStep({ diffFails: true })
  assert.notEqual(step.status, 0)
  assert.deepEqual(step.calls, ['git diff --name-only HEAD^1 HEAD'])
  assert.deepEqual(step.values, {})
  assert.equal(step.summary, '')
})

test('docsOnly is an allow-list without blanket markdown and covers apps/docs mdx', () => {
  assert.ok(!config.docsOnly.includes('**/*.md'))
  assert.ok(!config.docsOnly.includes('**/*'))
  assert.ok(config.docsOnly.includes('apps/docs/**'))
  assert.deepEqual(
    [...config.docsOnly].sort(),
    ['.ai/docs/**/*.md', '.ai/specs/**/*.md', 'AGENTS.md', 'CLAUDE.md', 'CONTRIBUTING.md', 'README.md', 'apps/docs/**'],
  )
})

test('implies covers risk-high, security and backport labels', () => {
  assert.deepEqual(config.implies, { 'risk-high': 'ci-targeted', security: 'ci-targeted', 'backport *': 'ci-targeted' })
})

const REAL_PR_EXPECTATIONS: Record<number, Expected> = {
  10756: { level: 'scoped', modules: [], skip: true, lane: 'docs' },
  10745: { level: 'scoped', modules: ['customer_accounts'], skip: false, lane: 'code' },
  10731: { level: 'full', modules: [], skip: false },
  10718: { level: 'scoped', modules: ['wms'], skip: false, lane: 'code' },
  10713: { level: 'full', modules: [], skip: false },
  10674: { level: 'scoped', modules: [], skip: true, lane: 'code' },
  10658: { level: 'scoped', modules: [], skip: true, lane: 'code' },
  10653: { level: 'scoped', modules: ['workflows'], skip: false },
  10629: { level: 'full', modules: [], skip: false },
  10579: { level: 'full', modules: [], skip: false },
  10524: { level: 'full', modules: [], skip: false },
  10509: { level: 'full', modules: [], skip: false },
  10477: { level: 'scoped', modules: [], skip: true, lane: 'code' },
  10637: { level: 'scoped', modules: ['ai_assistant'], skip: false, lane: 'code' },
  10572: { level: 'scoped', modules: [], skip: true },
}

test('every real-PR fixture has an expectation', () => {
  assert.deepEqual(realPrs.map((pr) => pr.number).sort(), Object.keys(REAL_PR_EXPECTATIONS).map(Number).sort())
})

for (const pr of realPrs) {
  test(`parity with today's prepare job: real PR #${pr.number} (${pr.title})`, (t) => {
    const input: CiScopeInput = {
      changedFiles: pr.files,
      labels: pr.labels.filter((label) => label === 'ci-full'),
      headRef: pr.headRef,
      baseRef: 'main',
      isFork: pr.isFork,
    }
    assertParity(input, REAL_PR_EXPECTATIONS[pr.number], t)
    assertWorkflowStep(input, REAL_PR_EXPECTATIONS[pr.number])
  })
}

const SYNTHETIC_PARITY: Array<[string, CiScopeInput, Expected]> = [
  ['ci.yml change', { changedFiles: ['.github/workflows/ci.yml'], labels: [], headRef: 'fix/ci', baseRef: 'main', isFork: false }, { level: 'full', modules: [], skip: false }],
  ['other workflow change', { changedFiles: ['.github/workflows/release.yml'], labels: [], headRef: 'fix/ci', baseRef: 'main', isFork: false }, { level: 'scoped', modules: [], skip: true }],
  ['shared lib', { changedFiles: ['packages/shared/src/lib/example.ts'], labels: [], headRef: 'fix/a', baseRef: 'main', isFork: false }, { level: 'full', modules: [], skip: false }],
  ['core lib', { changedFiles: ['packages/core/src/lib/x.ts', 'packages/core/src/modules/sales/a.ts'], labels: [], headRef: 'fix/a', baseRef: 'main', isFork: false }, { level: 'full', modules: [], skip: false }],
  ['enterprise lib', { changedFiles: ['packages/enterprise/src/lib/x.ts'], labels: [], headRef: 'fix/a', baseRef: 'main', isFork: false }, { level: 'full', modules: [], skip: false }],
  ['cli testing harness', { changedFiles: ['packages/cli/src/lib/testing/runner.ts'], labels: [], headRef: 'fix/a', baseRef: 'main', isFork: false }, { level: 'full', modules: [], skip: false }],
  ['app shell layout', { changedFiles: ['apps/mercato/src/layout.tsx'], labels: [], headRef: 'fix/a', baseRef: 'main', isFork: false }, { level: 'full', modules: [], skip: false }],
  ['app shell prefix quirk', { changedFiles: ['apps/mercato/src/application.ts'], labels: [], headRef: 'fix/a', baseRef: 'main', isFork: false }, { level: 'full', modules: [], skip: false }],
  ['app module', { changedFiles: ['apps/mercato/src/modules/example/index.ts'], labels: [], headRef: 'fix/a', baseRef: 'main', isFork: false }, { level: 'scoped', modules: ['example'], skip: false }],
  ['fork touching shared code', { changedFiles: ['packages/ui/src/x.tsx'], labels: [], headRef: 'fix/a', baseRef: 'main', isFork: true }, { level: 'full', modules: [], skip: false }],
  ['several modules across packages', {
    changedFiles: [
      'packages/core/src/modules/sales/api/orders.ts',
      'packages/core/src/modules/customers/api/people.ts',
      'packages/core/src/modules/customer_accounts/index.ts',
      'packages/enterprise/src/modules/sso/setup.ts',
      'packages/gateway-stripe/src/modules/gateway_stripe/index.ts',
      'packages/core/src/modules/sales/data/entities.ts',
    ],
    labels: [], headRef: 'fix/a', baseRef: 'main', isFork: false,
  }, { level: 'scoped', modules: ['customer_accounts', 'customers', 'gateway_stripe', 'sales', 'sso'], skip: false }],
  ['file directly under modules/', { changedFiles: ['packages/enterprise/src/modules/security.ts'], labels: [], headRef: 'fix/a', baseRef: 'main', isFork: false }, { level: 'scoped', modules: ['security.ts'], skip: false }],
  ['scripts only', { changedFiles: ['scripts/dev.mjs', 'package.json'], labels: [], headRef: 'fix/a', baseRef: 'main', isFork: false }, { level: 'scoped', modules: [], skip: true }],
  ['stabilize/ head on a same-repo PR', { changedFiles: ['README.md'], labels: [], headRef: 'stabilize/main-2026-11-26', baseRef: 'main', isFork: false }, { level: 'full', modules: [], skip: false }],
  ['stabilize/ head on a fork PR', { changedFiles: ['packages/core/src/modules/sales/a.ts'], labels: [], headRef: 'stabilize/main-2026-11-26', baseRef: 'main', isFork: true }, { level: 'scoped', modules: ['sales'], skip: false }],
  ['stabilize in the middle of a branch name', { changedFiles: ['scripts/a.mjs'], labels: [], headRef: 'fix/stabilize/main', baseRef: 'main', isFork: false }, { level: 'scoped', modules: [], skip: true }],
  ['ci-full on a same-repo PR', { changedFiles: ['README.md'], labels: ['ci-full'], headRef: 'fix/a', baseRef: 'main', isFork: false }, { level: 'full', modules: [], skip: false }],
  ['CI-Full label on a same-repo PR (contains() ignores case)', { changedFiles: ['README.md'], labels: ['CI-Full'], headRef: 'fix/a', baseRef: 'main', isFork: false }, { level: 'full', modules: [], skip: false }],
  ['Stabilize/ head on a same-repo PR (startsWith() ignores case)', { changedFiles: ['scripts/a.mjs'], labels: [], headRef: 'Stabilize/main-2026-11-26', baseRef: 'main', isFork: false }, { level: 'full', modules: [], skip: false }],
  ['STABILIZE/ head on a fork PR is not forced', { changedFiles: ['packages/core/src/modules/sales/a.ts'], labels: [], headRef: 'STABILIZE/main', baseRef: 'main', isFork: true }, { level: 'scoped', modules: ['sales'], skip: false }],
  ['ci-full on a fork PR is not forced', { changedFiles: ['packages/core/src/modules/catalog/a.ts'], labels: ['ci-full'], headRef: 'fix/a', baseRef: 'main', isFork: true }, { level: 'scoped', modules: ['catalog'], skip: false }],
  ['push event', { event: 'push', changedFiles: ['README.md'], labels: [], headRef: 'main', baseRef: 'main', isFork: false }, { level: 'full', modules: [], skip: false }],
  ['PR into a release line', { changedFiles: ['packages/core/src/modules/sales/a.ts'], labels: [], headRef: 'backport/x', baseRef: 'release/v0.10.x', isFork: false }, { level: 'scoped', modules: ['sales'], skip: false }],
]

for (const [name, input, expected] of SYNTHETIC_PARITY) {
  test(`parity with today's prepare job: ${name}`, (t) => {
    assertParity(input, expected, t)
    assertWorkflowStep(input, expected)
  })
}

test('area label adds the area modules and implies targeted', () => {
  const result = resolve({ changedFiles: ['scripts/a.mjs'], labels: ['ci-area:portal'] })
  assert.equal(result.level, 'targeted')
  assert.deepEqual(result.areas, ['portal'])
  assert.deepEqual(result.modules, ['customer_accounts', 'portal'])
  assert.equal(result.skipIntegration, false)
  assert.equal(result.summary, 'targeted · portal area (label)')
})

test('area modules are unioned with changed modules', () => {
  const result = resolve({ changedFiles: ['packages/core/src/modules/sales/a.ts', 'packages/core/src/modules/catalog/b.ts'], labels: ['ci-area:crm', 'bug'] })
  assert.equal(result.level, 'targeted')
  assert.deepEqual(result.modules, [...new Set(['catalog', 'sales', ...config.areas.crm])].sort())
  assert.equal(result.summary, 'targeted · catalog, sales (changed) + crm area (label)')
})

test('ci-targeted without an area runs the affected modules', () => {
  const result = resolve({ changedFiles: ['packages/core/src/modules/sales/a.ts'], labels: ['ci-targeted'] })
  assert.equal(result.level, 'targeted')
  assert.deepEqual(result.modules, ['sales'])
})

test('ci-full wins over ci-targeted and areas', () => {
  const result = resolve({ changedFiles: ['packages/core/src/modules/sales/a.ts'], labels: ['ci-targeted', 'ci-area:crm', 'ci-full'] })
  assert.equal(result.level, 'full')
  assert.deepEqual(result.modules, [])
  assert.equal(result.skipIntegration, false)
})

for (const label of ['risk-high', 'security', 'backport release/v0.10.x', 'backport release/v0.9.x', 'backport main']) {
  test(`${label} implies targeted`, () => {
    const result = resolve({ changedFiles: ['packages/core/src/modules/sales/a.ts'], labels: [label] })
    assert.equal(result.level, 'targeted')
    assert.deepEqual(result.modules, ['sales'])
    assert.ok(result.reasons.includes(`label ${label} implies ci-targeted`))
  })
}

for (const label of ['risk-medium', 'risk-low', 'backport', 'bug', 'priority-high', 'needs-qa']) {
  test(`${label} does not change the scope`, () => {
    const result = resolve({ changedFiles: ['packages/core/src/modules/sales/a.ts'], labels: [label] })
    assert.equal(result.level, 'scoped')
    assert.equal(isScopeLabel(label, config), false)
  })
}

for (const [name, implies] of [
  ['narrow pattern first', { 'backport *': 'ci-targeted', 'backport release/*': 'ci-full' }],
  ['broad pattern first', { 'backport release/*': 'ci-full', 'backport *': 'ci-targeted' }],
] as const) {
  test(`overlapping implies patterns use the highest level (${name})`, () => {
    const overlapping = parseCiScopeConfig({ ...rawConfig, implies })
    const input: CiScopeInput = { changedFiles: ['packages/core/src/modules/sales/a.ts'], labels: ['backport release/v0.10.x'], headRef: 'fix/a', baseRef: 'main', isFork: false }
    const result = resolveCiScope(input, overlapping)
    assert.equal(result.level, 'full')
    assert.deepEqual(result.modules, [])
    assert.ok(result.reasons.includes('label backport release/v0.10.x implies ci-full'), result.reasons.join('; '))
    const narrower = resolveCiScope({ ...input, labels: ['backport main'] }, overlapping)
    assert.equal(narrower.level, 'targeted')
    assert.deepEqual(narrower.modules, ['sales'])
  })
}

test('labels do not raise the scope of a fork PR', () => {
  const result = resolve({ changedFiles: ['packages/core/src/modules/sales/a.ts'], labels: ['ci-area:crm', 'risk-high', 'ci-targeted'], isFork: true })
  assert.equal(result.level, 'scoped')
  assert.deepEqual(result.modules, ['sales'])
  assert.ok(result.reasons.includes('fork PR: labels do not change the scope'))
})

test('real PR #10713 with its real security and backport labels still gets the full suite', () => {
  const pr = realPrs.find((candidate) => candidate.number === 10713)!
  const result = resolve({ changedFiles: pr.files, labels: pr.labels, headRef: pr.headRef })
  assert.equal(result.level, 'full')
})

test('real PR #10653 (fork) keeps its scope with real labels', () => {
  const pr = realPrs.find((candidate) => candidate.number === 10653)!
  const result = resolve({ changedFiles: pr.files, labels: pr.labels, headRef: pr.headRef, isFork: pr.isFork })
  assert.equal(result.level, 'scoped')
  assert.deepEqual(result.modules, ['workflows'])
})

test('ci-monitoring is a known non-scope label', () => {
  const result = resolve({ changedFiles: ['scripts/a.mjs'], labels: ['ci-monitoring'] })
  assert.equal(result.level, 'scoped')
  assert.equal(isScopeLabel('ci-monitoring', config), false)
})

for (const files of [
  ['.ai/specs/2026-11-25-example.md'],
  ['.ai/specs/implemented/2026-01-01-old.md'],
  ['.ai/specs/enterprise/2026-01-01-x.md'],
  ['.ai/docs/pr-workflow.md'],
  ['apps/docs/docs/framework/ai-assistant/agents.mdx'],
  ['apps/docs/docusaurus.config.ts'],
  ['README.md', 'CONTRIBUTING.md', 'AGENTS.md', 'CLAUDE.md'],
]) {
  test(`docs lane for ${files.join(', ')}`, () => {
    const result = resolve({ changedFiles: files })
    assert.equal(result.lane, 'docs')
    assert.equal(result.level, 'scoped')
    assert.equal(result.skipIntegration, true)
  })
}

for (const files of [
  ['CHANGELOG.md'],
  ['UPGRADE_NOTES.md'],
  ['packages/create-app/AGENTS.md'],
  ['packages/core/README.md'],
  ['packages/core/src/modules/sales/AGENTS.md'],
  ['.ai/skills/om-auto-create-pr/SKILL.md'],
  ['.ai/runs/2026-11-25-stabilize-main.md'],
  ['.ai/specs/notes.txt'],
  ['docs/README.md'],
  ['README.md', 'scripts/dev.mjs'],
]) {
  test(`normal lane for ${files.length ? files.join(', ') : 'an empty diff'}`, () => {
    assert.equal(resolve({ changedFiles: files }).lane, 'code')
  })
}

test('an empty changed-file list escalates to full instead of skipping integration', () => {
  for (const isFork of [false, true]) {
    const result = resolve({ changedFiles: [], isFork })
    assert.equal(result.lane, 'code')
    assert.equal(result.level, 'full')
    assert.deepEqual(result.modules, [])
    assert.equal(result.skipIntegration, false)
    assert.match(result.summary, /no changed files reported/)
  }
})

for (const labels of [['security'], ['risk-high'], ['backport release/v0.10.x'], ['ci-targeted']]) {
  test(`${labels.join(', ')} with no module to scope to escalates to full`, () => {
    const result = resolve({ changedFiles: ['scripts/a.mjs', 'package.json'], labels })
    assert.equal(result.level, 'full')
    assert.deepEqual(result.modules, [])
    assert.equal(result.skipIntegration, false)
    assert.match(result.summary, /targeted requested but no module changed and no ci-area label/)
  })
}

test('security on a packages/core/src/lib change runs the full suite', () => {
  const result = resolve({ changedFiles: ['packages/core/src/lib/crypto.ts'], labels: ['security'] })
  assert.equal(result.level, 'full')
  assert.equal(result.skipIntegration, false)
})

test('a raised level with an area label keeps the targeted scope', () => {
  const result = resolve({ changedFiles: ['scripts/a.mjs'], labels: ['security', 'ci-area:portal'] })
  assert.equal(result.level, 'targeted')
  assert.deepEqual(result.modules, ['customer_accounts', 'portal'])
})

test('labels match case-insensitively, like GitHub contains()', () => {
  const targeted = resolve({ changedFiles: ['packages/core/src/modules/sales/a.ts'], labels: ['CI-Targeted', 'CI-Area:Portal'] })
  assert.equal(targeted.level, 'targeted')
  assert.deepEqual(targeted.areas, ['portal'])
  assert.deepEqual(targeted.modules, ['customer_accounts', 'portal', 'sales'])
  for (const label of ['Security', 'RISK-HIGH', 'Backport release/v0.10.x']) {
    const implied = resolve({ changedFiles: ['packages/core/src/modules/sales/a.ts'], labels: [label] })
    assert.equal(implied.level, 'targeted', label)
    assert.ok(isScopeLabel(label, config), label)
  }
  assert.equal(resolve({ changedFiles: ['README.md'], labels: ['Ci-Full'] }).level, 'full')
  assert.equal(resolve({ changedFiles: ['scripts/a.mjs'], labels: ['CI-Monitoring'] }).level, 'scoped')
  assert.equal(isScopeLabel('CI-Monitoring', config), false)
  assert.throws(() => resolve({ changedFiles: ['scripts/a.mjs'], labels: ['CI-Area:Nope'] }), /"CI-Area:Nope"/)
})

test('docs-only change with a level label takes the normal lane', () => {
  const result = resolve({ changedFiles: ['.ai/specs/x.md'], labels: ['ci-full'] })
  assert.equal(result.level, 'full')
  assert.equal(result.lane, 'code')
})

for (const file of SCOPE_CONTROL_PATHS) {
  for (const isFork of [false, true]) {
    test(`changing ${file} resolves to full (${isFork ? 'fork' : 'same-repo'} PR)`, () => {
      const result = resolve({ changedFiles: ['README.md', file], isFork })
      assert.equal(result.level, 'full')
      assert.equal(result.skipIntegration, false)
      assert.match(result.summary, /CI scope files changed/)
    })
  }
}

test('the scope control paths are the scope file, its schema, the resolver, the related unit test runner and the integration shard planner', () => {
  assert.deepEqual([...SCOPE_CONTROL_PATHS].sort(), [
    '.github/ci-scope.json',
    '.github/ci-scope.schema.json',
    'scripts/ci/integration-gate.mts',
    'scripts/ci/integration-spec-durations.mts',
    'scripts/ci/plan-integration-shards.mts',
    'scripts/ci/resolve-ci-scope.mts',
    'scripts/ci/run-related-unit-tests.mts',
  ])
  for (const file of SCOPE_CONTROL_PATHS) assert.ok(fs.existsSync(new URL(`../../${file}`, import.meta.url)), file)
})

for (const labels of [['ci-ful'], ['ci-area:sales'], ['ci-targetted', 'ci-area:nope']]) {
  test(`unknown ci label ${labels.join(', ')} is an error`, () => {
    assert.throws(
      () => resolve({ changedFiles: ['scripts/a.mjs'], labels }),
      (error: unknown) => {
        assert.ok(error instanceof CiScopeError)
        for (const label of labels) assert.ok(error.message.includes(`"${label}"`), error.message)
        assert.match(error.message, /Known ci-\* labels: ci-targeted, ci-full, ci-area:commerce/)
        assert.match(error.message, /\.github\/ci-scope\.json/)
        return true
      },
    )
  })
}

for (const label of ['ci-area:constructor', 'ci-area:toString', 'ci-area:__proto__', 'ci-area:hasOwnProperty']) {
  test(`area label ${label} naming an inherited Object property is an unknown label`, () => {
    assert.throws(() => resolve({ changedFiles: ['scripts/a.mjs'], labels: [label] }), (error: unknown) => {
      assert.ok(error instanceof CiScopeError)
      assert.ok(error.message.includes(`"${label}"`), error.message)
      return true
    })
  })
}

test('an unknown ci label is an error on a fork PR too', () => {
  assert.throws(() => resolve({ changedFiles: ['scripts/a.mjs'], labels: ['ci-fulll'], isFork: true }), CiScopeError)
})

function moduleDirectories(relativeDir: string): string[] {
  const directory = new URL(`../../${relativeDir}/`, import.meta.url)
  if (!fs.existsSync(directory)) return []
  return fs.readdirSync(directory, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name)
}

function areaOf(moduleId: string): string | undefined {
  return Object.entries(config.areas).find(([, modules]) => modules.includes(moduleId))?.[0]
}

test('every provider package module maps to an area', () => {
  const providerPackages = fs.readdirSync(new URL('../../packages/', import.meta.url)).filter((entry) => /^(channel|gateway|carrier|sync|storage)-/.test(entry))
  assert.ok(providerPackages.length > 0, 'no provider packages found')
  for (const entry of providerPackages) {
    const modules = moduleDirectories(`packages/${entry}/src/modules`)
    assert.ok(modules.length > 0, `packages/${entry} has no src/modules directory`)
    for (const moduleId of modules) assert.ok(areaOf(moduleId), `packages/${entry}: module ${moduleId} is in no ci-scope area`)
  }
})

test('every enterprise module maps to an area', () => {
  const modules = moduleDirectories('packages/enterprise/src/modules')
  assert.ok(modules.length > 0, 'no enterprise modules found')
  for (const moduleId of modules) assert.ok(areaOf(moduleId), `enterprise module ${moduleId} is in no ci-scope area`)
})

test('the enterprise area includes maintenance integration coverage', () => {
  const result = resolve({ changedFiles: ['README.md'], labels: ['ci-area:enterprise'] })
  assert.equal(result.skipIntegration, false)
  assert.ok(result.modules.includes('maintenance'))
})

test('every area module is a real module directory', () => {
  const root = new URL('../../', import.meta.url)
  const known = new Set<string>()
  for (const base of ['packages', 'apps']) {
    for (const entry of fs.readdirSync(new URL(`${base}/`, root))) {
      const modulesDir = new URL(`${base}/${entry}/src/modules/`, root)
      if (fs.existsSync(modulesDir)) for (const moduleId of fs.readdirSync(modulesDir)) known.add(moduleId)
    }
  }
  for (const [area, modules] of Object.entries(config.areas)) {
    for (const moduleId of modules) assert.ok(known.has(moduleId), `${area}: ${moduleId} is not a module directory`)
  }
})

test('parseCiScopeConfig rejects a module in two areas', () => {
  assert.throws(() => parseCiScopeConfig({ ...rawConfig, areas: { a: ['sales'], b: ['sales'] } }), /"sales" is in both "a" and "b"/)
})

test('parseCiScopeConfig rejects implies to an unknown level', () => {
  assert.throws(() => parseCiScopeConfig({ ...rawConfig, implies: { 'risk-high': 'ci-huge' } }), /implies\["risk-high"\]/)
})

test('parseCiScopeConfig rejects unknown keys and bad regular expressions', () => {
  assert.throws(() => parseCiScopeConfig({ ...rawConfig, extra: true }), /unknown key "extra"/)
  assert.throws(() => parseCiScopeConfig({ ...rawConfig, fullSuitePatterns: ['^packages/(shared'] }), /not a valid regular expression/)
  assert.throws(() => parseCiScopeConfig({ ...rawConfig, default: 'fast' }), /"default" must be "scoped"/)
})

test('globToRegExp: ** spans directories, * stays in one segment', () => {
  assert.ok(globToRegExp('.ai/specs/**/*.md').test('.ai/specs/a.md'))
  assert.ok(globToRegExp('.ai/specs/**/*.md').test('.ai/specs/x/y/a.md'))
  assert.ok(!globToRegExp('.ai/specs/**/*.md').test('.ai/specs/a.mdx'))
  assert.ok(globToRegExp('apps/docs/**').test('apps/docs/a/b.mdx'))
  assert.ok(!globToRegExp('README.md').test('packages/core/README.md'))
  assert.ok(!globToRegExp('README.md').test('READMEXmd'))
})

test('extractChangedModules mirrors grep -oP over every path', () => {
  assert.deepEqual(
    extractChangedModules(['packages/core/src/modules/b/x.ts', 'apps/mercato/src/modules/a/y.ts', 'packages/core/src/lib/z.ts', 'packages/core/src/modules/b/w.ts']),
    ['a', 'b'],
  )
})

const workflow = parseYaml(fs.readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8')) as {
  jobs: Record<string, { if?: string; env?: Record<string, string>; services?: Record<string, { image: string }>; steps: { name: string; id?: string; if?: string; env?: Record<string, string>; run?: string }[] }>
} & { jobs: { prepare: { outputs: Record<string, string> } } }
const packageScopedJobIds = Object.keys(config.packageScopedJobs)
const WORKSPACE_RUN_PATTERN = /yarn workspace ((?:@[a-z0-9-]+\/)?[a-z0-9][a-z0-9._-]*)/g
const JEST_CONFIG_PATTERN = /--config ((?:packages|apps)\/[a-z0-9._-]+)\//g
const SCRIPT_RUN_PATTERN = /(?:^|[\s"'/=])(scripts\/[A-Za-z0-9_./-]+\.(?:mjs|mts|cjs|js|ts|sh))\b/g
const outputKey = (jobId: string) => jobId.replaceAll('-', '_')

function jobScope(overrides: { level?: string; changedFiles?: string[]; affectedPackages?: string[] | null; areaModules?: string[] }) {
  return resolveJobScope({ level: 'scoped', changedFiles: [], affectedPackages: [], ...overrides }, config)
}

test('packageScopedJobs scopes core-timezone and documents-multi-instance', () => {
  assert.deepEqual(packageScopedJobIds.sort(), ['core-timezone', 'documents-multi-instance'])
  assert.deepEqual(config.packageScopedJobs['core-timezone'].packages, ['@open-mercato/core'])
  assert.ok(config.packageScopedJobs['documents-multi-instance'].packages.includes('@open-mercato/documents'))
})

test('a docs/config/scripts-only PR (no affected package) makes both jobs no-ops', () => {
  const decisions = jobScope({ changedFiles: ['README.md', '.ai/agentic.config.json', 'scripts/ci/pr-triage-labels.mts'] })
  for (const jobId of packageScopedJobIds) {
    assert.equal(decisions[jobId].run, false, jobId)
    assert.match(decisions[jobId].reason, /^out of scope · /)
  }
})

test('a change affecting @open-mercato/core (directly or through a dependency) runs both jobs', () => {
  const decisions = jobScope({ affectedPackages: ['@open-mercato/core', '@open-mercato/app'] })
  assert.deepEqual(decisions['core-timezone'], { run: true, reason: 'affected: @open-mercato/core' })
  assert.equal(decisions['documents-multi-instance'].run, true)
})

test('a documents-only change runs documents-multi-instance but not core-timezone', () => {
  const decisions = jobScope({ affectedPackages: ['@open-mercato/documents'] })
  assert.equal(decisions['core-timezone'].run, false)
  assert.deepEqual(decisions['documents-multi-instance'], { run: true, reason: 'affected: @open-mercato/documents' })
})

test('an unrelated package change keeps both jobs as no-ops', () => {
  const decisions = jobScope({ affectedPackages: ['@open-mercato/gateway-stripe'] })
  for (const jobId of packageScopedJobIds) assert.equal(decisions[jobId].run, false, jobId)
})

test('a non-workspace file a job reads runs that job', () => {
  const decisions = jobScope({ changedFiles: ['scripts/check-oauth-publish-shape.mjs'] })
  assert.deepEqual(decisions['documents-multi-instance'], { run: true, reason: 'changed: scripts/check-oauth-publish-shape.mjs' })
  assert.equal(decisions['core-timezone'].run, false)
  assert.equal(jobScope({ changedFiles: ['jest.config.base.cjs'] })['core-timezone'].run, true)
})

test('the full level always runs both jobs, whatever turbo reports', () => {
  for (const affectedPackages of [[], null]) {
    const decisions = jobScope({ level: 'full', affectedPackages })
    for (const jobId of packageScopedJobIds) assert.deepEqual(decisions[jobId], { run: true, reason: 'full suite' }, jobId)
  }
})

test('unknown affected packages fail open and run both jobs', () => {
  const decisions = jobScope({ affectedPackages: null })
  for (const jobId of packageScopedJobIds) assert.equal(decisions[jobId].run, true, jobId)
})

test('the targeted level does not bypass package scoping', () => {
  assert.equal(jobScope({ level: 'targeted', affectedPackages: ['@open-mercato/ui'] })['core-timezone'].run, false)
})

test('push, stabilize/*, ci-full and ci.yml edits resolve to the full level that runs both jobs', () => {
  assert.equal(resolve({ event: 'push', changedFiles: [] }).level, 'full')
  assert.equal(resolve({ changedFiles: ['README.md'], headRef: 'stabilize/qa-2026-11-28' }).level, 'full')
  assert.equal(resolve({ changedFiles: ['README.md'], labels: ['ci-full'] }).level, 'full')
  assert.equal(resolve({ changedFiles: ['.github/workflows/ci.yml'] }).level, 'full')
})

test('every packageScopedJobs package is a workspace and every job is a ci.yml job', () => {
  const root = new URL('../../', import.meta.url)
  const workspaces = new Set<string>()
  for (const base of ['packages', 'apps']) {
    for (const entry of fs.readdirSync(new URL(`${base}/`, root))) {
      const manifest = new URL(`${base}/${entry}/package.json`, root)
      if (fs.existsSync(manifest)) workspaces.add((JSON.parse(fs.readFileSync(manifest, 'utf8')) as { name: string }).name)
    }
  }
  for (const [jobId, job] of Object.entries(config.packageScopedJobs)) {
    assert.ok(workflow.jobs[jobId], `${jobId} is not a ci.yml job`)
    for (const name of job.packages) assert.ok(workspaces.has(name), `${jobId}: ${name} is not a workspace package`)
  }
})

function workspaceNameAt(directory: string): string {
  const manifest = new URL(`../../${directory}/package.json`, import.meta.url)
  assert.ok(fs.existsSync(manifest), `${directory} is not a workspace`)
  return (JSON.parse(fs.readFileSync(manifest, 'utf8')) as { name: string }).name
}

test('the drift guard sees unscoped workspaces and every script extension', () => {
  const sample = 'yarn workspace create-mercato-app test\nnode scripts/a.ts && node scripts/ci/b.js && node scripts/c.cjs\njest --config apps/mercato/jest.config.cjs'
  assert.deepEqual([...sample.matchAll(WORKSPACE_RUN_PATTERN)].map((match) => match[1]), ['create-mercato-app'])
  assert.deepEqual([...sample.matchAll(SCRIPT_RUN_PATTERN)].map((match) => match[1]), ['scripts/a.ts', 'scripts/ci/b.js', 'scripts/c.cjs'])
  assert.deepEqual([...sample.matchAll(JEST_CONFIG_PATTERN)].map((match) => match[1]), ['apps/mercato'])
})

test('every workspace and repo script a package-scoped job runs is in its scope (no silent drift)', () => {
  for (const [jobId, job] of Object.entries(config.packageScopedJobs)) {
    const runs = workflow.jobs[jobId].steps.map((step) => step.run ?? '').join('\n')
    for (const match of runs.matchAll(WORKSPACE_RUN_PATTERN)) {
      assert.ok(job.packages.includes(match[1]), `${jobId} runs ${match[1]} but packageScopedJobs does not list it`)
    }
    for (const match of runs.matchAll(JEST_CONFIG_PATTERN)) {
      const name = workspaceNameAt(match[1])
      assert.ok(job.packages.includes(name), `${jobId} runs ${match[1]} tests (${name}) but packageScopedJobs does not list it`)
    }
    const patterns = job.paths.map(globToRegExp)
    for (const match of runs.matchAll(SCRIPT_RUN_PATTERN)) {
      assert.ok(patterns.some((pattern) => pattern.test(match[1])), `${jobId} runs ${match[1]} but packageScopedJobs paths do not cover it`)
    }
  }
})

test('prepare exposes run_<job> and <job>_reason for every package-scoped job', () => {
  const outputs = workflow.jobs.prepare.outputs
  for (const jobId of packageScopedJobIds) {
    const key = outputKey(jobId)
    assert.equal(outputs[`run_${key}`], `\${{ steps.job-scope.outputs.run_${key} }}`)
    assert.equal(outputs[`${key}_reason`], `\${{ steps.job-scope.outputs.${key}_reason }}`)
  }
  const steps = workflow.jobs.prepare.steps
  const jobScopeIndex = steps.findIndex((step) => step.id === 'job-scope')
  assert.ok(jobScopeIndex > steps.findIndex((step) => step.name === 'Install dependencies'), 'job-scope needs turbo installed')
  assert.ok(jobScopeIndex > steps.findIndex((step) => step.id === 'integration-scope'), 'job-scope reads the integration-scope level')
  assert.deepEqual(jobScopeStep.env, {
    EVENT_NAME: '${{ github.event_name }}',
    SCOPE_LEVEL: '${{ steps.integration-scope.outputs.level }}',
    SCOPE_AREA_MODULES: '${{ steps.integration-scope.outputs.area_modules }}',
    NM_CACHE_HIT: '${{ steps.nm-cache.outputs.cache-hit }}',
  })
  assert.equal(steps.find((step) => step.name === 'Cache node_modules')?.id, 'nm-cache')
  assert.doesNotMatch(String(jobScopeStep.run), /\$\{\{/)
  assert.doesNotMatch(String(jobScopeStep.run), /yarn turbo/)
  assert.match(String(jobScopeStep.run), /\.\/node_modules\/\.bin\/turbo ls --filter='\[HEAD\^1\]\.\.\.' --output=json/)
  assert.match(String(jobScopeStep.run), /import\('\.\/resolve-ci-scope\.mts'\)/)
})

for (const jobId of ['core-timezone', 'documents-multi-instance']) {
  test(`${jobId} still runs when out of scope: only its work steps are gated, and it reports why`, () => {
    const job = workflow.jobs[jobId]
    assert.equal(job.env?.IN_SCOPE, `\${{ needs.prepare.outputs.run_${outputKey(jobId)} != 'false' }}`)
    assert.doesNotMatch(String(job.if), /run_|IN_SCOPE/, `${jobId} must be scheduled whatever the scope, or the required check reads as skipped`)
    const report = job.steps.find((step) => step.name === 'Report out of scope')
    assert.ok(report, `${jobId} needs an out-of-scope report step`)
    assert.equal(report.if, "env.IN_SCOPE != 'true'")
    assert.match(String(report.run), /GITHUB_STEP_SUMMARY/)
    for (const step of job.steps) {
      if (step === report || step.name === 'Fail on failed audit') continue
      assert.match(String(step.if ?? ''), /env\.IN_SCOPE == 'true'/, `${jobId}: ${step.name} must be gated on IN_SCOPE`)
    }
  })
}

test('documents-multi-instance keeps its audit gate first and ungated by scope', () => {
  const steps = workflow.jobs['documents-multi-instance'].steps
  const gateIndex = steps.findIndex((step) => step.name === 'Fail on failed audit')
  const reportIndex = steps.findIndex((step) => step.name === 'Report out of scope')
  assert.ok(gateIndex >= 0, 'audit gate missing')
  assert.ok(gateIndex < reportIndex, 'the audit gate must run before the out-of-scope report')
  assert.doesNotMatch(String(steps[gateIndex].if), /IN_SCOPE|run_/)
  assert.equal(steps[gateIndex].id, 'audit-gate')
})

test('documents-multi-instance starts no sidecars when out of scope', () => {
  for (const service of Object.values(workflow.jobs['documents-multi-instance'].services ?? {})) {
    assert.match(service.image, /^\$\{\{ needs\.prepare\.outputs\.run_documents_multi_instance != 'false' && '[^']+' \|\| '' \}\}$/)
  }
})

test('the job-scope step turns a docs-only PR into no-op outputs and says so', () => {
  const step = runJobScopeStep({ changedFiles: ['README.md', 'scripts/ci/pr-triage-labels.mts'], affectedPackages: [] })
  assert.equal(step.status, 0, step.stderr)
  assert.equal(step.values.run_core_timezone, 'false')
  assert.equal(step.values.run_documents_multi_instance, 'false')
  assert.match(step.values.core_timezone_reason, /^out of scope · /)
  assert.ok(step.calls.includes('turbo ls --filter=[HEAD^1]... --output=json'), step.calls.join('\n'))
  assert.ok(!step.calls.some((call) => call.startsWith('yarn')), step.calls.join('\n'))
  assert.match(step.summary, /Package-scoped job core-timezone: no-op · out of scope/)
})

test('the job-scope step runs both jobs when turbo reports @open-mercato/core', () => {
  const step = runJobScopeStep({ changedFiles: ['packages/core/src/modules/sales/a.ts'], affectedPackages: ['@open-mercato/core', '@open-mercato/app'] })
  assert.equal(step.status, 0, step.stderr)
  assert.equal(step.values.run_core_timezone, 'true')
  assert.equal(step.values.run_documents_multi_instance, 'true')
})

test('the job-scope step tolerates noise around turbo JSON', () => {
  const step = runJobScopeStep({ turboOutput: `turbo 2.10.12\n${turboLsOutput(['@open-mercato/documents'])}\n` })
  assert.equal(step.status, 0, step.stderr)
  assert.equal(step.values.run_core_timezone, 'false')
  assert.equal(step.values.run_documents_multi_instance, 'true')
})

for (const [name, options] of [
  ['turbo fails', { turboFails: true }],
  ['turbo prints no JSON', { turboOutput: 'not json' }],
  ['turbo prints JSON without packages.items', { turboOutput: '{"packageManager":"yarn","packages":[]}' }],
  ['turbo prints items without names', { turboOutput: '{"packages":{"count":1,"items":[{"path":"packages/core"}]}}' }],
  ['turbo prints a JSON array', { turboOutput: '[]' }],
  ['HEAD^1 is missing', { baseCommitPresent: false }],
] as const) {
  test(`the job-scope step fails open when ${name}`, () => {
    const step = runJobScopeStep({ changedFiles: ['README.md'], ...options })
    assert.equal(step.status, 0, step.stderr)
    assert.equal(step.values.run_core_timezone, 'true')
    assert.equal(step.values.run_documents_multi_instance, 'true')
  })
}

test('the job-scope step runs both jobs at the full level', () => {
  const step = runJobScopeStep({ level: 'full', changedFiles: ['.github/workflows/ci.yml'], affectedPackages: [] })
  assert.equal(step.status, 0, step.stderr)
  assert.equal(step.values.run_core_timezone, 'true')
  assert.equal(step.values.run_documents_multi_instance, 'true')
})

test('the job-scope step emits nothing on push, so both jobs run in full', () => {
  const step = runJobScopeStep({ eventName: 'push' })
  assert.equal(step.status, 0, step.stderr)
  assert.deepEqual(step.values, {})
  assert.deepEqual(step.calls, [])
  assert.equal(step.summary, 'Package-scoped jobs: all run · push event\n')
})

test('the job-scope step runs every job when the base resolver predates job scoping', () => {
  const step = runJobScopeStep({ resolverSource: 'export function parseCiScopeConfig(raw) { return raw }\n' })
  assert.equal(step.status, 0, step.stderr)
  assert.deepEqual(step.values, {})
  assert.equal(step.summary, 'Package-scoped jobs: all run · the base resolver predates job scoping\n')
})

test('parseCiScopeConfig rejects malformed packageScopedJobs', () => {
  assert.throws(() => parseCiScopeConfig({ ...rawConfig, packageScopedJobs: { 'core-timezone': { packages: [], paths: [] } } }), /packages must not be empty/)
  assert.throws(() => parseCiScopeConfig({ ...rawConfig, packageScopedJobs: { 'core-timezone': { packages: ['@open-mercato/core'], paths: [], extra: 1 } } }), /unknown key "extra"/)
  assert.throws(() => parseCiScopeConfig({ ...rawConfig, packageScopedJobs: { Core_TZ: { packages: ['x'], paths: [] } } }), /kebab-case/)
})

test('the job-scope step trusts nothing after a node_modules cache miss', () => {
  for (const nmCacheHit of ['', 'false']) {
    const step = runJobScopeStep({ changedFiles: ['README.md'], nmCacheHit })
    assert.equal(step.status, 0, step.stderr)
    assert.deepEqual(step.values, {}, 'no outputs: both jobs run in full')
    assert.deepEqual(step.calls, [], 'neither turbo nor the resolver copy may run')
    assert.equal(step.summary, 'Package-scoped jobs: all run · node_modules cache miss (install ran PR code)\n')
  }
})

test('root manifests and jest helpers put both jobs in scope', () => {
  for (const file of ['package.json', 'turbo.json', '.yarnrc.yml', 'yarn.lock', 'scripts/jest-typescript-resolver.cjs', 'scripts/jest-mikroorm-transformer.cjs']) {
    const decisions = jobScope({ changedFiles: [file] })
    for (const jobId of packageScopedJobIds) assert.equal(decisions[jobId].run, true, `${jobId}: ${file}`)
  }
  assert.equal(jobScope({ changedFiles: ['packages/gateway-stripe/package.json'] })['core-timezone'].run, false)
})

for (const [name, input, expectedLevel, expectedRun] of [
  ['a scoped docs-only PR', { changedFiles: ['README.md'] }, 'scoped', 'false'],
  ['a ci.yml edit', { changedFiles: ['.github/workflows/ci.yml'] }, 'full', 'true'],
  ['a ci-full label', { changedFiles: ['README.md'], labels: ['ci-full'] }, 'full', 'true'],
  ['a targeted area label', { changedFiles: ['README.md'], labels: ['ci-area:portal'] }, 'targeted', 'true'],
  ['an area label whose modules no job covers', { changedFiles: ['README.md'], labels: ['ci-area:ai'] }, 'targeted', 'false'],
] as const) {
  test(`integration-scope hands its level and area modules to job-scope: ${name}`, () => {
    const scope = runCiScopeStep({ changedFiles: [...input.changedFiles], labels: [...(('labels' in input) ? input.labels : [])] })
    assert.equal(scope.status, 0, scope.stderr)
    assert.equal(scope.values.level, expectedLevel)
    const step = runJobScopeStep({
      level: scope.values.level,
      areaModules: (scope.values.area_modules ?? '').split(',').filter(Boolean),
      changedFiles: [...input.changedFiles],
      affectedPackages: [],
      workspacePackages: { 'packages/core': '@open-mercato/core', 'packages/enterprise': '@open-mercato/enterprise' },
      workspaceModules: { 'packages/core': ['customer_accounts', 'portal', 'sales'], 'packages/enterprise': ['agent_orchestrator'] },
    })
    assert.equal(step.status, 0, step.stderr)
    assert.equal(step.values.run_core_timezone, expectedRun)
    assert.equal(step.values.run_documents_multi_instance, expectedRun)
  })
}

const STEP_FLAG_OUTPUTS = [
  'run_full_unit_tests',
  'run_typecheck',
  'run_redis_tests',
  'run_markitdown',
  'run_packed_kernel',
  'run_ds_scaffold',
  'run_create_app_parity',
  'run_documents_bundles',
  'run_docker_build',
  'run_auth_rate_limit',
  'run_configs_omitted',
  'run_gateway_autopay',
] as const

test('integration-scope reports level=full and all run_* flags true on push', () => {
  const step = runCiScopeStep({ eventName: 'push' })
  assert.equal(step.values.level, 'full')
  assert.equal(step.values.area_modules, '')
  assert.equal(step.values.specs, '')
  for (const key of STEP_FLAG_OUTPUTS) {
    assert.equal(step.values[key], 'true', key)
  }
})

test('isIntegrationSpecPath matches integration paths under packages/ and apps/ and excludes create-app template', () => {
  for (const file of [
    'packages/core/src/modules/configs/__integration__/TC-CONF-011.spec.ts',
    'packages/core/src/modules/configs/__integration__/TC-CONF-011.meta.ts',
    'packages/core/src/modules/configs/__integration__/meta.ts',
    'packages/core/src/modules/configs/__integration__/helpers/auth.ts',
    'packages/core/__integration__/smoke.spec.ts',
    'apps/mercato/src/modules/example/__integration__/TC-EX-001.spec.ts',
  ]) {
    assert.equal(isIntegrationSpecPath(file), true, file)
  }
  for (const file of [
    'packages/create-app/template/src/modules/example/__integration__/TC-EX-001.spec.ts',
    'packages/core/src/modules/configs/index.ts',
    'packages/core/src/modules/configs/__integration__/',
    '.ai/qa/tests/__integration__/smoke.spec.ts',
    'scripts/__integration__/foo.spec.ts',
  ]) {
    assert.equal(isIntegrationSpecPath(file), false, file)
  }
})

test('resolveCiScope returns sorted unique integrationSpecs and areaModules without specOnly', () => {
  const single = resolve({ changedFiles: ['packages/core/src/modules/configs/__integration__/TC-CONF-011.spec.ts'] })
  assert.equal(single.level, 'scoped')
  assert.equal('specOnly' in single, false)
  assert.deepEqual(single.areaModules, [])
  assert.deepEqual(single.integrationSpecs, ['packages/core/src/modules/configs/__integration__/TC-CONF-011.spec.ts'])
  assert.deepEqual(single.modules, ['configs'])
  assert.equal(single.skipIntegration, false)
  assert.match(single.summary, /^scoped · 1 spec \(packages\/core\/src\/modules\/configs\/__integration__\/TC-CONF-011\.spec\.ts\)$/)

  const withMeta = resolve({
    changedFiles: [
      'packages/core/src/modules/sales/__integration__/TC-SALES-002.spec.ts',
      'packages/core/src/modules/configs/__integration__/TC-CONF-011.meta.ts',
      'packages/core/src/modules/configs/__integration__/TC-CONF-011.spec.ts',
    ],
  })
  assert.deepEqual(withMeta.integrationSpecs, [
    'packages/core/src/modules/configs/__integration__/TC-CONF-011.spec.ts',
    'packages/core/src/modules/sales/__integration__/TC-SALES-002.spec.ts',
  ])
  assert.equal(withMeta.skipIntegration, false)

  const withArea = resolve({
    changedFiles: ['packages/core/src/modules/sales/a.ts'],
    labels: ['ci-area:portal'],
  })
  assert.deepEqual(withArea.areaModules, ['customer_accounts', 'portal'])
  assert.deepEqual(withArea.integrationSpecs, [])
})

test('resolveCiScope keeps skipIntegration=false for integration specs outside src/modules/', () => {
  const result = resolve({ changedFiles: ['packages/core/__integration__/smoke.spec.ts'] })
  assert.deepEqual(result.modules, [])
  assert.deepEqual(result.integrationSpecs, ['packages/core/__integration__/smoke.spec.ts'])
  assert.equal(result.skipIntegration, false)
})

test('resolveCiScope falls back to module scope when helpers, directory meta.ts, or unsafe filenames change', () => {
  for (const files of [
    ['packages/core/src/modules/configs/__integration__/helpers/setup.ts'],
    ['packages/core/src/modules/configs/__integration__/meta.ts'],
    ['packages/core/src/modules/configs/__integration__/TC-CONF-011.spec.ts', 'packages/core/src/modules/configs/__integration__/fixtures/data.json'],
    ['packages/core/src/modules/configs/__integration__/bad,name.spec.ts'],
  ]) {
    const result = resolve({ changedFiles: files })
    assert.deepEqual(result.integrationSpecs, [], files.join(', '))
    assert.deepEqual(result.modules, ['configs'])
    assert.equal(result.skipIntegration, false)
    assert.match(result.summary, /^scoped · configs \(changed\)$/)
  }
})

test('resolveCiScope leaves integrationSpecs empty for non-scoped levels, labels, shared paths, mixed changes, or template paths', () => {
  const spec = 'packages/core/src/modules/configs/__integration__/TC-CONF-011.spec.ts'
  for (const [name, overrides] of [
    ['push event', { event: 'push' as const, changedFiles: [spec] }],
    ['stabilize branch', { changedFiles: [spec], headRef: 'stabilize/qa-2026-12-01' }],
    ['ci-full label', { changedFiles: [spec], labels: ['ci-full'] }],
    ['ci-targeted label', { changedFiles: [spec], labels: ['ci-targeted'] }],
    ['ci-area label', { changedFiles: [spec], labels: ['ci-area:platform'] }],
    ['risk-high label', { changedFiles: [spec], labels: ['risk-high'] }],
    ['security label', { changedFiles: [spec], labels: ['security'] }],
    ['backport label', { changedFiles: [spec], labels: ['backport release/v0.10.x'] }],
    ['fullSuitePatterns path', { changedFiles: ['packages/shared/src/__integration__/TC-SH-001.spec.ts'] }],
    ['scope-control edit', { changedFiles: [spec, '.github/ci-scope.json'] }],
    ['mixed with production code', { changedFiles: [spec, 'packages/core/src/modules/configs/index.ts'] }],
    ['create-app template', { changedFiles: ['packages/create-app/template/src/modules/example/__integration__/TC-EX-001.spec.ts'] }],
  ]) {
    const result = resolve(overrides)
    assert.deepEqual(result.integrationSpecs, [], name)
  }
})

test('resolveJobScope skips packageScopedJobs when only integration specs changed without areaModules, while keeping full and null-affected fail-open', () => {
  const spec = 'packages/core/src/modules/configs/__integration__/TC-CONF-011.spec.ts'
  const skipped = jobScope({
    changedFiles: [spec],
    affectedPackages: ['@open-mercato/core', '@open-mercato/documents'],
  })
  for (const jobId of packageScopedJobIds) {
    assert.deepEqual(skipped[jobId], { run: false, reason: 'out of scope · no runtime or unit-test package files changed' }, jobId)
  }

  const withAreas = jobScope({
    changedFiles: [spec],
    areaModules: ['configs'],
    affectedPackages: ['@open-mercato/core'],
  })
  assert.equal(withAreas['core-timezone'].run, true)

  const unknownAffected = jobScope({
    changedFiles: [spec],
    affectedPackages: null,
  })
  for (const jobId of packageScopedJobIds) {
    assert.equal(unknownAffected[jobId].run, true, jobId)
  }

  const full = jobScope({ level: 'full', changedFiles: [spec], affectedPackages: [] })
  for (const jobId of packageScopedJobIds) {
    assert.deepEqual(full[jobId], { run: true, reason: 'full suite' }, jobId)
  }
})

test('resolveStepScope disables heavy gates for integration-spec-only and docs-only PRs and enables only closest gates', () => {
  const spec = 'packages/core/src/modules/configs/__integration__/TC-CONF-011.spec.ts'
  const specOnly = resolveStepScope(
    { level: 'scoped', changedFiles: [spec], changedModules: ['configs'], areaModules: [], integrationSpecs: [spec] },
    config,
  )
  assert.deepEqual(specOnly, {
    runFullUnitTests: false,
    runTypecheck: true,
    runRedisTests: false,
    runMarkitdown: false,
    runPackedKernel: false,
    runDsScaffold: false,
    runCreateAppParity: false,
    runDocumentsBundles: false,
    runDockerBuild: false,
    runAuthRateLimit: false,
    runConfigsOmitted: false,
    runGatewayAutopay: false,
  })

  const docsOnly = resolveStepScope(
    { level: 'scoped', changedFiles: ['README.md', 'apps/docs/docs/intro.mdx', '.ai/specs/2026-11-25-example.md'], changedModules: [], areaModules: [], integrationSpecs: [] },
    config,
  )
  assert.equal(docsOnly.runFullUnitTests, false)
  assert.equal(docsOnly.runTypecheck, false)
  assert.equal(docsOnly.runDockerBuild, true, 'apps/docs changes rebuild the docs image')

  const salesCode = resolveStepScope(
    { level: 'scoped', changedFiles: ['packages/core/src/modules/sales/api/orders.ts'], changedModules: ['sales'], areaModules: [], integrationSpecs: [] },
    config,
  )
  assert.equal(salesCode.runFullUnitTests, false)
  assert.equal(salesCode.runTypecheck, true)
  assert.equal(salesCode.runDockerBuild, false, 'app code alone does not rebuild the images on PRs')
  assert.equal(salesCode.runRedisTests, false)
  assert.equal(salesCode.runMarkitdown, false)
  assert.equal(salesCode.runPackedKernel, false)
  assert.equal(salesCode.runDsScaffold, false)
  assert.equal(salesCode.runCreateAppParity, false)
  assert.equal(salesCode.runDocumentsBundles, false)
  assert.equal(salesCode.runAuthRateLimit, false)
  assert.equal(salesCode.runConfigsOmitted, false)

  const salesUnitTestOnly = resolveStepScope(
    { level: 'scoped', changedFiles: ['packages/core/src/modules/sales/__tests__/orders.test.ts'], changedModules: ['sales'], areaModules: [], integrationSpecs: [] },
    config,
  )
  assert.equal(salesUnitTestOnly.runTypecheck, true)
  assert.equal(salesUnitTestOnly.runDockerBuild, false)
})

test('isTypecheckRelevantPath covers code, i18n json, css, sql, and integration specs while excluding docs', () => {
  for (const file of [
    'packages/core/src/modules/sales/api/orders.ts',
    'packages/ui/src/button.tsx',
    'scripts/ci/resolve-ci-scope.mts',
    'scripts/helper.cts',
    'scripts/helper.js',
    'packages/ui/src/legacy.jsx',
    'scripts/helper.mjs',
    'scripts/helper.cjs',
    'packages/core/src/types.d.ts',
    'packages/core/src/modules/sales/i18n/en.json',
    'apps/mercato/src/app/globals.css',
    'packages/core/src/modules/sales/migrations/001.sql',
    'packages/core/src/modules/configs/__integration__/TC-CONF-011.spec.ts',
  ]) {
    assert.equal(isTypecheckRelevantPath(file), true, file)
    const result = resolveStepScope(
      { level: 'scoped', changedFiles: [file], changedModules: [], areaModules: [], integrationSpecs: [] },
      config,
    )
    assert.equal(result.runTypecheck, true, `resolveStepScope.runTypecheck for ${file}`)
  }

  for (const file of [
    'README.md',
    'apps/docs/docs/intro.mdx',
    'apps/docs/docusaurus.config.ts',
    '.ai/specs/2026-11-25-example.md',
  ]) {
    assert.equal(isTypecheckRelevantPath(file), false, file)
    const result = resolveStepScope(
      { level: 'scoped', changedFiles: [file], changedModules: [], areaModules: [], integrationSpecs: [] },
      config,
    )
    assert.equal(result.runTypecheck, false, `resolveStepScope.runTypecheck for ${file}`)
  }
})

test('resolveStepScope forces full unit tests when root test infrastructure changes', () => {
  assert.ok(ROOT_UNIT_TEST_INFRA_PATHS.length >= 10)
  for (const file of [
    'package.json',
    'yarn.lock',
    '.yarnrc.yml',
    'turbo.json',
    'jest.config.base.cjs',
    'jest.setup.ts',
    'jest.dom.setup.ts',
    'scripts/jest-mikroorm-transformer.cjs',
    'scripts/jest-typescript-resolver.cjs',
    '.github/workflows/ci.yml',
    'scripts/ci/run-related-unit-tests.mts',
    'tsconfig.json',
    'tsconfig.base.json',
  ]) {
    const result = resolveStepScope(
      { level: 'scoped', changedFiles: [file], changedModules: [], areaModules: [], integrationSpecs: [] },
      config,
    )
    assert.equal(result.runFullUnitTests, true, file)
  }
  assert.equal(
    resolveStepScope(
      { level: 'scoped', changedFiles: ['packages/core/tsconfig.json'], changedModules: [], areaModules: [], integrationSpecs: [] },
      config,
    ).runFullUnitTests,
    false,
  )
})

test('resolveStepScope triggers each specialized gate on its matching paths, modules, areas, or full level', () => {
  const check = (overrides: Partial<Parameters<typeof resolveStepScope>[0]>) =>
    resolveStepScope(
      { level: 'scoped', changedFiles: ['README.md'], changedModules: [], areaModules: [], integrationSpecs: [], ...overrides },
      config,
    )

  assert.equal(check({ level: 'full' }).runFullUnitTests, true)
  assert.equal(check({ level: 'targeted', areaModules: [] }).runFullUnitTests, true)
  assert.equal(check({ level: 'targeted', areaModules: ['sales'] }).runFullUnitTests, true)
  assert.equal(check({ level: 'targeted', areaModules: ['sales'], reasons: ['label ci-area:commerce'] }).runFullUnitTests, false)
  assert.equal(check({ level: 'targeted', areaModules: ['sales'], reasons: ['label ci-area:commerce'] }).runTypecheck, true)
  for (const reason of ['label risk-high implies ci-targeted', 'label security implies ci-targeted', 'label backport release/v1 implies ci-targeted', 'label ci-targeted']) {
    assert.equal(
      check({ level: 'targeted', areaModules: ['sales'], reasons: [reason, 'label ci-area:commerce'] }).runFullUnitTests,
      false,
      `${reason} widens integration, not unit tests`,
    )
  }
  for (const reason of [
    'shared code changed (1 file, e.g. packages/shared/src/lib/a.ts)',
    'CI scope files changed (.github/ci-scope.json)',
    'targeted requested but no module changed and no ci-area label',
  ]) {
    assert.equal(check({ level: 'full', reasons: [reason] }).runFullUnitTests, false, reason)
  }
  for (const reason of ['label ci-full', 'stabilization branch stabilize/qa-2026-12-10', 'push event']) {
    assert.equal(check({ level: 'full', reasons: [reason] }).runFullUnitTests, true, reason)
  }
  assert.equal(check({ changedFiles: [] }).runFullUnitTests, true)

  assert.equal(check({ changedFiles: ['packages/cache/src/index.ts'] }).runRedisTests, true)
  assert.equal(check({ changedFiles: ['packages/queue/src/worker.ts'] }).runRedisTests, true)
  assert.equal(check({ changedFiles: ['packages/shared/src/lib/crud/factory.ts'] }).runRedisTests, true)
  assert.equal(check({ changedFiles: ['jest.config.base.cjs'] }).runRedisTests, true)
  assert.equal(
    check({ changedFiles: ['packages/core/src/modules/customer_accounts/lib/authLinkQueue.ts'] }).runRedisTests,
    true,
    'customer_accounts owns a real-BullMQ suite',
  )
  assert.equal(
    check({ level: 'targeted', areaModules: ['customer_accounts'], reasons: ['label ci-area:customers'] }).runRedisTests,
    true,
    'an area label that expands customer_accounts runs its real-BullMQ suite',
  )
  assert.equal(
    check({ changedFiles: ['packages/core/src/modules/customer_accounts/__integration__/TC-CRM-001.spec.ts'] }).runRedisTests,
    false,
    'integration specs never select the unit suites',
  )
  assert.equal(
    check({ changedFiles: ['packages/core/package.json', 'packages/core/src/modules/currencies/lib/rates.ts'] }).runRedisTests,
    false,
    'a whole-core unit run without a Redis-owning path provisions no Redis, so the opt-in URL must be empty too',
  )

  assert.equal(check({ changedFiles: ['packages/core/src/modules/attachments/lib/parse.ts'] }).runMarkitdown, true)
  assert.equal(check({ changedFiles: ['packages/documents/src/index.ts'] }).runMarkitdown, true)
  assert.equal(check({ changedFiles: ['packages/ai-assistant/src/index.ts'] }).runMarkitdown, true)

  assert.equal(check({ changedFiles: ['packages/create-app/src/index.ts'] }).runPackedKernel, true)
  assert.equal(check({ changedFiles: ['packages/cli/src/index.ts'] }).runPackedKernel, true)
  assert.equal(check({ changedFiles: ['apps/mercato/src/app/layout.tsx'] }).runPackedKernel, true)
  assert.equal(check({ changedFiles: ['config/verdaccio/config.yaml'] }).runPackedKernel, true)
  assert.equal(check({ changedFiles: ['docker-compose.yml'] }).runPackedKernel, true)
  assert.equal(check({ changedFiles: ['tsconfig.base.json'] }).runPackedKernel, true)

  assert.equal(check({ changedFiles: ['packages/cli/src/scaffold.ts'] }).runDsScaffold, true)
  assert.equal(check({ changedFiles: ['packages/eslint-plugin-ds/index.js'] }).runDsScaffold, true)
  assert.equal(check({ changedFiles: ['eslint.ds.config.mjs'] }).runDsScaffold, true)
  assert.equal(check({ changedFiles: ['packages/ui/src/button.tsx'] }).runDsScaffold, true)

  assert.equal(check({ changedFiles: ['apps/mercato/src/modules/example/index.ts'] }).runCreateAppParity, true)
  assert.equal(check({ changedFiles: ['packages/create-app/template/package.json'] }).runCreateAppParity, true)

  assert.equal(check({ changedFiles: ['packages/documents/src/index.ts'] }).runDocumentsBundles, true)
  assert.equal(check({ changedFiles: ['apps/mercato/next.config.ts'] }).runDocumentsBundles, true)

  assert.equal(check({ changedFiles: ['Dockerfile'] }).runDockerBuild, true)
  assert.equal(check({ changedFiles: ['docker/opencode/Dockerfile'] }).runDockerBuild, true)
  assert.equal(check({ changedFiles: ['apps/docs/Dockerfile'] }).runDockerBuild, true)
  assert.equal(check({ changedFiles: ['.dockerignore'] }).runDockerBuild, true)
  assert.equal(check({ changedFiles: ['turbo.json'] }).runDockerBuild, true)
  assert.equal(check({ changedFiles: ['tsconfig.json'] }).runDockerBuild, true)
  assert.equal(check({ changedFiles: ['tsconfig.base.json'] }).runDockerBuild, true)
  assert.equal(check({ changedFiles: ['package.json'] }).runDockerBuild, true)
  assert.equal(check({ changedFiles: ['yarn.lock'] }).runDockerBuild, true)
  assert.equal(check({ changedFiles: ['packages/core/src/modules/sales/api/orders.ts'] }).runDockerBuild, false)
  assert.equal(check({ changedFiles: ['README.md'] }).runDockerBuild, false)

  assert.equal(check({ changedModules: ['auth'] }).runAuthRateLimit, true)
  assert.equal(
    check({ level: 'full', changedFiles: ['packages/shared/src/lib/ratelimit/limiter.ts'], reasons: ['shared code changed (1 file, e.g. packages/shared/src/lib/ratelimit/limiter.ts)'] }).runAuthRateLimit,
    true,
    'a full integration level keeps the auth rate-limit gate even when unit tests stay related-only',
  )
  assert.equal(
    check({ level: 'full', changedFiles: ['scripts/ci/test-configs-omitted.sh'], reasons: ['shared code changed (1 file, e.g. scripts/ci/test-configs-omitted.sh)'] }).runConfigsOmitted,
    true,
    'a full integration level keeps the configs-omitted gate even when unit tests stay related-only',
  )
  assert.equal(check({ areaModules: ['customer_accounts'] }).runAuthRateLimit, true)
  assert.equal(check({ changedModules: ['ratelimit_probe'] }).runAuthRateLimit, true)
  assert.equal(
    check({ integrationSpecs: ['packages/core/src/modules/auth/__integration__/TC-AUTH-016.spec.ts'] }).runAuthRateLimit,
    true,
  )

  assert.equal(check({ areaModules: ['configs'] }).runConfigsOmitted, true)
  assert.equal(check({ changedFiles: ['packages/core/src/modules/entities/index.ts'], changedModules: ['entities'] }).runConfigsOmitted, true)
  assert.equal(
    check({ changedFiles: ['packages/core/src/modules/configs/__integration__/TC-CONF-011.spec.ts'], changedModules: ['configs'] }).runConfigsOmitted,
    false,
  )
})

test('integration-scope emits area_modules, existing specs, and run_* flags, and skips when all changed specs were deleted', () => {
  const spec = 'packages/core/src/modules/configs/__integration__/TC-CONF-011.spec.ts'
  const existing = runCiScopeStep({ changedFiles: [spec], existingFiles: [spec] })
  assert.equal(existing.status, 0, existing.stderr)
  assert.equal(existing.values.area_modules, '')
  assert.equal(existing.values.specs, spec)
  assert.equal(existing.values.skip, 'false')
  assert.equal(existing.full, false)
  for (const key of STEP_FLAG_OUTPUTS) {
    assert.equal(existing.values[key], key === 'run_typecheck' ? 'true' : 'false', key)
  }

  const withArea = runCiScopeStep({
    changedFiles: ['packages/core/src/modules/sales/a.ts'],
    labels: ['ci-area:portal'],
  })
  assert.equal(withArea.status, 0, withArea.stderr)
  assert.equal(withArea.values.area_modules, 'customer_accounts,portal')
  assert.equal(withArea.values.run_full_unit_tests, 'false')
  assert.equal(withArea.values.run_typecheck, 'true')
  assert.equal(withArea.values.run_auth_rate_limit, 'true')

  for (const label of ['risk-high', 'security', 'backport release/v1']) {
    const elevatedWithArea = runCiScopeStep({
      changedFiles: ['packages/core/src/modules/sales/a.ts'],
      labels: [label, 'ci-area:commerce'],
    })
    assert.equal(elevatedWithArea.status, 0, elevatedWithArea.stderr)
    assert.equal(elevatedWithArea.values.level, 'targeted', label)
    assert.equal(elevatedWithArea.values.run_full_unit_tests, 'false', `${label} + ci-area:commerce`)
  }

  const areaAlone = runCiScopeStep({
    changedFiles: ['packages/core/src/modules/sales/a.ts'],
    labels: ['ci-area:commerce'],
  })
  assert.equal(areaAlone.status, 0, areaAlone.stderr)
  assert.equal(areaAlone.values.level, 'targeted')
  assert.equal(areaAlone.values.run_full_unit_tests, 'false')

  const explicitFull = runCiScopeStep({ changedFiles: ['packages/core/src/modules/sales/a.ts'], labels: ['ci-full'] })
  assert.equal(explicitFull.status, 0, explicitFull.stderr)
  assert.equal(explicitFull.values.level, 'full')
  assert.equal(explicitFull.values.run_full_unit_tests, 'true', 'label ci-full')

  const stabilization = runCiScopeStep({
    changedFiles: ['packages/core/src/modules/sales/a.ts'],
    headRef: 'stabilize/qa-2026-12-10',
  })
  assert.equal(stabilization.status, 0, stabilization.stderr)
  assert.equal(stabilization.values.level, 'full')
  assert.equal(stabilization.values.run_full_unit_tests, 'true', 'stabilization branch')

  const sharedPath = runCiScopeStep({ changedFiles: ['packages/shared/src/lib/a.ts'] })
  assert.equal(sharedPath.status, 0, sharedPath.stderr)
  assert.equal(sharedPath.values.level, 'full')
  assert.equal(sharedPath.values.run_full_unit_tests, 'false', 'a fullSuitePatterns path widens integration, not unit tests')
  assert.equal(sharedPath.values.run_typecheck, 'true')
  assert.equal(sharedPath.values.run_auth_rate_limit, 'true')
  assert.equal(sharedPath.values.run_configs_omitted, 'true')

  for (const file of ['.github/workflows/ci.yml', 'scripts/ci/run-related-unit-tests.mts']) {
    const infra = runCiScopeStep({ changedFiles: [file] })
    assert.equal(infra.status, 0, infra.stderr)
    assert.equal(infra.values.run_full_unit_tests, 'true', file)
    assert.equal(infra.values.run_typecheck, 'true', file)
    assert.equal(infra.values.run_redis_tests, 'true', file)
    assert.equal(infra.values.run_markitdown, 'true', file)
  }

  const outsideModules = runCiScopeStep({
    changedFiles: ['packages/core/__integration__/smoke.spec.ts'],
    existingFiles: ['packages/core/__integration__/smoke.spec.ts'],
  })
  assert.equal(outsideModules.status, 0, outsideModules.stderr)
  assert.equal(outsideModules.values.specs, 'packages/core/__integration__/smoke.spec.ts')
  assert.equal(outsideModules.values.modules, '')
  assert.equal(outsideModules.values.skip, 'false')
  assert.equal(outsideModules.full, false)

  const deleted = runCiScopeStep({ changedFiles: [spec], existingFiles: [] })
  assert.equal(deleted.status, 0, deleted.stderr)
  assert.equal(deleted.values.specs, '')
  assert.equal(deleted.values.skip, 'true')
  assert.equal(deleted.full, false)
  assert.match(deleted.summary, /deleted/)
})

test('integration-scope fails open with all run_* flags true when base resolver predates resolveStepScope', () => {
  const legacyResolver = `
export class CiScopeError extends Error {}
export function parseCiScopeConfig(raw) { return raw }
export function resolveCiScope() {
  return { level: 'scoped', lane: 'code', modules: ['configs'], changedModules: ['configs'], areas: [], skipIntegration: false, reasons: [], summary: 'scoped · configs (changed)' }
}
`
  const step = runCiScopeStep({
    changedFiles: ['packages/core/src/modules/configs/__integration__/TC-CONF-011.spec.ts'],
    resolverSource: legacyResolver,
  })
  assert.equal(step.status, 0, step.stderr)
  assert.equal(step.values.area_modules, '')
  assert.equal(step.values.specs, '')
  assert.equal(step.values.skip, 'false')
  assert.equal(step.values.modules, 'configs')
  for (const key of STEP_FLAG_OUTPUTS) {
    assert.equal(step.values[key], 'true', key)
  }
})

test('shard-plan emits a single shard ["1/1"] when SCOPE_SPECS is non-empty', () => {
  assert.equal(shardPlanStep.env.SCOPE_SPECS, '${{ steps.integration-scope.outputs.specs }}')
  const spec = 'packages/core/src/modules/configs/__integration__/TC-CONF-011.spec.ts'
  const step = runShardPlanStep({ modules: 'configs', specs: spec })
  assert.equal(step.status, 0, step.stderr)
  assert.deepEqual(JSON.parse(step.values.shard_matrix), ['1/1'])
  assert.match(step.summary, /scoped specs/)
  assert.match(step.summary, /TC-CONF-011\.spec\.ts/)
})

test('job-scope marks package-scoped jobs as no-ops when only integration specs changed without area modules', () => {
  const step = runJobScopeStep({
    changedFiles: ['packages/core/src/modules/configs/__integration__/TC-CONF-011.spec.ts'],
    affectedPackages: ['@open-mercato/core', '@open-mercato/documents'],
  })
  assert.equal(step.status, 0, step.stderr)
  assert.equal(step.values.run_core_timezone, 'false')
  assert.equal(step.values.run_documents_multi_instance, 'false')
  assert.equal(step.values.core_timezone_reason, 'out of scope · no runtime or unit-test package files changed')
})

test('ci.yml removes spec_only/SPEC_ONLY and wires area_modules, integration_specs, and run_* flags across jobs', () => {
  const rawWorkflow = fs.readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8')
  assert.doesNotMatch(rawWorkflow, /\bspec_only\b|\bSPEC_ONLY\b/)

  assert.equal(workflow.jobs.prepare.outputs.area_modules, '${{ steps.integration-scope.outputs.area_modules }}')
  assert.equal(workflow.jobs.prepare.outputs.integration_specs, '${{ steps.integration-scope.outputs.specs }}')
  for (const key of STEP_FLAG_OUTPUTS) {
    assert.equal(workflow.jobs.prepare.outputs[key], `\${{ steps.integration-scope.outputs.${key} }}`, key)
  }

  const bundleStep = workflow.jobs['build-app'].steps.find((step) => step.name === 'Check Documents bundle budgets')
  assert.equal(bundleStep?.if, "needs.prepare.outputs.run_documents_bundles != 'false'")
  for (const step of workflow.jobs.prepare.steps) assert.notEqual(step.name, 'Build app', 'the app build left the required prepare job')

  const testJob = workflow.jobs['unit-tests']
  assert.equal(testJob.services?.redis?.image, "${{ needs.prepare.outputs.run_redis_tests != 'false' && 'redis:7-alpine' || '' }}")
  assert.equal(
    testJob.env?.QUEUE_TEST_REDIS_URL,
    "${{ needs.prepare.outputs.run_redis_tests != 'false' && 'redis://127.0.0.1:6379/0' || '' }}",
    'the real-BullMQ opt-in must share the redis service condition, or scoped runs hit ECONNREFUSED (#11572)',
  )

  const unconditionalTestSteps = [
    'Check module coupling against the baseline',
    'Check for time-bomb test literals',
    'Run repo-wide audit guards (always, unfiltered)',
    'Test',
    'Test scripts',
  ]
  for (const name of unconditionalTestSteps) {
    const step = testJob.steps.find((candidate) => candidate.name === name)
    assert.ok(step, `missing test step ${name}`)
    assert.equal(step.if, undefined, `${name} must not have an if: guard`)
  }

  const testStep = testJob.steps.find((candidate) => candidate.name === 'Test')!
  assert.equal(testStep.env?.RUN_FULL_UNIT_TESTS, '${{ needs.prepare.outputs.run_full_unit_tests }}')
  assert.equal(testStep.env?.AREA_MODULES, '${{ needs.prepare.outputs.area_modules }}')
  assert.match(String(testStep.run), /\[\s*"\$RUN_FULL_UNIT_TESTS"\s*!=\s*"false"\s*\]/)
  assert.match(String(testStep.run), /node scripts\/ci\/run-related-unit-tests\.mts --area-modules "\$AREA_MODULES"/)

  const gatedTestSteps: Array<[string, string]> = [
    ['Cache pip packages', 'run_markitdown'],
    ['Upgrade pip', 'run_markitdown'],
    ['Install markitdown CLI', 'run_markitdown'],
    ['Checking types', 'run_typecheck'],
    ['Test Redis cache against real Redis', 'run_redis_tests'],
  ]
  for (const [name, flag] of gatedTestSteps) {
    const step = testJob.steps.find((candidate) => candidate.name === name)
    assert.ok(step, `missing test step ${name}`)
    assert.equal(step.if, `needs.prepare.outputs.${flag} != 'false'`, `${name} should gate on ${flag}`)
  }

  const integrationRunStep = workflow.jobs['ephemeral-integration'].steps.find((step) => step.name === 'Run ephemeral integration tests with code coverage')
  assert.equal(integrationRunStep?.env?.OM_INTEGRATION_SPECS, '${{ needs.prepare.outputs.integration_specs }}')

  const scopedJobs: Array<[string, string, string]> = [
    ['test-create-app-parity', 'run_create_app_parity', 'Check create-app template parity (always, unfiltered)'],
    ['test-packed-kernel', 'run_packed_kernel', 'Boot packed standalone kernel'],
    ['test-ds-scaffold', 'run_ds_scaffold', 'Scaffold-and-lint DS module UI (always, unfiltered)'],
    ['integration-auth-rate-limit', 'run_auth_rate_limit', 'Verify staff and portal auth rate limits'],
    ['integration-configs-omitted', 'run_configs_omitted', 'Verify Entities settings with Configs omitted'],
    ['gateway-autopay-poller-integration', 'run_gateway_autopay', 'Run the Autopay reconciliation specs with in-process queue workers'],
  ]
  for (const [jobId, flag, stepName] of scopedJobs) {
    const job = workflow.jobs[jobId]
    assert.ok(job, `missing job ${jobId}`)
    assert.ok(job.if?.includes(`needs.prepare.outputs.${flag} != 'false'`), `${jobId} should gate on ${flag}`)
    assert.ok(job.if?.includes("needs.prepare.result == 'success'"), `${jobId} needs a successful prepare`)
    assert.ok(job.steps.some((step) => step.name === stepName), `${jobId} runs ${stepName}`)
    for (const step of testJob.steps) assert.notEqual(step.name, stepName, `${stepName} moved out of unit-tests`)
  }
  for (const step of workflow.jobs['ephemeral-integration'].steps) {
    assert.doesNotMatch(String(step.if ?? ''), /shard_index == '1'/, `${step.name}: shard 1 no longer runs extra checks`)
  }
  for (const jobId of ['integration-auth-rate-limit', 'integration-configs-omitted']) {
    assert.deepEqual(workflow.jobs[jobId].env, workflow.jobs['ephemeral-integration'].env, `${jobId} shares the shard environment`)
  }

  assert.ok(workflow.jobs['docker-build'].if?.includes("needs.prepare.outputs.run_docker_build != 'false'"))
})

const scopedWorkspaces = [
  { name: '@open-mercato/core', path: 'packages/core' },
  { name: '@open-mercato/cache', path: 'packages/cache' },
  { name: '@open-mercato/documents', path: 'packages/documents' },
  { name: '@open-mercato/checkout', path: 'packages/checkout' },
  { name: '@open-mercato/webhooks', path: 'packages/webhooks' },
  { name: '@open-mercato/app', path: 'apps/mercato' },
]

function directJobScope(overrides: Partial<Parameters<typeof resolveJobScope>[0]>) {
  return resolveJobScope({ level: 'scoped', changedFiles: [], affectedPackages: [], workspaces: scopedWorkspaces, ...overrides }, config)
}

test('resolveJobScope counts only packages changed directly, narrowed to the modules a job suite covers (PR #11511 shape)', () => {
  const pr11511 = directJobScope({
    changedFiles: [
      '.ai/specs/implemented/SPEC-002-2026-01-23-messages-module.md',
      'UPGRADE_NOTES.md',
      'packages/core/src/modules/audit_logs/__integration__/TC-AUD-MESSAGE-VISIBILITY.spec.ts',
      'packages/core/src/modules/audit_logs/lib/actionLogRedaction.ts',
      'packages/core/src/modules/messages/lib/auditRedaction.ts',
      'packages/core/src/modules/sales/api/document-history/route.ts',
    ],
  })
  assert.deepEqual(pr11511['core-timezone'], { run: true, reason: 'changed or ci-area labelled: @open-mercato/core', packages: ['@open-mercato/core'] })
  assert.deepEqual(pr11511['documents-multi-instance'].packages, ['@open-mercato/core'], 'sales has Postgres suites')

  const auditOnly = directJobScope({ changedFiles: ['packages/core/src/modules/audit_logs/lib/actionLogRedaction.ts'] })
  assert.equal(auditOnly['core-timezone'].run, true)
  assert.equal(auditOnly['documents-multi-instance'].run, false, 'audit_logs has no Postgres suite in documents-multi-instance')
  assert.match(auditOnly['documents-multi-instance'].reason, /^out of scope · /)

  const coreOutsideModules = directJobScope({ changedFiles: ['packages/core/src/__tests__/money-numeric-widening-migrations.integration.test.ts'] })
  assert.deepEqual(coreOutsideModules['documents-multi-instance'].packages, ['@open-mercato/core'])

  const dependencyOnly = directJobScope({ changedFiles: ['packages/cache/src/index.ts'] })
  assert.equal(dependencyOnly['core-timezone'].run, false, 'a dependency of core changing does not run the core suite')
  assert.equal(dependencyOnly['documents-multi-instance'].run, false)

  const appOnly = directJobScope({ changedFiles: ['apps/mercato/src/app/page.tsx'] })
  assert.equal(appOnly['core-timezone'].run, false)
  assert.equal(appOnly['documents-multi-instance'].run, false)

  const checkoutAndWebhooks = directJobScope({ changedFiles: ['packages/checkout/src/modules/checkout/api/route.ts', 'packages/webhooks/src/index.ts'] })
  assert.deepEqual(checkoutAndWebhooks['documents-multi-instance'].packages, ['@open-mercato/checkout', '@open-mercato/webhooks'])
  assert.equal(checkoutAndWebhooks['core-timezone'].run, false)

  const specOnly = directJobScope({ changedFiles: ['packages/core/src/modules/sales/__integration__/TC-SALES-001.spec.ts'] })
  assert.equal(specOnly['core-timezone'].run, false)
  assert.equal(specOnly['documents-multi-instance'].run, false)

  const rootInfra = directJobScope({ changedFiles: ['yarn.lock'] })
  assert.deepEqual(rootInfra['core-timezone'], { run: true, reason: 'changed: yarn.lock', packages: null })
  assert.equal(rootInfra['documents-multi-instance'].packages, null)

  const full = directJobScope({ level: 'full', changedFiles: ['README.md'] })
  assert.equal(full['core-timezone'].run, true)
  assert.equal(full['documents-multi-instance'].packages, undefined)
})

test('resolveJobScope widens to the packages and modules of ci-area:* labels', () => {
  const commerce = directJobScope({ changedFiles: ['README.md'], areaModules: ['sales', 'checkout'], areaPackages: ['@open-mercato/core', '@open-mercato/checkout'] })
  assert.deepEqual(commerce['core-timezone'].packages, ['@open-mercato/core'])
  assert.deepEqual(commerce['documents-multi-instance'].packages, ['@open-mercato/core', '@open-mercato/checkout'])

  const crm = directJobScope({ changedFiles: ['README.md'], areaModules: ['messages'], areaPackages: ['@open-mercato/core'] })
  assert.equal(crm['core-timezone'].run, true)
  assert.deepEqual(crm['documents-multi-instance'].packages, ['@open-mercato/core'])
})

test('resolveJobScope falls back to turbo affected packages when workspaces are unknown', () => {
  const legacy = resolveJobScope({ level: 'scoped', changedFiles: ['packages/cache/src/index.ts'], affectedPackages: ['@open-mercato/cache', '@open-mercato/core'], workspaces: null }, config)
  assert.equal(legacy['core-timezone'].run, true)
  const unknown = resolveJobScope({ level: 'scoped', changedFiles: ['README.md'], affectedPackages: null, workspaces: null }, config)
  assert.equal(unknown['documents-multi-instance'].run, true)
  const unknownWithWorkspaces = resolveJobScope({ level: 'scoped', changedFiles: ['README.md'], affectedPackages: null, workspaces: scopedWorkspaces }, config)
  for (const decision of Object.values(unknownWithWorkspaces)) {
    assert.equal(decision.run, true, 'turbo unknown fails open even when workspaces are passed')
    assert.equal(decision.packages, undefined, 'fail-open runs every suite')
  }
})

test('parseCiScopeConfig validates packageScopedJobs modules', () => {
  const job = { packages: ['@open-mercato/core'], paths: [] }
  assert.throws(() => parseCiScopeConfig({ ...rawConfig, packageScopedJobs: { 'core-timezone': { ...job, modules: [] } } }), /modules must be an object/)
  assert.throws(() => parseCiScopeConfig({ ...rawConfig, packageScopedJobs: { 'core-timezone': { ...job, modules: { '@open-mercato/ui': ['x'] } } } }), /is not in its packages/)
  assert.throws(() => parseCiScopeConfig({ ...rawConfig, packageScopedJobs: { 'core-timezone': { ...job, modules: { '@open-mercato/core': [] } } } }), /must not be empty/)
})

test('documents-multi-instance core modules cover every module the core Postgres suite selects or imports', () => {
  const coreScript = JSON.parse(fs.readFileSync(new URL('../../packages/core/package.json', import.meta.url), 'utf8')).scripts['test:pg-integration'] as string
  const patterns = [...coreScript.matchAll(/'([^']+)'/g)].map((match) => new RegExp(match[1]))
  assert.ok(patterns.length > 0)
  const coreSrc = new URL('../../packages/core/src/', import.meta.url)
  const selectedModules = new Set<string>()
  const walk = (dir: string, relative: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue
      const childRelative = `${relative}/${entry.name}`
      if (entry.isDirectory()) walk(path.join(dir, entry.name), childRelative)
      else if (patterns.some((pattern) => pattern.test(childRelative))) {
        const match = /^src\/modules\/([^/]+)\//.exec(childRelative)
        if (match) selectedModules.add(match[1])
        const source = fs.readFileSync(path.join(dir, entry.name), 'utf8')
        for (const specifier of source.matchAll(/(?:from|import|require)\s*\(?\s*['"](\.{1,2}\/[^'"]+)['"]/g)) {
          const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(childRelative), specifier[1]))
          const imported = /^src\/modules\/([^/]+)\//.exec(resolved)
          if (imported) selectedModules.add(imported[1])
        }
      }
    }
  }
  walk(fileURLToPath(coreSrc), 'src')
  assert.ok(selectedModules.size > 0, 'the core Postgres suite selects no files')
  const listed = config.packageScopedJobs['documents-multi-instance'].modules?.['@open-mercato/core'] ?? []
  for (const moduleId of selectedModules) assert.ok(listed.includes(moduleId), `core Postgres suite covers ${moduleId}, missing from ci-scope.json modules`)
})

test('the job-scope step scopes by directly changed workspaces and emits the matched packages', () => {
  const workspacePackages = { 'packages/core': '@open-mercato/core', 'packages/cache': '@open-mercato/cache', 'packages/documents': '@open-mercato/documents' }
  const audit = runJobScopeStep({
    changedFiles: ['packages/core/src/modules/audit_logs/lib/actionLogRedaction.ts'],
    affectedPackages: ['@open-mercato/core', '@open-mercato/documents'],
    workspacePackages,
  })
  assert.equal(audit.status, 0, audit.stderr)
  assert.equal(audit.values.run_core_timezone, 'true')
  assert.equal(audit.values.core_timezone_packages, '@open-mercato/core')
  assert.equal(audit.values.run_documents_multi_instance, 'false')

  const cache = runJobScopeStep({ changedFiles: ['packages/cache/src/index.ts'], affectedPackages: ['@open-mercato/cache', '@open-mercato/core'], workspacePackages })
  assert.equal(cache.values.run_core_timezone, 'false')

  const lockfile = runJobScopeStep({ changedFiles: ['yarn.lock'], affectedPackages: [], workspacePackages })
  assert.equal(lockfile.values.run_documents_multi_instance, 'true')
  assert.equal(lockfile.values.documents_multi_instance_packages, 'all')

  const turboFailed = runJobScopeStep({ changedFiles: ['README.md'], turboFails: true, workspacePackages })
  assert.equal(turboFailed.values.run_core_timezone, 'true', 'fails open when turbo fails')
})

test('the job-scope step reads workspace names from the base commit, not the PR checkout', () => {
  const renamed = { 'packages/core': '@pr/renamed-core', 'packages/documents': '@open-mercato/documents' }
  const step = runJobScopeStep({
    changedFiles: ['packages/core/src/modules/sales/api/orders.ts'],
    affectedPackages: ['@pr/renamed-core'],
    workspacePackages: renamed,
    baseWorkspacePackages: { 'packages/core': '@open-mercato/core', 'packages/documents': '@open-mercato/documents' },
  })
  assert.equal(step.status, 0, step.stderr)
  assert.equal(step.values.run_core_timezone, 'true', 'git show HEAD^1:packages/core/package.json names it @open-mercato/core')
  assert.equal(step.values.documents_multi_instance_packages, '@open-mercato/core')

  const withoutBase = runJobScopeStep({ changedFiles: ['packages/core/src/modules/sales/api/orders.ts'], affectedPackages: ['@pr/renamed-core'], workspacePackages: renamed })
  assert.equal(withoutBase.values.run_core_timezone, 'false', 'without a base commit the checkout manifest is the fallback')
})

test('the job-scope step turns SCOPE_AREA_MODULES into the packages that host those modules', () => {
  const workspacePackages = { 'packages/core': '@open-mercato/core', 'packages/checkout': '@open-mercato/checkout', 'packages/documents': '@open-mercato/documents' }
  const workspaceModules = { 'packages/core': ['sales', 'messages'], 'packages/checkout': ['checkout'] }
  const commerce = runJobScopeStep({ areaModules: ['sales', 'checkout'], changedFiles: ['README.md'], affectedPackages: [], workspacePackages, workspaceModules })
  assert.equal(commerce.status, 0, commerce.stderr)
  assert.equal(commerce.values.core_timezone_packages, '@open-mercato/core')
  assert.equal(commerce.values.documents_multi_instance_packages, '@open-mercato/core,@open-mercato/checkout')

  const crm = runJobScopeStep({ areaModules: ['messages'], changedFiles: ['README.md'], affectedPackages: [], workspacePackages, workspaceModules })
  assert.equal(crm.values.run_core_timezone, 'true')
  assert.equal(crm.values.documents_multi_instance_packages, '@open-mercato/core')

  const unhosted = runJobScopeStep({ areaModules: ['inbox_ops'], changedFiles: ['README.md'], affectedPackages: [], workspacePackages, workspaceModules })
  assert.equal(unhosted.values.run_core_timezone, 'false')
})

test('documents-multi-instance gates each suite on its package and core-timezone runs closest core tests on scoped PRs', () => {
  const dmi = workflow.jobs['documents-multi-instance']
  assert.equal(dmi.env.SCOPE_PACKAGES, ',${{ needs.prepare.outputs.documents_multi_instance_packages }},')
  const expected: Record<string, string[]> = {
    'Run real two-sidecar durability regression': ['documents'],
    'Run advisory lock suite against real Postgres': ['shared'],
    'Run integrations module suites against real Postgres': ['core'],
    'Run Discord auto-reply repeat-delivery suite against real Postgres': ['channel-discord'],
    'Run checkout migration suite against real Postgres': ['checkout'],
    'Run webhook delivery claim suite against real Postgres': ['webhooks'],
    'Install Redis durability test client': ['webhooks', 'queue'],
    'Run webhook receipt and queue durability against real services': ['webhooks', 'queue'],
    'Upload webhook durability results': ['webhooks', 'queue'],
    'Check OAuth grant import paths resolve against the built dist': ['core', 'shared'],
  }
  for (const [name, packages] of Object.entries(expected)) {
    const step = dmi.steps.find((candidate: { name?: string }) => candidate.name === name)
    assert.ok(step, name)
    assert.match(String(step.if), /env\.SCOPE_PACKAGES == ',,'/, `${name} fails open`)
    assert.match(String(step.if), /contains\(env\.SCOPE_PACKAGES, ',all,'\)/, `${name} runs on all`)
    for (const pkg of packages) assert.ok(String(step.if).includes(`',@open-mercato/${pkg},'`), `${name} runs for ${pkg}`)
  }
  const durability = dmi.steps.find((step: { name?: string }) => step.name === 'Run webhook receipt and queue durability against real services')
  const upload = dmi.steps.find((step: { name?: string }) => step.name === 'Upload webhook durability results')
  assert.equal(durability.id, 'webhook-durability')
  assert.equal(upload.with?.['if-no-files-found'], 'error')
  assert.match(String(upload.if), /env\.IN_SCOPE == 'true'/, 'out of scope the upload is skipped, so a missing results dir cannot fail it')
  assert.match(String(upload.if), /steps\.webhook-durability\.outcome != 'skipped'/, 'the upload only runs after the durability suite ran')
  assert.equal(
    String(upload.if).replace(" && steps.webhook-durability.outcome != 'skipped'", ''),
    String(durability.if),
    'the upload is gated exactly like the suite that writes its files',
  )
    assert.equal(workflow.jobs.prepare.outputs.documents_multi_instance_packages, '${{ steps.job-scope.outputs.documents_multi_instance_packages }}')
  assert.equal(workflow.jobs.prepare.outputs.core_timezone_packages, '${{ steps.job-scope.outputs.core_timezone_packages }}')

  const tz = workflow.jobs['core-timezone']
  assert.equal(tz.steps.find((step: { name?: string }) => step.name === 'Checkout repository')?.with?.['fetch-depth'], 2)
  const run = tz.steps.find((step: { name?: string }) => step.name === 'Run core suite at TZ=Pacific/Auckland')
  assert.match(String(run.run), /yarn workspace @open-mercato\/core test:tz/)
  assert.match(String(run.run), /TZ=Pacific\/Auckland node scripts\/ci\/run-related-unit-tests\.mts --workspace packages\/core --area-modules "\$AREA_MODULES"/)
  assert.match(String(run.run), /\[ -z "\$SCOPE_PACKAGES" \] \|\| \[ "\$SCOPE_PACKAGES" = "all" \]/)
})

test('resolveCiScope reports the closest integration selection: changed code modules and changed spec files', () => {
  const spec = 'packages/core/src/modules/sales/__integration__/TC-SALES-001.spec.ts'
  const result = resolve({
    changedFiles: [
      'packages/core/src/modules/catalog/api/products.ts',
      spec,
      'packages/core/src/modules/customers/__integration__/helpers/fixtures.ts',
    ],
  })
  assert.equal(result.level, 'scoped')
  assert.deepEqual(result.modules, ['catalog', 'customers', 'sales'])
  assert.deepEqual(result.closestModules, ['catalog', 'customers'], 'a changed spec does not pull in every spec of its module')
  assert.deepEqual(result.changedSpecs, [spec])

  const metaOnly = resolve({ changedFiles: ['packages/core/src/modules/sales/__integration__/TC-SALES-001.meta.ts', 'packages/core/src/modules/catalog/index.ts'] })
  assert.deepEqual(metaOnly.changedSpecs, [spec])
  assert.deepEqual(metaOnly.closestModules, ['catalog'])
})

test('resolveCiScope leaves ci-area modules out of the closest selection so they keep the wide module filter', () => {
  const result = resolve({ changedFiles: ['packages/core/src/modules/sales/api/orders.ts', 'packages/core/src/modules/catalog/index.ts'], labels: ['ci-area:crm'] })
  assert.deepEqual(result.closestModules, ['catalog', 'sales'])
  assert.ok(result.areaModules.includes('customers'))
  const overlapping = resolve({ changedFiles: ['packages/core/src/modules/customers/api/people.ts'], labels: ['ci-area:crm'] })
  assert.deepEqual(overlapping.closestModules, [], 'a changed module inside a labelled area is widened, not narrowed')
})

test('resolveCiScope never narrows a full-level run', () => {
  for (const changedFiles of [
    ['.github/workflows/ci.yml', 'packages/core/src/modules/sales/api/orders.ts'],
    ['scripts/ci/plan-integration-shards.mts', 'packages/core/src/modules/sales/api/orders.ts'],
    ['scripts/ci/integration-spec-durations.mts'],
    ['packages/shared/src/lib/example.ts', 'packages/core/src/modules/sales/__integration__/TC-SALES-001.spec.ts'],
  ]) {
    const result = resolve({ changedFiles })
    assert.equal(result.level, 'full', changedFiles.join(', '))
    assert.deepEqual(result.modules, [])
    assert.deepEqual(result.closestModules, [])
    assert.deepEqual(result.changedSpecs, [])
  }
  const labelled = resolve({ changedFiles: ['packages/core/src/modules/sales/api/orders.ts'], labels: ['ci-full'] })
  assert.deepEqual(labelled.closestModules, [])
})

function stepScope(overrides: Partial<Parameters<typeof resolveStepScope>[0]> & { changedFiles: string[] }) {
  return resolveStepScope({ level: 'scoped', changedModules: [], areaModules: [], integrationSpecs: [], ...overrides }, config)
}

test('resolveStepScope runs the Autopay poller lane only when its inputs change', () => {
  for (const [changedFiles, changedModules] of [
    [['packages/gateway-autopay/src/modules/gateway_autopay/workers/status-poller.ts'], ['gateway_autopay']],
    [['packages/core/src/modules/payment_gateways/lib/service.ts'], ['payment_gateways']],
    [['packages/scheduler/src/modules/scheduler/lib/local.ts'], ['scheduler']],
    [['packages/core/src/helpers/integration/queue.ts'], []],
    [['apps/mercato/src/modules.ts'], []],
    [['scripts/ci/app-build-archive.sh'], []],
  ] as Array<[string[], string[]]>) {
    assert.equal(stepScope({ changedFiles, changedModules }).runGatewayAutopay, true, changedFiles[0])
  }
  assert.equal(stepScope({ changedFiles: ['packages/core/src/modules/sales/api/orders.ts'], changedModules: ['sales'] }).runGatewayAutopay, false)
  assert.equal(stepScope({ changedFiles: ['packages/core/src/modules/sales/api/orders.ts'], changedModules: ['sales'], areaModules: ['gateway_autopay', 'integrations'] }).runGatewayAutopay, true, 'ci-area:integrations')
  assert.equal(stepScope({ level: 'full', changedFiles: ['packages/shared/src/lib/example.ts'] }).runGatewayAutopay, true)
})

test('root dependency and CI infrastructure edits turn every scoped job on (fail closed)', () => {
  for (const file of ['package.json', 'yarn.lock', '.github/workflows/ci.yml', 'scripts/ci/run-related-unit-tests.mts']) {
    const scope = stepScope({ changedFiles: [file, 'packages/core/src/modules/sales/api/orders.ts'], changedModules: ['sales'] })
    for (const [key, value] of Object.entries(scope)) {
      if (key === 'runDockerBuild' && !['package.json', 'yarn.lock'].includes(file)) continue
      assert.equal(value, true, `${file}: ${key}`)
    }
  }
})

test('the required test check aggregates unit-tests and the scoped check jobs', () => {
  const aggregator = workflow.jobs.test as typeof workflow.jobs.test & { needs: string[] }
  for (const jobId of ['unit-tests', 'test-create-app-parity', 'test-packed-kernel', 'test-ds-scaffold']) {
    assert.ok(aggregator.needs.includes(jobId), jobId)
  }
  const gate = aggregator.steps.find((step) => step.name === 'Require unit tests and scoped checks')!
  const run = (env: Record<string, string>) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-test-gate-'))
    try {
      return spawnSync('bash', ['-e', '-c', String(gate.run)], {
        env: {
          ...process.env,
          GITHUB_STEP_SUMMARY: path.join(directory, 'summary'),
          UNIT_TESTS: 'success',
          CREATE_APP_PARITY: 'success',
          CREATE_APP_PARITY_FLAG: 'true',
          PACKED_KERNEL: 'skipped',
          PACKED_KERNEL_FLAG: 'false',
          DS_SCAFFOLD: 'success',
          DS_SCAFFOLD_FLAG: '',
          ...env,
        },
        encoding: 'utf8',
        timeout: 5000,
      }).status
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  }
  assert.equal(run({}), 0)
  assert.equal(run({ UNIT_TESTS: 'failure' }), 1)
  assert.equal(run({ UNIT_TESTS: 'skipped' }), 1)
  assert.equal(run({ CREATE_APP_PARITY: 'failure' }), 1)
  assert.equal(run({ DS_SCAFFOLD: 'cancelled' }), 1)
  assert.equal(run({ PACKED_KERNEL_FLAG: 'true' }), 1, 'a skipped job that its scope flag asked for fails the gate')
  assert.equal(run({ PACKED_KERNEL_FLAG: '' }), 1, 'a missing flag fails open, so a skip fails the gate')
})

test('integration-scope emits the closest selection for a base resolver that reports it', () => {
  const step = runCiScopeStep({
    changedFiles: ['packages/core/src/modules/catalog/api/products.ts'],
  })
  assert.equal(step.status, 0, step.stderr)
  assert.equal(step.values.selection, 'closest')
  assert.equal(step.values.closest_modules, 'catalog')
  assert.equal(step.values.changed_specs, '')
  assert.equal(step.values.run_gateway_autopay, 'false')
})

test('resolveIntegrationLane: integration is informational only on an ordinary pull request', () => {
  const lane = (overrides: Partial<Parameters<typeof resolveIntegrationLane>[0]>) =>
    resolveIntegrationLane({ event: 'pull_request', labels: [], headRef: 'fix/example', baseRef: 'main', ...overrides }).lane
  assert.equal(MERGE_QUEUE_LABEL, 'merge-queue')
  assert.equal(lane({}), 'informational')
  assert.equal(lane({ labels: ['risk-high', 'ci-full', 'ci-area:crm'] }), 'informational', 'scope labels widen scope, not blocking')
  assert.equal(lane({ labels: ['merge-queue'] }), 'required')
  assert.equal(lane({ labels: [' Merge-Queue '] }), 'required')
  assert.equal(lane({ headRef: 'stabilize/qa-2026-12-11' }), 'required', 'batch PR')
  assert.equal(lane({ baseRef: 'stabilize/qa-2026-12-11' }), 'required', 'PR into a batch')
  for (const event of ['push', 'merge_group', 'workflow_dispatch']) assert.equal(lane({ event }), 'required', event)
  assert.match(resolveIntegrationLane({ labels: ['merge-queue'], headRef: 'x', baseRef: 'main' }).reason, /label merge-queue/)
})

test('integration-scope emits the integration lane, failing closed to required', () => {
  const ordinary = runCiScopeStep({ changedFiles: ['packages/core/src/modules/catalog/api/products.ts'] })
  assert.equal(ordinary.status, 0, ordinary.stderr)
  assert.equal(ordinary.values.integration_lane, 'informational')
  const queued = runCiScopeStep({ changedFiles: ['packages/core/src/modules/catalog/api/products.ts'], labels: ['merge-queue'] })
  assert.equal(queued.values.integration_lane, 'required')
  assert.match(queued.values.integration_lane_reason, /merge-queue/)
  const batch = runCiScopeStep({ changedFiles: ['README.md'], headRef: 'stabilize/qa-2026-12-11' })
  assert.equal(batch.values.integration_lane, 'required')
  assert.equal(runCiScopeStep({ eventName: 'push' }).values.integration_lane, 'required')
  const legacyResolver = `
export class CiScopeError extends Error {}
export function parseCiScopeConfig(raw) { return raw }
export function resolveCiScope() {
  return { level: 'scoped', lane: 'code', modules: ['catalog'], changedModules: ['catalog'], areas: [], skipIntegration: false, reasons: [], summary: 'scoped · catalog (changed)' }
}
`
  const legacy = runCiScopeStep({ changedFiles: ['packages/core/src/modules/catalog/api/products.ts'], resolverSource: legacyResolver })
  assert.equal(legacy.status, 0, legacy.stderr)
  assert.equal(legacy.values.integration_lane, 'required', 'a base resolver without lanes keeps integration blocking')
})

test('integration-gate is a light job that does not need the integration jobs', () => {
  const gate = workflow.jobs['integration-gate'] as typeof workflow.jobs['integration-gate'] & { needs: string[] }
  assert.deepEqual(gate.needs, ['audit-scope', 'prepare'])
  assert.equal(gate.env?.INTEGRATION_LANE, '${{ needs.prepare.outputs.integration_lane }}')
  assert.ok(gate.steps.some((step) => step.run === 'node scripts/ci/integration-gate.mts'))
  assert.equal(workflow.jobs.prepare.outputs.integration_lane, '${{ steps.integration-scope.outputs.integration_lane }}')
  const aggregator = workflow.jobs.test as typeof workflow.jobs.test & { needs: string[] }
  for (const jobId of ['ephemeral-integration', 'build-app', 'merge-coverage', 'integration-gate']) {
    assert.ok(!aggregator.needs.includes(jobId), `the required test check must not wait for ${jobId}`)
  }
  for (const jobId of ['ephemeral-integration', 'gateway-autopay-poller-integration', 'integration-auth-rate-limit']) {
    const job = workflow.jobs[jobId] as typeof workflow.jobs[string] & { needs: string[] }
    assert.ok(job.needs.includes('build-app'), jobId)
    assert.ok(job.if?.includes("needs.build-app.result == 'success'"), jobId)
  }
})
