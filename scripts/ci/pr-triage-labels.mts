// Manages the PR triage and external-acceptance lifecycle labels:
// - `needs-triage`: added when an external PR opens, reopens, or is marked ready
//   unless `human-triage-accepted` has verified non-bot core-team provenance (if an
//   unverified `human-triage-accepted` label is present, it is removed and `needs-triage`
//   is added).
// - `triaged`: removed on `synchronize` (including same-repo `stabilize/` branches) unless
//   a trusted triage comment's `CI-Triage-Head` already matches the live PR head SHA.
// - `human-triage-accepted`: when applied by a human listed in `.github/core-team.json`,
//   removes `needs-triage`; otherwise removes `human-triage-accepted` again and comments why.
//
// Wired up by `.github/workflows/pr-triage-labels.yml`. `decide()` is the pure rule exercised
// by `scripts/__tests__/pr-triage-labels.test.ts`; `run()` is the only part that calls the
// GitHub API.

export const NEEDS_TRIAGE_LABEL = 'needs-triage'
export const HUMAN_TRIAGE_ACCEPTED_LABEL = 'human-triage-accepted'
export const TRIAGED_LABEL = 'triaged'
export const STABILIZE_BRANCH_PREFIX = 'stabilize/'

const TRIAGE_HEAD_LINE_PATTERN = /^CI-Triage-Head:\s*([0-9a-f]{40})\s*$/gim

export type TriageUser = {
  login?: string
  type?: string
}

export type TriagePullRequest = {
  number: number
  draft?: boolean
  user?: TriageUser | null
  head?: {
    ref?: string
    sha?: string
    repo?: {
      full_name?: string
    } | null
  }
}

export type TriageRepo = {
  owner: string
  repo: string
}

export type TriageComment = {
  user?: TriageUser | null
  body?: string | null
}

export type TriageIssueEvent = {
  event?: string
  label?: { name?: string } | null
  actor?: TriageUser | null
}

export type AcceptanceVerification =
  | { verified: true; actor: string }
  | { verified: false; actor?: string }

export type TriageDecision =
  | { kind: 'skip'; reason: string }
  | { kind: 'noop'; reason: string }
  | { kind: 'add-label'; label: string; reason: string }
  | { kind: 'remove-label'; label: string; reason: string }
  | { kind: 'reject-accepted'; label: string; actor: string; addNeedsTriage?: boolean; reason: string }

export type DecideInput = {
  action?: string
  pullRequest?: TriagePullRequest
  labelName?: string
  labels: readonly string[]
  coreTeam: ReadonlySet<string>
  trustedBots?: ReadonlySet<string>
  repo: TriageRepo
  currentHeadTriaged?: boolean
  acceptanceVerification?: AcceptanceVerification
}

export function parseCoreTeamLogins(raw: string): Set<string> {
  const parsed = JSON.parse(raw) as { logins?: unknown }
  if (!Array.isArray(parsed.logins)) {
    throw new Error('core-team.json must contain a logins array')
  }
  const logins = new Set<string>()
  for (const entry of parsed.logins) {
    if (typeof entry !== 'string' || entry.trim().length === 0) {
      throw new Error('core-team.json logins must be non-empty strings')
    }
    logins.add(entry.trim().toLowerCase())
  }
  return logins
}

export function parseTrustedBots(raw: string): Set<string> {
  const parsed = JSON.parse(raw) as { prTriage?: { trustedBots?: unknown } }
  const rawBots = parsed.prTriage?.trustedBots
  if (rawBots === undefined) return new Set<string>()
  if (!Array.isArray(rawBots)) {
    throw new Error('agentic.config.json prTriage.trustedBots must be an array')
  }
  const bots = new Set<string>()
  for (const entry of rawBots) {
    if (typeof entry !== 'string' || entry.trim().length === 0) {
      throw new Error('agentic.config.json prTriage.trustedBots entries must be non-empty strings')
    }
    bots.add(entry.trim().toLowerCase())
  }
  return bots
}

