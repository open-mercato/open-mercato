import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import {
  HUMAN_TRIAGE_ACCEPTED_LABEL,
  NEEDS_TRIAGE_LABEL,
  TRIAGED_LABEL,
  decide,
  extractTriageHeadSha,
  formatUnauthorizedAcceptanceComment,
  hasTrustedTriageForHead,
  isTrustedTriageAuthor,
  parseCoreTeamLogins,
  parseTrustedBots,
  parseTrustedTriageAuthors,
  run,
  verifyEffectiveAcceptance,
  type TriageComment,
  type TriageContext,
  type TriageCore,
  type TriageGithub,
  type TriageIssueEvent,
  type TriagePullRequest,
} from '../ci/pr-triage-labels.mts'

const WORKFLOW_PATH = new URL('../../.github/workflows/pr-triage-labels.yml', import.meta.url)
const CORE_TEAM_PATH = new URL('../../.github/core-team.json', import.meta.url)
const AGENTIC_CONFIG_PATH = new URL('../../.ai/agentic.config.json', import.meta.url)

const REPO = { owner: 'open-mercato', repo: 'open-mercato' }
const CORE_TEAM = new Set(['pkarw', 'kapsik89', 'matgren', 'tkarwatka'])
const TRUSTED_BOTS = new Set([
  'open-mercato-maintenance[bot]',
  'open-mercato-assistant[bot]',
  'dependabot[bot]',
])
const TRUSTED_TRIAGE_AUTHORS = new Set([
  'open-mercato-maintenance[bot]',
  'open-mercato-assistant[bot]',
])

const OLD_SHA = '1111111111111111111111111111111111111111'
const LIVE_SHA = '2222222222222222222222222222222222222222'

function makePr(overrides: Partial<TriagePullRequest> = {}): TriagePullRequest {
  return {
    number: 42,
    draft: false,
    user: { login: 'external-dev', type: 'User' },
    head: { ref: 'feat/something', sha: LIVE_SHA, repo: { full_name: 'external-dev/open-mercato' } },
    ...overrides,
  }
}

type ApiCall = { method: string; params: Record<string, unknown> }

type FakeGithubOptions = {
  removeStatus?: number
  liveHeadSha?: string
  comments?: TriageComment[]
  events?: TriageIssueEvent[]
}

function fakeGithub(labels: string[], options: FakeGithubOptions = {}) {
  const { removeStatus, liveHeadSha = LIVE_SHA, comments = [], events = [] } = options
  const calls: ApiCall[] = []
  const github: TriageGithub = {
    rest: {
      pulls: {
        get: async (params) => {
          calls.push({ method: 'pulls.get', params })
          return { data: { head: { sha: liveHeadSha } } }
        },
      },
      issues: {
        listLabelsOnIssue: async (params) => {
          calls.push({ method: 'listLabelsOnIssue', params })
          return { data: labels.map((name) => ({ name })) }
        },
        listComments: async (params) => {
          calls.push({ method: 'listComments', params })
          return { data: params.page && params.page > 1 ? [] : comments }
        },
        listEvents: async (params) => {
          calls.push({ method: 'listEvents', params })
          return { data: params.page && params.page > 1 ? [] : events }
        },
        addLabels: async (params) => {
          calls.push({ method: 'addLabels', params })
          return {}
        },
        removeLabel: async (params) => {
          calls.push({ method: 'removeLabel', params })
          if (removeStatus) throw Object.assign(new Error('api error'), { status: removeStatus })
          return {}
        },
        createComment: async (params) => {
          calls.push({ method: 'createComment', params })
          return {}
        },
      },
    },
  }
  return { github, calls }
}

function fakeCore() {
  const logs: string[] = []
  const core: TriageCore = { info: (msg) => logs.push(msg) }
  return { core, logs }
}

test('parseCoreTeamLogins normalizes .github/core-team.json logins to lowercase', () => {
  const logins = parseCoreTeamLogins(readFileSync(CORE_TEAM_PATH, 'utf8'))
  assert.ok(logins.has('kapsik89'))
  assert.ok(logins.has('mstaniaszek1998'))
  assert.ok(logins.has('matgren'))
  assert.ok(logins.has('tkarwatka'))
  assert.equal(logins.has('ahksammich'), false)
})

test('parseCoreTeamLogins error paths: malformed JSON, missing or invalid logins', () => {
  assert.throws(() => parseCoreTeamLogins('{not json'), SyntaxError)
  assert.throws(() => parseCoreTeamLogins('{}'), /logins array/)
  assert.throws(() => parseCoreTeamLogins('{"logins": "pkarw"}'), /logins array/)
  assert.throws(() => parseCoreTeamLogins('{"logins": ["pkarw", ""]}'), /non-empty strings/)
  assert.throws(() => parseCoreTeamLogins('{"logins": [123]}'), /non-empty strings/)
})

test('parseTrustedBots normalizes prTriage.trustedBots from .ai/agentic.config.json', () => {
  const bots = parseTrustedBots(readFileSync(AGENTIC_CONFIG_PATH, 'utf8'))
  assert.ok(bots.has('open-mercato-maintenance[bot]'))
  assert.ok(bots.has('open-mercato-assistant[bot]'))
  assert.ok(bots.has('dependabot[bot]'))
})

test('parseTrustedBots fallback and error paths: undefined falls back to empty, malformed throws', () => {
  assert.deepEqual([...parseTrustedBots('{}')], [])
  assert.deepEqual([...parseTrustedBots('{"prTriage": {}}')], [])
  assert.deepEqual([...parseTrustedBots('{"prTriage": {"trustedBots": []}}')], [])
  assert.throws(() => parseTrustedBots('{bad json'), SyntaxError)
  assert.throws(() => parseTrustedBots('{"prTriage": {"trustedBots": "bot"}}'), /must be an array/)
  assert.throws(() => parseTrustedBots('{"prTriage": {"trustedBots": ["  "]}}'), /non-empty strings/)
  assert.throws(() => parseTrustedBots('{"prTriage": {"trustedBots": [null]}}'), /non-empty strings/)
})

