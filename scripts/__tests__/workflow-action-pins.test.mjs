import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { parse } from 'yaml'

const workflowsDirectory = '.github/workflows'
const actionsDirectory = '.github/actions'
const secretExpression = /\$\{\{[^}]*\bsecrets\b/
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
