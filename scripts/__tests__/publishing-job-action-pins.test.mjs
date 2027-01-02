import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { parse } from 'yaml'

const WORKFLOWS_DIR = path.resolve('.github/workflows')
const FULL_SHA_PIN = /@[0-9a-f]{40}$/

const PUBLISHING_JOBS = [
  ['npm-snapshot-preview.yml', 'snapshot'],
  ['snapshot.yml', 'snapshot'],
  ['release-publish.yml', 'publish'],
]

function loadJob(workflowFile, jobId) {
  const workflow = parse(fs.readFileSync(path.join(WORKFLOWS_DIR, workflowFile), 'utf8'))
  const job = workflow?.jobs?.[jobId]
  assert.ok(job, `Expected job "${jobId}" in ${workflowFile}`)
  return job
}

function mutableActionRefs(job) {
  return (job.steps ?? [])
    .map((step) => step?.uses)
    .filter((uses) => typeof uses === 'string' && !uses.startsWith('./') && !uses.startsWith('docker://'))
    .filter((uses) => !FULL_SHA_PIN.test(uses))
}

for (const [workflowFile, jobId] of PUBLISHING_JOBS) {
  test(`AC-1: ${workflowFile} job "${jobId}" pins every action to a full commit SHA`, () => {
    assert.deepEqual(mutableActionRefs(loadJob(workflowFile, jobId)), [])
  })
}

test('AC-2: every job holding an npm token or id-token: write is covered by the pin guard', () => {
  const covered = new Set(PUBLISHING_JOBS.map(([file, jobId]) => `${file}#${jobId}`))
  const uncovered = []
  for (const entry of fs.readdirSync(WORKFLOWS_DIR, { withFileTypes: true })) {
    if (!entry.isFile() || !/\.ya?ml$/.test(entry.name)) continue
    const workflow = parse(fs.readFileSync(path.join(WORKFLOWS_DIR, entry.name), 'utf8'))
    for (const [jobId, job] of Object.entries(workflow?.jobs ?? {})) {
      const permissions = job?.permissions ?? workflow?.permissions
      const holdsIdToken = permissions === 'write-all' || permissions?.['id-token'] === 'write'
      const holdsNpmToken = /NPM_[A-Z_]*TOKEN/.test(JSON.stringify({ workflowEnv: workflow?.env ?? {}, job: job ?? {} }))
      if (!holdsIdToken && !holdsNpmToken) continue
      if (!covered.has(`${entry.name}#${jobId}`)) uncovered.push(`${entry.name}#${jobId}`)
    }
  }
  assert.deepEqual(uncovered, [])
})