test('parseTrustedTriageAuthors stores bot logins only, and isTrustedTriageAuthor rejects bare user logins', () => {
  const authors = parseTrustedTriageAuthors(readFileSync(AGENTIC_CONFIG_PATH, 'utf8'))
  assert.equal(authors.has('open-mercato-maintenance'), false)
  assert.ok(authors.has('open-mercato-maintenance[bot]'))
  assert.equal(authors.has('open-mercato-assistant'), false)
  assert.ok(authors.has('open-mercato-assistant[bot]'))

  // Bare regular user account matching a trusted triage name is NOT trusted
  assert.equal(
    isTrustedTriageAuthor({ login: 'open-mercato-assistant', type: 'User' }, CORE_TEAM, authors),
    false,
  )
  // [bot] login with non-Bot type is NOT trusted
  assert.equal(
    isTrustedTriageAuthor({ login: 'open-mercato-assistant[bot]', type: 'User' }, CORE_TEAM, authors),
    false,
  )
  // Real bot account IS trusted
  assert.equal(
    isTrustedTriageAuthor({ login: 'open-mercato-assistant[bot]', type: 'Bot' }, CORE_TEAM, authors),
    true,
  )
  // Core-team human stays trusted
  assert.equal(
    isTrustedTriageAuthor({ login: 'pkarw', type: 'User' }, CORE_TEAM, authors),
    true,
  )

  assert.deepEqual([...parseTrustedTriageAuthors('{}')], [])
  assert.throws(() => parseTrustedTriageAuthors('{bad'), SyntaxError)
  assert.throws(() => parseTrustedTriageAuthors('{"humanQaPolicy": {"trustedTriageAuthors": "bot"}}'), /must be an array/)
  assert.throws(() => parseTrustedTriageAuthors('{"humanQaPolicy": {"trustedTriageAuthors": [""]}}'), /non-empty strings/)
})

test('external PR on opened, reopened, ready_for_review gets needs-triage unless acceptance has verified human provenance', () => {
  for (const action of ['opened', 'reopened', 'ready_for_review']) {
    const decision = decide({
      action,
      pullRequest: makePr(),
      labels: ['bug'],
      coreTeam: CORE_TEAM,
      repo: REPO,
    })
    assert.equal(decision.kind, 'add-label', action)
    if (decision.kind === 'add-label') {
      assert.equal(decision.label, NEEDS_TRIAGE_LABEL)
    }

    const verifiedAccepted = decide({
      action,
      pullRequest: makePr(),
      labels: [HUMAN_TRIAGE_ACCEPTED_LABEL],
      coreTeam: CORE_TEAM,
      repo: REPO,
      acceptanceVerification: { verified: true, actor: 'Kapsik89' },
    })
    assert.equal(verifiedAccepted.kind, 'noop', `${action} with verified human-triage-accepted`)

    // Fail closed when human-triage-accepted is present without verified human provenance
    const unverifiedAccepted = decide({
      action,
      pullRequest: makePr(),
      labels: [HUMAN_TRIAGE_ACCEPTED_LABEL],
      coreTeam: CORE_TEAM,
      repo: REPO,
      acceptanceVerification: { verified: false, actor: 'github-actions[bot]' },
    })
    assert.equal(unverifiedAccepted.kind, 'reject-accepted', `${action} with unverified human-triage-accepted`)
    if (unverifiedAccepted.kind === 'reject-accepted') {
      assert.equal(unverifiedAccepted.addNeedsTriage, true)
      assert.equal(unverifiedAccepted.actor, 'github-actions[bot]')
    }

    const missingProvenance = decide({
      action,
      pullRequest: makePr(),
      labels: [HUMAN_TRIAGE_ACCEPTED_LABEL],
      coreTeam: CORE_TEAM,
      repo: REPO,
    })
    assert.equal(missingProvenance.kind, 'reject-accepted', `${action} with missing provenance`)
    if (missingProvenance.kind === 'reject-accepted') {
      assert.equal(missingProvenance.addNeedsTriage, true)
      assert.equal(missingProvenance.actor, 'unknown')
    }
  }
})

test('verifyEffectiveAcceptance inspects the latest human-triage-accepted event and fails closed', () => {
  assert.deepEqual(verifyEffectiveAcceptance([], CORE_TEAM), { verified: false })
  assert.deepEqual(
    verifyEffectiveAcceptance(
      [{ event: 'labeled', label: { name: HUMAN_TRIAGE_ACCEPTED_LABEL }, actor: { login: 'Kapsik89', type: 'User' } }],
      CORE_TEAM,
    ),
    { verified: true, actor: 'Kapsik89' },
  )
  // Unlabeled afterwards -> fail closed
  assert.deepEqual(
    verifyEffectiveAcceptance(
      [
        { event: 'labeled', label: { name: HUMAN_TRIAGE_ACCEPTED_LABEL }, actor: { login: 'Kapsik89', type: 'User' } },
        { event: 'unlabeled', label: { name: HUMAN_TRIAGE_ACCEPTED_LABEL }, actor: { login: 'Kapsik89', type: 'User' } },
      ],
      CORE_TEAM,
    ),
    { verified: false },
  )
  // Re-labeled by a bot after human unlabeled -> fails closed with bot actor
  assert.deepEqual(
    verifyEffectiveAcceptance(
      [
        { event: 'labeled', label: { name: HUMAN_TRIAGE_ACCEPTED_LABEL }, actor: { login: 'Kapsik89', type: 'User' } },
        { event: 'unlabeled', label: { name: HUMAN_TRIAGE_ACCEPTED_LABEL }, actor: { login: 'Kapsik89', type: 'User' } },
        { event: 'labeled', label: { name: HUMAN_TRIAGE_ACCEPTED_LABEL }, actor: { login: 'github-actions[bot]', type: 'Bot' } },
      ],
      CORE_TEAM,
    ),
    { verified: false, actor: 'github-actions[bot]' },
  )
})

