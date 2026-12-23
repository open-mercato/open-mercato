import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { selectQueue, approvalEligibility, classifyCi, decide, scan, canonicalTriage, hasEnterpriseGuardSuccess, MAINTENANCE_BOT, ENTERPRISE_GUARD_WORKFLOW_PATH, ENTERPRISE_GUARD_WORKFLOW_NAME } from '../merge-queue.mjs'

const HEAD = 'a'.repeat(40)
const canonicalBody = `🤖 \`om-triage-pr\` — 🏷️ triage\n\nDecision\nCI-Triage-Head: ${HEAD}`
const pr = (number = 1) => ({ number, state: 'open', created_at: '2026-01-01T00:00:00Z', labels: [{ name: 'merge-queue' }, { name: 'triaged' }], user: { login: 'author' }, head: { sha: HEAD, repo: { full_name: 'open-mercato/open-mercato' } }, base: { ref: 'release/v1' }, mergeable: true, assignees: [], html_url: `https://github.com/open-mercato/open-mercato/pull/${number}` })
const review = (login = 'reviewer', extra = {}) => ({ id: 1, user: { login, type: 'User' }, state: 'APPROVED', commit_id: HEAD, ...extra })
const guardRun = (extra = {}) => ({ id: 500, workflow_id: 50, name: ENTERPRISE_GUARD_WORKFLOW_NAME, path: ENTERPRISE_GUARD_WORKFLOW_PATH, head_sha: HEAD, check_suite_id: 500, status: 'completed', conclusion: 'success', html_url: 'https://github.com/open-mercato/open-mercato/actions/runs/500', ...extra })
const check = (conclusion = 'success', extra = {}) => ({ name: 'guard', status: 'completed', conclusion, html_url: 'https://github.com/open-mercato/open-mercato/actions/runs/500/job/1', check_suite: { id: 500 }, ...extra })
const evidence = () => ({ review: { eligible: true, changesRequested: [], external: false, trustedBot: false }, ci: { state: 'passed' }, triaged: true, accepted: true, claimed: false, headChecks: [check()], runs: [guardRun()] })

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
  const proof = { head: HEAD, target: 'target', name: 'guard', headUrl: head.html_url, targetUrl: baseline.html_url, diagnostic: 'assert X', rootCause: 'infra outage', sameContext: true, unchangedDependencies: true, diffReviewed: true, attribution: 'unrelated', evidenceUrl: 'https://github.com/run/3' }
  assert.equal(classifyCi(HEAD, 'target', [head], [baseline]).state, 'blocked')
  assert.equal(classifyCi(HEAD, 'target', [head], [baseline], [proof]).state, 'manager-host-rules-required')
  for (const change of [{ target: 'old' }, { attribution: 'pr-caused' }, { unchangedDependencies: false }, { diagnostic: '' }]) {
    assert.equal(classifyCi(HEAD, 'target', [head], [baseline], [{ ...proof, ...change }]).state, 'blocked')
  }
  assert.equal(classifyCi(HEAD, 'target', [], []).state, 'unknown')
  assert.equal(classifyCi(HEAD, 'target', [check(null, { status: 'queued' })], []).state, 'pending')
})

test('conflicts request focused fix; unwritable forks request author; blockers do not suppress review preparation', () => {
  const data = evidence(); data.review.eligible = false
  const result = decide({ ...pr(), mergeable: false }, data)
  assert.deepEqual(result.actions.map((action) => action.stage), ['review', 'fix'])
  const fork = { ...pr(), mergeable: false, head: { sha: HEAD, repo: { full_name: 'contributor/fork' } }, maintainer_can_modify: false }
  assert.equal(decide(fork, evidence()).actions[0].stage, 'author-action')
  assert.equal(decide(pr(), { ...evidence(), claimed: true }).outcome, 'claimed-elsewhere')
})