export function parseTrustedTriageAuthors(raw: string): Set<string> {
  const parsed = JSON.parse(raw) as { humanQaPolicy?: { trustedTriageAuthors?: unknown } }
  const rawAuthors = parsed.humanQaPolicy?.trustedTriageAuthors
  if (rawAuthors === undefined) return new Set<string>()
  if (!Array.isArray(rawAuthors)) {
    throw new Error('agentic.config.json humanQaPolicy.trustedTriageAuthors must be an array')
  }
  const authors = new Set<string>()
  for (const entry of rawAuthors) {
    if (typeof entry !== 'string' || entry.trim().length === 0) {
      throw new Error('agentic.config.json humanQaPolicy.trustedTriageAuthors entries must be non-empty strings')
    }
    const lowered = entry.trim().toLowerCase()
    authors.add(lowered.endsWith('[bot]') ? lowered : `${lowered}[bot]`)
  }
  return authors
}

export function isBotUser(user?: TriageUser | null): boolean {
  if (!user) return false
  if (user.type === 'Bot') return true
  return typeof user.login === 'string' && user.login.toLowerCase().endsWith('[bot]')
}

export function isCoreTeamLogin(login: string | undefined, coreTeam: ReadonlySet<string>): boolean {
  return typeof login === 'string' && login.length > 0 && coreTeam.has(login.toLowerCase())
}

export function isValidHumanAcceptor(user: TriageUser | null | undefined, coreTeam: ReadonlySet<string>): boolean {
  return !isBotUser(user) && isCoreTeamLogin(user?.login, coreTeam)
}

export function isTrustedBotLogin(login: string | undefined, trustedBots?: ReadonlySet<string>): boolean {
  return Boolean(trustedBots && typeof login === 'string' && login.length > 0 && trustedBots.has(login.toLowerCase()))
}

export function isSameRepoStabilizeBranch(pullRequest: TriagePullRequest, repo: TriageRepo): boolean {
  const headRef = pullRequest.head?.ref ?? ''
  if (!headRef.startsWith(STABILIZE_BRANCH_PREFIX)) return false
  const headRepoFullName = pullRequest.head?.repo?.full_name?.toLowerCase()
  const baseRepoFullName = `${repo.owner}/${repo.repo}`.toLowerCase()
  return headRepoFullName === baseRepoFullName
}

export function extractTriageHeadSha(body: string | null | undefined): string | null {
  if (typeof body !== 'string' || body.length === 0) return null
  let matched: string | null = null
  for (const match of body.matchAll(TRIAGE_HEAD_LINE_PATTERN)) {
    matched = match[1].toLowerCase()
  }
  return matched
}

export function isTrustedTriageAuthor(
  user: TriageUser | null | undefined,
  coreTeam: ReadonlySet<string>,
  trustedTriageAuthors?: ReadonlySet<string>,
): boolean {
  const login = user?.login?.toLowerCase()
  if (!login) return false
  if (isValidHumanAcceptor(user, coreTeam)) return true
  if (user?.type !== 'Bot' || !login.endsWith('[bot]')) return false
  return Boolean(trustedTriageAuthors?.has(login))
}

export function hasTrustedTriageForHead(
  comments: readonly TriageComment[],
  liveHeadSha: string | undefined,
  coreTeam: ReadonlySet<string>,
  trustedTriageAuthors?: ReadonlySet<string>,
): boolean {
  if (typeof liveHeadSha !== 'string' || !/^[0-9a-f]{40}$/i.test(liveHeadSha)) return false
  const normalizedHead = liveHeadSha.toLowerCase()
  for (const comment of comments) {
    if (!isTrustedTriageAuthor(comment.user, coreTeam, trustedTriageAuthors)) continue
    if (extractTriageHeadSha(comment.body) === normalizedHead) return true
  }
  return false
}

export function verifyEffectiveAcceptance(
  events: readonly TriageIssueEvent[],
  coreTeam: ReadonlySet<string>,
): AcceptanceVerification {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const entry = events[i]
    if (entry.label?.name !== HUMAN_TRIAGE_ACCEPTED_LABEL) continue
    if (entry.event === 'unlabeled') {
      return { verified: false }
    }
    if (entry.event === 'labeled') {
      if (isValidHumanAcceptor(entry.actor, coreTeam) && entry.actor?.login) {
        return { verified: true, actor: entry.actor.login }
      }
      return { verified: false, actor: entry.actor?.login }
    }
  }
  return { verified: false }
}