test('run verifies human-triage-accepted provenance on ready_for_review and fails closed when unverified', async () => {
  // 1. Label added via workflow token (github-actions[bot]) -> removed, commented, and needs-triage added
  {
    const { github, calls } = fakeGithub([HUMAN_TRIAGE_ACCEPTED_LABEL], {
      events: [
        { event: 'labeled', label: { name: HUMAN_TRIAGE_ACCEPTED_LABEL }, actor: { login: 'github-actions[bot]', type: 'Bot' } },
      ],
    })
    const { core } = fakeCore()
    const context: TriageContext = {
      repo: REPO,
      payload: { action: 'ready_for_review', pull_request: makePr() },
    }
    const decision = await run({ github, context, core, coreTeam: CORE_TEAM, trustedBots: TRUSTED_BOTS })
    assert.equal(decision.kind, 'reject-accepted')
    assert.deepEqual(
      calls.map((c) => c.method),
      ['listLabelsOnIssue', 'listEvents', 'removeLabel', 'addLabels', 'createComment'],
    )
    assert.equal(calls[2].params.name, HUMAN_TRIAGE_ACCEPTED_LABEL)
    assert.deepEqual(calls[3].params.labels, [NEEDS_TRIAGE_LABEL])
  }

  // 2. Label present with no timeline event -> fail closed: removed, commented, and needs-triage added
  {
    const { github, calls } = fakeGithub([HUMAN_TRIAGE_ACCEPTED_LABEL], { events: [] })
    const { core } = fakeCore()
    const context: TriageContext = {
      repo: REPO,
      payload: { action: 'reopened', pull_request: makePr() },
    }
    const decision = await run({ github, context, core, coreTeam: CORE_TEAM, trustedBots: TRUSTED_BOTS })
    assert.equal(decision.kind, 'reject-accepted')
    assert.deepEqual(
      calls.map((c) => c.method),
      ['listLabelsOnIssue', 'listEvents', 'removeLabel', 'addLabels', 'createComment'],
    )
    assert.equal(calls[4].params.body, formatUnauthorizedAcceptanceComment('unknown'))
  }

  // 3. Label verified as applied by a non-bot core-team human -> noop
  {
    const { github, calls } = fakeGithub([HUMAN_TRIAGE_ACCEPTED_LABEL], {
      events: [
        { event: 'labeled', label: { name: HUMAN_TRIAGE_ACCEPTED_LABEL }, actor: { login: 'pkarw', type: 'User' } },
      ],
    })
    const { core } = fakeCore()
    const context: TriageContext = {
      repo: REPO,
      payload: { action: 'ready_for_review', pull_request: makePr() },
    }
    const decision = await run({ github, context, core, coreTeam: CORE_TEAM, trustedBots: TRUSTED_BOTS })
    assert.equal(decision.kind, 'noop')
    assert.deepEqual(
      calls.map((c) => c.method),
      ['listLabelsOnIssue', 'listEvents'],
    )
  }

  // 4. Unverified human-triage-accepted when needs-triage is ALREADY present -> removes label + comments, MUST NOT call addLabels again
  {
    const { github, calls } = fakeGithub([NEEDS_TRIAGE_LABEL, HUMAN_TRIAGE_ACCEPTED_LABEL], {
      events: [
        { event: 'labeled', label: { name: HUMAN_TRIAGE_ACCEPTED_LABEL }, actor: { login: 'github-actions[bot]', type: 'Bot' } },
      ],
    })
    const { core } = fakeCore()
    const context: TriageContext = {
      repo: REPO,
      payload: { action: 'opened', pull_request: makePr() },
    }
    const decision = await run({ github, context, core, coreTeam: CORE_TEAM, trustedBots: TRUSTED_BOTS })
    assert.equal(decision.kind, 'reject-accepted')
    if (decision.kind === 'reject-accepted') {
      assert.equal(decision.addNeedsTriage, false)
    }
    assert.deepEqual(
      calls.map((c) => c.method),
      ['listLabelsOnIssue', 'listEvents', 'removeLabel', 'createComment'],
    )
  }

  // 5. Truncated events list fails closed even when an earlier page had a valid human acceptance
  {
    const fullPage: TriageIssueEvent[] = Array.from({ length: 100 }, (_, idx) =>
      idx === 0
        ? { event: 'labeled', label: { name: HUMAN_TRIAGE_ACCEPTED_LABEL }, actor: { login: 'pkarw', type: 'User' } }
        : { event: 'labeled', label: { name: 'bug' }, actor: { login: 'pkarw', type: 'User' } },
    )
    const { github, calls } = fakeGithub([HUMAN_TRIAGE_ACCEPTED_LABEL], { events: fullPage })
    const { core } = fakeCore()
    const context: TriageContext = {
      repo: REPO,
      payload: { action: 'ready_for_review', pull_request: makePr() },
    }
    const decision = await run({
      github,
      context,
      core,
      coreTeam: CORE_TEAM,
      trustedBots: TRUSTED_BOTS,
      maxPages: 1,
    })
    assert.equal(decision.kind, 'reject-accepted')
    assert.deepEqual(
      calls.map((c) => c.method),
      ['listLabelsOnIssue', 'listEvents', 'removeLabel', 'addLabels', 'createComment'],
    )
  }
})