function fakeApi({ stale = false, targetMoved = false, draft = false, missingApproval = false, prOverrides = {} } = {}) {
  let reads = 0
  let targets = 0
  const calls = []
  const makePr = () => ({ ...pr(), draft, ...prOverrides })
  const api = async (path) => {
    calls.push(path)
    if (path.startsWith('/git/matching-refs/')) return []
    if (path.startsWith('/contents/')) return { content: Buffer.from(JSON.stringify(path.includes('core-team') ? { logins: ['author'] } : { humanQaPolicy: { trustedTriageAuthors: ['open-mercato-maintenance'] }, prTriage: { trustedBots: [MAINTENANCE_BOT] } })).toString('base64') }
    if (path.startsWith('/pulls?')) return [makePr()]
    if (path === '/pulls/1') return { ...makePr(), head: { ...makePr().head, sha: stale && ++reads > 1 ? 'new-head' : HEAD } }
    if (path.startsWith('/commits/release')) return { sha: targetMoved && ++targets > 1 ? 'new-target' : 'target' }
    if (path.includes('/reviews?')) return missingApproval ? [] : [review()]
    if (path.includes('/permission')) return { permission: 'write' }
    if (path.includes('/check-runs?')) return [check()]
    if (path.includes('/status?')) return []
    if (path.includes('/actions/runs?')) return path.includes(`head_sha=${HEAD}`) ? [guardRun()] : []
    if (path.includes('/comments?')) return [{ id: 1, user: { login: MAINTENANCE_BOT, type: 'Bot' }, body: canonicalBody }]
    if (path.includes('/events?')) return []
    throw new Error(`Unexpected read ${path}`)
  }
  return { api, calls }
}

