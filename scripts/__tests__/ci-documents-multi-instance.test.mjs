import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import { parse } from 'yaml'

const workflow = parse(fs.readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8'))

test('documents-multi-instance runs on blacksmith-4vcpu-ubuntu-2404', () => {
  const job = workflow.jobs['documents-multi-instance']
  assert.ok(job, 'documents-multi-instance job should exist in ci.yml')
  assert.equal(job['runs-on'], 'blacksmith-4vcpu-ubuntu-2404')
})

test('documents-multi-instance gates !cancelled() post-checkout steps on checkout success', () => {
  const job = workflow.jobs['documents-multi-instance']
  assert.ok(job, 'documents-multi-instance job should exist in ci.yml')
  const steps = job.steps ?? []

  const checkoutIndex = steps.findIndex((step) => step.name === 'Checkout repository')
  assert.notEqual(checkoutIndex, -1, 'expected Checkout repository step')
  assert.equal(steps[checkoutIndex].id, 'checkout', 'Checkout repository step must declare id: checkout')

  const cancelledSteps = steps
    .slice(checkoutIndex + 1)
    .filter((step) => typeof step.if === 'string' && step.if.includes('!cancelled()'))

  assert.ok(cancelledSteps.length > 0, 'expected !cancelled() post-checkout steps')

  for (const step of cancelledSteps) {
    assert.match(
      step.if,
      /steps\.checkout\.outcome\s*==\s*'success'/,
      `expected steps.checkout.outcome == 'success' in step "${step.name}": ${step.if}`,
    )
  }
})