test('core-team PR skips needs-triage case-insensitively', () => {
  const decision = decide({
    action: 'opened',
    pullRequest: makePr({ user: { login: 'Kapsik89', type: 'User' } }),
    labels: [],
    coreTeam: CORE_TEAM,
    repo: REPO,
  })
  assert.equal(decision.kind, 'noop')
})

test('same-repo stabilize/ branches skip external-acceptance routing but still reconcile triaged on synchronize', async () => {
  const stabilizePr = makePr({
    head: { ref: 'stabilize/qa-2026-11-28', sha: LIVE_SHA, repo: { full_name: 'open-mercato/open-mercato' } },
  })

  // opened on same-repo stabilize/ -> skipped (no needs-triage)
  assert.equal(
    decide({ action: 'opened', pullRequest: stabilizePr, labels: [], coreTeam: CORE_TEAM, repo: REPO }).kind,
    'skip',
  )

  // fork stabilize/ -> NOT skipped
  const forkStabilize = makePr({
    head: { ref: 'stabilize/spoofed', sha: LIVE_SHA, repo: { full_name: 'external-dev/open-mercato' } },
  })
  assert.equal(
    decide({ action: 'opened', pullRequest: forkStabilize, labels: [], coreTeam: CORE_TEAM, repo: REPO }).kind,
    'add-label',
  )

  // synchronize on same-repo stabilize/ with stale triaged -> removes triaged
  {
    const { github, calls } = fakeGithub([TRIAGED_LABEL], {
      liveHeadSha: LIVE_SHA,
      comments: [{ user: { login: 'open-mercato-assistant[bot]', type: 'Bot' }, body: `Triage\nCI-Triage-Head: ${OLD_SHA}` }],
    })
    const { core } = fakeCore()
    const context: TriageContext = {
      repo: REPO,
      payload: { action: 'synchronize', pull_request: stabilizePr },
    }
    const decision = await run({
      github,
      context,
      core,
      coreTeam: CORE_TEAM,
      trustedBots: TRUSTED_BOTS,
      trustedTriageAuthors: TRUSTED_TRIAGE_AUTHORS,
    })
    assert.equal(decision.kind, 'remove-label')
    assert.deepEqual(
      calls.map((c) => c.method),
      ['listLabelsOnIssue', 'pulls.get', 'listComments', 'removeLabel'],
    )
    assert.equal(calls[3].params.name, TRIAGED_LABEL)
  }
})

test('synchronize preserves triaged when a trusted triage comment matches the live head, and removes stale triaged', async () => {
  assert.equal(extractTriageHeadSha(`Summary\nCI-Triage-Head: ${LIVE_SHA}`), LIVE_SHA)
  assert.equal(extractTriageHeadSha('No marker here'), null)

  // Untrusted commenter spoofing CI-Triage-Head does not count
  assert.equal(
    hasTrustedTriageForHead(
      [{ user: { login: 'external-dev', type: 'User' }, body: `CI-Triage-Head: ${LIVE_SHA}` }],
      LIVE_SHA,
      CORE_TEAM,
      TRUSTED_TRIAGE_AUTHORS,
    ),
    false,
  )

  // Trusted triage bot matching live head -> late synchronize preserves triaged
  {
    const { github, calls } = fakeGithub([TRIAGED_LABEL], {
      liveHeadSha: LIVE_SHA,
      comments: [
        { user: { login: 'open-mercato-assistant[bot]', type: 'Bot' }, body: `Old\nCI-Triage-Head: ${OLD_SHA}` },
        { user: { login: 'open-mercato-assistant[bot]', type: 'Bot' }, body: `Fresh\nCI-Triage-Head: ${LIVE_SHA}` },
      ],
    })
    const { core } = fakeCore()
    const context: TriageContext = {
      repo: REPO,
      payload: { action: 'synchronize', pull_request: makePr({ head: { ref: 'feat/x', sha: OLD_SHA } }) },
    }
    const decision = await run({
      github,
      context,
      core,
      coreTeam: CORE_TEAM,
      trustedBots: TRUSTED_BOTS,
      trustedTriageAuthors: TRUSTED_TRIAGE_AUTHORS,
    })
    assert.equal(decision.kind, 'noop')
    assert.deepEqual(
      calls.map((c) => c.method),
      ['listLabelsOnIssue', 'pulls.get', 'listComments'],
    )
  }

  // Core-team human triage comment matching live head -> preserves triaged
  {
    const { github, calls } = fakeGithub([TRIAGED_LABEL], {
      liveHeadSha: LIVE_SHA,
      comments: [{ user: { login: 'pkarw', type: 'User' }, body: `Triage\nCI-Triage-Head: ${LIVE_SHA}` }],
    })
    const { core } = fakeCore()
    const context: TriageContext = {
      repo: REPO,
      payload: { action: 'synchronize', pull_request: makePr() },
    }
    const decision = await run({
      github,
      context,
      core,
      coreTeam: CORE_TEAM,
      trustedBots: TRUSTED_BOTS,
      trustedTriageAuthors: TRUSTED_TRIAGE_AUTHORS,
    })
    assert.equal(decision.kind, 'noop')
    assert.deepEqual(
      calls.map((c) => c.method),
      ['listLabelsOnIssue', 'pulls.get', 'listComments'],
    )
  }

  // Only an older head was triaged -> removes triaged
  {
    const { github, calls } = fakeGithub([TRIAGED_LABEL], {
      liveHeadSha: LIVE_SHA,
      comments: [{ user: { login: 'open-mercato-maintenance[bot]', type: 'Bot' }, body: `CI-Triage-Head: ${OLD_SHA}` }],
    })
    const { core } = fakeCore()
    const context: TriageContext = {
      repo: REPO,
      payload: { action: 'synchronize', pull_request: makePr() },
    }
    const decision = await run({
      github,
      context,
      core,
      coreTeam: CORE_TEAM,
      trustedBots: TRUSTED_BOTS,
      trustedTriageAuthors: TRUSTED_TRIAGE_AUTHORS,
    })
    assert.equal(decision.kind, 'remove-label')
    assert.deepEqual(
      calls.map((c) => c.method),
      ['listLabelsOnIssue', 'pulls.get', 'listComments', 'removeLabel'],
    )
    assert.equal(calls[3].params.name, TRIAGED_LABEL)
  }

  // No triaged label present -> noop without fetching PR or comments
  {
    const { github, calls } = fakeGithub(['review'])
    const { core } = fakeCore()
    const context: TriageContext = {
      repo: REPO,
      payload: { action: 'synchronize', pull_request: makePr() },
    }
    const decision = await run({ github, context, core, coreTeam: CORE_TEAM })
    assert.equal(decision.kind, 'noop')
    assert.deepEqual(
      calls.map((c) => c.method),
      ['listLabelsOnIssue'],
    )
  }

  // Truncated comments list fails closed -> never preserves triaged
  {
    const fullPage: TriageComment[] = Array.from({ length: 100 }, (_, idx) =>
      idx === 0
        ? { user: { login: 'open-mercato-assistant[bot]', type: 'Bot' }, body: `CI-Triage-Head: ${LIVE_SHA}` }
        : { user: { login: 'external-dev', type: 'User' }, body: `comment ${idx}` },
    )
    const { github, calls } = fakeGithub([TRIAGED_LABEL], {
      liveHeadSha: LIVE_SHA,
      comments: fullPage,
    })
    const { core } = fakeCore()
    const context: TriageContext = {
      repo: REPO,
      payload: { action: 'synchronize', pull_request: makePr() },
    }
    const decision = await run({
      github,
      context,
      core,
      coreTeam: CORE_TEAM,
      trustedBots: TRUSTED_BOTS,
      trustedTriageAuthors: TRUSTED_TRIAGE_AUTHORS,
      maxPages: 1,
    })
    assert.equal(decision.kind, 'remove-label')
    assert.deepEqual(
      calls.map((c) => c.method),
      ['listLabelsOnIssue', 'pulls.get', 'listComments', 'removeLabel'],
    )
    assert.equal(calls[3].params.name, TRIAGED_LABEL)
  }
})

