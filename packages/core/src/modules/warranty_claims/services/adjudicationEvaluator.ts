import type { EntityManager } from '@mikro-orm/postgresql'
import type { WarrantyClaimEffectiveSettings } from '../lib/settings'
import type { ClaimRiskAssessment } from '../lib/risk'
import type { WarrantyClaim, WarrantyClaimLine } from '../data/entities'
import { tryResolve } from '../lib/tryResolve'
import { assertValidAssessmentDate, resolveWarrantyCoverageDecision } from '../lib/coverage'
import { parseDecimal } from '@open-mercato/shared/lib/decimal'

export interface WarrantyAdjudicationDecision {
  decision: 'auto_approve' | 'manual_review'
  facts: Record<string, unknown>
}

export interface WarrantyAdjudicationEvaluator {
  evaluate(args: {
    claim: WarrantyClaim
    lines: WarrantyClaimLine[]
    settings: WarrantyClaimEffectiveSettings
    risk: ClaimRiskAssessment
    container: { resolve: <R = unknown>(n: string) => R }
    em: EntityManager
    scope: { tenantId: string; organizationId: string }
    now?: Date
  }): Promise<WarrantyAdjudicationDecision>
}

type BusinessRulesClaimData = {
  claim: Record<string, unknown>
  lines: Array<Record<string, unknown>>
  settings: Record<string, unknown>
  risk: ClaimRiskAssessment
}

type BusinessRulesClaimEvaluationArgs = {
  claim: WarrantyClaim
  lines: WarrantyClaimLine[]
  settings: WarrantyClaimEffectiveSettings
  risk: ClaimRiskAssessment
  em: EntityManager
  scope: { tenantId: string; organizationId: string }
  data: BusinessRulesClaimData
}

type BusinessRulesExecutionContext = {
  entityType: string
  entityId: string
  eventType: string
  data: BusinessRulesClaimData
  tenantId: string
  organizationId: string
  dryRun: boolean
}

type BusinessRulesExecutionResult = {
  allowed?: boolean
  executedRules?: unknown[]
  errors?: unknown[]
}

type BusinessRulesServiceLike = {
  evaluateWarrantyClaim?: (args: BusinessRulesClaimEvaluationArgs) => Promise<unknown>
  evaluate?: (args: BusinessRulesClaimEvaluationArgs) => Promise<unknown>
  executeRules?: (em: EntityManager, context: BusinessRulesExecutionContext) => Promise<BusinessRulesExecutionResult>
}

type LightDecisionEvaluation = {
  eligible: boolean
  facts: Record<string, unknown>
}

type BusinessRulesEvaluation =
  | { kind: 'unavailable' }
  | { kind: 'decision'; value: WarrantyAdjudicationDecision }

