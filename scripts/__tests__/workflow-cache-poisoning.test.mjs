import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import { parse } from 'yaml'

// CodeQL rules `actions/cache-poisoning/direct-cache` and
// `actions/cache-poisoning/poisonable-step` (high severity, CWE-349), reproduced as
// unit tests so alerts cannot come back without a red check first.
//
// A workflow triggered by `schedule`/`workflow_dispatch`/`push` (default branch) runs
// with a read-write Actions cache token scoped to the default branch. When such a
// workflow checks out some *other* untrusted PR ref/SHA and either saves a cache or
// executes checked-out code in an unprivileged job, that code can poison the default
// branch cache scope that every subsequent main and PR workflow restores.
//
// Workflows that also accept `pull_request` are deliberately out of scope for the
// direct-cache check: GitHub isolates a pull request's cache writes to that PR's own
// scope (see the `mutate` job in mutation-tests.yml).

const WORKFLOWS_DIR = path.resolve('.github/workflows')
const PRIVILEGED_TRIGGERS = new Set(['schedule', 'workflow_dispatch', 'push'])
const DEFAULT_BRANCH_CACHE_WRITE_TRIGGERS = new Set([
  'workflow_dispatch',
  'repository_dispatch',
  'schedule',
  'delete',
  'registry_package',
  'page_build',
])
// Any vendor's cache action, not just `actions/cache`: the runner fleets this repo uses
// ship drop-in replacements (`useblacksmith/cache`, `runs-on/cache`) that write to the
// same Actions cache scope, so matching only the GitHub-published action would let a
// one-word swap slip the guard.
const CACHE_WRITING_ACTIONS = [/^[\w.-]+\/cache@/, /^[\w.-]+\/cache\/save@/]
const PR_CHECKOUT_REF_PATTERN =
  /refs\/pull\/|\b(?:head_sha|head_ref|pr_head_sha|pr_head_ref|merge_sha|merge_ref|pr_number|pr_id|pull_request\.head|head\.sha|head\.ref|inputs\.(?:head|sha|commit|branch|ref|pr))\b/i
const POISONABLE_COMMAND_PATTERN =
  /\b(?:yarn|npm|npx|pnpm|bun|node|tsx|bash|sh|python3?|make)\b|\.\//
