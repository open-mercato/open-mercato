import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { parse } from 'yaml'

const workflowsDirectory = '.github/workflows'
const secretExpression = /\$\{\{[^}]*\bsecrets\b/
const workflows = readdirSync(workflowsDirectory)
  .filter((file) => /\.ya?ml$/.test(file))
  .sort()
  .map((file) => ({ file, workflow: parse(readFileSync(join(workflowsDirectory, file), 'utf8')) }))

test('workflows pin remote actions and reusable workflows to a commit', () => {
  const unpinned = []

  for (const { file, workflow } of workflows) {
    for (const [jobName, job] of Object.entries(workflow.jobs)) {
      for (const entry of [job, ...(job.steps ?? [])]) {
        const action = entry.uses
        if (!action || action.startsWith('./') || action.startsWith('docker://')) continue
        if (!/@[a-f0-9]{40}$/.test(action)) unpinned.push(`${file}:${jobName} ${action}`)
      }
    }
  }

  assert.deepEqual(unpinned, [])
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
