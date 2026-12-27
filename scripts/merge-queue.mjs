import { parseCoreTeamLogins, parseTrustedBots, parseTrustedTriageAuthors, isTrustedTriageAuthor, isBotUser, verifyEffectiveAcceptance } from './ci/pr-triage-labels.mts'
import { randomUUID } from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync, mkdirSync, renameSync, realpathSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

export const REPOSITORY = 'open-mercato/open-mercato'
export const MAINTENANCE_BOT = 'open-mercato-maintenance[bot]'
export const ENTERPRISE_GUARD_WORKFLOW_PATH = '.github/workflows/enterprise-contribution-guard.yml'
export const ENTERPRISE_GUARD_WORKFLOW_NAME = 'Enterprise Contribution Guard'
const DEFAULT_TRUSTED_BOTS = [MAINTENANCE_BOT, 'open-mercato-assistant[bot]', 'dependabot[bot]']
const normalize = (value) => String(value ?? '').toLowerCase()
const compareLabels = (left, right) => left < right ? -1 : left > right ? 1 : 0
const labelsOf = (pr) => pr.labels.map((label) => typeof label === 'string' ? label : label.name)

export function hasEnterpriseGuardSuccess(headChecks = [], runs = [], headSha = null) {
  const guardRuns = (runs ?? []).filter((run) =>
    run.path === ENTERPRISE_GUARD_WORKFLOW_PATH &&
    run.name === ENTERPRISE_GUARD_WORKFLOW_NAME &&
    (!headSha || run.head_sha === headSha) &&
    run.status === 'completed' &&
    run.conclusion === 'success'
  )
  if (!guardRuns.length) return false
  return (headChecks ?? []).some((check) => {
    if (check.name !== 'guard' || check.status !== 'completed' || check.conclusion !== 'success') return false
    const url = check.html_url ?? check.details_url ?? ''
    const suiteId = check.check_suite?.id
    return guardRuns.some((run) => {
      const hasSuite = suiteId !== undefined && run.check_suite_id !== undefined
      const runPrefix = typeof run.html_url === 'string' && run.html_url.length > 0 ? `${run.html_url}/job/` : null
      const runIdText = run.id !== undefined && /^\d+$/.test(String(run.id)) ? String(run.id) : null
      const hasUrl = Boolean(url && (runPrefix || runIdText))
      if (!hasSuite && !hasUrl) return false
      if (hasSuite && suiteId !== run.check_suite_id) return false
      if (hasUrl) {
        const matchesPrefix = Boolean(runPrefix && url.startsWith(runPrefix))
        const matchesRunId = Boolean(runIdText && new RegExp(`/actions/runs/${runIdText}/job/\\d+(?:$|[?#])`).test(url))
        if (!matchesPrefix && !matchesRunId) return false
      }
      return true
    })
  })
}

