import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import {
  deleteChannelIfExists,
  ingestInboundEmailMessage,
  isChannelSeedingAvailable,
  seedConnectedChannel,
} from '@open-mercato/core/helpers/integration/communicationChannelsFixtures'
import { createPersonFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'

export const integrationMeta = {
  dependsOnModules: ['communication_channels', 'customers', 'messages'],
}

/**
 * TC-CHANNEL-SHARED-INBOX-DELETE-13992 — a former assignee on a shared-inbox
 * conversation cannot delete inbound customer mail for everyone (via double
 * DELETE or conversation DELETE), while the new assignee continues to read it,
 * and post-handover controls remain enforced.
 *
 * Source: https://github.com/open-mercato/open-mercato/issues/13992
 */
test.describe('TC-CHANNEL-SHARED-INBOX-DELETE-13992: former assignee cannot globally delete shared-inbox mail', () => {
  test('stores neutral sender on shared-inbox mail, refuses former-assignee global delete, and preserves handover controls', async ({
    request,
  }) => {
    test.slow()
    const adminToken = await getAuthToken(request, 'admin')
    const { organizationId, tenantId } = getTokenContext(adminToken)

    const seedingAvailable = await isChannelSeedingAvailable(request, adminToken)
    test.skip(
      !seedingAvailable,
      'OM_ENABLE_TEST_CHANNEL_SEEDING is not enabled in this environment; skipping shared-inbox ingest assertions.',
    )

    let employeeRoleId: string | null = null
    let formerAssigneeId: string | null = null
    let nextAssigneeId: string | null = null
    let sharedChannelId: string | null = null
    let personId: string | null = null
    const ingestedMessageIds: string[] = []
    const ingestedConversationIds = new Set<string>()

    try {
      const stamp = `${Date.now()}-${randomUUID().slice(0, 8)}`
      const password = `${randomUUID()}Aa1!`

      // Role with inbox/channel viewing and messaging, deliberately WITHOUT communication_channels.assign.
      employeeRoleId = await createRoleFixture(request, adminToken, {
        name: `qa-tc-13992-emp-${stamp}`,
        tenantId,
      })
      await setRoleAclFeatures(request, adminToken, {
        roleId: employeeRoleId,
        features: ['messages.view', 'messages.compose', 'communication_channels.view'],
        organizations: [organizationId],
      })

      const formerEmail = `qa-tc-13992-former-${stamp}@test.invalid`
      const nextEmail = `qa-tc-13992-next-${stamp}@test.invalid`
      formerAssigneeId = await createUserFixture(request, adminToken, {
        email: formerEmail,
        password,
        organizationId,
        roles: [employeeRoleId],
        name: 'QA 13992 Former Assignee',
      })
      nextAssigneeId = await createUserFixture(request, adminToken, {
        email: nextEmail,
        password,
        organizationId,
        roles: [employeeRoleId],
        name: 'QA 13992 Next Assignee',
      })

      const formerToken = await getAuthToken(request, formerEmail, password)
      const nextToken = await getAuthToken(request, nextEmail, password)

      // Shared email channel (user_id = NULL) + CRM contact so inbound mail is admitted.
      const customerEmail = `qa-tc-13992-customer-${stamp}@example.test`
      personId = await createPersonFixture(request, adminToken, {
        firstName: 'Shared',
        lastName: 'Customer',
        displayName: `Shared Customer ${stamp}`,
        primaryEmail: customerEmail,
      })

      sharedChannelId = await seedConnectedChannel(request, adminToken, {
        displayName: `TC-13992 Shared Inbox ${stamp}`,
        externalIdentifier: `shared-13992-${stamp}@test-seed.local`,
        providerFlavor: 'email',
        shared: true,
      })

      const externalConversationId = `inbound-seed:conv-13992-${stamp}`

      // (1) Mail 0 arrives before assignment (unassigned shared conversation).
      const beforeAssign = await ingestInboundEmailMessage(request, adminToken, {
        channelId: sharedChannelId,
        senderAddress: customerEmail,
        senderDisplayName: 'Shared Customer',
        subject: `TC-13992 shared thread ${stamp}`,
        body: `Mail before assignment ${stamp}`,
        externalMessageId: `<qa-13992-m0-${stamp}@example.test>`,
        externalConversationId,
      })
      expect(beforeAssign.status).toBe('created')
      expect(beforeAssign.messageId).toBeTruthy()
      expect(beforeAssign.conversationId).toBeTruthy()
      const beforeAssignId = beforeAssign.messageId as string
      ingestedMessageIds.push(beforeAssignId)
      ingestedConversationIds.add(beforeAssign.conversationId as string)

      const threadId = beforeAssignId

      // (2) Admin assigns the shared conversation to E (formerAssignee).
      const assignToFormer = await apiRequest(
        request,
        'PUT',
        `/api/communication_channels/threads/${threadId}/assign`,
        {
          token: adminToken,
          data: { assignedUserId: formerAssigneeId },
        },
      )
      expect(assignToFormer.status(), 'admin assigning shared thread to E should return 200').toBe(200)

      // (3) Mail 1 arrives while assigned to E: sender must be neutral system user, E only recipient.
      const duringAssign = await ingestInboundEmailMessage(request, adminToken, {
        channelId: sharedChannelId,
        senderAddress: customerEmail,
        senderDisplayName: 'Shared Customer',
        subject: `Re: TC-13992 shared thread ${stamp}`,
        body: `Mail during E assignment ${stamp}`,
        externalMessageId: `<qa-13992-m1-${stamp}@example.test>`,
        externalConversationId,
      })
      expect(duringAssign.status).toBe('created')
      expect(duringAssign.messageId).toBeTruthy()
      const duringAssignId = duringAssign.messageId as string
      ingestedMessageIds.push(duringAssignId)
      if (duringAssign.conversationId) ingestedConversationIds.add(duringAssign.conversationId)

      const duringAssignDb = await withClient(async (client) => {
        const msg = await client.query<{ sender_user_id: string }>(
          'select sender_user_id from messages where id = $1 and tenant_id = $2',
          [duringAssignId, tenantId],
        )
        const recs = await client.query<{ recipient_user_id: string }>(
          'select recipient_user_id from message_recipients where message_id = $1 and deleted_at is null',
          [duringAssignId],
        )
        return {
          senderUserId: msg.rows[0]?.sender_user_id ?? null,
          recipientUserIds: recs.rows.map((row) => row.recipient_user_id),
        }
      })
      expect(duringAssignDb.senderUserId, 'inbound mail sender must not be the assignee').not.toBe(formerAssigneeId)
      expect(duringAssignDb.recipientUserIds).toContain(formerAssigneeId)

      // (4) Mail 1b arrives while assigned to E, then forced into legacy pre-fix shape
      // (sender_user_id = E, idempotency_key = NULL) to verify defense-in-depth on legacy rows.
      const legacyDuringAssign = await ingestInboundEmailMessage(request, adminToken, {
        channelId: sharedChannelId,
        senderAddress: customerEmail,
        senderDisplayName: 'Shared Customer',
        subject: `Re: TC-13992 shared thread ${stamp}`,
        body: `Legacy mail during E assignment ${stamp}`,
        externalMessageId: `<qa-13992-m1b-${stamp}@example.test>`,
        externalConversationId,
      })
      expect(legacyDuringAssign.status).toBe('created')
      expect(legacyDuringAssign.messageId).toBeTruthy()
      const legacyDuringAssignId = legacyDuringAssign.messageId as string
      ingestedMessageIds.push(legacyDuringAssignId)
      if (legacyDuringAssign.conversationId) ingestedConversationIds.add(legacyDuringAssign.conversationId)

      await withClient(async (client) => {
        await client.query(
          'update messages set sender_user_id = $1, idempotency_key = null where id = $2 and tenant_id = $3',
          [formerAssigneeId, legacyDuringAssignId, tenantId],
        )
      })

      // (5) Admin hands the conversation over to N (nextAssignee).
      const assignToNext = await apiRequest(
        request,
        'PUT',
        `/api/communication_channels/threads/${threadId}/assign`,
        {
          token: adminToken,
          data: { assignedUserId: nextAssigneeId },
        },
      )
      expect(assignToNext.status(), 'admin handing shared thread over to N should return 200').toBe(200)

      // (6) Mail 2 arrives after the hand-over to N.
      const afterHandover = await ingestInboundEmailMessage(request, adminToken, {
        channelId: sharedChannelId,
        senderAddress: customerEmail,
        senderDisplayName: 'Shared Customer',
        subject: `Re: TC-13992 shared thread ${stamp}`,
        body: `Mail after handover to N ${stamp}`,
        externalMessageId: `<qa-13992-m2-${stamp}@example.test>`,
        externalConversationId,
      })
      expect(afterHandover.status).toBe('created')
      expect(afterHandover.messageId).toBeTruthy()
      const afterHandoverId = afterHandover.messageId as string
      ingestedMessageIds.push(afterHandoverId)
      if (afterHandover.conversationId) ingestedConversationIds.add(afterHandover.conversationId)

      // N can read both mails that arrived during E's assignment.
      expect(
        (await apiRequest(request, 'GET', `/api/messages/${duringAssignId}?skipMarkRead=1`, { token: nextToken })).status(),
        'N should read M1 before E attempts delete',
      ).toBe(200)
      expect(
        (await apiRequest(request, 'GET', `/api/messages/${legacyDuringAssignId}?skipMarkRead=1`, { token: nextToken })).status(),
        'N should read legacy M1b before E attempts delete',
      ).toBe(200)

      // (7) Step 2 on post-fix inbound mail (M1):
      // First DELETE removes only E's own recipient copy; second DELETE and conversation DELETE are refused (403);
      // N still reads M1 (200) and messages.deleted_at remains NULL.
      const firstDeleteM1 = await apiRequest(request, 'DELETE', `/api/messages/${duringAssignId}`, { token: formerToken })
      expect(firstDeleteM1.status(), 'first DELETE removes only E recipient row').toBe(200)
      expect(
        (await apiRequest(request, 'GET', `/api/messages/${duringAssignId}?skipMarkRead=1`, { token: formerToken })).status(),
        'E must get 403 reading M1 after deleting own recipient copy',
      ).toBe(403)
      const secondDeleteM1 = await apiRequest(request, 'DELETE', `/api/messages/${duringAssignId}`, { token: formerToken })
      expect(secondDeleteM1.status(), 'second DELETE by former assignee must be refused').toBe(403)
      const convDeleteM1 = await apiRequest(request, 'DELETE', `/api/messages/${duringAssignId}/conversation`, { token: formerToken })
      expect(convDeleteM1.status(), 'conversation DELETE by former assignee after recipient delete must be refused').toBe(403)
      expect(
        (await apiRequest(request, 'GET', `/api/messages/${duringAssignId}?skipMarkRead=1`, { token: nextToken })).status(),
        'N must still read M1 after E double-DELETE',
      ).toBe(200)

      // (8) Step 2 defense-in-depth on legacy pre-fix row (M1b where sender_user_id = E and idempotency_key = NULL):
      const firstDeleteLegacy = await apiRequest(request, 'DELETE', `/api/messages/${legacyDuringAssignId}`, { token: formerToken })
      expect(firstDeleteLegacy.status(), 'first DELETE on legacy row removes only E recipient row').toBe(200)
      expect(
        (await apiRequest(request, 'GET', `/api/messages/${legacyDuringAssignId}?skipMarkRead=1`, { token: formerToken })).status(),
        'E must get 403 reading legacy M1b after deleting own recipient copy (no sender-read bypass)',
      ).toBe(403)
      const secondDeleteLegacy = await apiRequest(request, 'DELETE', `/api/messages/${legacyDuringAssignId}`, { token: formerToken })
      expect(secondDeleteLegacy.status(), 'second DELETE on legacy row must refuse sender global delete').toBe(403)
      const convDeleteLegacy = await apiRequest(request, 'DELETE', `/api/messages/${legacyDuringAssignId}/conversation`, { token: formerToken })
      expect(convDeleteLegacy.status(), 'conversation DELETE on legacy row must refuse sender global delete').toBe(403)
      expect(
        (await apiRequest(request, 'GET', `/api/messages/${legacyDuringAssignId}?skipMarkRead=1`, { token: nextToken })).status(),
        'N must still read legacy M1b after E double-DELETE',
      ).toBe(200)

      const deletedAts = await withClient(async (client) => {
        const res = await client.query<{ id: string; deleted_at: Date | null }>(
          'select id, deleted_at from messages where id = any($1::uuid[]) and tenant_id = $2',
          [[duringAssignId, legacyDuringAssignId], tenantId],
        )
        return res.rows
      })
      expect(deletedAts).toHaveLength(2)
      for (const row of deletedAts) {
        expect(row.deleted_at, `message ${row.id} must not be globally deleted`).toBeNull()
      }

      // (9) Controls: after hand-over, E gets 403 reading mail from before the assignment
      // and mail from after the hand-over, and E cannot assign the conversation to themselves.
      expect(
        (await apiRequest(request, 'GET', `/api/messages/${beforeAssignId}?skipMarkRead=1`, { token: formerToken })).status(),
        'former assignee must get 403 on mail from before the assignment',
      ).toBe(403)
      expect(
        (await apiRequest(request, 'GET', `/api/messages/${afterHandoverId}?skipMarkRead=1`, { token: formerToken })).status(),
        'former assignee must get 403 on mail from after the hand-over',
      ).toBe(403)
      expect(
        (
          await apiRequest(request, 'PUT', `/api/communication_channels/threads/${threadId}/assign`, {
            token: formerToken,
            data: { assignedUserId: formerAssigneeId },
          })
        ).status(),
        'former assignee without communication_channels.assign must get 403 trying to self-assign',
      ).toBe(403)
    } finally {
      const conversationIds = Array.from(ingestedConversationIds)
      if (ingestedMessageIds.length > 0 || conversationIds.length > 0) {
        await withClient(async (client) => {
          if (ingestedMessageIds.length > 0) {
            await client.query(
              'delete from message_channel_inbox_states where message_id = any($1::uuid[]) and tenant_id = $2',
              [ingestedMessageIds, tenantId],
            )
            await client.query(
              'delete from message_external_participants where message_id = any($1::uuid[]) and tenant_id = $2',
              [ingestedMessageIds, tenantId],
            )
            await client.query(
              'delete from message_recipients where message_id = any($1::uuid[])',
              [ingestedMessageIds],
            )
            await client.query(
              'delete from message_channel_links where message_id = any($1::uuid[]) and tenant_id = $2',
              [ingestedMessageIds, tenantId],
            )
          }
          if (conversationIds.length > 0) {
            await client.query(
              'delete from channel_thread_mappings where external_conversation_id = any($1::uuid[]) and tenant_id = $2',
              [conversationIds, tenantId],
            )
            await client.query(
              'delete from external_messages where conversation_id = any($1::uuid[]) and tenant_id = $2',
              [conversationIds, tenantId],
            )
            await client.query(
              'delete from external_conversations where id = any($1::uuid[]) and tenant_id = $2',
              [conversationIds, tenantId],
            )
          }
          if (ingestedMessageIds.length > 0) {
            await client.query(
              'delete from messages where id = any($1::uuid[]) and tenant_id = $2',
              [ingestedMessageIds, tenantId],
            )
          }
        }).catch(() => {})
      }
      await deleteChannelIfExists(request, adminToken, sharedChannelId, { shared: true, verify: true }).catch(() => {})
      await deleteEntityIfExists(request, adminToken, '/api/customers/people', personId).catch(() => {})
      await deleteUserIfExists(request, adminToken, formerAssigneeId)
      await deleteUserIfExists(request, adminToken, nextAssigneeId)
      await deleteRoleIfExists(request, adminToken, employeeRoleId)
    }
  })
})