function numericAmount(value: string | number | null | undefined): number {
  if (value === null || value === undefined) return 0
  const parsed = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(parsed) ? parsed : 0
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function readDecision(value: unknown): WarrantyAdjudicationDecision['decision'] | null {
  return value === 'auto_approve' || value === 'manual_review' ? value : null
}

function buildBusinessRulesData(
  args: {
    claim: WarrantyClaim
    lines: WarrantyClaimLine[]
    settings: WarrantyClaimEffectiveSettings
    risk: ClaimRiskAssessment
  },
  assessedAt: Date,
): BusinessRulesClaimData {
  return {
    claim: {
      id: args.claim.id,
      claimType: args.claim.claimType,
      status: args.claim.status,
      currencyCode: args.claim.currencyCode ?? null,
      totalClaimedAmount: numericAmount(args.claim.totalClaimedAmount),
      customerId: args.claim.customerId ?? null,
      orderId: args.claim.orderId ?? null,
      reasonCode: args.claim.reasonCode ?? null,
    },
    lines: args.lines.map((line) => {
      const coverage = resolveWarrantyCoverageDecision(line, assessedAt)
      return {
        id: line.id,
        warrantyStatus: coverage.status,
        storedWarrantyStatus: coverage.storedStatus,
        warrantyCoverageSource: coverage.source,
        warrantyExpiresAt: coverage.warrantyExpiresAt ? coverage.warrantyExpiresAt.toISOString() : null,
        lineStatus: line.lineStatus,
        qtyClaimed: numericAmount(line.qtyClaimed),
        creditAmount: numericAmount(line.creditAmount),
        disposition: line.disposition ?? null,
        conditionGrade: line.conditionGrade ?? null,
        quarantineStatus: line.quarantineStatus,
      }
    }),
    settings: {
      autoApproveEnabled: args.settings.autoApproveEnabled,
      autoApproveMaxAmount: args.settings.autoApproveMaxAmount,
      autoApproveCurrencyCode: args.settings.autoApproveCurrencyCode,
      autoApproveRequireInWarranty: args.settings.autoApproveRequireInWarranty,
      adjudicationUseRules: args.settings.adjudicationUseRules,
    },
    risk: args.risk,
  }
}

function evaluateLightEligibility(
  args: {
    claim: WarrantyClaim
    lines: WarrantyClaimLine[]
    settings: WarrantyClaimEffectiveSettings
    risk: ClaimRiskAssessment
  },
  assessedAt: Date,
): LightDecisionEvaluation {
  const currencyCode = args.claim.currencyCode ?? null
  const hasLimit = args.settings.autoApproveMaxAmount !== null && args.settings.autoApproveCurrencyCode !== null
  const currencyMatches = currencyCode === args.settings.autoApproveCurrencyCode
  // A zero/indeterminate claimed amount must NOT satisfy the cap — a valuable claim whose
  // value has not been entered yet would otherwise auto-approve as though it were worth 0
  // (WQA-009). Require a positive claimed amount so undetermined value routes to manual review.
  const claimedAmount = parseDecimal(args.claim.totalClaimedAmount)
  const maxAmount = parseDecimal(args.settings.autoApproveMaxAmountExact ?? args.settings.autoApproveMaxAmount)
  const fullyValued = args.lines.every((line) => parseDecimal(line.creditAmount)?.gte(0) === true)
  const amountWithinLimit = fullyValued
    && maxAmount !== null
    && claimedAmount !== null
    && claimedAmount.gt(0)
    && claimedAmount.lte(maxAmount)
  const lineCoverages = args.lines.map((line) => ({
    lineId: line.id,
    ...resolveWarrantyCoverageDecision(line, assessedAt),
  }))
  const warrantyRequirementSatisfied = !args.settings.autoApproveRequireInWarranty
    || lineCoverages.every((coverage) => coverage.status === 'in_warranty')
  const eligible = args.settings.autoApproveEnabled
    && hasLimit
    && args.lines.length > 0
    && currencyMatches
    && amountWithinLimit
    && warrantyRequirementSatisfied
    && args.risk.signals.length === 0

  return {
    eligible,
    facts: {
      rule: 'light',
      mode: 'light',
      autoApproveEligible: eligible,
      forcedManualByRisk: false,
      autoApproveEnabled: args.settings.autoApproveEnabled,
      hasLimit,
      lineCount: args.lines.length,
      currencyMatches,
      fullyValued,
      amountWithinLimit,
      warrantyRequirementSatisfied,
      evaluatedAt: assessedAt.toISOString(),
      lineCoverage: lineCoverages.map((coverage) => ({
        lineId: coverage.lineId,
        status: coverage.status,
        source: coverage.source,
        warrantyExpiresAt: coverage.warrantyExpiresAt ? coverage.warrantyExpiresAt.toISOString() : null,
        storedStatus: coverage.storedStatus,
      })),
      riskLevel: args.risk.level,
      riskSignalCount: args.risk.signals.length,
    },
  }
}

function lightDecision(
  args: {
    claim: WarrantyClaim
    lines: WarrantyClaimLine[]
    settings: WarrantyClaimEffectiveSettings
    risk: ClaimRiskAssessment
  },
  assessedAt: Date,
): WarrantyAdjudicationDecision {
  const light = evaluateLightEligibility(args, assessedAt)
  return {
    decision: light.eligible ? 'auto_approve' : 'manual_review',
    facts: light.facts,
  }
}

function businessRulesDecision(
  decision: WarrantyAdjudicationDecision['decision'],
  risk: ClaimRiskAssessment,
  facts: Record<string, unknown>,
): WarrantyAdjudicationDecision {
  return {
    decision,
    facts: {
      rule: 'business_rules',
      mode: 'business_rules',
      delegated: true,
      autoApproveEligible: decision === 'auto_approve',
      forcedManualByRisk: false,
      riskLevel: risk.level,
      riskSignalCount: risk.signals.length,
      ...facts,
    },
  }
}

function parseBusinessRulesDecision(value: unknown, risk: ClaimRiskAssessment): WarrantyAdjudicationDecision | null {
  if (!isRecord(value)) return null

  const nestedResult = isRecord(value.result) ? value.result : null
  const results = nestedResult ? [value, nestedResult] : [value]
  if (results.some((result) =>
    (result.decision != null && !readDecision(result.decision))
    || (result.allowed != null && typeof result.allowed !== 'boolean')
    || (result.errors != null && !Array.isArray(result.errors))
    || (result.executedRules != null && !Array.isArray(result.executedRules))
  )) return null
  const decisions = results.map((result) => readDecision(result.decision))
  const rules = results.flatMap((result) => Array.isArray(result.executedRules) ? result.executedRules : [])
  const errors = results.flatMap((result) => Array.isArray(result.errors) ? result.errors : [])
  const guards = rules.filter(isRecord).filter((entry) => isRecord(entry.rule) && entry.rule.ruleType === 'GUARD')
  const allowed = value.allowed ?? nestedResult?.allowed
  const errorCount = errors.length || results.concat(rules.filter(isRecord)).filter((entry) => entry.error).length
  if (!errorCount && !decisions.some(Boolean) && typeof allowed !== 'boolean') return null

  const approved = !errorCount
    && !decisions.includes('manual_review')
    && !results.some((result) => result.allowed === false)
    && guards.every((entry) => entry.conditionResult === true)
    && (decisions.includes('auto_approve') || (allowed === true && guards.length > 0))
  return businessRulesDecision(approved ? 'auto_approve' : 'manual_review', risk, {
    allowed: allowed ?? null,
    executedRuleCount: rules.length,
    errorCount,
    ...(errorCount ? { failureReason: 'rule_errors' } : {}),
  })
}

async function evaluateWithBusinessRules(
  args: {
    claim: WarrantyClaim
    lines: WarrantyClaimLine[]
    settings: WarrantyClaimEffectiveSettings
    risk: ClaimRiskAssessment
    container: { resolve: <R = unknown>(n: string) => R }
    em: EntityManager
    scope: { tenantId: string; organizationId: string }
  },
  assessedAt: Date,
): Promise<BusinessRulesEvaluation> {
  const service = tryResolve<BusinessRulesServiceLike>(args.container, 'businessRulesService')
    ?? tryResolve<BusinessRulesServiceLike>(args.container, 'ruleEngine')
  if (!service) return { kind: 'unavailable' }

  const data = buildBusinessRulesData(args, assessedAt)
  const serviceArgs: BusinessRulesClaimEvaluationArgs = {
    claim: args.claim,
    lines: args.lines,
    settings: args.settings,
    risk: args.risk,
    em: args.em,
    scope: args.scope,
    data,
  }

  if (typeof service.evaluateWarrantyClaim === 'function') {
    const value = parseBusinessRulesDecision(await service.evaluateWarrantyClaim(serviceArgs), args.risk)
    return {
      kind: 'decision',
      value: value ?? businessRulesDecision('manual_review', args.risk, { failureReason: 'invalid_result' }),
    }
  }

  if (typeof service.evaluate === 'function') {
    const value = parseBusinessRulesDecision(await service.evaluate(serviceArgs), args.risk)
    return {
      kind: 'decision',
      value: value ?? businessRulesDecision('manual_review', args.risk, { failureReason: 'invalid_result' }),
    }
  }

  if (typeof service.executeRules === 'function') {
    const value = parseBusinessRulesDecision(await service.executeRules(args.em, {
      entityType: 'warranty_claims:claim',
      entityId: args.claim.id,
      eventType: 'warranty_claims.claim.adjudicate',
      data,
      tenantId: args.scope.tenantId,
      organizationId: args.scope.organizationId,
      dryRun: true,
    }), args.risk)
    return {
      kind: 'decision',
      value: value ?? businessRulesDecision('manual_review', args.risk, { failureReason: 'invalid_result' }),
    }
  }

  return {
    kind: 'decision',
    value: businessRulesDecision('manual_review', args.risk, { failureReason: 'unsupported_service' }),
  }
}

export function createWarrantyAdjudicationEvaluator(): WarrantyAdjudicationEvaluator {
  return {
    async evaluate(args) {
      const assessedAt = assertValidAssessmentDate(args.now ?? new Date())
      if (args.risk.level === 'high') {
        const light = evaluateLightEligibility(args, assessedAt)
        return {
          decision: 'manual_review',
          facts: {
            ...light.facts,
            riskLevel: args.risk.level,
            riskSignalCount: args.risk.signals.length,
            forcedManualByRisk: true,
          },
        }
      }

      if (args.settings.adjudicationUseRules) {
        try {
          const evaluation = await evaluateWithBusinessRules(args, assessedAt)
          if (evaluation.kind === 'decision') return evaluation.value
        } catch {
          return businessRulesDecision('manual_review', args.risk, {
            failureReason: 'execution_failed',
          })
        }
      }

      return lightDecision(args, assessedAt)
    },
  }
}
