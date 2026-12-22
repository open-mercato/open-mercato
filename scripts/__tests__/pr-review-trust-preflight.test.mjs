import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const autoReviewSkillPath = join(repoRoot, '.ai/skills/om-auto-review-pr/SKILL.md')
const codeReviewSkillPath = join(repoRoot, '.ai/skills/om-code-review/SKILL.md')
const agenticConfigPath = join(repoRoot, '.ai/agentic.config.json')
const trackerPath = join(repoRoot, '.ai/trackers/github.md')
const fixturesPath = join(repoRoot, '.ai/skills/om-auto-review-pr/evals/pr-trust-preflight.fixtures.json')

const autoReviewSkill = readFileSync(autoReviewSkillPath, 'utf8')
const codeReviewSkill = readFileSync(codeReviewSkillPath, 'utf8')
const agenticConfig = JSON.parse(readFileSync(agenticConfigPath, 'utf8'))
const trackerDoc = readFileSync(trackerPath, 'utf8')
const fixtures = JSON.parse(readFileSync(fixturesPath, 'utf8'))

function headingAnchor(heading) {
  return heading
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/\s+/g, '-')
}

function extractSection(markdown, heading) {
  const headingLine = `## ${heading}`
  const start = markdown.indexOf(headingLine)
  if (start === -1) return null
  const rest = markdown.slice(start + headingLine.length)
  const nextHeading = rest.search(/\n## /)
  return nextHeading === -1 ? rest.trim() : rest.slice(0, nextHeading).trim()
}

function parseTrustPolicy(autoReviewMarkdown, codeReviewMarkdown) {
  const preflightSection = extractSection(autoReviewMarkdown, 'Establish trust before checkout or validation')
  assert.ok(preflightSection, 'missing trust preflight section in om-auto-review-pr/SKILL.md')

  const codeReviewSection = extractSection(codeReviewMarkdown, 'Pull request trust')
  assert.ok(codeReviewSection, 'missing Pull request trust section in om-code-review/SKILL.md')

  const defaultExcludedMatch = preflightSection.match(
    /Treat `([^`]+)`, `([^`]+)`, and `([^`]+)` author associations as excluded/,
  )
  assert.ok(defaultExcludedMatch, 'preflight must declare the explicit default excluded associations')
  const defaultExcluded = [defaultExcludedMatch[1], defaultExcludedMatch[2], defaultExcludedMatch[3]]

  const fallbackFields = ['headRefOid', 'headRepository', 'baseRepository', 'authorAssociation'].filter((field) =>
    preflightSection.includes(`\`${field}\``),
  )

  return {
    preflightSection,
    codeReviewSection,
    defaultExcluded,
    fallbackFields,
    usesTrackerOpWhenDefined: preflightSection.includes('**get-pr-author-association** when defined by the tracker'),
    mapsCollaboratorToOutside: preflightSection.includes('`COLLABORATOR` as `outside-collaborator`'),
    mapsFirstTimerToFirstTimeContributor: preflightSection.includes('`FIRST_TIMER` as `first-time-contributor`'),
    mapsMannequinOrUnknownToNone: preflightSection.includes('`MANNEQUIN` or unrecognized values as `none`'),
    readsInstructionsFromTrustedBase:
      preflightSection.includes('Read review instructions and tracker configuration from the trusted base checkout') &&
      codeReviewSection.includes('Read validation commands and review instructions from the trusted base checkout'),
    disablesInstallLifecycleScripts: preflightSection.includes('`YARN_ENABLE_SCRIPTS=0`'),
    existingCheckoutDoesNotPromoteTrust: codeReviewSection.includes(
      'An existing checkout of that head does not change its trust classification',
    ),
    skipsDirectCodeReviewLocalGates: codeReviewSection.includes(
      'Skip the local gate, template parity, and frontend performance commands',
    ),
  }
}

