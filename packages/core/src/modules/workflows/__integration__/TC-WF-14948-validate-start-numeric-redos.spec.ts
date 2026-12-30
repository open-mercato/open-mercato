import { randomInt } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createBusinessRuleFixture,
  deleteBusinessRuleIfExists,
} from '@open-mercato/core/helpers/integration/businessRulesFixtures'
import {
  createWorkflowDefinitionFixture,
  deleteWorkflowDefinitionIfExists,
} from '@open-mercato/core/helpers/integration/workflowsFixtures'

export const integrationMeta = { dependsOnModules: ['workflows', 'business_rules'] }

type StartValidationBody = {
  canStart?: boolean
  errors?: Array<{ ruleId: string; code: string; message?: string }>
  validatedRules?: Array<{ ruleId: string; passed: boolean }>
  error?: string
  details?: Array<{ path?: Array<string | number>; message?: string }>
}

function buildPreConditionDefinition(workflowId: string, ruleId: string) {
  return {
    workflowId,
    workflowName: `QA TC-WF-14948 ${workflowId}`,
    version: 1,
    enabled: true,
    definition: {
      steps: [
        { stepId: 'start', stepName: 'Start', stepType: 'START', preConditions: [{ ruleId, required: true }] },
        { stepId: 'end', stepName: 'End', stepType: 'END' },
      ],
      transitions: [{ transitionId: 'start-to-end', fromStepId: 'start', toStepId: 'end', trigger: 'auto' }],
    },
  }
}

async function postValidateStart(
  request: APIRequestContext,
  token: string,
  workflowId: string,
  context: Record<string, unknown>,
) {
  const startedAt = Date.now()
  const response = await apiRequest(request, 'POST', '/api/workflows/instances/validate-start', {
    token,
    data: { workflowId, context },
  })
  const elapsedMs = Date.now() - startedAt
  const body = await readJsonSafe<StartValidationBody>(response)
  return { status: response.status(), body, elapsedMs }
}

