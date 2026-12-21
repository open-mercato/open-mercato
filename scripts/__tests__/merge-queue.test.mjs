import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { selectQueue, approvalEligibility, classifyCi, decide, scan, MAINTENANCE_BOT } from '../merge-queue.mjs'

const pr = (number = 1) => ({ number, state: 'open', created_at: '2026-01-01T00:00:00Z', labels: [{ name: 'merge-queue' }, { name: 'triaged' }], user: { login: 'author' }, head: { sha: 'head', repo: { full_name: 'open-mercato/open-mercato' } }, base: { ref: 'release/v1' }, mergeable: true, assignees: [], html_url: `https://github.com/open-mercato/open-mercato/pull/${number}` })
const review = (login = 'reviewer', extra = {}) => ({ id: 1, user: { login, type: 'User' }, state: 'APPROVED', commit_id: 'head', ...extra })
const check = (conclusion = 'success', extra = {}) => ({ name: 'guard', status: 'completed', conclusion, html_url: 'https://github.com/check/1', ...extra })
const evidence = () => ({ review: { eligible: true, changesRequested: [], external: false }, ci: { state: 'passed' }, triaged: true, accepted: true, claimed: false, headChecks: [check()] })

test('paginates ALL pages before selecting ten oldest; tie breaks by number; exact label and open only', async () => {
  const calls = []
  const first = Array.from({ length: 100 }, (_, index) => ({ ...pr(index + 30), created_at: '2026-02-01T00:00:00Z' }))
  const second = [pr(3), pr(2), { ...pr(1), labels: ['merge-queue-extra'] }, { ...pr(4), state: 'closed' }]
  const selected = await selectQueue(async (page) => { calls.push(page); return page === 1 ? first : second })
  assert.deepEqual(calls, [1, 2])
  assert.deepEqual(selected.map((row) => row.number), [2, 3, 30, 31, 32, 33, 34, 35, 36, 37])
})

test('draft retains queue position and is explicitly reported without action', () => {
  assert.deepEqual(decide({ ...pr(), draft: true }, {}).actions, [])
  assert.equal(decide({ ...pr(), draft: true }, {}).outcome, 'draft')
})

test('approval excludes maintenance, author, stale commits, read access and dismissed approvals', () => {
  for (const [login, extra, permission] of [[MAINTENANCE_BOT, {}, 'admin'], ['author', {}, 'admin'], ['reviewer', { commit_id: 'old' }, 'write'], ['reviewer', {}, 'read'], ['reviewer', { state: 'DISMISSED' }, 'write']]) {
    assert.equal(approvalEligibility(pr(), [review(login, extra)], { [login]: permission }, ['author']).eligible, false)
  }
  assert.equal(approvalEligibility(pr(), [review()], { reviewer: 'write' }, ['author']).eligible, true)
  assert.equal(approvalEligibility(pr(), [review('app[bot]', { user: { login: 'app[bot]', type: 'Bot' } })], { 'app[bot]': 'write' }, []).eligible, false)
  assert.equal(approvalEligibility(pr(), [review(), review('reviewer', { id: 2, state: 'CHANGES_REQUESTED' })], { reviewer: 'write' }, ['author']).changesRequested.length, 1)
})

test('same failing name alone is unknown; exact SHA diagnostic proof still requires manager host evaluation', () => {
  const head = check('failure')
  const baseline = check('failure', { html_url: 'https://github.com/check/2' })
  const proof = { head: 'head', target: 'target', name: 'guard', headUrl: head.html_url, targetUrl: baseline.html_url, diagnostic: 'assert X', rootCause: 'infra outage', sameContext: true, unchangedDependencies: true, diffReviewed: true, attribution: 'unrelated', evidenceUrl: 'https://github.com/run/3' }
  assert.equal(classifyCi('head', 'target', [head], [baseline]).state, 'blocked')
  assert.equal(classifyCi('head', 'target', [head], [baseline], [proof]).state, 'manager-host-rules-required')
  for (const change of [{ target: 'old' }, { attribution: 'pr-caused' }, { unchangedDependencies: false }, { diagnostic: '' }]) {
    assert.equal(classifyCi('head', 'target', [head], [baseline], [{ ...proof, ...change }]).state, 'blocked')
  }
  assert.equal(classifyCi('head', 'target', [], []).state, 'unknown')
  assert.equal(classifyCi('head', 'target', [check(null, { status: 'queued' })], []).state, 'pending')
})