function acceptanceEvent(actor: TriageIssueEvent['actor']): TriageIssueEvent {
  return { event: 'labeled', label: { name: HUMAN_TRIAGE_ACCEPTED_LABEL }, actor }
}

test('delayed labeled events use the actor who applied the current acceptance', async () => {
  const human = { login: 'Kapsik89', type: 'User' }
  const bot = { login: 'github-actions[bot]', type: 'Bot' }

  for (const [sender, current, expectedRemoval] of [
    [bot, human, NEEDS_TRIAGE_LABEL],
    [human, bot, HUMAN_TRIAGE_ACCEPTED_LABEL],
  ] as const) {
    const { github, calls } = fakeGithub([NEEDS_TRIAGE_LABEL, HUMAN_TRIAGE_ACCEPTED_LABEL], {
      events: [
        acceptanceEvent(sender),
        { ...acceptanceEvent(sender), event: 'unlabeled' },
        acceptanceEvent(current),
      ],
    })
    const { core } = fakeCore()
    await run({
      github,
      core,
      coreTeam: CORE_TEAM,
      context: {
        repo: REPO,
        payload: {
          action: 'labeled',
          label: { name: HUMAN_TRIAGE_ACCEPTED_LABEL },
          pull_request: makePr(),
          sender,
        },
      },
    })
    assert.deepEqual(
      calls.filter((call) => call.method === 'removeLabel').map((call) => call.params.name),
      [expectedRemoval],
    )
  }
})

test('restores needs-triage when external acceptance is removed or rejected', async () => {
  for (const [action, labels, expectedCalls] of [
    ['unlabeled', [], ['listLabelsOnIssue', 'addLabels']],
    ['unlabeled', [HUMAN_TRIAGE_ACCEPTED_LABEL], ['listLabelsOnIssue']],
    ['labeled', [HUMAN_TRIAGE_ACCEPTED_LABEL], ['listLabelsOnIssue', 'listEvents', 'removeLabel', 'addLabels', 'createComment']],
  ] as const) {
    const { github, calls } = fakeGithub([...labels], {
      events: [acceptanceEvent({ login: 'some-bot[bot]', type: 'Bot' })],
    })
    await run({
      github,
      core: fakeCore().core,
      coreTeam: CORE_TEAM,
      context: {
        repo: REPO,
        payload: { action, label: { name: HUMAN_TRIAGE_ACCEPTED_LABEL }, pull_request: makePr() },
      },
    })
    assert.deepEqual(calls.map((call) => call.method), expectedCalls)
    const addCall = calls.find((call) => call.method === 'addLabels')
    if (addCall) assert.deepEqual(addCall.params.labels, [NEEDS_TRIAGE_LABEL])
  }
})

