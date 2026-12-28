import {
  canDeleteStatement,
  canTransition,
  evaluateSubmissionGate,
  isAmendWindowOpen,
} from '../statement-lifecycle'
import { EUDR_STATEMENT_STATUSES } from '../../data/validators'

describe('canTransition', () => {
  it('allows only declared statement status transitions', () => {
    expect(canTransition('draft', 'submitted')).toBe(true)
    expect(canTransition('available', 'withdrawn')).toBe(true)
    expect(canTransition('archived', 'draft')).toBe(false)
    expect(canTransition('draft', 'available')).toBe(false)
  })
})

describe('canDeleteStatement', () => {
  it('only offers deletion for drafts', () => {
    for (const status of EUDR_STATEMENT_STATUSES) {
      expect(canDeleteStatement(status)).toBe(status === 'draft')
    }
  })

  it('keeps archived terminal, so a blocked delete has no un-archive escape hatch', () => {
    for (const status of EUDR_STATEMENT_STATUSES) {
      expect(canTransition('archived', status)).toBe(false)
    }
  })
})

describe('isAmendWindowOpen', () => {
  it('is open for references issued within seventy-two hours', () => {
    const now = new Date('2026-07-06T12:00:00.000Z')

    expect(isAmendWindowOpen(new Date('2026-07-03T12:00:00.000Z'), now)).toBe(true)
    expect(isAmendWindowOpen(new Date('2026-07-03T11:59:59.999Z'), now)).toBe(false)
    expect(isAmendWindowOpen(null, now)).toBe(false)
  })
})

describe('evaluateSubmissionGate', () => {
  it.each(['sme_trader', 'non_sme_trader', null])('requires manual verification even with upstream references for %s', (actorRole) => {
    const gate = evaluateSubmissionGate({
      actorRole, referencedStatementsCount: 1, submissions: [], latestAssessment: null,
    })
    expect(gate.allowed).toBe(false)
    expect(gate.reasons).toContain('manualReview')
  })

  it.each(['domestic_production', 'trade', null])('requires manual review for operator activity %s', (activityType) => {
    expect(evaluateSubmissionGate({
      actorRole: 'operator', activityType, referencedStatementsCount: 0, submissions: [], latestAssessment: null,
    }).reasons).toContain('manualReview')
  })

  it('never clears a low-risk origin over an adverse decision or unresolved risk', () => {
    const result = evaluateSubmissionGate({
      actorRole: 'operator', activityType: 'import', quantityKg: 20, referencedStatementsCount: 0,
      submissions: [{ status: 'verified', completenessScore: 100, originCountry: 'PL' }],
      latestAssessment: {
        conclusion: 'non_negligible', countryRisks: [{ country: 'PL', tier: 'low' }],
        reviewDueAt: null, documented: true, current: true, unresolved: true,
        hasConcernAnswers: true, hasCompletedMitigation: true,
      },
    })
    expect(result.reasons).toEqual(['riskConclusionMissing', 'riskReviewOverdue', 'mitigationIncomplete'])
  })

  it('blocks submissions from low-risk countries without an assessment', () => {
    expect(evaluateSubmissionGate({
      actorRole: 'operator', activityType: 'import', quantityKg: 20,
      referencedStatementsCount: 0,
      submissions: [
        { status: 'verified', completenessScore: 100, originCountry: 'PL' },
        { status: 'verified', completenessScore: 100, originCountry: 'US' },
      ],
      latestAssessment: null,
    })).toEqual({
      allowed: false,
      reasons: ['riskConclusionMissing'],
    })
  })

  it('requires a negligible risk conclusion for non-low countries', () => {
    expect(evaluateSubmissionGate({
      actorRole: 'operator', activityType: 'import', quantityKg: 20,
      referencedStatementsCount: 0,
      submissions: [
        { status: 'verified', completenessScore: 100, originCountry: 'BR' },
      ],
      latestAssessment: null,
    })).toEqual({
      allowed: false,
      reasons: ['riskConclusionMissing'],
    })
  })

  it('detects stale, overdue, and incomplete mitigation assessment blockers', () => {
    const result = evaluateSubmissionGate({
      actorRole: 'operator', activityType: 'import', quantityKg: 20,
      referencedStatementsCount: 0,
      submissions: [
        { status: 'verified', completenessScore: 100, originCountry: 'BR' },
      ],
      latestAssessment: {
        documented: true, current: true, unresolved: false, conclusion: 'negligible',
        countryRisks: [{ country: 'US', tier: 'low' }],
        reviewDueAt: '2026-07-01',
        hasConcernAnswers: true,
        hasCompletedMitigation: false,
      },
      now: new Date('2026-07-06T00:00:00.000Z'),
    })

    expect(result).toEqual({
      allowed: false,
      reasons: ['riskAssessmentStale', 'riskReviewOverdue', 'mitigationIncomplete'],
    })
  })

  it('reports evidence readiness blockers', () => {
    const result = evaluateSubmissionGate({
      actorRole: 'operator', activityType: 'import', quantityKg: 20,
      referencedStatementsCount: 0,
      submissions: [
        { status: 'submitted', completenessScore: 80, originCountry: null },
      ],
      latestAssessment: null,
    })

    expect(result.reasons).toEqual([
      'submissionsNotReady',
      'originCountryMissing',
      'riskConclusionMissing',
    ])
  })
})