export function formatUnauthorizedAcceptanceComment(actor: string): string {
  if (!actor || actor === 'unknown') {
    return `Removed \`${HUMAN_TRIAGE_ACCEPTED_LABEL}\`: no verified human acceptance event from a login listed in \`.github/core-team.json\` was found (see \`.ai/docs/pr-workflow.md\`).`
  }
  return `Removed \`${HUMAN_TRIAGE_ACCEPTED_LABEL}\` (added by @${actor}): only a human listed in \`.github/core-team.json\` may record the acceptance decision (see \`.ai/docs/pr-workflow.md\`).`
}

export function decide({
  action,
  pullRequest,
  labelName,
  labels,
  coreTeam,
  trustedBots,
  repo,
  currentHeadTriaged,
  acceptanceVerification,
}: DecideInput): TriageDecision {
  if (!pullRequest) {
    return { kind: 'skip', reason: 'not a pull request event' }
  }

  if (action === 'opened' || action === 'reopened' || action === 'ready_for_review' || action === 'unlabeled') {
    if (isSameRepoStabilizeBranch(pullRequest, repo)) {
      return { kind: 'skip', reason: 'same-repository stabilize/ branch' }
    }
    if (pullRequest.draft) {
      return { kind: 'skip', reason: 'pull request is a draft' }
    }
    const author = pullRequest.user?.login
    if (isCoreTeamLogin(author, coreTeam)) {
      return { kind: 'noop', reason: `author @${author} is in .github/core-team.json` }
    }
    if (isTrustedBotLogin(author, trustedBots)) {
      return { kind: 'noop', reason: `author @${author} is in prTriage.trustedBots` }
    }
    if (labels.includes(HUMAN_TRIAGE_ACCEPTED_LABEL)) {
      if (action === 'unlabeled') {
        return { kind: 'noop', reason: `${HUMAN_TRIAGE_ACCEPTED_LABEL} is present after the removal event` }
      }
      if (acceptanceVerification?.verified) {
        return {
          kind: 'noop',
          reason: `PR already carries verified ${HUMAN_TRIAGE_ACCEPTED_LABEL} by @${acceptanceVerification.actor}`,
        }
      }
      return {
        kind: 'reject-accepted',
        label: HUMAN_TRIAGE_ACCEPTED_LABEL,
        actor: acceptanceVerification?.actor ?? 'unknown',
        addNeedsTriage: !labels.includes(NEEDS_TRIAGE_LABEL),
        reason: acceptanceVerification?.actor
          ? `${HUMAN_TRIAGE_ACCEPTED_LABEL} was applied by unauthorized actor @${acceptanceVerification.actor}`
          : `${HUMAN_TRIAGE_ACCEPTED_LABEL} lacks verified human acceptance provenance`,
      }
    }
    if (labels.includes(NEEDS_TRIAGE_LABEL)) {
      return { kind: 'noop', reason: `PR already carries ${NEEDS_TRIAGE_LABEL}` }
    }
    return {
      kind: 'add-label',
      label: NEEDS_TRIAGE_LABEL,
      reason: `external author @${author ?? 'unknown'} without ${HUMAN_TRIAGE_ACCEPTED_LABEL}`,
    }
  }

  if (action === 'synchronize') {
    if (!labels.includes(TRIAGED_LABEL)) {
      return { kind: 'noop', reason: `PR does not carry ${TRIAGED_LABEL}` }
    }
    if (currentHeadTriaged) {
      return {
        kind: 'noop',
        reason: `${TRIAGED_LABEL} already matches the live head via a trusted triage comment`,
      }
    }
    return {
      kind: 'remove-label',
      label: TRIAGED_LABEL,
      reason: 'live head does not have a matching trusted triage comment (synchronize)',
    }
  }

  if (action === 'labeled') {
    if (labelName !== HUMAN_TRIAGE_ACCEPTED_LABEL) {
      return { kind: 'noop', reason: `label ${labelName ?? '(unknown)'} is not ${HUMAN_TRIAGE_ACCEPTED_LABEL}` }
    }
    if (!labels.includes(HUMAN_TRIAGE_ACCEPTED_LABEL)) {
      return { kind: 'noop', reason: `${HUMAN_TRIAGE_ACCEPTED_LABEL} is no longer present` }
    }
    if (acceptanceVerification?.verified) {
      if (!labels.includes(NEEDS_TRIAGE_LABEL)) {
        return { kind: 'noop', reason: `${NEEDS_TRIAGE_LABEL} is not present` }
      }
      return {
        kind: 'remove-label',
        label: NEEDS_TRIAGE_LABEL,
        reason: `${HUMAN_TRIAGE_ACCEPTED_LABEL} applied by core-team member @${acceptanceVerification.actor}`,
      }
    }
    return {
      kind: 'reject-accepted',
      label: HUMAN_TRIAGE_ACCEPTED_LABEL,
      actor: acceptanceVerification?.actor ?? 'unknown',
      addNeedsTriage:
        !labels.includes(NEEDS_TRIAGE_LABEL) &&
        !pullRequest.draft &&
        !isSameRepoStabilizeBranch(pullRequest, repo) &&
        !isCoreTeamLogin(pullRequest.user?.login, coreTeam) &&
        !isTrustedBotLogin(pullRequest.user?.login, trustedBots),
      reason: `${HUMAN_TRIAGE_ACCEPTED_LABEL} lacks verified human acceptance provenance`,
    }
  }

  return { kind: 'noop', reason: `unhandled action ${action ?? '(none)'}` }
}