test('labeled human-triage-accepted by a core-team human removes needs-triage only if human-triage-accepted is still present', () => {
  const decision = decide({
    action: 'labeled',
    pullRequest: makePr(),
    labelName: HUMAN_TRIAGE_ACCEPTED_LABEL,
    acceptanceVerification: { verified: true, actor: 'Kapsik89' },
    labels: [NEEDS_TRIAGE_LABEL, HUMAN_TRIAGE_ACCEPTED_LABEL],
    coreTeam: CORE_TEAM,
    repo: REPO,
  })
  assert.equal(decision.kind, 'remove-label')
  if (decision.kind === 'remove-label') {
    assert.equal(decision.label, NEEDS_TRIAGE_LABEL)
  }

  // Delayed run after quick add + remove -> human-triage-accepted is gone, must keep needs-triage
  const alreadyRemoved = decide({
    action: 'labeled',
    pullRequest: makePr(),
    labelName: HUMAN_TRIAGE_ACCEPTED_LABEL,
    acceptanceVerification: { verified: true, actor: 'Kapsik89' },
    labels: [NEEDS_TRIAGE_LABEL],
    coreTeam: CORE_TEAM,
    repo: REPO,
  })
  assert.equal(alreadyRemoved.kind, 'noop')
})

test('labeled human-triage-accepted by a non-core user or bot removes human-triage-accepted and comments', () => {
  for (const sender of [
    { login: 'external-triager', type: 'User' },
    { login: 'open-mercato-assistant[bot]', type: 'Bot' },
    { login: 'pkarw', type: 'Bot' },
  ]) {
    const decision = decide({
      action: 'labeled',
      pullRequest: makePr(),
      labelName: HUMAN_TRIAGE_ACCEPTED_LABEL,
      acceptanceVerification: verifyEffectiveAcceptance([acceptanceEvent(sender)], CORE_TEAM),
      labels: [NEEDS_TRIAGE_LABEL, HUMAN_TRIAGE_ACCEPTED_LABEL],
      coreTeam: CORE_TEAM,
      repo: REPO,
    })
    assert.equal(decision.kind, 'reject-accepted', sender.login)
    if (decision.kind === 'reject-accepted') {
      assert.equal(decision.label, HUMAN_TRIAGE_ACCEPTED_LABEL)
      assert.equal(decision.actor, sender.login)
    }
  }
})

test('run executes addLabels, unauthorized-acceptance rejection, and valid acceptance clearing needs-triage', async () => {
  // 1. External PR opened -> adds needs-triage
  {
    const { github, calls } = fakeGithub([])
    const { core } = fakeCore()
    const context: TriageContext = {
      repo: REPO,
      payload: { action: 'opened', pull_request: makePr() },
    }
    const decision = await run({ github, context, core, coreTeam: CORE_TEAM })
    assert.equal(decision.kind, 'add-label')
    assert.deepEqual(
      calls.map((c) => c.method),
      ['listLabelsOnIssue', 'addLabels'],
    )
    assert.deepEqual(calls[1].params, {
      owner: REPO.owner,
      repo: REPO.repo,
      issue_number: 42,
      labels: [NEEDS_TRIAGE_LABEL],
    })
  }

  // 2. Unauthorized human-triage-accepted -> removes label and comments
  {
    const { github, calls } = fakeGithub([NEEDS_TRIAGE_LABEL, HUMAN_TRIAGE_ACCEPTED_LABEL], {
      events: [acceptanceEvent({ login: 'open-mercato-maintenance[bot]', type: 'Bot' })],
    })
    const { core } = fakeCore()
    const context: TriageContext = {
      repo: REPO,
      payload: {
        action: 'labeled',
        label: { name: HUMAN_TRIAGE_ACCEPTED_LABEL },
        pull_request: makePr(),
        sender: { login: 'open-mercato-maintenance[bot]', type: 'Bot' },
      },
    }
    const decision = await run({ github, context, core, coreTeam: CORE_TEAM })
    assert.equal(decision.kind, 'reject-accepted')
    assert.deepEqual(
      calls.map((c) => c.method),
      ['listLabelsOnIssue', 'listEvents', 'removeLabel', 'createComment'],
    )
    assert.equal(calls[3].params.body, formatUnauthorizedAcceptanceComment('open-mercato-maintenance[bot]'))
  }

  // 3. Unauthorized human-triage-accepted already removed concurrently (404) -> skips comment
  {
    const { github, calls } = fakeGithub([NEEDS_TRIAGE_LABEL, HUMAN_TRIAGE_ACCEPTED_LABEL], { removeStatus: 404, events: [acceptanceEvent({ login: 'some-bot[bot]', type: 'Bot' })] })
    const { core } = fakeCore()
    const context: TriageContext = {
      repo: REPO,
      payload: {
        action: 'labeled',
        label: { name: HUMAN_TRIAGE_ACCEPTED_LABEL },
        pull_request: makePr(),
        sender: { login: 'some-bot[bot]', type: 'Bot' },
      },
    }
    const decision = await run({ github, context, core, coreTeam: CORE_TEAM })
    assert.equal(decision.kind, 'noop')
    assert.deepEqual(
      calls.map((c) => c.method),
      ['listLabelsOnIssue', 'listEvents', 'removeLabel'],
    )
  }

  // 4. Valid human-triage-accepted by a non-bot core-team login -> removes needs-triage without commenting (ready and draft)
  for (const draft of [false, true]) {
    const { github, calls } = fakeGithub([NEEDS_TRIAGE_LABEL, HUMAN_TRIAGE_ACCEPTED_LABEL], {
      events: [acceptanceEvent({ login: 'Kapsik89', type: 'User' })],
    })
    const { core } = fakeCore()
    const context: TriageContext = {
      repo: REPO,
      payload: {
        action: 'labeled',
        label: { name: HUMAN_TRIAGE_ACCEPTED_LABEL },
        pull_request: makePr({ draft }),
        sender: { login: 'Kapsik89', type: 'User' },
      },
    }
    const decision = await run({ github, context, core, coreTeam: CORE_TEAM, trustedBots: TRUSTED_BOTS })
    assert.equal(decision.kind, 'remove-label', `draft=${draft}`)
    assert.deepEqual(
      calls.map((c) => c.method),
      ['listLabelsOnIssue', 'listEvents', 'removeLabel'],
    )
    assert.deepEqual(calls[2].params, {
      owner: REPO.owner,
      repo: REPO.repo,
      issue_number: 42,
      name: NEEDS_TRIAGE_LABEL,
    })
  }
})