test('fresh head and target checks prevent stale manager handoff', async () => {
  for (const settings of [{ stale: true }, { targetMoved: true }]) {
    const report = await scan({ ...fakeApi(settings), coreTeam: ['author'] })
    assert.equal(report.results[0].outcome, 'stale-snapshot')
    assert.deepEqual(report.results[0].actions, [])
    assert.equal(report.results[0].managerHandoff, undefined)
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
  assert.equal(first.results[0].managerHandoff, undefined)
  assert.equal(first.githubWrites, 0)
  assert.deepEqual(checkpoints, [1, 1])
  const reserved = await scan({ ...fakeApi(), coreTeam: ['author'], scheduler: { activePrs: [{ number: 1, reservation: { token: 'foreign' } }] } })
  assert.equal(reserved.results[0].outcome, 'claimed-elsewhere')
  assert.equal(reserved.results[0].managerHandoff, undefined)
  const assigned = await scan({ ...fakeApi({ prOverrides: { assignees: [{ login: 'someone' }] } }) })
  assert.equal(assigned.results[0].outcome, 'claimed-elsewhere')
  assert.equal(assigned.results[0].managerHandoff, undefined)
  const hardBlocked = await scan({ ...fakeApi({ prOverrides: { labels: [{ name: 'merge-queue' }, { name: 'triaged' }, { name: 'blocked' }] } }) })
  assert.equal(hardBlocked.results[0].outcome, 'blocked')
  assert.equal(hardBlocked.results[0].managerHandoff, undefined)
  assert.equal((await scan({ ...fakeApi({ draft: true }) })).results[0].outcome, 'draft')
  assert.equal((await scan({ ...fakeApi(), deadline: 0 })).results[0].outcome, 'deadline')
})

test('CLI dry-run makes only GET calls and does not persist work/task state; OS lock contention and persisted deadline fail closed', () => {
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
    if (spawnSync('flock', ['--version'], { stdio: 'ignore' }).status === 0) {
      const blocked = spawnSync('flock', ['-n', resolve(directory, '.ai/meta/merge-buddy.lock'), process.execPath, script, '--dry-run'], { cwd: directory, env: { ...env, OM_QUEUE_LOCKED: '' }, timeout: 10000 })
      assert.equal(blocked.status, 75)
    }
    const record = (handle) => spawnSync(process.execPath, [script, '--state-dir', resolve(directory, 'state'), '--record-task', handle], { cwd: directory, env, timeout: 10000 })
    assert.equal(record('1:fix:existing-run').status, 0)
    assert.equal(record('1:fix:existing-run').status, 0)
    assert.equal(record('1:fix:duplicate-run').status, 1)
    assert.equal(JSON.parse(readFileSync(resolve(directory, 'state/state.json'))).tasks[1].fix, 'existing-run')
    writeFileSync(resolve(directory, 'queue.json'), JSON.stringify([pr()]))
    writeFileSync(resolve(directory, 'gh'), `#!/bin/sh\ncat '${directory}/queue.json'\n`, { mode: 0o700 })
    writeFileSync(resolve(directory, 'deadline.mjs'), 'let calls = 0; Date.now = () => ++calls < 4 ? 0 : 1000000;')
    execFileSync(process.execPath, ['--import', resolve(directory, 'deadline.mjs'), script, '--dry-run', '--state-dir', resolve(directory, 'state')], { cwd: directory, env, timeout: 10000 })
    const expired = JSON.parse(readFileSync(resolve(directory, 'state/dry-run.json')))
    assert.deepEqual(expired.selected, [1])
    assert.equal(expired.results[0].outcome, 'deadline')
    assert.equal(expired.traversalComplete, false)
    assert.equal(expired.evidenceComplete, false)
    assert.equal(expired.complete, false)

    // Persisted report after a per-PR read failure keeps traversalComplete true but complete/evidenceComplete false.
    writeFileSync(resolve(directory, 'gh'), `#!/bin/sh\ncase "$*" in *'/pulls?'*) cat '${directory}/queue.json';; *) echo 'read failed' >&2; exit 1;; esac\n`, { mode: 0o700 })
    execFileSync(process.execPath, [script, '--dry-run', '--state-dir', resolve(directory, 'state')], { cwd: directory, env, timeout: 10000 })
    const readFailed = JSON.parse(readFileSync(resolve(directory, 'state/dry-run.json')))
    assert.equal(readFailed.results[0].outcome, 'read-error')
    assert.equal(readFailed.results[0].managerHandoff, undefined)
    assert.equal(readFailed.traversalComplete, true)
    assert.equal(readFailed.evidenceComplete, false)
    assert.equal(readFailed.complete, false)

    // Persisted report after a failed reconciliation keeps complete/evidenceComplete false and retains the unresolved PR for retry.
    writeFileSync(resolve(directory, 'state/state.json'), JSON.stringify({ version: 1, repository: 'open-mercato/open-mercato', tasks: {}, previousSelected: [99] }))
    writeFileSync(resolve(directory, 'gh'), `#!/bin/sh\ncase "$*" in *'/pulls?'*) echo '[]';; *'/pulls/99'*) echo 'reconcile failed' >&2; exit 1;; *) exit 99;; esac\n`, { mode: 0o700 })
    execFileSync(process.execPath, [script, '--state-dir', resolve(directory, 'state')], { cwd: directory, env, timeout: 10000 })
    const reconcileFailed = JSON.parse(readFileSync(resolve(directory, 'state/report.json')))
    assert.deepEqual(reconcileFailed.reconciled, [{ number: 99, outcome: 'reconciliation-unknown' }])
    assert.equal(reconcileFailed.traversalComplete, true)
    assert.equal(reconcileFailed.evidenceComplete, false)
    assert.equal(reconcileFailed.complete, false)
    assert.deepEqual(JSON.parse(readFileSync(resolve(directory, 'state/state.json'))).previousSelected, [99])

  } finally { rmSync(directory, { recursive: true, force: true }) }
})

test('previous manager handoff reconciles confirmed merged state without replaying work', async () => {
  const setup = fakeApi()
  const api = async (path, ...rest) => path === '/pulls/99' ? { ...pr(99), merged: true, state: 'closed' } : setup.api(path, ...rest)
  const report = await scan({ api, state: { previousSelected: [99] }, coreTeam: ['author'] })
  assert.deepEqual(report.reconciled, [{ number: 99, head: HEAD, outcome: 'merged' }])
  assert.equal(report.results[0].outcome, 'queued-for-manager-evaluation')
  assert.equal(report.results[0].managerHandoff.requiredService, 'cez-manager merge')
  assert.match(report.results[0].managerHandoff.mergeContract, /user-selected head re-pinning/)
  assert.match(report.results[0].managerHandoff.next, /live head/)
})

