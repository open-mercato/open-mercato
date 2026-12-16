import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..', '..')
const CI_YML = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8')

function extractDocumentsMultiInstanceJob() {
  const start = CI_YML.indexOf('\n  documents-multi-instance:\n')
  assert.notEqual(start, -1, 'documents-multi-instance job should exist in ci.yml')
  const rest = CI_YML.slice(start + 1)
  const nextJobMatch = rest.match(/\n  [a-z0-9_-]+:\n/)
  return nextJobMatch ? rest.slice(0, nextJobMatch.index) : rest
}

test('documents-multi-instance runs on blacksmith-4vcpu-ubuntu-2404', () => {
  const job = extractDocumentsMultiInstanceJob()
  assert.match(job, /^\s+runs-on:\s*blacksmith-4vcpu-ubuntu-2404\b/m)
})

test('documents-multi-instance gates !cancelled() post-checkout steps on checkout success', () => {
  const job = extractDocumentsMultiInstanceJob()
  assert.match(job, /- name: Checkout repository\s+id: checkout\b/)

  const afterCheckout = job.split('- name: Checkout repository')[1]
  assert.ok(afterCheckout, 'expected steps after Checkout repository')

  const cancelledConditions = [...afterCheckout.matchAll(/^\s+if:\s*(.+!cancelled\(\).+)$/gm)]
  assert.ok(cancelledConditions.length > 0, 'expected !cancelled() post-checkout steps')

  for (const [, condition] of cancelledConditions) {
    assert.match(
      condition,
      /steps\.checkout\.outcome\s*==\s*'success'/,
      `expected steps.checkout.outcome == 'success' in condition: ${condition}`,
    )
  }
})