test('draft PRs: unauthorized human-triage-accepted is removed on drafts, ready_for_review adds needs-triage, synchronize removes stale triaged', async () => {
  // 1. Bot / non-core adds human-triage-accepted on a draft -> removed and commented
  for (const sender of [
    { login: 'open-mercato-assistant[bot]', type: 'Bot' },
    { login: 'external-triager', type: 'User' },
  ]) {
    const { github, calls } = fakeGithub([HUMAN_TRIAGE_ACCEPTED_LABEL], { events: [acceptanceEvent(sender)] })
    const { core } = fakeCore()
    const context: TriageContext = {
      repo: REPO,
      payload: {
        action: 'labeled',
        label: { name: HUMAN_TRIAGE_ACCEPTED_LABEL },
        pull_request: makePr({ draft: true }),
        sender,
      },
    }
    const decision = await run({ github, context, core, coreTeam: CORE_TEAM, trustedBots: TRUSTED_BOTS })
    assert.equal(decision.kind, 'reject-accepted', sender.login)
    assert.deepEqual(
      calls.map((c) => c.method),
      ['listLabelsOnIssue', 'listEvents', 'removeLabel', 'createComment'],
    )
    assert.equal(calls[2].params.name, HUMAN_TRIAGE_ACCEPTED_LABEL)
  }

  // 2. Same PR leaves draft (ready_for_review) without human-triage-accepted -> adds needs-triage
  {
    const { github, calls } = fakeGithub([])
    const { core } = fakeCore()
    const context: TriageContext = {
      repo: REPO,
      payload: {
        action: 'ready_for_review',
        pull_request: makePr({ draft: false }),
      },
    }
    const decision = await run({ github, context, core, coreTeam: CORE_TEAM, trustedBots: TRUSTED_BOTS })
    assert.equal(decision.kind, 'add-label')
    assert.deepEqual(
      calls.map((c) => c.method),
      ['listLabelsOnIssue', 'addLabels'],
    )
    assert.deepEqual(calls[1].params.labels, [NEEDS_TRIAGE_LABEL])
  }

  // 3. Push (synchronize) to a triaged draft -> removes stale triaged
  {
    const { github, calls } = fakeGithub([TRIAGED_LABEL], { liveHeadSha: LIVE_SHA, comments: [] })
    const { core } = fakeCore()
    const context: TriageContext = {
      repo: REPO,
      payload: {
        action: 'synchronize',
        pull_request: makePr({ draft: true }),
      },
    }
    const decision = await run({ github, context, core, coreTeam: CORE_TEAM, trustedBots: TRUSTED_BOTS })
    assert.equal(decision.kind, 'remove-label')
    assert.deepEqual(
      calls.map((c) => c.method),
      ['listLabelsOnIssue', 'pulls.get', 'listComments', 'removeLabel'],
    )
    assert.equal(calls[3].params.name, TRIAGED_LABEL)
  }

  // 4. Draft opened / reopened is still skipped
  for (const action of ['opened', 'reopened']) {
    const { github, calls } = fakeGithub([])
    const { core } = fakeCore()
    const context: TriageContext = {
      repo: REPO,
      payload: { action, pull_request: makePr({ draft: true }) },
    }
    const decision = await run({ github, context, core, coreTeam: CORE_TEAM, trustedBots: TRUSTED_BOTS })
    assert.equal(decision.kind, 'skip', action)
    assert.deepEqual(calls, [])
  }
})

test('trusted bots skip needs-triage case-insensitively, still lose stale triaged on synchronize, and cannot accept PRs', async () => {
  for (const action of ['opened', 'reopened', 'ready_for_review']) {
    const decision = decide({
      action,
      pullRequest: makePr({ user: { login: 'Open-Mercato-Maintenance[bot]', type: 'Bot' } }),
      labels: [],
      coreTeam: CORE_TEAM,
      trustedBots: TRUSTED_BOTS,
      repo: REPO,
    })
    assert.equal(decision.kind, 'noop', action)
  }

  // run() skips API calls when a trusted bot opens a PR
  {
    const { github, calls } = fakeGithub([])
    const { core } = fakeCore()
    const context: TriageContext = {
      repo: REPO,
      payload: {
        action: 'opened',
        pull_request: makePr({ user: { login: 'dependabot[bot]', type: 'Bot' } }),
      },
    }
    const decision = await run({ github, context, core, coreTeam: CORE_TEAM, trustedBots: TRUSTED_BOTS })
    assert.equal(decision.kind, 'noop')
    assert.deepEqual(calls, [])
  }

  // Trusted bots still need fresh triage on synchronize
  const syncDecision = decide({
    action: 'synchronize',
    pullRequest: makePr({ user: { login: 'open-mercato-assistant[bot]', type: 'Bot' } }),
    labels: [TRIAGED_LABEL],
    coreTeam: CORE_TEAM,
    trustedBots: TRUSTED_BOTS,
    repo: REPO,
    currentHeadTriaged: false,
  })
  assert.equal(syncDecision.kind, 'remove-label')
  if (syncDecision.kind === 'remove-label') {
    assert.equal(syncDecision.label, TRIAGED_LABEL)
  }

  // Trusted bots NEVER count as human acceptors
  const acceptDecision = decide({
    action: 'labeled',
    pullRequest: makePr(),
    labelName: HUMAN_TRIAGE_ACCEPTED_LABEL,
    acceptanceVerification: verifyEffectiveAcceptance(
      [acceptanceEvent({ login: 'open-mercato-maintenance[bot]', type: 'Bot' })],
      CORE_TEAM,
    ),
    labels: [NEEDS_TRIAGE_LABEL, HUMAN_TRIAGE_ACCEPTED_LABEL],
    coreTeam: CORE_TEAM,
    trustedBots: TRUSTED_BOTS,
    repo: REPO,
  })
  assert.equal(acceptDecision.kind, 'reject-accepted')
})