test('scan collects symmetric exact-target failed workflow and legacy-status evidence, selecting latest runs', async () => {
  const setup = fakeApi()
  const api = async (path, ...rest) => {
    const sha = path.includes('target') ? 'target' : HEAD
    if (path.includes('/status?')) return [{ context: 'legacy-ci', state: 'failure', target_url: `https://github.com/status/${sha}` }]
    if (path.includes('/actions/runs?')) return [
      ...(sha === HEAD ? [guardRun()] : []),
      { id: 2, workflow_id: 7, name: 'CI', head_sha: sha, status: 'completed', conclusion: 'failure', html_url: `https://github.com/run/${sha}` },
      { id: 1, workflow_id: 7, name: 'CI', head_sha: sha, status: 'queued', conclusion: null, html_url: `https://github.com/run/${sha}-old` },
    ]
    return setup.api(path, ...rest)
  }
  const proofs = [['CI', 'run'], ['legacy-ci', 'status']].map(([name, type]) => ({ head: HEAD, target: 'target', name, headUrl: `https://github.com/${type}/${HEAD}`, targetUrl: `https://github.com/${type}/target`, diagnostic: 'same failing command', rootCause: 'attributable outage', sameContext: true, unchangedDependencies: true, diffReviewed: true, attribution: 'unrelated', evidenceUrl: 'https://github.com/evidence' }))
  const report = await scan({ api, proofs, coreTeam: ['author'] })
  const { ci, targetChecks } = report.results[0].evidence
  assert.equal(ci.state, 'manager-host-rules-required')
  assert.equal(ci.failures.length, 2)
  assert.ok(ci.failures.every((failure) => failure.attribution === 'documented-unrelated'))
  assert.ok(targetChecks.some((entry) => entry.html_url === 'https://github.com/run/target'))
  assert.equal(report.results[0].outcome, 'preparation-required')
  assert.equal(report.results[0].managerHandoff.requiredService, 'cez-manager merge')
})

test('hard-block and active-QA labels suppress every preparation action despite missing approval and conflict', () => {
  for (const label of ['blocked', 'do-not-merge', 'qa-failed', 'changes-requested', 'qa', 'in-progress', 'automerge-blocked']) {
    const data = evidence(); data.review.eligible = false; data.ci.state = 'blocked'
    const result = decide({ ...pr(), labels: [...pr().labels, label], mergeable: false }, data)
    assert.equal(result.outcome, 'blocked', label)
    assert.deepEqual(result.actions, [], label)
  }
})

test('authoritative claim-only, malformed and unreadable refs defer before preparation; prefix collisions do not', async () => {
  for (const mode of ['held', 'malformed', 'unreadable', 'prefix']) {
    const setup = fakeApi({ missingApproval: true })
    const sha = 'b'.repeat(40)
    const api = async (path, ...rest) => {
      if (path.includes('/git/matching-refs/')) {
        if (mode === 'unreadable') throw new Error('403')
        return [{ ref: mode === 'prefix' ? 'refs/om-locks/pr-10' : 'refs/om-locks/pr-1', object: { sha, type: 'commit' } }]
      }
      if (path === `/git/commits/${sha}`) return { message: mode === 'malformed' ? 'unknown' : `om-claim-v1\n${JSON.stringify({ repo: 'open-mercato/open-mercato', kind: 'pr', item: '1', runId: 'foreign-run', actor: MAINTENANCE_BOT })}`, committer: { date: '2026-12-21T00:00:00Z' } }
      return setup.api(path, ...rest)
    }
    const row = (await scan({ api })).results[0]
    if (mode === 'prefix') assert.equal(row.actions[0].stage, 'review')
    else {
      assert.equal(row.outcome, mode === 'held' ? 'claimed-elsewhere' : 'ownership-uncertain')
      assert.deepEqual(row.actions, [])
      assert.equal(row.managerHandoff, undefined)
      assert.ok(!setup.calls.some((path) => path.includes('/reviews?')))
    }
  }
})

test('a claim acquired before the label or assignment is applied invalidates the final handoff', async () => {
  const setup = fakeApi({ missingApproval: true }); let reads = 0
  const api = async (path, ...rest) => {
    if (path.includes('/git/matching-refs/')) return ++reads === 1 ? [] : null
    return setup.api(path, ...rest)
  }
  const row = (await scan({ api })).results[0]
  assert.equal(row.outcome, 'ownership-uncertain')
  assert.deepEqual(row.actions, [])
  assert.equal(row.managerHandoff, undefined)
})