type IssueParams = { owner: string; repo: string; issue_number: number }
type PullParams = { owner: string; repo: string; pull_number: number }

export type TriageGithub = {
  rest: {
    pulls: {
      get(params: PullParams): Promise<{ data: { head?: { sha?: string } } }>
    }
    issues: {
      listLabelsOnIssue(params: IssueParams & { per_page: number }): Promise<{ data: Array<{ name: string }> }>
      listComments(params: IssueParams & { per_page: number; page?: number }): Promise<{ data: TriageComment[] }>
      listEvents(params: IssueParams & { per_page: number; page?: number }): Promise<{ data: TriageIssueEvent[] }>
      addLabels(params: IssueParams & { labels: string[] }): Promise<unknown>
      removeLabel(params: IssueParams & { name: string }): Promise<unknown>
      createComment(params: IssueParams & { body: string }): Promise<unknown>
    }
  }
}

export type TriageContext = {
  repo: TriageRepo
  payload: {
    action?: string
    label?: { name?: string }
    pull_request?: TriagePullRequest
    sender?: TriageUser | null
  }
}

export type TriageCore = {
  info(message: string): void
}

export type TriageRunOptions = {
  github: TriageGithub
  context: TriageContext
  core: TriageCore
  coreTeam: ReadonlySet<string>
  trustedBots?: ReadonlySet<string>
  trustedTriageAuthors?: ReadonlySet<string>
  maxPages?: number
}

function isNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { status?: unknown }).status === 404
}

export type PagedResult<T> = {
  items: T[]
  truncated: boolean
}

export async function listAllPages<T>(
  fetchPage: (page: number) => Promise<{ data: T[] }>,
  maxPages = 20,
): Promise<PagedResult<T>> {
  const items: T[] = []
  for (let page = 1; page <= maxPages; page += 1) {
    const { data } = await fetchPage(page)
    items.push(...data)
    if (data.length < 100) return { items, truncated: false }
  }
  return { items, truncated: true }
}

