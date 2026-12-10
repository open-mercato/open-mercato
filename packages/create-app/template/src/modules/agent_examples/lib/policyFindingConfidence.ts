import { z } from 'zod'
import {
  getIntegrityChecker,
  registerIntegrityChecker,
  type IntegrityCheckerFn,
  type IntegrityCheckerViolation,
} from '@open-mercato/enterprise/modules/agent_orchestrator/lib/sdk/integrityCheckers'

export const POLICY_FINDING_CONFIDENCE_CHECKER_ID = 'agent_examples.policy_finding_confidence'
export const LOW_CONFIDENCE_REASON = 'low_confidence'
export const DEFAULT_MIN_CONFIDENCE = 0.5

const checkerConfigSchema = z
  .object({ minConfidence: z.number().min(0).max(1).default(DEFAULT_MIN_CONFIDENCE) })
  .strict()

const findingsSchema = z.object({
  data: z.object({
    findings: z.array(z.object({ confidence: z.number() }).passthrough()),
  }),
})

/**
 * The `custom` integrity checker of the `support.policy_check` example agent.
 *
 * A domain rule the built-in rule kinds cannot express: a finding the model is
 * unsure about must not pass silently. Every finding whose `confidence` is
 * below `config.minConfidence` (default 0.5) is reported as a `low_confidence`
 * violation at its concrete path (`data.findings[1]`); the rule's `onViolation`
 * decides what happens to it (`flag` keeps it and holds auto-approval).
 *
 * The checker receives private copies of the output and input, so it never
 * mutates the run. A malformed `config`, or an output without
 * `data.findings[*].confidence`, throws, which the pipeline records as
 * `checker_error` and blocks the run: a misconfigured rule or a schema the
 * checker does not understand fails closed instead of passing silently.
 */
export const policyFindingConfidenceChecker: IntegrityCheckerFn = ({ output, config }) => {
  const { minConfidence } = checkerConfigSchema.parse(config ?? {})
  const { data } = findingsSchema.parse(output)
  const violations: IntegrityCheckerViolation[] = []
  data.findings.forEach((finding, index) => {
    if (finding.confidence < minConfidence) {
      violations.push({ itemPath: `data.findings[${index}]`, reason: LOW_CONFIDENCE_REASON })
    }
  })
  return { violations }
}

/**
 * Registers the checker once per process. `registerIntegrityChecker` throws on
 * a duplicate id, so the example skips the call when the id is already taken
 * (for example when the agents file is evaluated again by hot reload).
 */
export function registerPolicyFindingConfidenceChecker(): void {
  if (getIntegrityChecker(POLICY_FINDING_CONFIDENCE_CHECKER_ID)) return
  registerIntegrityChecker(POLICY_FINDING_CONFIDENCE_CHECKER_ID, policyFindingConfidenceChecker)
}