test('canonical triage requires trusted target-policy author, exact header and final full unquoted SHA', () => {
  const core = new Set(['human']); const bots = new Set([MAINTENANCE_BOT])
  const comment = { id: 1, user: { login: MAINTENANCE_BOT, type: 'Bot' }, body: canonicalBody }
  assert.equal(canonicalTriage([comment], HEAD, core, bots), true)
  assert.equal(canonicalTriage([comment, { ...comment, id: 2, body: canonicalBody.replaceAll(HEAD, 'c'.repeat(40)) }], HEAD, core, bots), true)
  for (const body of [`Discussion\nCI-Triage-Head: ${HEAD}`, `> ${canonicalBody}`, `${canonicalBody}\nMore discussion`, canonicalBody.replace('CI-Triage-Head:', '> CI-Triage-Head:'), canonicalBody.replace(HEAD, HEAD.slice(0, 7)), canonicalBody.replace('Decision', '```'), canonicalBody.replace('Decision', '<!--')]) {
    assert.equal(canonicalTriage([{ ...comment, body }], HEAD, core, bots), false, body)
  }
  assert.equal(canonicalTriage([{ ...comment, user: { login: MAINTENANCE_BOT, type: 'User' } }], HEAD, core, bots), false)
  assert.equal(canonicalTriage([comment], HEAD, core, new Set()), false)
  assert.equal(canonicalTriage([{ ...comment, user: { login: 'human', type: 'User' } }], HEAD, core, new Set()), true)
})

test('triage policy is read from the exact target revision, never inherited from worker config', async () => {
  const setup = fakeApi()
  const api = async (path, ...rest) => path.includes('/contents/.ai/agentic.config.json') ? { content: Buffer.from('{}').toString('base64') } : setup.api(path, ...rest)
  const row = (await scan({ api })).results[0]
  assert.equal(row.evidence.triaged, false)
  assert.equal(row.evidence.policySha, 'target')
  assert.ok(setup.calls.includes('/contents/.github/core-team.json?ref=target'))
  assert.ok(row.blockers.includes('Current-head trusted triage missing'))
})

for (const fence of ['```', '~~~']) {
  test(`canonical triage requires a valid ${fence} closing fence before the final head marker`, () => {
    const comment = { id: 1, user: { login: MAINTENANCE_BOT, type: 'Bot' } }
    const accepts = (opening, closing) => canonicalTriage([{ ...comment, body: canonicalBody.replace('Decision', `${opening}text\nexample\n${closing}`) }], HEAD, new Set(), new Set([MAINTENANCE_BOT]))
    for (const closing of [`${fence}not-a-closing-fence`, `${fence} trailing text`, `${fence}\ttrailing text`, `${fence}\u00a0`, fence.slice(0, 2), `    ${fence}`, fence === '```' ? '~~~' : '```']) {
      assert.equal(accepts(fence, closing), false, JSON.stringify(closing))
    }
    assert.equal(accepts(`${fence}${fence[0]}`, fence), false, 'shorter matching fence')
    for (const closing of [fence, `${fence}${fence[0]}`, `   ${fence} \t`]) {
      assert.equal(accepts(fence, closing), true, JSON.stringify(closing))
    }
  })
}

test('canonical triage recognizes supported HTML comment ends and rejects malformed or missing boundaries', () => {
  const comment = { id: 1, user: { login: MAINTENANCE_BOT, type: 'Bot' } }
  const accepts = (content) => canonicalTriage([{ ...comment, body: canonicalBody.replace('Decision', content) }], HEAD, new Set(), new Set([MAINTENANCE_BOT]))
  for (const ending of ['-->', '--!>']) {
    assert.equal(accepts(`<!-- note ${ending}`), true, ending)
    assert.equal(accepts(`<!-- first ${ending}\n<!-- second ${ending}`), true, ending)
    assert.equal(accepts(`<!-- closed ${ending}\n<!-- unclosed`), false, ending)
  }
  for (const ending of ['', '--! >', '--!!>', '-- >', '--']) {
    assert.equal(accepts(`<!-- note ${ending}`), false, ending)
  }
  assert.equal(accepts(`<!-- example\nCI-Triage-Head: ${HEAD}\n-->\nAdditional decision`), true)
})