const SECRET_EXPRESSION_PATTERN = /\$\{\{[^}]*\bsecrets\.(?!GITHUB_TOKEN\b)/

function listWorkflows() {
  return fs
    .readdirSync(WORKFLOWS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.ya?ml$/.test(entry.name))
    .map((entry) => path.join(WORKFLOWS_DIR, entry.name))
}

function triggerNames(workflow) {
  // `on` is parsed as the boolean `true` by YAML 1.1-style keys; the `yaml` package
  // keeps it as the string 'on', but accept both so a reformat cannot silently
  // disable this guard.
  const triggers = workflow?.on ?? workflow?.true
  if (typeof triggers === 'string') return [triggers]
  if (Array.isArray(triggers)) return triggers
  return Object.keys(triggers ?? {})
}

function runsOnlyInPrivilegedContext(workflow) {
  const triggers = triggerNames(workflow)
  return triggers.length > 0 && triggers.every((trigger) => PRIVILEGED_TRIGGERS.has(trigger))
}

function hasDefaultBranchCacheWriteTrigger(workflow) {
  const triggers = triggerNames(workflow)
  if (triggers.some((trigger) => DEFAULT_BRANCH_CACHE_WRITE_TRIGGERS.has(trigger))) return true
  if (triggers.includes('push')) {
    const onBlock = workflow?.on ?? workflow?.true
    const branches = onBlock?.push?.branches
    if (
      !branches ||
      (Array.isArray(branches) &&
        branches.some((branch) => branch === 'main' || branch === 'master' || branch === '*' || branch === '**'))
    ) {
      return true
    }
  }
  return false
}

function hasWritePermissions(permissions) {
  if (!permissions) return false
  if (permissions === 'write-all') return true
  if (typeof permissions === 'object') {
    return Object.values(permissions).some((level) => level === 'write')
  }
  return false
}

function isJobPrivileged(workflow, job) {
  const effectivePermissions = job?.permissions ?? workflow?.permissions
  if (hasWritePermissions(effectivePermissions)) return true
  return SECRET_EXPRESSION_PATTERN.test(JSON.stringify(job ?? {}))
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function isPrHeadCheckoutStep(step, workflowEnv = {}, jobEnv = {}) {
  const mergedEnv = { ...workflowEnv, ...jobEnv, ...(step?.env ?? {}) }
  if (typeof step?.uses === 'string' && step.uses.startsWith('actions/checkout@')) {
    const ref = step?.with?.ref
    if (typeof ref !== 'string') return false
    if (PR_CHECKOUT_REF_PATTERN.test(ref)) return true
    for (const [, envName] of ref.matchAll(/\benv\.([A-Za-z_][A-Za-z0-9_]*)\b/g)) {
      if (PR_CHECKOUT_REF_PATTERN.test(`${envName}=${String(mergedEnv[envName] ?? '')}`)) {
        return true
      }
    }
    return false
  }
  if (typeof step?.run === 'string') {
    for (const line of step.run.split('\n')) {
      const trimmed = line.trim()
      if (trimmed.startsWith('#')) continue
      if (/\bgit\s+checkout\s+--\s/.test(trimmed)) continue
      const isCheckoutCmd =
        /\bgit\s+(?:checkout|switch|pull)\b/.test(trimmed) ||
        /\bgh\s+pr\s+checkout\b/.test(trimmed)
      if (!isCheckoutCmd) continue
      if (PR_CHECKOUT_REF_PATTERN.test(trimmed)) return true
      for (const [envName, envValue] of Object.entries(mergedEnv)) {
        const escaped = escapeRegExp(envName)
        const referencesVar = new RegExp(
          `(?:\\$${escaped}(?![A-Za-z0-9_])|\\$\\{${escaped}(?:\\}|[:?+#%/=-]))`,
        ).test(trimmed)
        if (referencesVar && PR_CHECKOUT_REF_PATTERN.test(`${envName}=${String(envValue ?? '')}`)) {
          return true
        }
      }
    }
  }
  return false
}

function isPoisonableStep(step) {
  if (typeof step?.run === 'string' && POISONABLE_COMMAND_PATTERN.test(step.run)) return true
  if (typeof step?.uses === 'string') {
    if (step.uses.startsWith('./')) return true
    if (
      step.uses.startsWith('actions/setup-node@') &&
      (Boolean(step?.with?.cache) || step?.with?.['package-manager-cache'] !== false)
    ) {
      return true
    }
  }
  return false
}

function isPullRequestOnlyRefExpression(step) {
  const ref = step?.with?.ref
  if (typeof ref !== 'string') return false
  return (
    /\bgithub\.event\.pull_request\./.test(ref) &&
    !/\b(?:inputs\.|steps\.|needs\.\S+\.outputs\.(?:head_sha|head_ref|pr_head))/.test(ref)
  )
}

function findPoisonablePrCheckoutOffenders(workflowName, workflow) {
  if (!hasDefaultBranchCacheWriteTrigger(workflow)) return { inspected: 0, offenders: [] }
  const triggers = triggerNames(workflow)
  const acceptsPullRequest = triggers.includes('pull_request')
  const offenders = []
  let inspected = 0

  for (const [jobId, job] of Object.entries(workflow?.jobs ?? {})) {
    if (isJobPrivileged(workflow, job)) continue
    inspected += 1
    const steps = job?.steps ?? []
    const checkoutIndex = steps.findIndex((step) => {
      if (!isPrHeadCheckoutStep(step, workflow?.env, job?.env)) return false
      if (acceptsPullRequest && isPullRequestOnlyRefExpression(step)) return false
      return true
    })
    if (checkoutIndex === -1) continue

    const candidateSteps =
      typeof steps[checkoutIndex]?.run === 'string'
        ? steps.slice(checkoutIndex)
        : steps.slice(checkoutIndex + 1)
    const poisonableSteps = candidateSteps
      .filter((step) => isPoisonableStep(step))
      .map((step) => step.name ?? step.uses ?? 'run')
    if (poisonableSteps.length === 0) continue

    offenders.push(
      `${workflowName} › ${jobId}: checks out ${steps[checkoutIndex]?.with?.ref ?? 'PR ref'} before poisonable step(s): ${poisonableSteps.join(', ')}`,
    )
  }

  return { inspected, offenders }
}

function explicitCheckoutRefs(job) {
  return (job?.steps ?? [])
    .filter((step) => typeof step?.uses === 'string' && step.uses.startsWith('actions/checkout@'))
    .map((step) => step?.with?.ref)
    .filter((ref) => typeof ref === 'string' && ref.length > 0)
}

function cacheWritingSteps(job) {
  return (job?.steps ?? [])
    .map((step) => step?.uses)
    .filter((uses) => typeof uses === 'string' && CACHE_WRITING_ACTIONS.some((pattern) => pattern.test(uses)))
}

test('privileged-context workflows never write an Actions cache from a non-default checkout', () => {
  const offenders = []
  let inspectedJobs = 0

  for (const workflowPath of listWorkflows()) {
    const workflow = parse(fs.readFileSync(workflowPath, 'utf8'))
    if (!runsOnlyInPrivilegedContext(workflow)) continue

    for (const [jobId, job] of Object.entries(workflow?.jobs ?? {})) {
      inspectedJobs += 1
      const refs = explicitCheckoutRefs(job)
      const writes = cacheWritingSteps(job)
      if (refs.length === 0 || writes.length === 0) continue
      offenders.push(`${path.basename(workflowPath)} › ${jobId}: checks out ${refs.join(', ')} and saves a cache via ${writes.join(', ')}`)
    }
  }

  assert.ok(
    inspectedJobs > 0,
    'No workflow was classified as privileged-context-only — the trigger parsing has drifted and this guard is inspecting nothing',
  )
  assert.deepEqual(
    offenders,
    [],
    `Use actions/cache/restore@… instead — saving here poisons the default branch's cache scope:\n  ${offenders.join('\n  ')}`,
  )
})

test('poisonable-step detector catches unprivileged workflow_dispatch PR head checkouts', () => {
  const vulnerable = {
    on: { workflow_dispatch: { inputs: { pr_number: { required: true } } } },
    permissions: { contents: 'read' },
    jobs: {
      preview: {
        steps: [
          {
            name: 'Checkout code',
            uses: 'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1',
            with: { ref: '${{ needs.resolve-pr.outputs.head_sha }}' },
          },
          { name: 'Install', run: 'yarn install --immutable' },
        ],
      },
    },
  }
  const { inspected, offenders } = findPoisonablePrCheckoutOffenders('fixture.yml', vulnerable)
  assert.equal(inspected, 1)
  assert.equal(offenders.length, 1)
  assert.match(offenders[0], /fixture\.yml › preview/)

  const setupNodeDefaultCache = {
    on: { workflow_dispatch: {} },
    permissions: { contents: 'read' },
    jobs: {
      preview: {
        steps: [
          {
            name: 'Checkout PR ref',
            uses: 'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1',
            with: { ref: 'refs/pull/${{ inputs.num }}/head' },
          },
          {
            name: 'Setup Node',
            uses: 'actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce',
            with: { 'node-version': '24.19.0' },
          },
        ],
      },
    },
  }
  assert.equal(findPoisonablePrCheckoutOffenders('setup-node.yml', setupNodeDefaultCache).offenders.length, 1)

  const singleStepRunCheckout = {
    on: { push: { branches: ['*'] } },
    permissions: { contents: 'read' },
    jobs: {
      preview: {
        env: { PR_HEAD_SHA: '${{ inputs.sha }}' },
        steps: [
          {
            name: 'Checkout and install in one step',
            run: 'git switch --detach "$PR_HEAD_SHA" && yarn install --immutable',
          },
        ],
      },
    },
  }
  assert.equal(findPoisonablePrCheckoutOffenders('single-step.yml', singleStepRunCheckout).offenders.length, 1)
})

test('unprivileged default-branch cache-write jobs never execute code from a PR head checkout', () => {
  const offenders = []
  let inspectedJobs = 0

  for (const workflowPath of listWorkflows()) {
    const workflow = parse(fs.readFileSync(workflowPath, 'utf8'))
    const result = findPoisonablePrCheckoutOffenders(path.basename(workflowPath), workflow)
    inspectedJobs += result.inspected
    offenders.push(...result.offenders)
  }

  assert.ok(
    inspectedJobs > 0,
    'No unprivileged default-branch cache-write job was inspected — trigger or privilege classification has drifted',
  )
  assert.deepEqual(
    offenders,
    [],
    `CodeQL actions/cache-poisoning/poisonable-step violation — do not check out and execute PR code in a default-branch cache-write job:\n  ${offenders.join('\n  ')}`,
  )
})

test('package previews require a verified same-repo PR branch dispatch and refuse the default branch', async () => {
  const workflow = parse(fs.readFileSync(path.join(WORKFLOWS_DIR, 'package-previews.yml'), 'utf8'))
  const resolveStep = workflow.jobs['resolve-pr'].steps.find((step) => step.id === 'pr')
  const publishJob = workflow.jobs['publish-previews']
  const checkoutStep = publishJob.steps.find((step) => step.uses?.startsWith('actions/checkout@'))
  const setupNodeStep = publishJob.steps.find((step) => step.uses?.startsWith('actions/setup-node@'))

  assert.equal(typeof resolveStep?.with?.script, 'string')
  assert.equal(checkoutStep?.with?.ref, undefined, 'publish-previews must check out the dispatched PR branch commit directly')
  assert.equal(setupNodeStep?.with?.['package-manager-cache'], false)
  assert.match(String(publishJob.if), /needs\.resolve-pr\.outputs\.same_repo == 'true'/)
  assert.match(String(publishJob.if), /needs\.resolve-pr\.outputs\.verified_pr_ref == 'true'/)
  assert.match(String(publishJob.if), /github\.ref != format\('refs\/heads\/\{0\}', github\.event\.repository\.default_branch\)/)
  assert.equal(workflow.jobs['resolve-pr'].outputs.head_sha, undefined)

  const prSha = '0123456789abcdef0123456789abcdef01234567'
  const basePr = {
    head: {
      sha: prSha,
      ref: 'feat/my-preview',
      repo: { full_name: 'open-mercato/open-mercato' },
    },
  }

  const scenarios = [
    {
      name: 'valid same-repo PR branch dispatch at matching SHA',
      prNumber: '42',
      ref: 'refs/heads/feat/my-preview',
      sha: prSha,
      defaultBranch: 'main',
      pr: basePr,
      expectSuccess: true,
    },
    {
      name: 'default branch dispatch rejected',
      prNumber: '42',
      ref: 'refs/heads/main',
      sha: prSha,
      defaultBranch: 'main',
      pr: basePr,
      expectFailure: /not the default branch/,
    },
    {
      name: 'fork PR rejected',
      prNumber: '42',
      ref: 'refs/heads/feat/my-preview',
      sha: prSha,
      defaultBranch: 'main',
      pr: { head: { sha: prSha, ref: 'feat/my-preview', repo: { full_name: 'fork-user/open-mercato' } } },
      expectFailure: /same-repository PR branches/,
    },
    {
      name: 'deleted fork (null head.repo) rejected',
      prNumber: '42',
      ref: 'refs/heads/feat/my-preview',
      sha: prSha,
      defaultBranch: 'main',
      pr: { head: { sha: prSha, ref: 'feat/my-preview', repo: null } },
      expectFailure: /same-repository PR branches/,
    },
    {
      name: 'missing default branch metadata fails closed',
      prNumber: '42',
      ref: 'refs/heads/feat/my-preview',
      sha: prSha,
      defaultBranch: undefined,
      pr: basePr,
      expectFailure: /Unable to determine repository default branch/,
    },
    {
      name: 'mismatched branch ref rejected',
      prNumber: '42',
      ref: 'refs/heads/other-branch',
      sha: prSha,
      defaultBranch: 'main',
      pr: basePr,
      expectFailure: /must match PR #42 head branch/,
    },
    {
      name: 'tag ref rejected',
      prNumber: '42',
      ref: 'refs/tags/v1.0.0',
      sha: prSha,
      defaultBranch: 'main',
      pr: basePr,
      expectFailure: /must match PR #42 head branch/,
    },
    {
      name: 'stale commit SHA rejected',
      prNumber: '42',
      ref: 'refs/heads/feat/my-preview',
      sha: 'ffffffffffffffffffffffffffffffffffffffff',
      defaultBranch: 'main',
      pr: basePr,
      expectFailure: /does not match PR #42 head SHA/,
    },
    {
      name: 'PR whose head branch is the default branch rejected',
      prNumber: '42',
      ref: 'refs/heads/main',
      sha: prSha,
      defaultBranch: 'main',
      pr: { head: { sha: prSha, ref: 'main', repo: { full_name: 'open-mercato/open-mercato' } } },
      expectFailure: /not the default branch/,
    },
    {
      name: 'invalid PR number rejected',
      prNumber: '0',
      ref: 'refs/heads/feat/my-preview',
      sha: prSha,
      defaultBranch: 'main',
      pr: basePr,
      expectFailure: /positive integer/,
    },
    {
      name: 'leading-zero PR number rejected',
      prNumber: '042',
      ref: 'refs/heads/feat/my-preview',
      sha: prSha,
      defaultBranch: 'main',
      pr: basePr,
      expectFailure: /positive integer/,
    },
    {
      name: 'whitespace-padded PR number rejected',
      prNumber: ' 42 ',
      ref: 'refs/heads/feat/my-preview',
      sha: prSha,
      defaultBranch: 'main',
      pr: basePr,
      expectFailure: /positive integer/,
    },
    {
      name: 'float PR number rejected',
      prNumber: '1.5',
      ref: 'refs/heads/feat/my-preview',
      sha: prSha,
      defaultBranch: 'main',
      pr: basePr,
      expectFailure: /positive integer/,
    },
    {
      name: 'empty PR number rejected',
      prNumber: '',
      ref: 'refs/heads/feat/my-preview',
      sha: prSha,
      defaultBranch: 'main',
      pr: basePr,
      expectFailure: /positive integer/,
    },
  ]

  for (const scenario of scenarios) {
    const outputs = new Map()
    const failures = []
    const sandbox = {
      process: { env: { PR_NUMBER: scenario.prNumber } },
      context: {
        repo: { owner: 'open-mercato', repo: 'open-mercato' },
        ref: scenario.ref,
        sha: scenario.sha,
        payload: scenario.defaultBranch ? { repository: { default_branch: scenario.defaultBranch } } : {},
      },
      github: {
        rest: {
          pulls: {
            get: async ({ pull_number }) => {
              assert.equal(pull_number, 42)
              return { data: scenario.pr }
            },
          },
        },
      },
      core: {
        setOutput: (key, value) => outputs.set(key, value),
        setFailed: (message) => failures.push(message),
      },
    }

    await vm.runInNewContext(`(async () => {${resolveStep.with.script}\n})()`, sandbox, { timeout: 1000 })

    if (scenario.expectSuccess) {
      assert.deepEqual(failures, [], scenario.name)
      assert.equal(outputs.get('same_repo'), 'true', scenario.name)
      assert.equal(outputs.get('verified_pr_ref'), 'true', scenario.name)
    } else {
      assert.equal(failures.length, 1, scenario.name)
      assert.match(failures[0], scenario.expectFailure, scenario.name)
      assert.notEqual(outputs.get('verified_pr_ref'), 'true', scenario.name)
    }
  }

  await assert.rejects(
    vm.runInNewContext(
      `(async () => {${resolveStep.with.script}\n})()`,
      {
        process: { env: { PR_NUMBER: '42' } },
        context: {
          repo: { owner: 'open-mercato', repo: 'open-mercato' },
          ref: 'refs/heads/feat/my-preview',
          sha: prSha,
          payload: { repository: { default_branch: 'main' } },
        },
        github: {
          rest: {
            pulls: {
              get: async () => {
                throw new Error('GitHub API unavailable')
              },
            },
          },
        },
        core: {
          setOutput: () => assert.fail('API errors must not emit outputs'),
          setFailed: () => assert.fail('API errors must abort the step'),
        },
      },
      { timeout: 1000 },
    ),
    /GitHub API unavailable/,
  )
})

test('npm snapshot preview standalone integration checks out trusted base ref without package-manager cache', async () => {
  const workflow = parse(fs.readFileSync(path.join(WORKFLOWS_DIR, 'npm-snapshot-preview.yml'), 'utf8'))
  const standalone = workflow.jobs['standalone-integration']
  const checkoutStep = standalone.steps.find((step) => step.uses?.startsWith('actions/checkout@'))
  const setupNodeStep = standalone.steps.find((step) => step.uses?.startsWith('actions/setup-node@'))
  const snapshotSetupNode = workflow.jobs.snapshot.steps.find((step) => step.uses?.startsWith('actions/setup-node@'))

  assert.ok(checkoutStep, 'standalone-integration must check out the monorepo')
  assert.equal(
    checkoutStep.with?.ref,
    undefined,
    'standalone-integration must check out the trusted base ref rather than an unmerged PR head SHA',
  )
  assert.equal(setupNodeStep?.with?.['package-manager-cache'], false)
  assert.equal(snapshotSetupNode?.with?.['package-manager-cache'], false)

  for (const step of standalone.steps) {
    assert.doesNotMatch(
      step.run ?? '',
      /\$\{\{\s*needs\.snapshot\.outputs\./,
      `standalone-integration step "${step.name}" must pass snapshot outputs via env instead of shell interpolation`,
    )
  }

  const resolveStep = workflow.jobs['resolve-pr'].steps.find((step) => step.id === 'pr')
  assert.equal(typeof resolveStep?.with?.script, 'string')
  const prSha = '0123456789abcdef0123456789abcdef01234567'
  const scenarios = [
    {
      name: 'valid same-repo PR',
      prNumber: '42',
      pr: { head: { sha: prSha, repo: { full_name: 'open-mercato/open-mercato' } }, user: { id: 7 } },
      expectSuccess: true,
    },
    {
      name: 'fork PR rejected',
      prNumber: '42',
      pr: { head: { sha: prSha, repo: { full_name: 'fork/open-mercato' } }, user: { id: 7 } },
      expectFailure: /same-repository PR branches/,
    },
    {
      name: 'deleted fork (null head.repo) rejected',
      prNumber: '42',
      pr: { head: { sha: prSha, repo: null }, user: { id: 7 } },
      expectFailure: /same-repository PR branches/,
    },
    {
      name: 'leading-zero PR number rejected',
      prNumber: '042',
      pr: { head: { sha: prSha, repo: { full_name: 'open-mercato/open-mercato' } }, user: { id: 7 } },
      expectFailure: /positive integer/,
    },
    {
      name: 'whitespace-padded PR number rejected',
      prNumber: ' 42 ',
      pr: { head: { sha: prSha, repo: { full_name: 'open-mercato/open-mercato' } }, user: { id: 7 } },
      expectFailure: /positive integer/,
    },
  ]

  for (const scenario of scenarios) {
    const outputs = new Map()
    const failures = []
    const summary = {
      addHeading: () => summary,
      addLink: () => summary,
      write: async () => {},
    }
    const sandbox = {
      process: { env: { PR_NUMBER: scenario.prNumber } },
      context: { repo: { owner: 'open-mercato', repo: 'open-mercato' } },
      github: { rest: { pulls: { get: async () => ({ data: scenario.pr }) } } },
      core: {
        setOutput: (key, value) => outputs.set(key, value),
        setFailed: (message) => failures.push(message),
        summary,
      },
    }
    await vm.runInNewContext(`(async () => {${resolveStep.with.script}\n})()`, sandbox, { timeout: 1000 })
    if (scenario.expectSuccess) {
      assert.deepEqual(failures, [], scenario.name)
      assert.equal(outputs.get('same_repo'), 'true', scenario.name)
      assert.equal(outputs.get('head_sha'), prSha, scenario.name)
      assert.equal(outputs.get('author_id'), '7', scenario.name)
    } else {
      assert.equal(failures.length, 1, scenario.name)
      assert.match(failures[0], scenario.expectFailure, scenario.name)
      assert.notEqual(outputs.get('same_repo'), 'true', scenario.name)
    }
  }
})

test('the scheduled dependency audit treats release lockfiles as data', () => {
  const auditWorkflow = fs.readFileSync(path.join(WORKFLOWS_DIR, 'audit.yml'), 'utf8')

  assert.match(auditWorkflow, /ref: \$\{\{ github\.workflow_sha \}\}/)
  assert.match(auditWorkflow, /path: audited-branch\n\s+persist-credentials: false\n\s+sparse-checkout: \/yarn\.lock/)
  assert.doesNotMatch(
    auditWorkflow,
    /uses: actions\/cache(?:\/restore)?@|yarn install/,
    'The audit uses committed lockfiles and does not run or cache release dependencies',
  )
})