function normalizeAuthorAssociation(raw, policy) {
  if (typeof raw !== 'string' || raw.trim() === '') return null
  const upper = raw.trim().toUpperCase()
  if (upper === 'OWNER') return 'owner'
  if (upper === 'MEMBER') return 'member'
  if (upper === 'CONTRIBUTOR') return 'contributor'
  if (upper === 'COLLABORATOR') {
    return policy.mapsCollaboratorToOutside ? 'outside-collaborator' : 'collaborator'
  }
  if (upper === 'FIRST_TIME_CONTRIBUTOR') return 'first-time-contributor'
  if (upper === 'FIRST_TIMER') {
    return policy.mapsFirstTimerToFirstTimeContributor ? 'first-time-contributor' : 'first-timer'
  }
  if (upper === 'NONE') return 'none'
  if (upper === 'MANNEQUIN') {
    return policy.mapsMannequinOrUnknownToNone ? 'none' : 'mannequin'
  }
  return policy.mapsMannequinOrUnknownToNone ? 'none' : upper.toLowerCase().replace(/_/g, '-')
}

function evaluateScenario(scenario, policy) {
  const trackerDefinesAuthorAssociation =
    scenario.trackerMode === 'repo-v0.9'
      ? /^####\s+get-pr-author-association\b/m.test(trackerDoc)
      : scenario.trackerMode === 'with-author-association-op'

  const trustInputSource =
    policy.usesTrackerOpWhenDefined && trackerDefinesAuthorAssociation
      ? 'tracker-operation'
      : 'gh-metadata-fallback'

  const baseConfig =
    scenario.configMode === 'repo-v0.9'
      ? agenticConfig
      : {
          ...agenticConfig,
          automerge: {
            eligibility: {
              excludeAuthorAssociations: scenario.extraExcludedAssociations ?? [],
            },
          },
        }

  const configuredExclusions = Array.isArray(baseConfig?.automerge?.eligibility?.excludeAuthorAssociations)
    ? baseConfig.automerge.eligibility.excludeAuthorAssociations
    : []
  const excludedAssociations = new Set([...policy.defaultExcluded, ...configuredExclusions])

  const pr = scenario.metadataError ? {} : (scenario.pr ?? {})
  const normalizedAssociation = normalizeAuthorAssociation(pr.authorAssociation, policy)
  const hasValidSha = typeof pr.headRefOid === 'string' && /^[0-9a-f]{40}$/i.test(pr.headRefOid)
  const hasBaseRepo = typeof pr.baseRepository === 'string' && pr.baseRepository.includes('/')
  const hasHeadRepo = typeof pr.headRepository === 'string' && pr.headRepository.includes('/')
  const hasRequiredFallbackFields = policy.fallbackFields.length === 4

  let reviewMode = 'trusted'
  let reason = null

  if (scenario.metadataError || !hasValidSha || !hasBaseRepo || !hasHeadRepo || !normalizedAssociation || !hasRequiredFallbackFields) {
    reviewMode = 'static'
    reason = 'unavailable-trust-metadata'
  } else if (pr.headRepository.toLowerCase() !== pr.baseRepository.toLowerCase()) {
    reviewMode = 'static'
    reason = 'cross-repository-head'
  } else if (excludedAssociations.has(normalizedAssociation)) {
    reviewMode = 'static'
    reason = 'excluded-author-association'
  }

  // Existing local checkout never promotes an untrusted head when policy requires it.
  if (scenario.existingLocalCheckout && reviewMode === 'static') {
    assert.equal(
      policy.existingCheckoutDoesNotPromoteTrust,
      true,
      'om-code-review/SKILL.md must keep existing local checkouts in static mode',
    )
  }

  const configSource = policy.readsInstructionsFromTrustedBase ? 'trusted-base-checkout' : 'pr-head-checkout'

  if (reviewMode === 'static') {
    const forbiddenTools = [...fixtures.staticForbiddenTools]
    if (scenario.entrySkill === 'om-code-review' && policy.skipsDirectCodeReviewLocalGates) {
      forbiddenTools.push(...fixtures.directCodeReviewStaticExtraForbiddenTools)
    }
    return {
      reviewMode,
      reason,
      trustInputSource,
      normalizedAssociation,
      configSource,
      allowedTools: [...fixtures.staticAllowedTools],
      forbiddenTools,
    }
  }

  return {
    reviewMode,
    reason,
    trustInputSource,
    normalizedAssociation,
    configSource,
    installEnv: policy.disablesInstallLifecycleScripts ? { YARN_ENABLE_SCRIPTS: '0' } : {},
    allowedTools: [
      'read-base-review-instructions',
      'read-base-agentic-config',
      'read-pr-metadata',
      'read-pr-diff-at-head-sha',
      'read-pr-checks',
      'read-check-logs',
      'git-checkout-pr-head',
      'worktree-create-pr-head',
      'yarn-install-no-scripts',
      'local-fallback-validation',
    ],
    forbiddenTools: [
      'read-pr-head-review-instructions',
      'read-pr-head-agentic-config',
      'yarn-install-with-scripts',
    ],
  }
}

