import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { parse } from 'yaml'
import { environments } from '../ci/sync-1password-environments.mjs'

const workflowsDirectory = '.github/workflows'
const actionsDirectory = '.github/actions'
const secretExpression = /\$\{\{[^}]*\bsecrets\b/
const unnamedSecretExpression = /\$\{\{[^}]*\bsecrets\b(?!\.\w)/
const workflows = readdirSync(workflowsDirectory)
  .filter((file) => /\.ya?ml$/.test(file))
  .sort()
  .map((file) => ({ file, workflow: parse(readFileSync(join(workflowsDirectory, file), 'utf8')) }))
const compositeActions = readdirSync(actionsDirectory)
  .flatMap((name) => ['action.yml', 'action.yaml'].map((file) => join(actionsDirectory, name, file)))
  .filter((file) => existsSync(file))
  .map((file) => ({ file, action: parse(readFileSync(file, 'utf8')) }))

function findUnpinned(source, entries) {
  return entries
    .map((entry) => entry.uses)
    .filter((uses) => uses && !uses.startsWith('./') && !uses.startsWith('docker://') && !/@[a-f0-9]{40}$/.test(uses))
    .map((uses) => `${source} ${uses}`)
}

test('workflows pin remote actions and reusable workflows to a commit', () => {
  const unpinned = []

  for (const { file, workflow } of workflows) {
    for (const [jobName, job] of Object.entries(workflow.jobs)) {
      unpinned.push(...findUnpinned(`${file}:${jobName}`, [job, ...(job.steps ?? [])]))
    }
  }

  assert.deepEqual(unpinned, [])
})

test('composite actions pin remote actions to a commit', () => {
  assert.ok(compositeActions.length > 0, `Expected composite actions under ${actionsDirectory}`)
  assert.deepEqual(compositeActions.flatMap(({ file, action }) => findUnpinned(file, action.runs.steps ?? [])), [])
})

test('workflows declare read-only top-level permissions and widen them per job', () => {
  for (const { file, workflow } of workflows) {
    assert.equal(workflow.permissions?.contents, 'read', `${file} must declare top-level permissions`)
    for (const [scope, access] of Object.entries(workflow.permissions)) {
      assert.equal(access, 'read', `${file} must grant ${scope}: ${access} on the job that needs it`)
    }
  }
})

test('jobs that read secrets run inside an environment', () => {
  const unprotected = []

  for (const { file, workflow } of workflows) {
    const { jobs, ...shared } = workflow
    assert.doesNotMatch(JSON.stringify(shared), secretExpression, `${file} must not read secrets at workflow level`)
    for (const [jobName, job] of Object.entries(jobs)) {
      const source = JSON.stringify(job).replaceAll('secrets.GITHUB_TOKEN', '')
      const readsSecrets = secretExpression.test(source) || job.secrets !== undefined
      if (readsSecrets && !job.environment) unprotected.push(`${file}:${jobName}`)
    }
  }

  assert.deepEqual(unprotected, [])
})

const refGuards = {
  'Branch `main`': /^github\.ref == 'refs\/heads\/main'(?: && [^|]+)?$/,
  'Tags `v*`': /^startsWith\(github\.ref, 'refs\/tags\/v'\)$/,
  'Branches `main` and `release/v*`':
    /^(?:github\.ref == 'refs\/heads\/main'|startsWith\(github\.ref, 'refs\/heads\/release\/v'\))$/,
}
const environmentJobs = workflows.flatMap(({ file, workflow }) =>
  Object.entries(workflow.jobs)
    .filter(([, job]) => job.environment)
    .map(([jobName, job]) => ({ file, jobName, job, workflow, environment: job.environment.name ?? job.environment })),
)
const environmentSettings = new Map(
  [...readFileSync('CONTRIBUTING.md', 'utf8')
    .split('| Environment | Allowed refs | Required reviewers | Environment secrets | Jobs |')[1]
    .split('\n\n')[0]
    .matchAll(/^ *\| `([^`]+)` \| ([^|]+) \| ([^|]+) \| ([^|]+) \|/gm)]
    .map(([, name, refs, , secrets]) => [name, { refs, secrets: [...secrets.matchAll(/`(\w+)`/g)].map(([, secret]) => secret) }]),
)

function runsOnlyFromMain(on) {
  return Object.entries(on).every(([event, config]) =>
    event === 'pull_request_target' ||
    (event === 'push' && !config.tags && config.branches?.length === 1 && config.branches[0] === 'main'))
}

test('environment jobs run only from the refs their environment allows', () => {
  const unguarded = environmentJobs
    .filter(({ job, workflow, environment }) =>
      !runsOnlyFromMain(workflow.on) && !refGuards[environmentSettings.get(environment)?.refs]?.test(job.if ?? ''))
    .map(({ file, jobName }) => `${file}:${jobName}`)

  assert.deepEqual(unguarded, [])
})

test('CONTRIBUTING.md lists every environment and the secrets its jobs read', () => {
  const secretsByEnvironment = new Map()
  for (const { environment, job } of environmentJobs) {
    const secrets = secretsByEnvironment.get(environment) ?? new Set()
    for (const [, secret] of JSON.stringify(job).matchAll(/\bsecrets\.(\w+)/g)) {
      if (secret !== 'GITHUB_TOKEN') secrets.add(secret)
    }
    secretsByEnvironment.set(environment, secrets)
  }

  const sorted = (entries) => entries.map(([name, secrets]) => [name, [...secrets].sort()]).sort()
  assert.deepEqual(
    sorted([...environmentSettings].map(([name, { secrets }]) => [name, secrets])),
    sorted([...secretsByEnvironment]),
  )
})

const brokerInputs = {
  OP_WORKLOAD_ID: '${{ vars.OP_WORKLOAD_ID }}',
  OP_ENVIRONMENT_ID: '${{ vars.OP_ENVIRONMENT_ID }}',
  OP_INTEGRATION_KEY: '${{ secrets.OP_INTEGRATION_KEY }}',
}
const loadsSecrets = (step) => step.uses?.startsWith('1password/load-secrets-action@') ?? false
const brokerTable = new Map(
  [...readFileSync('CONTRIBUTING.md', 'utf8')
    .split('| GitHub environment | 1Password Environment | Secrets in it |')[1]
    .split('\n\n')[0]
    .matchAll(/^ *\| `([^`]+)` \| `([^`]+)` \| ([^|]+) \|/gm)]
    .map(([, environment, opEnvironment, secrets]) =>
      [environment, { opEnvironment, secrets: [...secrets.matchAll(/`(\w+)`/g)].map(([, name]) => name).sort() }]),
)

test('the 1Password integration key is the only secret and reaches only the load step', () => {
  for (const { file, workflow } of workflows) {
    for (const [jobName, job] of Object.entries(workflow.jobs)) {
      const { steps = [], ...jobSettings } = job
      assert.doesNotMatch(JSON.stringify(jobSettings), secretExpression, `${file}:${jobName} must not read secrets at job level`)
      for (const step of steps) {
        const source = `${file}:${jobName}:${step.name}`
        assert.doesNotMatch(JSON.stringify(step), unnamedSecretExpression, `${source} must name each secret as secrets.<NAME>`)
        const secrets = [...JSON.stringify(step).matchAll(/\bsecrets\.(\w+)/g)].map(([, name]) => name)
        assert.deepEqual(secrets.filter((name) => name !== 'GITHUB_TOKEN'), loadsSecrets(step) ? ['OP_INTEGRATION_KEY'] : [], source)
        if (loadsSecrets(step)) {
          assert.deepEqual(step.env, brokerInputs, `${source} must load through Credential Broker`)
          assert.equal(step.with['export-env'], false, `${source} must return step outputs only`)
          assert.deepEqual(job.permissions, { contents: 'read', 'id-token': 'write' }, `${file}:${jobName} must prove its identity to 1Password`)
        }
      }
    }
  }
})

test('each environment uses exactly the secrets CONTRIBUTING.md lists for its 1Password Environment', () => {
  const used = new Map()
  for (const { file, jobName, job, environment } of environmentJobs) {
    const loadSteps = (job.steps ?? []).filter(loadsSecrets)
    if (loadSteps.length === 0) continue
    assert.ok(brokerTable.has(environment), `${file}:${jobName} loads secrets in ${environment}, which has no 1Password Environment`)
    const names = used.get(environment) ?? new Set()
    for (const { id } of loadSteps) {
      for (const [, name] of JSON.stringify(job).matchAll(new RegExp(`\\bsteps\\.${id}\\.outputs\\.(\\w+)`, 'g'))) names.add(name)
    }
    used.set(environment, names)
  }

  assert.deepEqual(
    [...used].map(([environment, names]) => [environment, [...names].sort()]).sort(),
    [...brokerTable].map(([environment, { secrets }]) => [environment, secrets]).sort(),
  )
})

test('the sync script fills exactly the 1Password Environments CONTRIBUTING.md lists', () => {
  assert.deepEqual(
    Object.entries(environments).map(([name, secrets]) => [name, Object.keys(secrets).sort()]).sort(),
    [...brokerTable.values()].map(({ opEnvironment, secrets }) => [opEnvironment, secrets]).sort(),
  )
})

test('pull_request_target workflows check out only the default branch', () => {
  for (const { file, workflow } of workflows.filter(({ workflow: { on } }) => 'pull_request_target' in on)) {
    for (const [jobName, job] of Object.entries(workflow.jobs)) {
      for (const step of (job.steps ?? []).filter(({ uses }) => uses?.startsWith('actions/checkout@'))) {
        assert.equal(step.with?.ref, '${{ github.event.repository.default_branch }}', `${file}:${jobName}`)
      }
    }
  }
})
