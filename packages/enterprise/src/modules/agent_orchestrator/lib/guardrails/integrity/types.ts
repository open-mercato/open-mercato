import type { AwilixContainer } from 'awilix'
import type { ReferenceResolverPrincipal } from '@open-mercato/shared/lib/ai/referenceResolver'
import type { CitableSource, GuardrailCheck, IntegrityRule } from '../../../data/validators'

/**
 * The shared contract every output-integrity rule implements (spec
 * `2026-10-21-output-integrity-guardrails` → Pipeline order). A rule receives the
 * output produced by the previous rule and returns a NEW output plus exactly one
 * redacted check; it never mutates `ctx.output` or `ctx.input`.
 */
export type IntegrityToolCall = {
  toolName: string
  args: unknown
  result: unknown
  error?: string
}

export type IntegrityRuleScope = {
  tenantId: string
  organizationId: string | null
  /** The identity the run's tools act as; forwarded to reference resolvers for per-record access checks. */
  principal?: ReferenceResolverPrincipal
}

export type IntegrityRuleContext = {
  /** The current result envelope; rule paths are relative to it. */
  output: unknown
  /** The run input; `source.input` and similar paths resolve into it. */
  input: unknown
  /** In-memory tool calls of the run, in call order. */
  toolCalls: readonly IntegrityToolCall[]
  /**
   * In-memory tool calls of the run's in-process `delegate_agent` sub-runs, in
   * call order; collected only when a rule opts in with `includeSubRuns`.
   */
  subRunToolCalls?: readonly IntegrityToolCall[]
  /** Citable sources assembled for the run's context bundle (handed to custom checkers). */
  citableSources?: readonly CitableSource[]
  /** Context assembly threw, so an empty `citableSources` is a failure, not "nothing found". */
  retrievalFailed?: boolean
  /** Version of the integrity rule set the check rows pin. */
  guardrailSetVersion: string
  scope?: IntegrityRuleScope
  container?: AwilixContainer
  /**
   * Every check recorded before this rule ran (earlier integrity rules, then
   * grounding and tool scope); set for `abstain_or_review`, which reacts to them.
   */
  priorChecks?: readonly GuardrailCheck[]
}

export type IntegrityViolation = {
  itemPath: string
  reason: string
}

export const MAX_EVIDENCE_VIOLATIONS = 20

export const INTEGRITY_REPAIR_INVALID = 'integrity_repair_invalid'

export type IntegrityReviewKind = 'needs_review' | 'not_applicable'

/**
 * Asked by an `abstain_or_review` rule whose `needsReview` outcome fired, or whose
 * `notApplicable` outcome opted into `route: 'review'` (never in shadow mode).
 * A missing `kind` means `needs_review`.
 */
export type IntegrityReviewRequest = {
  ruleId: string
  route: 'flag' | 'review'
  reasons: string[]
  kind?: IntegrityReviewKind
}

/** Stable codes for a signal that fired because something failed rather than came back empty. */
export const INTEGRITY_FAILURE_TOOL = 'tool_failed'
export const INTEGRITY_FAILURE_RETRIEVAL = 'retrieval_failed'
export type IntegrityFailureCode = typeof INTEGRITY_FAILURE_TOOL | typeof INTEGRITY_FAILURE_RETRIEVAL

/** Reported by an `abstain_or_review` rule when a fired signal came from a failure (never in shadow mode). */
export type IntegrityFailureReport = {
  ruleId: string
  failures: IntegrityFailureCode[]
}

export type IntegrityRuleOutcome = {
  output: unknown
  check: GuardrailCheck
  changed: boolean
  blocked: boolean
  reviewRequest?: IntegrityReviewRequest
  failureReport?: IntegrityFailureReport
}

/**
 * Rules may be synchronous (`evidence_quote`) or asynchronous (resolver-backed
 * kinds); the pipeline always awaits the returned value.
 */
export type IntegrityRuleEvaluator<Rule extends IntegrityRule = IntegrityRule> = (
  ctx: IntegrityRuleContext,
  rule: Rule,
) => IntegrityRuleOutcome | Promise<IntegrityRuleOutcome>