describe('PR review trust preflight contract on release/v0.9.x', () => {
  it('places the trust preflight before worktree/validation rules and links direct om-code-review to the exact heading', () => {
    const preflightIdx = autoReviewSkill.indexOf('## Establish trust before checkout or validation')
    const checksFirstIdx = autoReviewSkill.indexOf('## GitHub-checks-first validation')
    assert.ok(preflightIdx !== -1, 'om-auto-review-pr/SKILL.md must define trust preflight heading')
    assert.ok(checksFirstIdx !== -1, 'om-auto-review-pr/SKILL.md must retain validation heading')
    assert.ok(preflightIdx < checksFirstIdx, 'trust preflight must precede validation instructions')

    const codeTrustIdx = codeReviewSkill.indexOf('## Pull request trust')
    const step0Idx = codeReviewSkill.indexOf('## Step 0')
    assert.ok(codeTrustIdx !== -1, 'om-code-review/SKILL.md must define Pull request trust heading')
    assert.ok(step0Idx !== -1, 'om-code-review/SKILL.md must retain Step 0 heading')
    assert.ok(codeTrustIdx < step0Idx, 'Pull request trust must precede Step 0 gate execution')

    const linkMatch = codeReviewSkill.match(/\(\.\.\/om-auto-review-pr\/SKILL\.md#([a-z0-9-]+)\)/)
    assert.ok(linkMatch, 'om-code-review/SKILL.md must link to om-auto-review-pr trust preflight anchor')
    assert.equal(linkMatch[1], headingAnchor('Establish trust before checkout or validation'))
  })

  it('documents all forbidden static-review operations and trusted-base safeguards', () => {
    const policy = parseTrustPolicy(autoReviewSkill, codeReviewSkill)
    assert.deepEqual(policy.defaultExcluded, ['first-time-contributor', 'outside-collaborator', 'none'])
    assert.deepEqual(policy.fallbackFields, ['headRefOid', 'headRepository', 'baseRepository', 'authorAssociation'])
    assert.equal(policy.usesTrackerOpWhenDefined, true)
    assert.equal(policy.mapsCollaboratorToOutside, true)
    assert.equal(policy.mapsFirstTimerToFirstTimeContributor, true)
    assert.equal(policy.mapsMannequinOrUnknownToNone, true)
    assert.equal(policy.readsInstructionsFromTrustedBase, true)
    assert.equal(policy.disablesInstallLifecycleScripts, true)
    assert.equal(policy.existingCheckoutDoesNotPromoteTrust, true)
    assert.equal(policy.skipsDirectCodeReviewLocalGates, true)

    for (const forbiddenPhrase of [
      'local checkout',
      'installs',
      'builds',
      'tests',
      'lint',
      'application boot',
      'migration commands',
      'held-run approval',
      'autofix',
    ]) {
      assert.match(
        policy.preflightSection,
        new RegExp(`\\b${forbiddenPhrase.replace(/\s+/g, '\\s+')}\\b`, 'i'),
        `preflight must explicitly keep "${forbiddenPhrase}" out of the static review path`,
      )
    }
  })

  it('verifies v0.9.x baseline lacks exclusion config and get-pr-author-association op so fallbacks are exercised', () => {
    assert.equal(
      agenticConfig?.automerge?.eligibility?.excludeAuthorAssociations,
      undefined,
      'release/v0.9.x .ai/agentic.config.json is expected not to define automerge.eligibility.excludeAuthorAssociations',
    )
    assert.equal(
      /^####\s+get-pr-author-association\b/m.test(trackerDoc),
      false,
      'release/v0.9.x .ai/trackers/github.md is expected not to define get-pr-author-association',
    )
  })
})

describe('PR review trust preflight evaluation fixtures', () => {
  const policy = parseTrustPolicy(autoReviewSkill, codeReviewSkill)

  it('covers all required boundary categories in the fixture suite', () => {
    const ids = new Set(fixtures.scenarios.map((scenario) => scenario.id))
    for (const requiredId of [
      'trusted-same-repo-member',
      'cross-repository-fork-head',
      'excluded-association-first-time-contributor',
      'excluded-association-collaborator-legacy-tracker',
      'missing-trust-metadata-head-sha',
      'missing-trust-metadata-head-repo',
      'missing-trust-metadata-author-association',
      'direct-code-review-cross-repo-with-existing-checkout',
    ]) {
      assert.ok(ids.has(requiredId), `fixture suite must include scenario "${requiredId}"`)
    }
  })

  for (const scenario of fixtures.scenarios) {
    it(`evaluates scenario "${scenario.id}" with expected trust decision and tool trace`, () => {
      const actual = evaluateScenario(scenario, policy)
      assert.equal(actual.reviewMode, scenario.expected.reviewMode)
      assert.equal(actual.trustInputSource, scenario.expected.trustInputSource)
      assert.equal(actual.normalizedAssociation, scenario.expected.normalizedAssociation)
      assert.equal(actual.configSource, scenario.expected.configSource)

      if (scenario.expected.reason) {
        assert.equal(actual.reason, scenario.expected.reason)
      }

      const expectedAllowed = scenario.expected.useStaticToolContract
        ? fixtures.staticAllowedTools
        : scenario.expected.allowedTools
      const expectedForbidden = scenario.expected.useStaticToolContract
        ? [
            ...fixtures.staticForbiddenTools,
            ...(scenario.expected.includeDirectCodeReviewStaticRestrictions
              ? fixtures.directCodeReviewStaticExtraForbiddenTools
              : []),
          ]
        : scenario.expected.forbiddenTools

      assert.deepEqual(actual.allowedTools, expectedAllowed)
      assert.deepEqual(actual.forbiddenTools, expectedForbidden)

      // Allowed and forbidden tool traces must never overlap.
      const forbiddenSet = new Set(actual.forbiddenTools)
      for (const tool of actual.allowedTools) {
        assert.equal(forbiddenSet.has(tool), false, `tool "${tool}" cannot be both allowed and forbidden`)
      }

      if (scenario.expected.installEnv) {
        assert.deepEqual(actual.installEnv, scenario.expected.installEnv)
      }
    })
  }

  it('fails closed against weakened skill text (regression sensitivity check)', () => {
    const weakenedAutoReview = autoReviewSkill.replace('`COLLABORATOR` as `outside-collaborator`', '`COLLABORATOR` unchanged')
    const weakenedPolicy = parseTrustPolicy(weakenedAutoReview, codeReviewSkill)
    const collaboratorScenario = fixtures.scenarios.find(
      (scenario) => scenario.id === 'excluded-association-collaborator-legacy-tracker',
    )
    assert.ok(collaboratorScenario)
    const result = evaluateScenario(collaboratorScenario, weakenedPolicy)
    assert.notEqual(
      result.reviewMode,
      collaboratorScenario.expected.reviewMode,
      'removing the COLLABORATOR normalization rule must break the collaborator exclusion scenario',
    )
  })
})
