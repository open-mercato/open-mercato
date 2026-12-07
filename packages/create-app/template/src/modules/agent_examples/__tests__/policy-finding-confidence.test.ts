import { z } from 'zod'
import { parseAgentIntegrityRules } from '@open-mercato/enterprise/modules/agent_orchestrator/lib/guardrails/integrity/declaration'
import { runOutputPipeline } from '@open-mercato/enterprise/modules/agent_orchestrator/lib/guardrails/integrity/pipeline'
import { GuardrailService } from '@open-mercato/enterprise/modules/agent_orchestrator/lib/guardrails/guardrailService'
import {
  getIntegrityChecker,
  resetIntegrityCheckersForTests,
} from '@open-mercato/enterprise/modules/agent_orchestrator/lib/sdk/integrityCheckers'
import { policyCheckResult, type PolicyCheckResult } from '../data/validators'
import { policyCheckIntegrity } from '../lib/policyCheckIntegrity'
import {
  LOW_CONFIDENCE_REASON,
  POLICY_FINDING_CONFIDENCE_CHECKER_ID,
  policyFindingConfidenceChecker,
  registerPolicyFindingConfidenceChecker,
} from '../lib/policyFindingConfidence'

function finding(policyId: string, confidence: number) {
  return {
    policyId,
    explanation: `breaks ${policyId}`,
    evidence: [{ quote: 'send me your account password', start: 0, end: 29 }],
    confidence,
  }
}

function envelope(confidences: number[]): PolicyCheckResult {
  return {
    kind: 'research',
    data: { findings: confidences.map((confidence, index) => finding(`policy-${index}`, confidence)) },
  }
}

const input = { reply: 'send me your account password', policySetVersion: '2026.1' }

beforeEach(() => {
  resetIntegrityCheckersForTests()
})

describe('policyFindingConfidenceChecker', () => {
  it('reports every finding below the configured minimum at its concrete path', async () => {
    const result = await policyFindingConfidenceChecker({
      output: envelope([0.9, 0.2, 0.5, 0.49]),
      input,
      toolCalls: [],
      citableSources: [],
      config: { minConfidence: 0.5 },
    })
    expect(result).toEqual({
      violations: [
        { itemPath: 'data.findings[1]', reason: LOW_CONFIDENCE_REASON },
        { itemPath: 'data.findings[3]', reason: LOW_CONFIDENCE_REASON },
      ],
    })
  })

  it('defaults the minimum to 0.5 when the rule declares no config', async () => {
    const result = await policyFindingConfidenceChecker({
      output: envelope([0.4, 0.6]),
      input,
      toolCalls: [],
      citableSources: [],
    })
    expect(result.violations).toEqual([{ itemPath: 'data.findings[0]', reason: LOW_CONFIDENCE_REASON }])
  })

  it('throws on a malformed config so the rule fails closed', () => {
    expect(() =>
      policyFindingConfidenceChecker({
        output: envelope([0.4]),
        input,
        toolCalls: [],
        citableSources: [],
        config: { minConfidence: 'high' },
      }),
    ).toThrow()
  })

  it('throws on an output without confidence-scored findings so the rule fails closed', () => {
    expect(() =>
      policyFindingConfidenceChecker({
        output: { kind: 'research', data: { findings: [{ policyId: 'policy-0' }] } },
        input,
        toolCalls: [],
        citableSources: [],
      }),
    ).toThrow()
  })
})

describe('registerPolicyFindingConfidenceChecker', () => {
  it('registers the checker once and tolerates a second call', () => {
    expect(getIntegrityChecker(POLICY_FINDING_CONFIDENCE_CHECKER_ID)).toBeUndefined()
    registerPolicyFindingConfidenceChecker()
    expect(() => registerPolicyFindingConfidenceChecker()).not.toThrow()
    expect(getIntegrityChecker(POLICY_FINDING_CONFIDENCE_CHECKER_ID)).toBe(policyFindingConfidenceChecker)
  })
})

describe('support.policy_check custom integrity rule', () => {
  const rules = parseAgentIntegrityRules('support.policy_check', policyCheckResult, policyCheckIntegrity) ?? []
  const confidenceRule = rules.find((rule) => rule.kind === 'custom')

  function runPipeline(rawObject: unknown) {
    if (!confidenceRule) throw new Error('[internal] support.policy_check declares no custom rule')
    return runOutputPipeline({
      entry: { schema: policyCheckResult, integrity: [confidenceRule] },
      rawObject,
      input,
      toolCalls: [],
      guardrailService: new GuardrailService({} as never),
      capability: 'support.policy_check',
      allowedTools: [],
      attemptedTools: [],
      guardrailSetVersion: 'i1-test',
      scope: { tenantId: 'tenant-1', organizationId: 'org-1' },
    })
  }

  it('references the registered checker by id', () => {
    expect(confidenceRule).toMatchObject({
      id: 'confidence',
      checker: POLICY_FINDING_CONFIDENCE_CHECKER_ID,
      onViolation: 'flag',
    })
  })

  it('flags a low-confidence finding, keeps it and holds auto-approval', async () => {
    registerPolicyFindingConfidenceChecker()
    const result = await runPipeline(envelope([0.9, 0.2]))
    const check = result.verdict.checks.find((entry) => entry.kind === 'custom_integrity')
    expect(check?.result).toBe('warn')
    expect(check?.evidence).toMatchObject({
      ruleId: 'confidence',
      checker: POLICY_FINDING_CONFIDENCE_CHECKER_ID,
      violations: [{ itemPath: 'data.findings[1]', reason: LOW_CONFIDENCE_REASON }],
      dropped: 0,
      holdsAutoApproval: true,
    })
    expect((result.finalOutput as PolicyCheckResult).data.findings).toHaveLength(2)
  })

  it('passes when every finding is confident', async () => {
    registerPolicyFindingConfidenceChecker()
    const result = await runPipeline(envelope([0.9, 0.7]))
    const check = result.verdict.checks.find((entry) => entry.kind === 'custom_integrity')
    expect(check?.result).toBe('pass')
  })

  it('blocks the run with checker_error when another agent reuses the checker on an incompatible schema', async () => {
    registerPolicyFindingConfidenceChecker()
    if (!confidenceRule) throw new Error('[internal] support.policy_check declares no custom rule')
    const unscoredResult = z.object({
      kind: z.literal('research'),
      data: z.object({ findings: z.array(z.object({ policyId: z.string() })) }),
    })
    const result = await runOutputPipeline({
      entry: { schema: unscoredResult, integrity: [confidenceRule] },
      rawObject: { kind: 'research', data: { findings: [{ policyId: 'policy-0' }] } },
      input,
      toolCalls: [],
      guardrailService: new GuardrailService({} as never),
      capability: 'support.unscored_check',
      allowedTools: [],
      attemptedTools: [],
      guardrailSetVersion: 'i1-test',
      scope: { tenantId: 'tenant-1', organizationId: 'org-1' },
    })
    const check = result.verdict.checks.find((entry) => entry.kind === 'custom_integrity')
    expect(check?.result).toBe('block')
    expect(check?.evidence).toMatchObject({ detail: 'checker_error' })
  })

  it('blocks the run when the checker is not registered', async () => {
    const result = await runPipeline(envelope([0.9]))
    const check = result.verdict.checks.find((entry) => entry.kind === 'custom_integrity')
    expect(check?.result).toBe('block')
    expect(check?.evidence).toMatchObject({ detail: 'checker_missing' })
  })
})
