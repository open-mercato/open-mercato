import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { z } from 'zod'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  deleteChannelIfExists, inspectMessageChannelLinks, isChannelSeedingAvailable, seedConnectedChannel,
} from '@open-mercato/core/helpers/integration/communicationChannelsFixtures'
import { createPersonFixture, deleteEntityIfExists, deletePersonIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  QA_RECIPIENTS, QA_REJECT_RECIPIENT, useRaisedExternalEmailBudget,
} from '@open-mercato/core/modules/messages/__integration__/scheduledSendFixtures'
import { AI_RAW_TOOL_AGENT_ID } from '../lib/pending-action-types'
import { deletePendingActionInDb, resolveIntegrationMcpMutationMode, seedPendingActionInDb } from './helpers/aiAssistantFixtures'
import { ACTIONS_PATH, createScopedUser, deleteScopedUser, executeTool } from './helpers/mcpFixtures'

export const integrationMeta = {
  dependsOnModules: ['customers', 'communication_channels', 'messages'],
  description: 'Approval of a CRM draft and reconciliation against a network-free sender',
}

test.describe('TC-AI-MCP-CRM-021: personal CRM mail', () => {
  test.beforeEach(async ({ request }) => {
    test.skip(resolveIntegrationMcpMutationMode() !== 'approval', 'Requires approval mode')
    test.skip(!await isChannelSeedingAvailable(request, await getAuthToken(request, 'admin')), 'Requires the test channel provider')
  })
  useRaisedExternalEmailBudget()

  for (const outcome of ['sent', 'failed'] as const) {
    test(`reconcile a confirmed draft when the test provider reports ${outcome}`, async ({ request }) => {
      test.slow()
      const admin = await getAuthToken(request, 'admin')
      const stamp = randomUUID()
      const recipient = outcome === 'sent' ? QA_RECIPIENTS[2] : QA_REJECT_RECIPIENT
      const sender = `mailbox-${stamp}@example.com`
      const operator = await createScopedUser(request, admin, {
        label: 'mail',
        features: ['ai_assistant.view', 'ai_assistant.pending_actions.approve', 'customers.people.view',
          'customers.interactions.view', 'customers.email.compose', 'communication_channels.connect_user_channel'],
      })
      const { token } = operator
      const scope = getTokenScope(token)
      let personId: string | null = null
      let userChannelId: string | null = null
      let actionId: string | null = null
      let messageId: string | undefined
      const read = async (name: string, args: Record<string, unknown>) => {
        const response = await executeTool(request, token, `customers.${name}`, args)
        expect(response.status(), name).toBe(200)
        const body = await readJsonSafe<{ success: boolean; result: Record<string, unknown> }>(response)
        expect(body?.success, name).toBe(true)
        return body?.result
      }
      try {
        personId = await createPersonFixture(request, admin, {
          firstName: 'Alex', lastName: stamp, displayName: `Alex ${stamp}`, primaryEmail: recipient,
        })
        userChannelId = await seedConnectedChannel(request, token, { displayName: `Synthetic ${stamp}`, externalIdentifier: sender })
        const target = { personId, userChannelId }
        const draft = { ...target, subject: `Test inquiry ${stamp}`, body: 'Does Monday work?' }
        const preview = await read('preview_email', draft)
        expect(preview).toMatchObject({ eligible: true, senderAddress: sender, sendInput: { ...draft, recipient } })
        const sendInput = z.object({ proposalId: z.string().length(64) }).passthrough().parse(preview?.sendInput)

        // The read-only execution API cannot create proposals. Seed the same raw-tool
        // envelope as the approval fixtures, then use the real owner confirmation route.
        const action = await seedPendingActionInDb({
          tenantId: scope.tenantId, organizationId: scope.organizationId, createdByUserId: scope.userId,
          channel: 'mcp', agentId: AI_RAW_TOOL_AGENT_ID, toolName: 'customers.send_email',
          normalizedInput: sendInput, targetRecordId: personId, recordVersion: sendInput.proposalId,
        })
        actionId = action.id
        const confirm = await apiRequest(request, 'POST', `${ACTIONS_PATH}/${actionId}/confirm`, { token, data: {} })
        const body = await readJsonSafe<{
          code?: string; pendingAction?: { status: string; executionResult?: { recordId?: string } }
        }>(confirm)
        expect(confirm.status(), body?.code).toBe(200)
        expect(body?.pendingAction?.status).toBe('confirmed')
        messageId = z.string().uuid().parse(body?.pendingAction?.executionResult?.recordId)
        const evidence = await inspectMessageChannelLinks(request, admin, messageId)
        expect(evidence.links).toContainEqual(expect.objectContaining({ providerKey: '__test_seed__' }))

        const status = () => read('get_email_delivery', { ...target, messageId })
        await expect.poll(async () => (await status())?.status, { timeout: 30_000 }).toBe(outcome)
        const delivery = await status()
        expect(delivery).toMatchObject({ ...target, messageId, recipient, retryable: outcome === 'failed' })
        if (outcome === 'sent') expect(delivery).not.toHaveProperty('retryInput')
        else expect(delivery?.retryInput).toMatchObject({
          ...target, retryMessageId: messageId, recipient, proposalId: expect.any(String), deliveryFailureId: expect.any(String),
        })
      } finally {
        await deletePendingActionInDb(actionId)
        if (personId && messageId) {
          const rows = await apiRequest(request, 'GET', `/api/customers/interactions?entityId=${personId}&interactionType=email`, { token: admin })
          const result = await readJsonSafe<{ items: { id: string; externalMessageId?: string }[] }>(rows)
          for (const row of result?.items ?? []) {
            if (row.externalMessageId === messageId) await deleteEntityIfExists(request, admin, '/api/customers/interactions', row.id)
          }
        }
        await deleteChannelIfExists(request, token, userChannelId)
        await deletePersonIfExists(request, admin, personId)
        await deleteScopedUser(request, admin, operator)
      }
    })
  }
})
