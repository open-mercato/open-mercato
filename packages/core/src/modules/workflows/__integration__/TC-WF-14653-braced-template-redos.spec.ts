import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  buildMinimalDefinitionPayload,
  createWorkflowDefinitionFixture,
  deleteWorkflowDefinitionIfExists,
} from '@open-mercato/core/helpers/integration/workflowsFixtures'

/**
 * TC-WF-14653: POST /api/workflows/definitions/[id]/test-step interpolates
 * normal templates accurately, completes quickly on adversarial open-brace
 * payloads without event-loop blocking, and enforces the 1 MiB payload limit (#14653).
 */

export const integrationMeta = { dependsOnModules: ['workflows'] }

test.describe('TC-WF-14653: workflow test-step braced template ReDoS hardening', () => {
  test('handles normal interpolation, adversarial open-brace input, and oversized payloads (#14653)', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const payload = buildMinimalDefinitionPayload(Date.now(), `-redos-${randomUUID().slice(0, 8)}`)
    let definitionId: string | null = null

    try {
      definitionId = await createWorkflowDefinitionFixture(request, token, payload)
      const testStepPath = `/api/workflows/definitions/${encodeURIComponent(definitionId)}/test-step`

      const normalResponse = await apiRequest(request, 'POST', testStepPath, {
        token,
        data: {
          stepId: 'notify',
          activityType: 'SEND_EMAIL',
          config: {
            to: '{{context.customerEmail}}',
            subject: "Order {{context.orderId}} ({{context.missing | default('{')}})",
          },
          context: {
            customerEmail: 'qa-redos@example.test',
            orderId: 'ORD-14653',
          },
        },
      })
      expect(normalResponse.status()).toBe(200)
      const normalBody = await readJsonSafe<{
        simulated?: boolean
        interpolatedConfig?: { to?: string; subject?: string }
      }>(normalResponse)
      expect(normalBody?.simulated).toBe(true)
      expect(normalBody?.interpolatedConfig).toEqual({
        to: 'qa-redos@example.test',
        subject: 'Order ORD-14653 ({)',
      })

      const adversarialSubject = '{'.repeat(200_000)
      const startedAt = Date.now()
      const adversarialResponse = await apiRequest(request, 'POST', testStepPath, {
        token,
        data: {
          stepId: 'notify',
          activityType: 'SEND_EMAIL',
          config: {
            to: 'qa-redos@example.test',
            subject: adversarialSubject,
          },
          context: {},
        },
      })
      const elapsedMs = Date.now() - startedAt
      expect(adversarialResponse.status()).toBe(200)
      expect(elapsedMs).toBeLessThan(5_000)
      const adversarialBody = await readJsonSafe<{
        simulated?: boolean
        interpolatedConfig?: { subject?: string }
      }>(adversarialResponse)
      expect(adversarialBody?.simulated).toBe(true)
      expect(adversarialBody?.interpolatedConfig?.subject).toBe(adversarialSubject)

      const oversizedResponse = await apiRequest(request, 'POST', testStepPath, {
        token,
        data: {
          stepId: 'notify',
          activityType: 'SEND_EMAIL',
          config: {
            to: 'qa-redos@example.test',
            subject: 'a'.repeat(1_100_000),
          },
          context: {},
        },
      })
      expect(oversizedResponse.status()).toBe(400)
      const oversizedBody = await readJsonSafe<{ error?: string }>(oversizedResponse)
      expect(oversizedBody?.error).toBe('Validation failed')
    } finally {
      if (definitionId) {
        await deleteWorkflowDefinitionIfExists(request, token, definitionId)
      }
    }
  })
})
