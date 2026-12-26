import type { EntityManager } from '@mikro-orm/postgresql'
import type { ClaimRiskAssessment } from '../lib/risk'
import type { WarrantyClaimEffectiveSettings } from '../lib/settings'
import type { WarrantyClaim, WarrantyClaimLine } from '../data/entities'
import { createWarrantyAdjudicationEvaluator } from '../services/adjudicationEvaluator'
import { computeHeaderRollups } from '../lib/stateMachine'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const CLAIM_ID = '33333333-3333-4333-8333-333333333333'
const LINE_ID = '44444444-4444-4444-8444-444444444444'

const settings: WarrantyClaimEffectiveSettings = {
  slaHours: 48,
  slaPauseOnInfoRequested: true,
  slaAtRiskThresholdPct: 75,
  autoApproveEnabled: true,
  autoApproveMaxAmount: 100,
  autoApproveCurrencyCode: 'USD',
  autoApproveRequireInWarranty: true,
  defaultWarrantyMonths: null,
  businessHours: null,
  escalationTiers: null,
  adjudicationUseRules: false,
  quarantineGrades: null,
  returnLabelProvider: null,
}

const noRisk: ClaimRiskAssessment = { level: 'none', signals: [] }
const highRisk: ClaimRiskAssessment = {
  level: 'high',
  signals: [{ id: 'duplicate_serial', level: 'high', messageKey: 'risk' }],
}

const missingPeerContainer = {
  resolve: <R = unknown>(_name: string): R => {
    throw new Error('missing dependency')
  },
}

function makeClaim(overrides: Partial<WarrantyClaim> = {}): WarrantyClaim {
  return {
    id: CLAIM_ID,
    claimType: 'warranty',
    status: 'submitted',
    currencyCode: 'USD',
    totalClaimedAmount: '50.00',
    customerId: null,
    orderId: null,
    reasonCode: null,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    ...overrides,
  } as unknown as WarrantyClaim
}

function makeLine(overrides: Partial<WarrantyClaimLine> = {}): WarrantyClaimLine {
  return {
    id: LINE_ID,
    warrantyStatus: 'in_warranty',
    lineStatus: 'submitted',
    qtyClaimed: '1',
    creditAmount: '50.00',
    disposition: null,
    conditionGrade: null,
    quarantineStatus: 'none',
    ...overrides,
  } as unknown as WarrantyClaimLine
}

async function evaluate(input: {
  claim?: WarrantyClaim
  lines?: WarrantyClaimLine[]
  settings?: WarrantyClaimEffectiveSettings
  risk?: ClaimRiskAssessment
  container?: { resolve: <R = unknown>(name: string) => R }
  now?: Date
}) {
  const evaluator = createWarrantyAdjudicationEvaluator()
  return evaluator.evaluate({
    claim: input.claim ?? makeClaim(),
    lines: input.lines ?? [makeLine()],
    settings: input.settings ?? settings,
    risk: input.risk ?? noRisk,
    container: input.container ?? missingPeerContainer,
    em: {} as EntityManager,
    scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
    ...(input.now ? { now: input.now } : {}),
  })
}