function stripYamlComments(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((line) => line.replace(/(^|\s)#.*$/, ''))
    .filter((line) => line.trim().length > 0)
}

function extractIndentedBlock(lines: string[], headerPattern: RegExp): string[] {
  const startIdx = lines.findIndex((line) => headerPattern.test(line))
  assert.notEqual(startIdx, -1, `Missing YAML block matching ${headerPattern}`)
  const baseIndent = lines[startIdx].match(/^(\s*)/)?.[1].length ?? 0
  const block: string[] = []
  for (let i = startIdx + 1; i < lines.length; i += 1) {
    const indent = lines[i].match(/^(\s*)/)?.[1].length ?? 0
    if (indent <= baseIndent) break
    block.push(lines[i])
  }
  return block
}

test('workflow security properties: pull_request_target, exact permissions allowlist, sparse-checkout paths, no PR code execution', () => {
  const raw = readFileSync(WORKFLOW_PATH, 'utf8')
  const lines = stripYamlComments(raw)
  const uncommented = lines.join('\n')

  // 1. Trigger type: only pull_request_target with exact types
  const onBlock = extractIndentedBlock(lines, /^on:\s*$/)
  const triggerKeys = onBlock
    .filter((line) => /^\s{2}[a-z_]+:\s*$/.test(line))
    .map((line) => line.trim().replace(/:$/, ''))
  assert.deepEqual(triggerKeys, ['pull_request_target'])
  const typesLine = onBlock.find((line) => /^\s+types:\s*\[/.test(line))
  assert.ok(typesLine, 'pull_request_target must declare types')
  const types = (typesLine.match(/\[([^\]]+)\]/)?.[1] ?? '')
    .split(',')
    .map((s) => s.trim())
  assert.deepEqual(types, ['opened', 'reopened', 'ready_for_review', 'synchronize', 'labeled', 'unlabeled'])

  // 2. No concurrency block
  assert.equal(lines.some((line) => /^\s*concurrency:/.test(line)), false)

  // 3. Read-only workflow permissions, and an exact allowlist on the single job
  const permissionsLines = lines.filter((line) => /^\s*permissions:/.test(line))
  assert.equal(permissionsLines.length, 2, 'permissions must be declared once at top level and once on the job')
  assert.deepEqual(extractIndentedBlock(lines, /^permissions:\s*$/).map((line) => line.trim()), ['contents: read'])
  const permBlock = extractIndentedBlock(lines, /^ {4}permissions:\s*$/)
  const permissions: Record<string, string> = {}
  for (const line of permBlock) {
    const match = line.trim().match(/^([a-z-]+):\s*([a-z-]+)$/)
    assert.ok(match, `Unexpected permissions entry: ${line}`)
    permissions[match[1]] = match[2]
  }
  assert.deepEqual(permissions, {
    contents: 'read',
    issues: 'write',
    'pull-requests': 'write',
  })

  // 4. Single checkout pinned to default branch, credential-free, exact sparse-checkout paths, no shell steps
  const checkoutSteps = lines.filter((line) => /^\s*uses:\s*actions\/checkout@/.test(line))
  assert.equal(checkoutSteps.length, 1)
  assert.equal(lines.some((line) => /^\s*run:/.test(line)), false, 'no shell run steps allowed')
  assert.equal(uncommented.includes('pull_request.head.sha'), false)

  const sparsePaths = extractIndentedBlock(lines, /^\s+sparse-checkout:\s*\|$/).map((line) => line.trim())
  assert.deepEqual(sparsePaths, [
    '.github/core-team.json',
    '.ai/agentic.config.json',
    'scripts/ci/pr-triage-labels.mts',
  ])
  assert.match(uncommented, /^\s+ref:\s*\$\{\{\s*github\.event\.repository\.default_branch\s*\}\}$/m)
  assert.match(uncommented, /^\s+persist-credentials:\s*false$/m)
  assert.match(uncommented, /^\s+sparse-checkout-cone-mode:\s*false$/m)
  assert.match(uncommented, /^\s+fetch-depth:\s*1$/m)

  // 5. Job condition: allows synchronize and labeled on same-repo stabilize/ branches; skips drafts only for non-labeled/non-synchronize
  const ifBlock = extractIndentedBlock(lines, /^\s+if:\s*>-$/).map((line) => line.trim()).join(' ')
  assert.match(
    ifBlock,
    /github\.event\.action == 'synchronize' \|\| github\.event\.action == 'labeled' \|\| !\(github\.event\.pull_request\.head\.repo\.full_name == github\.repository && startsWith\(github\.event\.pull_request\.head\.ref,\s*'stabilize\/'\)\)/,
  )
  assert.match(
    ifBlock,
    /!github\.event\.pull_request\.draft \|\| github\.event\.action == 'labeled' \|\| github\.event\.action == 'synchronize'/,
  )

  // 6. No ${{ interpolation inside the github-script body
  const scriptLines = extractIndentedBlock(lines, /^\s+script:\s*\|$/)
  assert.ok(scriptLines.length > 0, 'workflow must have a github-script block')
  assert.equal(scriptLines.join('\n').includes('${{'), false, 'script block must not interpolate GitHub expressions')
})
