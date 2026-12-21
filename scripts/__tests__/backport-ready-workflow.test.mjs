import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import test from 'node:test'

const workflow = readFileSync('.github/workflows/backport.yml', 'utf8')
const promotion = workflow.split('      - name: Mark backport PRs ready for review\n')[1]

function runPromotion(numbers, failingNumber = '') {
  const directory = mkdtempSync(path.join(tmpdir(), 'backport-ready-'))
  const log = path.join(directory, 'calls')
  try {
    writeFileSync(log, '')
    writeFileSync(path.join(directory, 'gh'), `#!/bin/bash
printf '%s\\n' "$*" >> "$BACKPORT_CALL_LOG"
if [ "$1 $2" = "pr view" ]; then
  if [ "$3" = "101" ]; then printf 'true\\n'; else printf 'false\\n'; fi
elif [ "$1 $2" = "pr ready" ]; then
  [ "$3" != "$BACKPORT_FAIL_NUMBER" ] || exit 1
else
  exit 2
fi
`, { mode: 0o755 })
    const script = promotion.split('        run: |\n')[1]
      .split('\n').map((line) => line.replace(/^          /, '')).join('\n')
    const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script], {
      env: {
        ...process.env,
        PATH: `${directory}:${process.env.PATH}`,
        CREATED_PULL_NUMBERS: numbers,
        BACKPORT_CALL_LOG: log,
        BACKPORT_FAIL_NUMBER: failingNumber,
      },
      encoding: 'utf8',
    })
    return { status: result.status, calls: readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

test('backport promotion uses action outputs even after a partial backport failure', () => {
  assert.ok(promotion, 'The workflow must promote conflicting draft backports')
  assert.match(workflow, /name: Open backport PRs\n\s+id: backport/)
  assert.match(promotion, /if: \$\{\{ !cancelled\(\) && steps\.backport\.outputs\.created_pull_numbers != '' \}\}/)
  assert.match(promotion, /CREATED_PULL_NUMBERS: \$\{\{ steps\.backport\.outputs\.created_pull_numbers \}\}/)
  assert.match(promotion, /GH_TOKEN: \$\{\{ steps\.app-token\.outputs\.token \}\}/)
  assert.match(promotion, /GH_REPO: \$\{\{ github\.repository \}\}/)
})

test('backport promotion marks drafts ready and leaves ready PRs alone across targets', () => {
  assert.deepEqual(runPromotion('101 102'), {
    status: 0,
    calls: ['pr view 101 --json isDraft --jq .isDraft', 'pr ready 101', 'pr view 102 --json isDraft --jq .isDraft'],
  })
})

test('backport promotion makes no API calls for an empty created list', () => {
  assert.deepEqual(runPromotion(''), { status: 0, calls: [] })
})

test('backport promotion fails when GitHub refuses to mark a draft ready', () => {
  assert.equal(runPromotion('101', '101').status, 1)
})