export function canonicalTriage(comments, head, coreTeam, trustedAuthors) {
  const headers = ['🤖 `om-triage-pr` — 🏷️ triage', '🤖 om-triage-pr — 🏷️ triage']
  return comments.some((comment) => {
    if (!isTrustedTriageAuthor(comment.user, coreTeam, trustedAuthors)) return false
    const lines = (comment.body ?? '').trimEnd().split(/\r?\n/)
    if (!headers.includes(lines[0])) return false
    const marker = /^CI-Triage-Head: ([0-9a-f]{40})$/i.exec(lines.at(-1))
    let fence = null
    let htmlComment = false
    for (const line of lines.slice(0, -1)) {
      const token = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1]
      if (!htmlComment && token && !fence) fence = token
      else if (token && fence && token[0] === fence[0] && token.length >= fence.length && /^ {0,3}(?:`{3,}|~{3,})[ \t]*$/.test(line)) fence = null
      if (!fence) for (const match of line.matchAll(/<!--|--!?>/g)) htmlComment = match[0] === '<!--'
    }
    return !fence && !htmlComment && /^[0-9a-f]{40}$/i.test(head) && marker?.[1].toLowerCase() === head.toLowerCase()
  })
}

async function readClaim(api, number) {
  try {
    const refs = await api(`/git/matching-refs/om-locks/pr-${number}`)
    if (!Array.isArray(refs)) throw new Error('Invalid claim ref list')
    const matches = refs.filter((entry) => entry.ref === `refs/om-locks/pr-${number}`)
    if (!matches.length) return { status: 'absent' }
    if (matches.length !== 1 || matches[0].object?.type !== 'commit' || !/^[0-9a-f]{40}$/.test(matches[0].object.sha)) throw new Error('Malformed claim ref')
    const sha = matches[0].object.sha
    const commit = await api(`/git/commits/${sha}`)
    if (!commit.message?.startsWith('om-claim-v1\n')) throw new Error('Malformed claim metadata')
    const claim = JSON.parse(commit.message.slice('om-claim-v1\n'.length))
    if (claim.repo !== REPOSITORY || claim.kind !== 'pr' || claim.item !== String(number) || typeof claim.runId !== 'string' || !claim.runId || typeof claim.actor !== 'string' || !claim.actor || !Number.isFinite(Date.parse(commit.committer?.date))) throw new Error('Unverified claim metadata')
    return { status: 'held', ref: matches[0].ref, sha, runId: claim.runId, actor: claim.actor }
  } catch { return { status: 'unknown' } }
}

export async function selectQueue(page, limit = 10) {
  const candidates = []
  for (let index = 1; index <= 1000; index += 1) {
    const rows = await page(index)
    candidates.push(...rows.filter((pr) => pr.state === 'open' && labelsOf(pr).includes('merge-queue')))
    if (rows.length < 100) {
      return [...new Map(candidates.map((pr) => [pr.number, pr])).values()]
        .sort((left, right) => Date.parse(left.created_at) - Date.parse(right.created_at) || left.number - right.number)
        .slice(0, Math.min(10, limit))
    }
  }
  throw new Error('Pagination exceeded 1000 pages; no partial selection is permitted')
}

export function approvalEligibility(pr, reviews, permissions, coreTeam, trustedBots = DEFAULT_TRUSTED_BOTS) {
  const coreSet = new Set([...coreTeam].map(normalize))
  const trustedBotSet = new Set([...trustedBots].map(normalize))
  const authorLogin = normalize(pr.user?.login)
  const latest = new Map()
  for (const review of [...reviews].sort((left, right) => left.id - right.id)) {
    const login = normalize(review.user?.login)
    if (!login) continue
    if (review.state !== 'COMMENTED' && review.state !== 'PENDING') latest.set(login, review)
  }
  const changesRequested = [...latest.values()].filter((review) => review.state === 'CHANGES_REQUESTED')
  const approvals = [...latest.values()].filter((review) => {
    const login = normalize(review.user?.login)
    return review.state === 'APPROVED' && review.commit_id === pr.head.sha &&
      login !== authorLogin && login !== normalize(MAINTENANCE_BOT) &&
      ['write', 'maintain', 'admin'].includes(permissions[login])
  })
  const trustedBot = trustedBotSet.has(authorLogin)
  const external = !coreSet.has(authorLogin) && !trustedBot
  const isHumanReviewer = (review) => review.user?.type === 'User' && !isBotUser(review.user)
  const eligible = approvals.some((review) => {
    if (trustedBot) return isHumanReviewer(review) && coreSet.has(normalize(review.user?.login))
    if (external) return isHumanReviewer(review)
    return true
  })
  return { approvals, changesRequested, external, trustedBot, eligible }
}

export function classifyCi(head, target, headChecks, targetChecks, proofs = []) {
  if (!headChecks.length) return { state: 'unknown', failures: [], reason: 'No current-head checks reported' }
  const failures = []
  let pending = false
  for (const check of headChecks) {
    if (check.status !== 'completed') { pending = true; continue }
    if (['success', 'neutral', 'skipped'].includes(check.conclusion)) continue
    const proof = proofs.find((entry) => entry.head === head && entry.target === target &&
      ['failure', 'error'].includes(check.conclusion) && entry.name === check.name && entry.headUrl === check.html_url && entry.targetUrl &&
      targetChecks.some((baseline) => baseline.name === check.name && baseline.html_url === entry.targetUrl &&
        baseline.status === 'completed' && baseline.conclusion === check.conclusion) &&
      entry.diagnostic && entry.rootCause && entry.sameContext === true && entry.unchangedDependencies === true &&
      entry.diffReviewed === true && entry.attribution === 'unrelated' && entry.evidenceUrl)
    failures.push({ name: check.name, head, target, headUrl: check.html_url,
      attribution: proof ? 'documented-unrelated' : 'unknown-or-pr-caused', proof: proof ?? null,
      baselineCandidates: targetChecks.filter((baseline) => baseline.name === check.name).map((baseline) => ({ name: baseline.name, conclusion: baseline.conclusion, url: baseline.html_url })) })
  }
  return { state: pending ? 'pending' : failures.some((failure) => !failure.proof) ? 'blocked' : failures.length ? 'manager-host-rules-required' : 'passed', failures }
}

export function decide(pr, evidence) {
  const blockers = []
  const actions = []
  const labels = labelsOf(pr)
  if (pr.merged) return { outcome: 'merged', blockers, actions }
  if (pr.state !== 'open' || !labels.includes('merge-queue')) return { outcome: 'left-queue', blockers, actions }
  if (pr.draft) return { outcome: 'draft', blockers: ['Draft: author must mark ready; no conversion or replacement'], actions }
  if (evidence.claimed) return { outcome: 'claimed-elsewhere', blockers: ['Existing claim/reservation; do not take over'], actions }
  for (const label of ['blocked', 'do-not-merge', 'qa-failed', 'changes-requested', 'qa', 'in-progress', 'automerge-blocked']) {
    if (labels.includes(label)) blockers.push(`Label: ${label}`)
  }
  if (blockers.length) return { outcome: 'blocked', blockers, actions }
  const hasCurrentHeadTriage = labels.includes('triaged') && Boolean(evidence.triaged)
  const hasExternalAcceptance = !evidence.review.external || Boolean(evidence.accepted)
  if (!hasCurrentHeadTriage) blockers.push('Current-head trusted triage missing')
  if (!hasExternalAcceptance) blockers.push('Trusted human external acceptance must be verified')
  if (evidence.review.changesRequested.length) blockers.push('Outstanding changes requested')
  if (!evidence.review.eligible) {
    blockers.push('Qualifying current-head non-maintenance approval missing')
    if (hasCurrentHeadTriage && hasExternalAcceptance) {
      actions.push({ stage: 'review', instruction: 'Read actual current diff; use configured eligible publisher only. External and trusted-bot PRs require human approval (core team for trusted bots). Record identity/capability blocker if unavailable.' })
    }
  }
  if (pr.mergeable === false || pr.mergeable_state === 'dirty') {
    blockers.push('Merge conflict')
    actions.push({ stage: pr.head.repo?.full_name !== REPOSITORY && !pr.maintainer_can_modify ? 'author-action' : 'fix', instruction: 'Reuse existing fix task; resolve against actual target preserving contributor work, validate and re-review new head.' })
  } else if (pr.mergeable !== true) blockers.push('Mergeability unknown')
  if (!hasEnterpriseGuardSuccess(evidence.headChecks, evidence.runs, pr.head?.sha)) blockers.push('Enterprise Contribution Guard success missing')
  if (evidence.ci.state !== 'passed') blockers.push(`CI: ${evidence.ci.state}`)
  if (evidence.ci.state === 'blocked') actions.push({ stage: 'ci-investigation', instruction: 'Inspect failed jobs and exact target logs; unknown attribution blocks. Reuse fix task for PR-caused failures.' })
  return { outcome: blockers.length ? 'preparation-required' : 'queued-for-manager-evaluation', blockers, actions }
}

export async function scan({ api, state = {}, scheduler = {}, proofs = [], checkpoint = () => {}, deadline = Infinity }) {
  const selected = await selectQueue((page) => api(`/pulls?state=open&sort=created&direction=asc&per_page=100&page=${page}`))
  const report = { version: 1, reconciled: [], repository: REPOSITORY, project: process.env.CEZ_PROJECT_ID ?? 'open-mercato', at: new Date().toISOString(), selected: selected.map((pr) => pr.number), results: [], githubWrites: 0, traversalComplete: false, evidenceComplete: false, complete: false }
  for (const number of state.previousSelected ?? []) {
    if (selected.some((pr) => pr.number === number)) continue
    try {
      const previous = await api(`/pulls/${number}`)
      report.reconciled.push({ number, head: previous.head.sha, outcome: previous.merged ? 'merged' : previous.state === 'closed' ? 'closed' : labelsOf(previous).includes('merge-queue') ? 'outside-oldest-ten' : 'left-queue' })
    } catch { report.reconciled.push({ number, outcome: 'reconciliation-unknown' }) }
  }
  for (const candidate of selected) {
    if (Date.now() >= deadline) { report.results.push({ number: candidate.number, outcome: 'deadline', blockers: ['Bounded execution ended'] }); continue }
    let row
    try {
      const pr = await api(`/pulls/${candidate.number}`)
      if (pr.draft || pr.merged || pr.state !== 'open' || !labelsOf(pr).includes('merge-queue')) {
        row = { number: pr.number, head: pr.head.sha, ...decide(pr, {}) }
        report.results.push(row)
        checkpoint(report)
        continue
      }
      const claim = await readClaim(api, pr.number)
      if (claim.status !== 'absent') {
        report.results.push({ number: pr.number, head: pr.head.sha, outcome: claim.status === 'held' ? 'claimed-elsewhere' : 'ownership-uncertain', blockers: ['Authoritative claim ref is held or unreadable'], actions: [], claim })
        checkpoint(report)
        continue
      }
      const target = await api(`/commits/${encodeURIComponent(pr.base.ref)}`)
      const coreFile = await api(`/contents/.github/core-team.json?ref=${target.sha}`)
      const configFile = await api(`/contents/.ai/agentic.config.json?ref=${target.sha}`)
      const coreTeamSet = parseCoreTeamLogins(Buffer.from(coreFile.content, 'base64').toString('utf8'))
      const coreTeam = [...coreTeamSet]
      const config = Buffer.from(configFile.content, 'base64').toString('utf8')
      const trustedAuthors = parseTrustedTriageAuthors(config)
      const trustedBots = parseTrustedBots(config)
      const reviews = await api(`/pulls/${pr.number}/reviews?per_page=100`, true)
      const permissions = {}
      for (const review of reviews) {
        const login = normalize(review.user?.login)
        if (!login || login === normalize(MAINTENANCE_BOT) || login === normalize(pr.user?.login) || permissions[login]) continue
        try { permissions[login] = (await api(`/collaborators/${encodeURIComponent(login)}/permission`)).permission } catch { permissions[login] = 'unknown' }
      }
      const collectChecks = async (sha) => {
        const checks = await api(`/commits/${sha}/check-runs?per_page=100&filter=latest`, true, 'check_runs')
        const statuses = await api(`/commits/${sha}/status?per_page=100`, true, 'statuses')
        for (const status of statuses) checks.push({ name: status.context, status: status.state === 'pending' ? 'pending' : 'completed', conclusion: status.state === 'success' ? 'success' : 'failure', html_url: status.target_url })
        const workflows = await api(`/actions/runs?head_sha=${sha}&per_page=100`, true, 'workflow_runs')
        const latest = new Map()
        for (const run of workflows.filter((entry) => entry.head_sha === sha).sort((left, right) => right.id - left.id || (right.run_attempt ?? 1) - (left.run_attempt ?? 1))) {
          const key = run.workflow_id ?? run.path ?? run.name
          if (!latest.has(key)) latest.set(key, run)
        }
        const runs = [...latest.values()]
        for (const run of runs.filter((entry) => entry.status !== 'completed' || !['success', 'neutral', 'skipped'].includes(entry.conclusion))) checks.push({ name: run.name, status: run.status, conclusion: run.conclusion, html_url: run.html_url })
        return { checks, runs }
      }
      const { checks: headChecks, runs } = await collectChecks(pr.head.sha)
      const { checks: targetChecks, runs: targetRuns } = await collectChecks(target.sha)
      const comments = await api(`/issues/${pr.number}/comments?per_page=100`, true)
      const triaged = canonicalTriage(comments, pr.head.sha, coreTeamSet, trustedAuthors)
      const claimed = labelsOf(pr).includes('in-progress') || pr.assignees?.length > 0 ||
        scheduler.activePrs?.some((entry) => entry.number === pr.number && (entry.reservation || entry.instanceId))
      const review = approvalEligibility(pr, reviews, permissions, coreTeamSet, trustedBots)
      const ci = classifyCi(pr.head.sha, target.sha, headChecks, targetChecks, proofs)
      const events = review.external ? await api(`/issues/${pr.number}/events?per_page=100`, true) : []
      const acceptance = events.filter((event) => ['labeled', 'unlabeled'].includes(event.event) && event.label?.name === 'human-triage-accepted').at(-1)
      const accepted = !review.external || (labelsOf(pr).includes('human-triage-accepted') && acceptance?.event === 'labeled' && acceptance.actor?.type === 'User' && verifyEffectiveAcceptance(events, coreTeamSet).verified)
      const triageComments = comments.filter((comment) => canonicalTriage([comment], pr.head.sha, coreTeamSet, trustedAuthors)).map((comment) => ({ id: comment.id, author: comment.user?.login ?? 'unknown' }))
      const evidence = { policySha: target.sha, triageComments, review, ci, triaged, accepted, claimed, headChecks, targetChecks, runs, targetRuns }
      const decision = decide(pr, evidence)
      const fresh = await api(`/pulls/${pr.number}`)
      const freshTarget = await api(`/commits/${encodeURIComponent(pr.base.ref)}`)
      const stale = fresh.base.ref !== pr.base.ref || JSON.stringify(fresh.assignees) !== JSON.stringify(pr.assignees) || fresh.head.sha !== pr.head.sha || freshTarget.sha !== target.sha || fresh.state !== pr.state || fresh.draft !== pr.draft || JSON.stringify(labelsOf(fresh).sort(compareLabels)) !== JSON.stringify(labelsOf(pr).sort(compareLabels))
      const freshClaim = await readClaim(api, pr.number)
      row = { number: pr.number, url: pr.html_url, createdAt: pr.created_at, author: pr.user.login, head: pr.head.sha, target: target.sha, targetBranch: pr.base.ref,
        ...decision, evidence, key: `${REPOSITORY}#${pr.number}@${pr.head.sha}:${target.sha}` }
      if (stale) { row.outcome = 'stale-snapshot'; row.blockers.push('Head, target or queue state changed; rerun before acting'); row.actions = [] }
      if (freshClaim.status !== 'absent') { row.outcome = freshClaim.status === 'held' ? 'claimed-elsewhere' : 'ownership-uncertain'; row.blockers.push('Claim ownership changed or is uncertain'); row.actions = [] }
      row.tasks = state.tasks?.[pr.number] ?? {}
      row.actions = row.actions.map((action) => ({ ...action, existingTask: row.tasks[action.stage === 'ci-investigation' ? 'fix' : action.stage] ?? null }))
      const readyForManagerHandoff = !stale && freshClaim.status === 'absent' && !evidence.claimed &&
        (row.outcome === 'queued-for-manager-evaluation' ||
          (row.outcome === 'preparation-required' && row.actions.length === 0 && row.blockers.length === 1 && row.blockers[0] === 'CI: manager-host-rules-required'))
      if (readyForManagerHandoff) row.managerHandoff = { project: report.project, repository: REPOSITORY, pr: pr.number, reviewedHead: review.eligible ? pr.head.sha : null, observedHead: pr.head.sha, targetSha: target.sha, targetBranch: pr.base.ref, eligibility: row.outcome, blockers: row.blockers, evidenceKey: row.key,
        requiredService: 'cez-manager merge', mergeContract: 'OM uses the supported manager service with its user-selected head re-pinning semantics', next: 'OM must read the live head, target, checks, reviews and claims before a deliberate merge request; revalidate changed code when necessary. No merge was attempted.' }
    } catch (error) { row = { number: candidate.number, outcome: 'read-error', blockers: [error.message], actions: [] } }
    report.results.push(row)
    checkpoint(report)
  }
  const traversalComplete = report.results.length === report.selected.length && !report.results.some((row) => row.outcome === 'deadline') && Date.now() < deadline
  const evidenceComplete = traversalComplete &&
    !report.results.some((row) => row.outcome === 'read-error') &&
    !report.reconciled.some((entry) => entry.outcome === 'reconciliation-unknown')
  report.traversalComplete = traversalComplete
  report.evidenceComplete = evidenceComplete
  report.complete = evidenceComplete
  return report
}

function canonicalPath(value) {
  try { return realpathSync(resolve(value)) } catch { return resolve(value) }
}
function command(binary, args, timeout = 30000) {
  return execFileSync(binary, args, { encoding: 'utf8', timeout, maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}
function readJson(path, fallback) {
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch (error) { if (error.code === 'ENOENT') return fallback; throw error }
}
function atomicJson(path, value) {
  mkdirSync(dirname(path), { recursive: true })
  const temporary = `${path}.${process.pid}.tmp`
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
  renameSync(temporary, path)
}

export async function main(args = process.argv.slice(2)) {
  const options = { dryRun: false, stateDir: null, output: null, proofs: null, recordTask: null }
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === '--dry-run') options.dryRun = true
    else if (['--state-dir', '--output', '--proofs', '--record-task'].includes(arg) && args[index + 1]) {
      options[{ '--state-dir': 'stateDir', '--output': 'output', '--proofs': 'proofs', '--record-task': 'recordTask' }[arg]] = args[++index]
    } else throw new Error(`Unknown or incomplete argument: ${arg}`)
  }
  const common = canonicalPath(command('git', ['rev-parse', '--git-common-dir']))
  const primary = command('git', ['worktree', 'list', '--porcelain']).split('\n')[0].replace(/^worktree /, '')
  const meta = resolve(primary, '.ai/meta')
  mkdirSync(meta, { recursive: true })
  if (!process.env.OM_QUEUE_LOCKED) {
    const child = spawnSync('flock', ['-n', '-E', '75', resolve(meta, 'merge-buddy.lock'), process.execPath, fileURLToPath(import.meta.url), ...args], { stdio: 'inherit', timeout: 900000, env: { ...process.env, OM_QUEUE_LOCKED: common } })
    if (child.error) throw child.error
    process.exitCode = child.status ?? 1
    return
  }
  if (canonicalPath(process.env.OM_QUEUE_LOCKED) !== common) throw new Error('Lock belongs to another repository')
  const stateDir = resolve(options.stateDir ?? resolve(meta, 'oldest-merge-queue'))
  const output = resolve(options.output ?? resolve(stateDir, options.dryRun ? 'dry-run.json' : 'report.json'))
  const stateFile = resolve(stateDir, 'state.json')
  const state = readJson(stateFile, { version: 1, repository: REPOSITORY, tasks: {} })
  if (state.version !== 1 || state.repository !== REPOSITORY) throw new Error('State schema/repository mismatch')
  if (options.recordTask) {
    if (options.dryRun) throw new Error('Dry-run cannot record tasks')
    const match = /^(\d+):(review|fix):([a-zA-Z0-9-]+)$/.exec(options.recordTask)
    if (!match) throw new Error('Use --record-task PR:review|fix:run-id')
    state.tasks[match[1]] ??= {}
    if (state.tasks[match[1]][match[2]] && state.tasks[match[1]][match[2]] !== match[3]) throw new Error('Existing task must be reused; refusing replacement')
    state.tasks[match[1]][match[2]] = match[3]
    atomicJson(stateFile, state)
    return
  }
  const deadline = Date.now() + 840000
  const api = async (path, paginate = false, collection = null) => {
    if (Date.now() >= deadline) throw new Error('Execution deadline exceeded')
    const argv = ['api', '--method', 'GET', `/repos/${REPOSITORY}${path}`]
    if (paginate) argv.push('--paginate', '--slurp')
    const value = JSON.parse(command('gh', argv, Math.min(30000, Math.max(1, deadline - Date.now()))))
    return paginate ? value.flatMap((page) => collection ? page[collection] : page) : value
  }
  const scheduler = readJson(resolve(meta, 'merge-buddy.json'), {})
  if (scheduler.repository && scheduler.repository !== REPOSITORY) throw new Error('Foreign scheduler repository')
  const archive = resolve(stateDir, 'runs', `${new Date().toISOString().replaceAll(':', '-')}-${randomUUID()}.json`)
  const save = (value) => {
    atomicJson(output, value)
    if (!options.dryRun) atomicJson(archive, value)
  }
  const report = await scan({ api, state, scheduler, proofs: options.proofs ? readJson(resolve(options.proofs), []) : [], deadline,
    checkpoint: (partial) => save({ ...partial, dryRun: options.dryRun, traversalComplete: false, evidenceComplete: false, complete: false }) })
  report.dryRun = options.dryRun
  report.lock = { protocol: 'merge-buddy.lock OS flock', scope: 'snapshot only; preparation workers MUST acquire fenced reservations and tracker claims before writes' }
  save(report)
  const unresolvedReconciliations = report.reconciled.filter((entry) => entry.outcome === 'reconciliation-unknown').map((entry) => entry.number)
  const previousSelected = [...new Set([...report.selected, ...unresolvedReconciliations])]
  if (!options.dryRun) atomicJson(stateFile, { ...state, lastReport: archive, lastRun: report.at, previousSelected })
  console.log(JSON.stringify({ report: output, complete: report.complete, traversalComplete: report.traversalComplete, evidenceComplete: report.evidenceComplete, selected: report.selected, results: report.results.map(({ number, outcome, blockers, actions }) => ({ number, outcome, blockers, actions })), githubWrites: 0 }))
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error(`merge-queue: ${error.message}`); process.exitCode = 1 })
}
