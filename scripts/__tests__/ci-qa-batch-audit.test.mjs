import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import vm from 'node:vm'
import { parse } from 'yaml'

const ci = parse(fs.readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8'))

test('QA batch PRs audit the exact head without a baseline even when dependency files are unchanged', () => {
  const scope = ci.jobs['audit-scope']
  const detect = scope.steps.find((step) => step.id === 'dependency-files')
  const audit = ci.jobs.audit
  const checkout = audit.steps.find((step) => step.uses?.startsWith('actions/checkout@'))
  const baseline = audit.steps.find((step) => step.id === 'audit-baseline')
  const headSha = 'a'.repeat(40)
  const repository = 'open-mercato/open-mercato'
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-audit-scope-'))
  const output = path.join(directory, 'output')

  try {
    assert.equal(scope.outputs.qa_batch, '${{ steps.dependency-files.outputs.qa_batch }}')
    for (const [headRepo, headRef, files, qaBatch, shouldRun] of [
      [repository, 'stabilize/qa-2026-12-10', '.ai/runs/batch.md', true, true],
      ['contributor/open-mercato', 'stabilize/qa-2026-12-10', '.ai/runs/batch.md', false, false],
      [repository, 'stabilize/main-2026-12-10', 'README.md', false, false],
      [repository, 'fix/update-dependency', 'yarn.lock', false, true],
    ]) {
      const github = {
        event_name: 'pull_request',
        event: { pull_request: { head: { repo: { full_name: headRepo }, sha: headSha } } },
        repository,
        head_ref: headRef,
      }
      const startsWith = (value, prefix) => value.startsWith(prefix)
      const detectedBatch = vm.runInNewContext(detect.env.QA_BATCH_PR.slice(3, -2), { github, startsWith }, { timeout: 1000 })
      assert.equal(detectedBatch, qaBatch, headRef)

      fs.writeFileSync(output, '')
      const scopeScript = detect.run.replaceAll('${{ github.event_name }}', github.event_name)
      const result = spawnSync('bash', ['-c', 'git() { printf "%s\\n" "$CHANGED_FILES"; }\n' + scopeScript], {
        env: {
          ...process.env,
          GITHUB_OUTPUT: output,
          CHANGED_FILES: files,
          QA_BATCH_PR: String(detectedBatch),
        },
        encoding: 'utf8',
        timeout: 5000,
      })
      assert.equal(result.status, 0, result.stderr)
      const outputs = Object.fromEntries(fs.readFileSync(output, 'utf8').trim().split('\n').map((line) => line.split('=')))
      assert.equal(outputs.qa_batch, String(qaBatch), headRef)
      const needs = { 'audit-scope': { outputs } }
      const evaluate = (expression) => vm.runInNewContext(
        expression.replaceAll('needs.audit-scope', 'needs["audit-scope"]'),
        { github, needs },
        { timeout: 1000 },
      )
      assert.equal(evaluate(audit.if), shouldRun, headRef)
      assert.equal(evaluate(checkout.with.ref.slice(3, -2)), qaBatch ? headSha : '', headRef)
      assert.equal(evaluate(baseline.if), !qaBatch, headRef)
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})