test('conflicts request focused fix; unwritable forks request author; blockers do not suppress review preparation', () => {
  const data = evidence(); data.review.eligible = false
  const result = decide({ ...pr(), mergeable: false }, data)
  assert.deepEqual(result.actions.map((action) => action.stage), ['review', 'fix'])
  const fork = { ...pr(), mergeable: false, head: { sha: 'head', repo: { full_name: 'contributor/fork' } }, maintainer_can_modify: false }
  assert.equal(decide(fork, evidence()).actions[0].stage, 'author-action')
  assert.equal(decide(pr(), { ...evidence(), claimed: true }).outcome, 'claimed-elsewhere')
})

function fakeApi({ stale = false, targetMoved = false, draft = false, missingApproval = false } = {}) {
  let reads = 0
  let targets = 0
  const calls = []
  const api = async (path) => {
    calls.push(path)
    if (path.startsWith('/pulls?')) return [{ ...pr(), draft }]
    if (path === '/pulls/1') return { ...pr(), draft, head: { ...pr().head, sha: stale && ++reads > 1 ? 'new-head' : 'head' } }
    if (path.startsWith('/commits/release')) return { sha: targetMoved && ++targets > 1 ? 'new-target' : 'target' }
    if (path.includes('/reviews?')) return missingApproval ? [] : [review()]
    if (path.includes('/permission')) return { permission: 'write' }
    if (path.includes('/check-runs?')) return [check()]
    if (path.includes('/status?') || path.includes('/actions/runs?')) return []
    if (path.includes('/comments?')) return [{ user: { login: MAINTENANCE_BOT }, body: 'CI-Triage-Head: head' }]
    throw new Error(`Unexpected read ${path}`)
  }
  return { api, calls }
}

test('fresh head and target checks prevent stale manager handoff', async () => {
  for (const settings of [{ stale: true }, { targetMoved: true }]) {
    const report = await scan({ ...fakeApi(settings), coreTeam: ['author'] })
    assert.equal(report.results[0].outcome, 'stale-snapshot')
    assert.deepEqual(report.results[0].actions, [])
  }
})

test('sequential scanner checkpoints, reconciles existing task and reservation; identical passes never create work', async () => {
  const checkpoints = []
  const state = { tasks: { 1: { review: 'existing-run' } } }
  const setup = { ...fakeApi({ missingApproval: true }), state, coreTeam: ['author'], checkpoint: (report) => checkpoints.push(report.results.length) }
  const first = await scan(setup)
  const second = await scan({ ...setup, ...fakeApi({ missingApproval: true }) })
  assert.equal(first.results[0].actions[0].existingTask, 'existing-run')
  assert.deepEqual(first.results[0].actions, second.results[0].actions)
  assert.equal(first.githubWrites, 0)
  assert.deepEqual(checkpoints, [1, 1])
  const reserved = await scan({ ...fakeApi(), coreTeam: ['author'], scheduler: { activePrs: [{ number: 1, reservation: { token: 'foreign' } }] } })
  assert.equal(reserved.results[0].outcome, 'claimed-elsewhere')
  assert.equal((await scan({ ...fakeApi({ draft: true }) })).results[0].outcome, 'draft')
  assert.equal((await scan({ ...fakeApi(), deadline: 0 })).results[0].outcome, 'deadline')
})

