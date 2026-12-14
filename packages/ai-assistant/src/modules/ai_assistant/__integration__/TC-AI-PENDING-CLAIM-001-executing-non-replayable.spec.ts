import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createCompanyFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { deletePendingActionInDb, seedPendingActionInDb } from './helpers/aiAssistantFixtures'

export const integrationMeta = {
  description: 'Unresolved executing AI pending actions remain non-replayable after expiry and block confirm/cancel replay',
  dependsOnModules: ['customers'],
}

const actionsPath = '/api/ai_assistant/ai/actions'

type ActionErrorBody = { code?: string; error?: string }
type CommentList = { items: Array<{ id: string; body: string }> }

test.describe('TC-AI-PENDING-CLAIM-001: Unresolved executing pending action stays non-replayable', () => {
  test('expired executing action refuses confirm and cancel and retains its idempotency_key in PostgreSQL', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const { tenantId, organizationId, userId } = getTokenScope(token)
    const marker = `IT unresolved executing ${randomUUID()}`
    const companyId = await createCompanyFixture(request, token, marker)
    const idempotencyKey = `it-unresolved-exec-${randomUUID()}`
    let pendingActionId: string | null = null

    try {
      const seeded = await seedPendingActionInDb({
        tenantId,
        organizationId,
        createdByUserId: userId,
        status: 'executing',
        expiresInMinutes: -60,
        idempotencyKey,
        agentId: 'customers.account_assistant',
        toolName: 'customers.manage_record_comment',
        normalizedInput: { operation: 'create', companyId, body: marker },
      })
      pendingActionId = seeded.id

      // Confirm on an unresolved executing row must fail closed (409 invalid_status) without executing the tool.
      const confirmRes = await apiRequest(request, 'POST', `${actionsPath}/${seeded.id}/confirm`, {
        token,
        data: {},
      })
      expect(confirmRes.status()).toBe(409)
      const confirmBody = await readJsonSafe<ActionErrorBody>(confirmRes)
      expect(confirmBody?.code).toBe('invalid_status')

      // Cancel on an unresolved executing row must also fail closed (409 invalid_status).
      const cancelRes = await apiRequest(request, 'POST', `${actionsPath}/${seeded.id}/cancel`, {
        token,
        data: { reason: 'Attempt to cancel unknown executing state' },
      })
      expect(cancelRes.status()).toBe(409)
      const cancelBody = await readJsonSafe<ActionErrorBody>(cancelRes)
      expect(cancelBody?.code).toBe('invalid_status')

      // Verify in PostgreSQL that status remains executing and idempotency_key was never re-keyed/superseded.
      await withClient(async (client) => {
        const { rows } = await client.query<{ status: string; idempotency_key: string }>(
          'SELECT status, idempotency_key FROM ai_pending_actions WHERE id = $1',
          [seeded.id],
        )
        expect(rows).toHaveLength(1)
        expect(rows[0]?.status).toBe('executing')
        expect(rows[0]?.idempotency_key).toBe(idempotencyKey)
      })

      // Confirm zero side effects were written to the target company.
      const commentsRes = await apiRequest(request, 'GET', `/api/customers/comments?entityId=${companyId}`, { token })
      expect(commentsRes.status()).toBe(200)
      const comments = await readJsonSafe<CommentList>(commentsRes)
      expect(comments?.items.filter((comment) => comment.body === marker) ?? []).toHaveLength(0)
    } finally {
      if (pendingActionId) await deletePendingActionInDb(pendingActionId)
      await deleteEntityIfExists(request, token, '/api/customers/companies', companyId)
    }
  })
})