describe('warranty adjudication evaluator', () => {
  test.each([
    [null, 'manual_review'],
    ['0', 'auto_approve'],
    ['95', 'auto_approve'],
    ['95.00001', 'manual_review'],
  ] as const)('checks the cap with a second line worth %s', async (creditAmount, expected) => {
    const lines = [makeLine({ creditAmount: '5' }), makeLine({ id: CLAIM_ID, creditAmount })]
    const { totalClaimedAmountExact } = computeHeaderRollups(lines)
    const result = await evaluate({ lines, claim: makeClaim({ totalClaimedAmount: totalClaimedAmountExact }) })
    expect(result.decision).toBe(expected)
    expect(result.facts.fullyValued).toBe(creditAmount !== null)
  })

  const guard = { rule: { ruleType: 'GUARD' }, conditionResult: true }
  const failedGuard = { ...guard, conditionResult: false }
  const action = { rule: { ruleType: 'ACTION' }, conditionResult: false }
  test.each([
    [{ allowed: true, executedRules: [] }, 'manual_review'],
    [{ allowed: true, executedRules: [action] }, 'manual_review'],
    [{ allowed: true, executedRules: [{ ...action, conditionResult: true }] }, 'manual_review'],
    [{ allowed: true, executedRules: [guard, action] }, 'auto_approve'],
    [{ allowed: false, executedRules: [failedGuard] }, 'manual_review'],
    [{ allowed: true, executedRules: [guard, failedGuard] }, 'manual_review'],
    [{ allowed: true, executedRules: [guard], errors: ['failed'] }, 'manual_review'],
    [{ allowed: true, executedRules: [guard], errors: 'failed' }, 'manual_review'],
    [{ allowed: true, executedRules: [guard], error: 'failed' }, 'manual_review'],
    [{ result: { decision: 'auto_approve' } }, 'auto_approve'],
    [{ decision: 'auto_approve', result: { errors: ['failed'] } }, 'manual_review'],
  ] as const)('requires affirmative delegated approval for %j', async (response, expected) => {
    const result = await evaluate({
      settings: { ...settings, adjudicationUseRules: true, autoApproveEnabled: false },
      container: { resolve: <R = unknown>(): R => ({ executeRules: async () => response }) as R },
    })
    expect(result.decision).toBe(expected)
  })

  test('flag off and light auto-approve conditions met returns auto_approve', async () => {
    const result = await evaluate({})

    expect(result.decision).toBe('auto_approve')
    expect(result.facts).toMatchObject({
      rule: 'light',
      autoApproveEligible: true,
      forcedManualByRisk: false,
      riskLevel: 'none',
    })
  })

  test('flag off and light auto-approve conditions not met returns manual_review', async () => {
    const result = await evaluate({
      claim: makeClaim({ totalClaimedAmount: '150.00' }),
    })

    expect(result.decision).toBe('manual_review')
    expect(result.facts).toMatchObject({
      rule: 'light',
      autoApproveEligible: false,
      amountWithinLimit: false,
    })
  })

  test('flag on with no business_rules peer falls back to the light rule without crashing', async () => {
    const result = await evaluate({
      settings: { ...settings, adjudicationUseRules: true },
    })

    expect(result.decision).toBe('auto_approve')
    expect(result.facts).toMatchObject({
      rule: 'light',
      autoApproveEligible: true,
    })
  })

  test('high risk forces manual_review even when light conditions would auto-approve', async () => {
    const result = await evaluate({ risk: highRisk })

    expect(result.decision).toBe('manual_review')
    expect(result.facts).toMatchObject({
      rule: 'light',
      forcedManualByRisk: true,
      riskLevel: 'high',
    })
  })

  test('rule execution failures force manual review instead of light auto-approval', async () => {
    const result = await evaluate({
      settings: { ...settings, adjudicationUseRules: true },
      container: {
        resolve: <R = unknown>(): R => ({
          evaluateWarrantyClaim: async () => {
            throw new Error('rule runtime failed')
          },
        }) as R,
      },
    })

    expect(result).toMatchObject({
      decision: 'manual_review',
      facts: { rule: 'business_rules', failureReason: 'execution_failed' },
    })
  })

  test('malformed and error-bearing rule results force manual review', async () => {
    const malformed = await evaluate({
      settings: { ...settings, adjudicationUseRules: true },
      container: {
        resolve: <R = unknown>(): R => ({ evaluateWarrantyClaim: async () => ({ unexpected: true }) }) as R,
      },
    })
    const withErrors = await evaluate({
      settings: { ...settings, adjudicationUseRules: true },
      container: {
        resolve: <R = unknown>(): R => ({
          evaluateWarrantyClaim: async () => ({ allowed: true, executedRules: ['rule-1'], errors: ['failed'] }),
        }) as R,
      },
    })

    expect(malformed).toMatchObject({
      decision: 'manual_review',
      facts: { failureReason: 'invalid_result' },
    })
    expect(withErrors).toMatchObject({
      decision: 'manual_review',
      facts: { failureReason: 'rule_errors', errorCount: 1 },
    })
  })

  test('uses explicit warranty expiry and assessment date consistently without mutating intake snapshots', async () => {
    const extendedLine = makeLine({
      purchaseDate: new Date('2025-01-15T00:00:00.000Z'),
      warrantyMonths: 1,
      warrantyExpiresAt: new Date('2027-01-15T00:00:00.000Z'),
      warrantyStatus: 'out_of_warranty',
    })
    const shortenedLine = makeLine({
      purchaseDate: new Date('2025-01-15T00:00:00.000Z'),
      warrantyMonths: 24,
      warrantyExpiresAt: new Date('2025-06-15T00:00:00.000Z'),
      warrantyStatus: 'in_warranty',
    })

    const extendedBeforeExpiry = await evaluate({
      lines: [extendedLine],
      now: new Date('2027-01-15T00:00:00.000Z'),
    })
    const extendedAfterExpiry = await evaluate({
      lines: [extendedLine],
      now: new Date('2027-01-15T00:00:00.001Z'),
    })
    const shortenedAtFixedDate = await evaluate({
      lines: [shortenedLine],
      now: new Date('2026-03-01T12:00:00.000Z'),
    })

    expect(extendedBeforeExpiry).toMatchObject({
      decision: 'auto_approve',
      facts: {
        warrantyRequirementSatisfied: true,
        evaluatedAt: '2027-01-15T00:00:00.000Z',
        lineCoverage: [
          {
            lineId: LINE_ID,
            status: 'in_warranty',
            source: 'explicit_expiry',
            warrantyExpiresAt: '2027-01-15T00:00:00.000Z',
            storedStatus: 'out_of_warranty',
          },
        ],
      },
    })
    expect(extendedAfterExpiry).toMatchObject({
      decision: 'manual_review',
      facts: {
        warrantyRequirementSatisfied: false,
        evaluatedAt: '2027-01-15T00:00:00.001Z',
        lineCoverage: [
          {
            lineId: LINE_ID,
            status: 'out_of_warranty',
            source: 'explicit_expiry',
            storedStatus: 'out_of_warranty',
          },
        ],
      },
    })
    expect(shortenedAtFixedDate).toMatchObject({
      decision: 'manual_review',
      facts: {
        warrantyRequirementSatisfied: false,
        lineCoverage: [
          {
            lineId: LINE_ID,
            status: 'out_of_warranty',
            source: 'explicit_expiry',
            storedStatus: 'in_warranty',
          },
        ],
      },
    })
    expect(shortenedLine.warrantyStatus).toBe('in_warranty')
  })

  test('passes unified coverage status alongside stored intake status to business rules', async () => {
    const evaluateWarrantyClaim = jest.fn(async () => ({ decision: 'manual_review' }))
    const line = makeLine({
      purchaseDate: new Date('2025-01-15T00:00:00.000Z'),
      warrantyMonths: 24,
      warrantyExpiresAt: new Date('2025-06-15T00:00:00.000Z'),
      warrantyStatus: 'in_warranty',
    })

    await evaluate({
      lines: [line],
      settings: { ...settings, adjudicationUseRules: true },
      now: new Date('2026-03-01T12:00:00.000Z'),
      container: {
        resolve: <R = unknown>(): R => ({ evaluateWarrantyClaim }) as R,
      },
    })

    expect(evaluateWarrantyClaim).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          lines: [
            expect.objectContaining({
              id: LINE_ID,
              warrantyStatus: 'out_of_warranty',
              storedWarrantyStatus: 'in_warranty',
              warrantyCoverageSource: 'explicit_expiry',
              warrantyExpiresAt: '2025-06-15T00:00:00.000Z',
            }),
          ],
        }),
      }),
    )
  })

  test('rejects an invalid assessment date even when the claim has no lines', async () => {
    await expect(evaluate({ lines: [], now: new Date('invalid') })).rejects.toThrow(
      '[internal] invalid warranty coverage assessment date',
    )
  })
})