test('CLI dry-run makes only GET calls and does not persist work/task state; OS lock contention fails closed', () => {
  const directory = mkdtempSync(resolve(tmpdir(), 'merge-queue-test-'))
  try {
    execFileSync('git', ['init', directory], { stdio: 'ignore' })
    const common = resolve(directory, '.git')
    execFileSync('mkdir', ['-p', resolve(directory, '.github')])
    writeFileSync(resolve(directory, '.github/core-team.json'), JSON.stringify({ logins: ['author'] }))
    execFileSync('git', ['-C', directory, 'add', '.github/core-team.json'])
    execFileSync('git', ['-C', directory, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'core.hooksPath=/dev/null', 'commit', '-m', 'fixture'], { stdio: 'ignore' })
    const log = resolve(directory, 'calls')
    writeFileSync(resolve(directory, 'gh'), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\ncase "$*" in *'--method GET /repos/open-mercato/open-mercato/pulls?'*) echo '[]';; *) exit 99;; esac\n`, { mode: 0o700 })
    const script = resolve('scripts/merge-queue.mjs')
    const env = { ...process.env, PATH: `${directory}:${process.env.PATH}`, OM_QUEUE_LOCKED: common }
    execFileSync(process.execPath, [script, '--dry-run', '--state-dir', resolve(directory, 'state')], { cwd: directory, env, timeout: 10000 })
    assert.match(readFileSync(log, 'utf8'), /--method GET/)
    assert.equal(existsSync(resolve(directory, 'state/state.json')), false)
    assert.equal(JSON.parse(readFileSync(resolve(directory, 'state/dry-run.json'))).githubWrites, 0)
    const blocked = spawnSync('flock', ['-n', resolve(directory, '.ai/meta/merge-buddy.lock'), process.execPath, script, '--dry-run'], { cwd: directory, env: { ...env, OM_QUEUE_LOCKED: '' }, timeout: 10000 })
    assert.equal(blocked.status, 75)
    const record = (handle) => spawnSync(process.execPath, [script, '--state-dir', resolve(directory, 'state'), '--record-task', handle], { cwd: directory, env, timeout: 10000 })
    assert.equal(record('1:fix:existing-run').status, 0)
    assert.equal(record('1:fix:existing-run').status, 0)
    assert.equal(record('1:fix:duplicate-run').status, 1)
    assert.equal(JSON.parse(readFileSync(resolve(directory, 'state/state.json'))).tasks[1].fix, 'existing-run')
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

test('previous manager handoff reconciles confirmed merged state without replaying work', async () => {
  const setup = fakeApi()
  const api = async (path, ...rest) => path === '/pulls/99' ? { ...pr(99), merged: true, state: 'closed' } : setup.api(path, ...rest)
  const report = await scan({ api, state: { previousSelected: [99] }, coreTeam: ['author'] })
  assert.deepEqual(report.reconciled, [{ number: 99, head: 'head', outcome: 'merged' }])
  assert.equal(report.results[0].outcome, 'queued-for-manager-evaluation')
  assert.equal(report.results[0].managerHandoff.requiredService, 'cez-manager merge')
  assert.match(report.results[0].managerHandoff.mergeContract, /user-selected head re-pinning/)
  assert.match(report.results[0].managerHandoff.next, /live head/)
})

test('scan collects symmetric exact-target failed workflow and legacy-status evidence, selecting latest runs', async () => {
  const setup = fakeApi()
  const api = async (path, ...rest) => {
    const sha = path.includes('target') ? 'target' : 'head'
    if (path.includes('/status?')) return [{ context: 'legacy-ci', state: 'failure', target_url: `https://github.com/status/${sha}` }]
    if (path.includes('/actions/runs?')) return [
      { id: 2, workflow_id: 7, name: 'CI', head_sha: sha, status: 'completed', conclusion: 'failure', html_url: `https://github.com/run/${sha}` },
      { id: 1, workflow_id: 7, name: 'CI', head_sha: sha, status: 'queued', conclusion: null, html_url: `https://github.com/run/${sha}-old` },
    ]
    return setup.api(path, ...rest)
  }
  const proofs = [['CI', 'run'], ['legacy-ci', 'status']].map(([name, type]) => ({ head: 'head', target: 'target', name, headUrl: `https://github.com/${type}/head`, targetUrl: `https://github.com/${type}/target`, diagnostic: 'same failing command', rootCause: 'attributable outage', sameContext: true, unchangedDependencies: true, diffReviewed: true, attribution: 'unrelated', evidenceUrl: 'https://github.com/evidence' }))
  const report = await scan({ api, proofs, coreTeam: ['author'] })
  const { ci, targetChecks } = report.results[0].evidence
  assert.equal(ci.state, 'manager-host-rules-required')
  assert.equal(ci.failures.length, 2)
  assert.ok(ci.failures.every((failure) => failure.attribution === 'documented-unrelated'))
  assert.ok(targetChecks.some((entry) => entry.html_url === 'https://github.com/run/target'))
  assert.equal(report.results[0].outcome, 'preparation-required')
})