test.describe('TC-WF-14948: business_rules numeric ReDoS protection and validate-start context limit', () => {
  test('evaluates ordinary decimals and handles long number-like strings without blocking', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const employeeToken = await getAuthToken(request, 'employee')
    const suffix = `${Date.now()}_${randomInt(1_000_000)}`
    const gtRuleId = `qa_14948_gt_${suffix}`
    const strGtRuleId = `qa_14948_str_gt_${suffix}`
    const eqRuleId = `qa_14948_eq_${suffix}`
    const gtWorkflowId = `qa-14948-gt-${suffix.replace('_', '-')}`
    const strGtWorkflowId = `qa-14948-str-gt-${suffix.replace('_', '-')}`
    const eqWorkflowId = `qa-14948-eq-${suffix.replace('_', '-')}`

    let gtRuleRowId: string | null = null
    let strGtRuleRowId: string | null = null
    let eqRuleRowId: string | null = null
    let gtDefinitionId: string | null = null
    let strGtDefinitionId: string | null = null
    let eqDefinitionId: string | null = null

    try {
      gtRuleRowId = await createBusinessRuleFixture(request, superadminToken, {
        ...getTokenContext(superadminToken),
        ruleId: gtRuleId,
        ruleName: 'QA 14948 numeric greater-than guard',
        ruleType: 'GUARD',
        entityType: 'qa_workflow',
        conditionExpression: {
          field: 'workflowContext.cart.itemCount',
          operator: '>',
          value: 0,
        },
        enabled: true,
        priority: 100,
      })

      strGtRuleRowId = await createBusinessRuleFixture(request, superadminToken, {
        ...getTokenContext(superadminToken),
        ruleId: strGtRuleId,
        ruleName: 'QA 14948 string-threshold greater-than guard',
        ruleType: 'GUARD',
        entityType: 'qa_workflow',
        conditionExpression: {
          field: 'workflowContext.cart.itemCount',
          operator: '>',
          value: '0',
        },
        enabled: true,
        priority: 100,
      })

      eqRuleRowId = await createBusinessRuleFixture(request, superadminToken, {
        ...getTokenContext(superadminToken),
        ruleId: eqRuleId,
        ruleName: 'QA 14948 numeric equality guard',
        ruleType: 'GUARD',
        entityType: 'qa_workflow',
        conditionExpression: {
          field: 'workflowContext.amount',
          operator: '=',
          value: 100,
        },
        enabled: true,
        priority: 100,
      })

      gtDefinitionId = await createWorkflowDefinitionFixture(
        request,
        superadminToken,
        buildPreConditionDefinition(gtWorkflowId, gtRuleId),
      )

      strGtDefinitionId = await createWorkflowDefinitionFixture(
        request,
        superadminToken,
        buildPreConditionDefinition(strGtWorkflowId, strGtRuleId),
      )

      eqDefinitionId = await createWorkflowDefinitionFixture(
        request,
        superadminToken,
        buildPreConditionDefinition(eqWorkflowId, eqRuleId),
      )

      // Ordinary decimals and integers compare as before
      const positive = await postValidateStart(request, employeeToken, gtWorkflowId, {
        cart: { itemCount: '0.0001' },
      })
      expect(positive.status).toBe(200)
      expect(positive.body?.canStart).toBe(true)

      const zero = await postValidateStart(request, employeeToken, gtWorkflowId, {
        cart: { itemCount: '0' },
      })
      expect(zero.status).toBe(200)
      expect(zero.body?.canStart).toBe(false)
      expect(zero.body?.errors).toContainEqual(
        expect.objectContaining({ ruleId: gtRuleId, code: 'PRE_CONDITION_FAILED' }),
      )

      const exactDecimal = await postValidateStart(request, employeeToken, eqWorkflowId, {
        amount: '100.0000',
      })
      expect(exactDecimal.status).toBe(200)
      expect(exactDecimal.body?.canStart).toBe(true)

      // Long number-like strings within the 64 KiB context budget must not trigger ReDoS
      // and must preserve exact numeric comparison semantics (never falling back to lexical compare)
      const longInvalidDigits = `${'1'.repeat(40_000)}a`
      const longZeroFraction = `0.${'0'.repeat(40_000)}1`
      const longZeros = '0'.repeat(100)

      const invalidDigitsResult = await postValidateStart(request, employeeToken, gtWorkflowId, {
        cart: { itemCount: longInvalidDigits },
      })
      expect(invalidDigitsResult.status).toBe(200)
      expect(invalidDigitsResult.body?.canStart).toBe(false)
      expect(invalidDigitsResult.elapsedMs).toBeLessThan(5_000)

      const zeroFractionResult = await postValidateStart(request, employeeToken, gtWorkflowId, {
        cart: { itemCount: longZeroFraction },
      })
      expect(zeroFractionResult.status).toBe(200)
      expect(zeroFractionResult.body?.canStart).toBe(true)
      expect(zeroFractionResult.elapsedMs).toBeLessThan(5_000)

      const longZerosStringGuardResult = await postValidateStart(request, employeeToken, strGtWorkflowId, {
        cart: { itemCount: longZeros },
      })
      expect(longZerosStringGuardResult.status).toBe(200)
      expect(longZerosStringGuardResult.body?.canStart).toBe(false)

      const overLengthEqual = await postValidateStart(request, employeeToken, eqWorkflowId, {
        amount: `100.${'0'.repeat(70)}`,
      })
      expect(overLengthEqual.status).toBe(200)
      expect(overLengthEqual.body?.canStart).toBe(true)
    } finally {
      await deleteWorkflowDefinitionIfExists(request, superadminToken, eqDefinitionId)
      await deleteWorkflowDefinitionIfExists(request, superadminToken, strGtDefinitionId)
      await deleteWorkflowDefinitionIfExists(request, superadminToken, gtDefinitionId)
      await deleteBusinessRuleIfExists(request, superadminToken, eqRuleRowId)
      await deleteBusinessRuleIfExists(request, superadminToken, strGtRuleRowId)
      await deleteBusinessRuleIfExists(request, superadminToken, gtRuleRowId)
    }
  })

  test('rejects oversized start validation contexts with 400 and oversized bodies with 413', async ({ request }) => {
    const employeeToken = await getAuthToken(request, 'employee')
    const workflowId = 'qa-14948-oversized'

    // Exceeds 64 KiB context limit while staying under the 128 KiB raw body limit
    const overContextLimit = await postValidateStart(request, employeeToken, workflowId, {
      cart: { itemCount: `${'1'.repeat(70_000)}a` },
    })
    expect(overContextLimit.status).toBe(400)
    expect(overContextLimit.body?.error).toBe('Validation failed')
    expect(overContextLimit.body?.details).toContainEqual(
      expect.objectContaining({ path: ['context'] }),
    )

    // Exceeds 128 KiB raw body limit (rejected before JSON.parse)
    const overBodyLimit = await postValidateStart(request, employeeToken, workflowId, {
      cart: { itemCount: `${'1'.repeat(135_000)}a` },
    })
    expect(overBodyLimit.status).toBe(413)
    expect(overBodyLimit.body?.error).toBeTruthy()
  })
})