for (const fence of ['```', '~~~']) {
  test(`HTML comment end --!> preserves following ${fence} fenced-marker safety`, () => {
    const comment = { id: 1, user: { login: MAINTENANCE_BOT, type: 'Bot' } }
    const accepts = (content) => canonicalTriage([{ ...comment, body: canonicalBody.replace('Decision', content) }], HEAD, new Set(), new Set([MAINTENANCE_BOT]))
    assert.equal(accepts(`<!-- note --!>\n${fence}text\n-->`), false)
    assert.equal(accepts(`<!-- note --!>\n${fence}text\n-->\n${fence}`), true)
    assert.equal(accepts(`${fence}text\n<!-- note --!>\n${fence}`), true)
  })
}

test('missing current-head triage defers review action until triage holds', () => {
  const data = evidence()
  data.review.eligible = false
  data.triaged = false
  const noComment = decide(pr(), data)
  assert.ok(noComment.blockers.includes('Current-head trusted triage missing'))
  assert.ok(!noComment.actions.some((action) => action.stage === 'review'))

  const noLabel = decide({ ...pr(), labels: [{ name: 'merge-queue' }] }, { ...data, triaged: true })
  assert.ok(noLabel.blockers.includes('Current-head trusted triage missing'))
  assert.ok(!noLabel.actions.some((action) => action.stage === 'review'))
})

test('missing external acceptance defers review action until human core acceptance holds', () => {
  const data = evidence()
  data.review = { eligible: false, changesRequested: [], external: true, trustedBot: false }
  data.accepted = false
  const blocked = decide(pr(), data)
  assert.ok(blocked.blockers.includes('Trusted human external acceptance must be verified'))
  assert.ok(!blocked.actions.some((action) => action.stage === 'review'))

  const readyForReview = decide(pr(), { ...data, accepted: true })
  assert.ok(!readyForReview.blockers.includes('Trusted human external acceptance must be verified'))
  assert.deepEqual(readyForReview.actions.map((action) => action.stage), ['review'])
})

test('trusted bot PRs are exempt from external acceptance but require human core approval', async () => {
  const botPr = { ...pr(), user: { login: MAINTENANCE_BOT, type: 'Bot' } }
  const coreTeam = ['core-human']
  const trustedBots = [MAINTENANCE_BOT, 'open-mercato-assistant[bot]']

  // Another bot with write/admin permission cannot satisfy approval.
  const otherBot = approvalEligibility(
    botPr,
    [review('open-mercato-assistant[bot]', { user: { login: 'open-mercato-assistant[bot]', type: 'Bot' } })],
    { 'open-mercato-assistant[bot]': 'admin' },
    coreTeam,
    trustedBots,
  )
  assert.equal(otherBot.external, false)
  assert.equal(otherBot.trustedBot, true)
  assert.equal(otherBot.eligible, false)

  // Non-core human writer cannot satisfy approval on a trusted-bot PR.
  const nonCoreWriter = approvalEligibility(
    botPr,
    [review('outside-writer')],
    { 'outside-writer': 'write' },
    coreTeam,
    trustedBots,
  )
  assert.equal(nonCoreWriter.external, false)
  assert.equal(nonCoreWriter.trustedBot, true)
  assert.equal(nonCoreWriter.eligible, false)

  // Core human reviewer with write/maintain/admin permission satisfies approval without external acceptance.
  const coreHuman = approvalEligibility(
    botPr,
    [review('core-human')],
    { 'core-human': 'write' },
    coreTeam,
    trustedBots,
  )
  assert.equal(coreHuman.external, false)
  assert.equal(coreHuman.trustedBot, true)
  assert.equal(coreHuman.eligible, true)

  // Verify end-to-end through scan() with target-pinned core-team and trustedBots.
  for (const [reviewerLogin, reviewerType, expectEligible] of [
    ['open-mercato-assistant[bot]', 'Bot', false],
    ['outside-writer', 'User', false],
    ['author', 'User', true],
  ]) {
    const setup = fakeApi({ prOverrides: { user: { login: MAINTENANCE_BOT, type: 'Bot' } } })
    const api = async (path, ...rest) => {
      if (path.includes('/reviews?')) return [review(reviewerLogin, { user: { login: reviewerLogin, type: reviewerType } })]
      return setup.api(path, ...rest)
    }
    const row = (await scan({ api })).results[0]
    assert.equal(row.evidence.review.external, false, reviewerLogin)
    assert.equal(row.evidence.review.trustedBot, true, reviewerLogin)
    assert.equal(row.evidence.accepted, true, reviewerLogin)
    assert.equal(row.evidence.review.eligible, expectEligible, reviewerLogin)
    assert.equal(row.outcome, expectEligible ? 'queued-for-manager-evaluation' : 'preparation-required', reviewerLogin)
  }
})

