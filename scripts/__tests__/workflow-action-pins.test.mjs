import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { parse } from 'yaml'

const workflowsDirectory = '.github/workflows'
const publishingJobs = new Set([
  'npm-snapshot-preview.yml:snapshot',
  'release-publish.yml:publish',
  'snapshot.yml:snapshot',
])

test('non-publishing workflows pin remote actions and reusable workflows to a commit', () => {
  const unpinned = []
  const workflows = readdirSync(workflowsDirectory).filter((file) => /\.ya?ml$/.test(file)).sort()

  for (const file of workflows) {
    const workflow = parse(readFileSync(join(workflowsDirectory, file), 'utf8'))
    for (const [jobName, job] of Object.entries(workflow.jobs)) {
      if (publishingJobs.has(`${file}:${jobName}`)) continue

      for (const entry of [job, ...(job.steps ?? [])]) {
        const action = entry.uses
        if (!action || action.startsWith('./') || action.startsWith('docker://')) continue
        if (!/@[a-f0-9]{40}$/.test(action)) unpinned.push(`${file}:${jobName} ${action}`)
      }
    }
  }

  assert.deepEqual(unpinned, [])
})