export async function run({
  github,
  context,
  core,
  coreTeam,
  trustedBots,
  trustedTriageAuthors,
  maxPages,
}: TriageRunOptions): Promise<TriageDecision> {
  const { action, label, pull_request: pullRequest } = context.payload
  const repo = context.repo

  if (!pullRequest) {
    const decision: TriageDecision = { kind: 'skip', reason: 'not a pull request event' }
    core.info(`Skipping: ${decision.reason}`)
    return decision
  }
  if ((action === 'labeled' || action === 'unlabeled') && label?.name !== HUMAN_TRIAGE_ACCEPTED_LABEL) {
    const decision: TriageDecision = {
      kind: 'noop',
      reason: `label ${label?.name ?? '(unknown)'} is not ${HUMAN_TRIAGE_ACCEPTED_LABEL}`,
    }
    core.info(`#${pullRequest.number}: noop (${decision.reason})`)
    return decision
  }
  if (action === 'opened' || action === 'reopened' || action === 'ready_for_review' || action === 'unlabeled') {
    if (isSameRepoStabilizeBranch(pullRequest, repo)) {
      const decision: TriageDecision = { kind: 'skip', reason: 'same-repository stabilize/ branch' }
      core.info(`#${pullRequest.number}: skipping (${decision.reason})`)
      return decision
    }
    if (pullRequest.draft) {
      const decision: TriageDecision = { kind: 'skip', reason: 'pull request is a draft' }
      core.info(`#${pullRequest.number}: skipping (${decision.reason})`)
      return decision
    }
    const author = pullRequest.user?.login
    if (isCoreTeamLogin(author, coreTeam)) {
      const decision: TriageDecision = {
        kind: 'noop',
        reason: `author @${author} is in .github/core-team.json`,
      }
      core.info(`#${pullRequest.number}: noop (${decision.reason})`)
      return decision
    }
    if (isTrustedBotLogin(author, trustedBots)) {
      const decision: TriageDecision = {
        kind: 'noop',
        reason: `author @${author} is in prTriage.trustedBots`,
      }
      core.info(`#${pullRequest.number}: noop (${decision.reason})`)
      return decision
    }
  }

  const issue: IssueParams = { ...repo, issue_number: pullRequest.number }
  const { data } = await github.rest.issues.listLabelsOnIssue({ ...issue, per_page: 100 })
  const labels = data.map((entry) => entry.name)

  let currentHeadTriaged: boolean | undefined
  if (action === 'synchronize' && labels.includes(TRIAGED_LABEL)) {
    const { data: livePr } = await github.rest.pulls.get({ ...repo, pull_number: pullRequest.number })
    const liveHeadSha = livePr.head?.sha
    const { items: comments, truncated } = await listAllPages(
      (page) => github.rest.issues.listComments({ ...issue, per_page: 100, page }),
      maxPages,
    )
    currentHeadTriaged = truncated
      ? false
      : hasTrustedTriageForHead(comments, liveHeadSha, coreTeam, trustedTriageAuthors)
  }

  let acceptanceVerification: AcceptanceVerification | undefined
  if (
    (action === 'opened' || action === 'reopened' || action === 'ready_for_review' || action === 'labeled') &&
    labels.includes(HUMAN_TRIAGE_ACCEPTED_LABEL)
  ) {
    const { items: events, truncated } = await listAllPages(
      (page) => github.rest.issues.listEvents({ ...issue, per_page: 100, page }),
      maxPages,
    )
    acceptanceVerification = truncated
      ? { verified: false }
      : verifyEffectiveAcceptance(events, coreTeam)
  }

  const decision = decide({
    action,
    pullRequest,
    labelName: label?.name,
    labels,
    coreTeam,
    trustedBots,
    repo,
    currentHeadTriaged,
    acceptanceVerification,
  })

  if (decision.kind === 'add-label') {
    await github.rest.issues.addLabels({ ...issue, labels: [decision.label] })
    core.info(`#${pullRequest.number}: added ${decision.label} (${decision.reason})`)
    return decision
  }

  if (decision.kind === 'remove-label') {
    try {
      await github.rest.issues.removeLabel({ ...issue, name: decision.label })
      core.info(`#${pullRequest.number}: removed ${decision.label} (${decision.reason})`)
    } catch (error) {
      if (!isNotFound(error)) throw error
      core.info(`#${pullRequest.number}: ${decision.label} was already gone (${decision.reason})`)
    }
    return decision
  }

  if (decision.kind === 'reject-accepted') {
    let removed = true
    try {
      await github.rest.issues.removeLabel({ ...issue, name: decision.label })
    } catch (error) {
      if (!isNotFound(error)) throw error
      removed = false
      core.info(`#${pullRequest.number}: ${decision.label} was already gone; skipping comment`)
    }
    if (decision.addNeedsTriage) {
      await github.rest.issues.addLabels({ ...issue, labels: [NEEDS_TRIAGE_LABEL] })
      core.info(`#${pullRequest.number}: added ${NEEDS_TRIAGE_LABEL} (${decision.reason})`)
    }
    if (removed) {
      await github.rest.issues.createComment({
        ...issue,
        body: formatUnauthorizedAcceptanceComment(decision.actor),
      })
      core.info(`#${pullRequest.number}: removed ${decision.label} and commented (${decision.reason})`)
    }
    if (!removed && !decision.addNeedsTriage) {
      return { kind: 'noop', reason: `${decision.label} was already gone` }
    }
    return decision
  }

  core.info(`#${pullRequest.number}: ${decision.kind} (${decision.reason})`)
  return decision
}