test('Enterprise Contribution Guard evidence binds to the Enterprise Contribution Guard workflow', async () => {
  const mergeQueueGuardRun = {
    id: 999,
    workflow_id: 99,
    name: 'Merge queue guard',
    path: '.github/workflows/merge-queue-guard.yml',
    head_sha: HEAD,
    check_suite_id: 999,
    status: 'completed',
    conclusion: 'success',
    html_url: 'https://github.com/open-mercato/open-mercato/actions/runs/999',
  }
  const mergeQueueGuardCheck = {
    name: 'guard',
    status: 'completed',
    conclusion: 'success',
    html_url: 'https://github.com/open-mercato/open-mercato/actions/runs/999/job/2',
    check_suite: { id: 999 },
  }

  // Another workflow's successful `guard` job cannot satisfy the Enterprise Contribution Guard check.
  assert.equal(hasEnterpriseGuardSuccess([mergeQueueGuardCheck], [mergeQueueGuardRun], HEAD), false)
  // Unlinked `guard` job without the Enterprise Contribution Guard workflow run cannot satisfy it.
  assert.equal(hasEnterpriseGuardSuccess([check()], [], HEAD), false)
  // Failed or skipped Enterprise Contribution Guard run cannot be bypassed by another workflow's `guard`.
  assert.equal(
    hasEnterpriseGuardSuccess([mergeQueueGuardCheck], [mergeQueueGuardRun, guardRun({ conclusion: 'skipped' })], HEAD),
    false,
  )
  // A `guard` check bound to the Enterprise Contribution Guard workflow run satisfies the gate.
  assert.equal(hasEnterpriseGuardSuccess([check()], [guardRun()], HEAD), true)

  // Verify end-to-end through scan().
  const setup = fakeApi()
  const api = async (path, ...rest) => {
    if (path.includes('/check-runs?')) return [mergeQueueGuardCheck]
    if (path.includes('/actions/runs?')) return path.includes(`head_sha=${HEAD}`) ? [mergeQueueGuardRun] : []
    return setup.api(path, ...rest)
  }
  const row = (await scan({ api })).results[0]
  assert.equal(row.outcome, 'preparation-required')
  assert.ok(row.blockers.includes('Enterprise Contribution Guard success missing'))
  assert.equal(row.managerHandoff, undefined)
})

test('scan marks top-level completeness false on per-PR read errors and failed reconciliations', async () => {
  const setup = fakeApi()
  const readFailApi = async (path, ...rest) => {
    if (path.includes('/reviews?')) throw new Error('502 Bad Gateway')
    return setup.api(path, ...rest)
  }
  const readFailReport = await scan({ api: readFailApi })
  assert.equal(readFailReport.results[0].outcome, 'read-error')
  assert.equal(readFailReport.results[0].managerHandoff, undefined)
  assert.equal(readFailReport.traversalComplete, true)
  assert.equal(readFailReport.evidenceComplete, false)
  assert.equal(readFailReport.complete, false)

  const reconcileFailApi = async (path, ...rest) => {
    if (path === '/pulls/99') throw new Error('500 Internal Server Error')
    return setup.api(path, ...rest)
  }
  const reconcileFailReport = await scan({ api: reconcileFailApi, state: { previousSelected: [99] } })
  assert.deepEqual(reconcileFailReport.reconciled, [{ number: 99, outcome: 'reconciliation-unknown' }])
  assert.equal(reconcileFailReport.traversalComplete, true)
  assert.equal(reconcileFailReport.evidenceComplete, false)
  assert.equal(reconcileFailReport.complete, false)
})
