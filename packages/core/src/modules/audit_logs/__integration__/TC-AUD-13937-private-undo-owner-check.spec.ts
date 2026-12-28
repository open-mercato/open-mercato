import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import {
  deleteChannelIfExists,
  isChannelSeedingAvailable,
  seedConnectedChannel,
} from '@open-mercato/core/helpers/integration/communicationChannelsFixtures'
import { createPersonFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import {
  createAuditableDictionaryEntry,
  DICTIONARY_ENTRY_RESOURCE_KIND,
  listActionLogs,
  redoAction,
  undoAction,
} from './helpers/auditLogsApi'

export const integrationMeta = {
  dependsOnModules: ['messages', 'communication_channels', 'calendar_sync', 'customers', 'dictionaries'],
}

const INTERACTIONS_PATH = '/api/customers/interactions'
const PEOPLE_PATH = '/api/customers/people'

async function findUndoableActionLog(
  request: APIRequestContext,
  token: string,
  params: { resourceKind: string; resourceId: string; commandId: string },
): Promise<{ id: string; undoToken: string }> {
  const { status, body } = await listActionLogs(request, token, {
    resourceKind: params.resourceKind,
    resourceId: params.resourceId,
    undoableOnly: 'true',
  })
  expect(status, `GET action logs for ${params.commandId} should return 200`).toBe(200)
  const entry = (body?.items ?? []).find(
    (item) =>
      item.commandId === params.commandId
      && item.resourceId === params.resourceId
      && item.executionState === 'done'
      && Boolean(item.undoToken),
  )
  expect(entry?.undoToken, `Expected undoToken for ${params.commandId} (${params.resourceId})`).toBeTruthy()
  return { id: entry!.id, undoToken: entry!.undoToken as string }
}

test.describe('TC-AUD-13937: Cross-user undo owner checks for private messages, channels, and calendars', () => {
  test('rejects admin undo of another user private messages (compose, draft, reply, forward) with 403 while preserving owner undo and normal business-record admin undo', async ({
    request,
  }) => {
    test.slow()
    const setupToken = await getAuthToken(request, 'superadmin')
    const { tenantId, organizationId } = getTokenScope(setupToken)
    const seed = randomUUID()
    const password = `QaUndo13937!-${seed}`

    let memberRoleId: string | null = null
    let adminRoleId: string | null = null
    let dictionaryId: string | null = null
    const userIds: string[] = []
    const messagesToCleanup: Array<{ id: string; token: string }> = []

    try {
      memberRoleId = await createRoleFixture(request, setupToken, {
        tenantId,
        name: `qa_13937_msg_member_${seed}`,
      })
      await setRoleAclFeatures(request, setupToken, {
        roleId: memberRoleId,
        features: [
          'messages.*',
          'dictionaries.view',
          'dictionaries.manage',
          'audit_logs.view_self',
          'audit_logs.undo_self',
          'audit_logs.redo_self',
        ],
        organizations: [organizationId],
      })

      adminRoleId = await createRoleFixture(request, setupToken, {
        tenantId,
        name: `qa_13937_msg_admin_${seed}`,
      })
      await setRoleAclFeatures(request, setupToken, {
        roleId: adminRoleId,
        features: [
          'messages.*',
          'dictionaries.*',
          'audit_logs.view_self',
          'audit_logs.view_tenant',
          'audit_logs.undo_self',
          'audit_logs.undo_tenant',
          'audit_logs.redo_self',
          'audit_logs.redo_tenant',
        ],
        organizations: [organizationId],
      })

      const senderEmail = `qa-13937-sender-${seed}@example.com`
      const recipientEmail = `qa-13937-recipient-${seed}@example.com`
      const adminEmail = `qa-13937-admin-${seed}@example.com`

      const senderId = await createUserFixture(request, setupToken, {
        email: senderEmail,
        password,
        organizationId,
        roles: [memberRoleId],
      })
      userIds.push(senderId)
      const recipientId = await createUserFixture(request, setupToken, {
        email: recipientEmail,
        password,
        organizationId,
        roles: [memberRoleId],
      })
      userIds.push(recipientId)
      const adminId = await createUserFixture(request, setupToken, {
        email: adminEmail,
        password,
        organizationId,
        roles: [adminRoleId],
      })
      userIds.push(adminId)

      const senderToken = await getAuthToken(request, senderEmail, password)
      const recipientToken = await getAuthToken(request, recipientEmail, password)
      const tenantAdminToken = await getAuthToken(request, adminEmail, password)

      // 1. Compose private message (A -> B)
      const composedRes = await apiRequest(request, 'POST', '/api/messages', {
        token: senderToken,
        data: {
          subject: `Private subject ${seed}`,
          body: `Private body ${seed}`,
          recipients: [{ userId: recipientId, type: 'to' }],
        },
      })
      expect(composedRes.status()).toBe(201)
      const composedId = expectId((await readJsonSafe<{ id?: string }>(composedRes))?.id, 'Composed message id')
      messagesToCleanup.push({ id: composedId, token: senderToken })

      // Control: admin cannot directly DELETE A's private message
      const directDelete = await apiRequest(request, 'DELETE', `/api/messages/${composedId}`, {
        token: tenantAdminToken,
      })
      expect(directDelete.status()).toBe(403)

      // Admin discovers undoToken and attempts undo -> 403
      const composeLog = await findUndoableActionLog(request, tenantAdminToken, {
        resourceKind: 'messages.message',
        resourceId: composedId,
        commandId: 'messages.messages.compose',
      })
      const adminUndoCompose = await undoAction(request, tenantAdminToken, composeLog.undoToken)
      expect(adminUndoCompose.status()).toBe(403)

      // Message remains readable for A and B
      expect((await apiRequest(request, 'GET', `/api/messages/${composedId}?skipMarkRead=1`, { token: senderToken })).status()).toBe(200)
      expect((await apiRequest(request, 'GET', `/api/messages/${composedId}?skipMarkRead=1`, { token: recipientToken })).status()).toBe(200)

      // 2. Draft edit (A creates and updates a draft) + undo/redo checks
      const draftRes = await apiRequest(request, 'POST', '/api/messages', {
        token: senderToken,
        data: {
          subject: `Draft subject ${seed}`,
          body: `Draft v1 ${seed}`,
          recipients: [{ userId: recipientId, type: 'to' }],
          isDraft: true,
        },
      })
      expect(draftRes.status()).toBe(201)
      const draftId = expectId((await readJsonSafe<{ id?: string }>(draftRes))?.id, 'Draft id')
      messagesToCleanup.push({ id: draftId, token: senderToken })

      const draftDetail = await apiRequest(request, 'GET', `/api/messages/${draftId}`, { token: senderToken })
      expect(draftDetail.status()).toBe(200)
      const draftUpdatedAt = (await readJsonSafe<{ updatedAt?: string | null }>(draftDetail))?.updatedAt ?? null

      const editDraftRes = await apiRequest(request, 'PATCH', `/api/messages/${draftId}`, {
        token: senderToken,
        headers: draftUpdatedAt ? { [OPTIMISTIC_LOCK_HEADER_NAME]: draftUpdatedAt } : undefined,
        data: { body: `Draft v2 ${seed}` },
      })
      expect(editDraftRes.status()).toBe(200)

      const draftLog = await findUndoableActionLog(request, tenantAdminToken, {
        resourceKind: 'messages.message',
        resourceId: draftId,
        commandId: 'messages.messages.update_draft',
      })
      expect((await undoAction(request, tenantAdminToken, draftLog.undoToken)).status()).toBe(403)
      expect((await undoAction(request, senderToken, draftLog.undoToken)).status()).toBe(200)
      expect((await redoAction(request, tenantAdminToken, draftLog.id)).status()).toBe(403)
      expect((await redoAction(request, senderToken, draftLog.id)).status()).toBe(200)

      // 3. Reply (B replies to A's message)
      const replyRes = await apiRequest(request, 'POST', `/api/messages/${composedId}/reply`, {
        token: recipientToken,
        data: { body: `Reply body ${seed}` },
      })
      expect(replyRes.status()).toBe(201)
      const replyId = expectId((await readJsonSafe<{ id?: string }>(replyRes))?.id, 'Reply id')
      messagesToCleanup.push({ id: replyId, token: recipientToken })

      const replyLog = await findUndoableActionLog(request, tenantAdminToken, {
        resourceKind: 'messages.message',
        resourceId: replyId,
        commandId: 'messages.messages.reply',
      })
      expect((await undoAction(request, tenantAdminToken, replyLog.undoToken)).status()).toBe(403)
      expect((await undoAction(request, recipientToken, replyLog.undoToken)).status()).toBe(200)

      // 4. Forward (B forwards A's message)
      const forwardRes = await apiRequest(request, 'POST', `/api/messages/${composedId}/forward`, {
        token: recipientToken,
        data: {
          recipients: [{ userId: senderId, type: 'to' }],
          additionalBody: `Forward note ${seed}`,
        },
      })
      expect(forwardRes.status()).toBe(201)
      const forwardId = expectId((await readJsonSafe<{ id?: string }>(forwardRes))?.id, 'Forward id')
      messagesToCleanup.push({ id: forwardId, token: recipientToken })

      const forwardLog = await findUndoableActionLog(request, tenantAdminToken, {
        resourceKind: 'messages.message',
        resourceId: forwardId,
        commandId: 'messages.messages.forward',
      })
      expect((await undoAction(request, tenantAdminToken, forwardLog.undoToken)).status()).toBe(403)
      expect((await undoAction(request, recipientToken, forwardLog.undoToken)).status()).toBe(200)

      // 4b. Recipient delete_for_actor (B deletes A's message for self)
      const recipientDeleteRes = await apiRequest(request, 'DELETE', `/api/messages/${composedId}`, {
        token: recipientToken,
      })
      expect(recipientDeleteRes.status()).toBe(200)
      const deleteForActorLog = await findUndoableActionLog(request, tenantAdminToken, {
        resourceKind: 'messages.message',
        resourceId: composedId,
        commandId: 'messages.messages.delete_for_actor',
      })
      expect((await undoAction(request, tenantAdminToken, deleteForActorLog.undoToken)).status()).toBe(403)
      expect((await undoAction(request, recipientToken, deleteForActorLog.undoToken)).status()).toBe(200)

      // 5. Owner A can still undo their own original composed message (admin's 403 did not consume the token)
      expect((await undoAction(request, senderToken, composeLog.undoToken)).status()).toBe(200)
      expect((await apiRequest(request, 'GET', `/api/messages/${composedId}?skipMarkRead=1`, { token: senderToken })).status()).toBe(404)
      expect((await apiRequest(request, 'GET', `/api/messages/${composedId}?skipMarkRead=1`, { token: recipientToken })).status()).toBe(404)

      // 6. Control: admin undo of an ordinary business record (dictionary entry) still succeeds
      const createdDict = await createAuditableDictionaryEntry(request, senderToken, {
        keyPrefix: `qa13937_${seed.slice(0, 8)}`,
      })
      dictionaryId = createdDict.dictionaryId
      const dictLog = await findUndoableActionLog(request, tenantAdminToken, {
        resourceKind: DICTIONARY_ENTRY_RESOURCE_KIND,
        resourceId: createdDict.entryId,
        commandId: 'dictionaries.entries.create',
      })
      expect((await undoAction(request, tenantAdminToken, dictLog.undoToken)).status()).toBe(200)
    } finally {
      for (const message of messagesToCleanup.reverse()) {
        await apiRequest(request, 'DELETE', `/api/messages/${message.id}`, { token: message.token }).catch(() => undefined)
      }
      if (dictionaryId) {
        await apiRequest(request, 'DELETE', `/api/dictionaries/${encodeURIComponent(dictionaryId)}`, {
          token: setupToken,
        }).catch(() => undefined)
      }
      for (const userId of userIds) await deleteUserIfExists(request, setupToken, userId)
      await deleteRoleIfExists(request, setupToken, adminRoleId)
      await deleteRoleIfExists(request, setupToken, memberRoleId)
    }
  })

  test('rejects admin undo of another user personal channel disconnect and delete with 403 while allowing owner undo', async ({
    request,
  }) => {
    test.slow()
    const setupToken = await getAuthToken(request, 'superadmin')
    const seedingAvailable = await isChannelSeedingAvailable(request, setupToken)
    test.skip(
      !seedingAvailable,
      'OM_ENABLE_TEST_CHANNEL_SEEDING is not enabled in this environment; cannot seed personal channels.',
    )

    const { tenantId, organizationId } = getTokenScope(setupToken)
    const seed = randomUUID()
    const password = `QaChan13937!-${seed}`
    let ownerRoleId: string | null = null
    let adminRoleId: string | null = null
    let ownerId: string | null = null
    let adminId: string | null = null
    let ownerToken: string | null = null
    const channelIds: string[] = []

    try {
      ownerRoleId = await createRoleFixture(request, setupToken, {
        tenantId,
        name: `qa_13937_ch_owner_${seed}`,
      })
      await setRoleAclFeatures(request, setupToken, {
        roleId: ownerRoleId,
        features: [
          'communication_channels.connect_user_channel',
          'audit_logs.view_self',
          'audit_logs.undo_self',
          'audit_logs.redo_self',
        ],
        organizations: [organizationId],
      })

      adminRoleId = await createRoleFixture(request, setupToken, {
        tenantId,
        name: `qa_13937_ch_admin_${seed}`,
      })
      await setRoleAclFeatures(request, setupToken, {
        roleId: adminRoleId,
        features: [
          'communication_channels.*',
          'audit_logs.view_self',
          'audit_logs.view_tenant',
          'audit_logs.undo_self',
          'audit_logs.undo_tenant',
          'audit_logs.redo_self',
          'audit_logs.redo_tenant',
        ],
        organizations: [organizationId],
      })

      const ownerEmail = `qa-13937-ch-owner-${seed}@example.com`
      const adminEmail = `qa-13937-ch-admin-${seed}@example.com`
      ownerId = await createUserFixture(request, setupToken, {
        email: ownerEmail,
        password,
        organizationId,
        roles: [ownerRoleId],
      })
      adminId = await createUserFixture(request, setupToken, {
        email: adminEmail,
        password,
        organizationId,
        roles: [adminRoleId],
      })
      ownerToken = await getAuthToken(request, ownerEmail, password)
      const tenantAdminToken = await getAuthToken(request, adminEmail, password)

      // Personal channel disconnect
      const disconnectChannelId = await seedConnectedChannel(request, ownerToken, {
        displayName: `QA 13937 disconnect ${seed}`,
        externalIdentifier: `qa-13937-disc-${seed}@test-seed.local`,
      })
      channelIds.push(disconnectChannelId)
      const disconnectRes = await apiRequest(
        request,
        'POST',
        `/api/communication_channels/channels/${disconnectChannelId}/disconnect`,
        { token: ownerToken },
      )
      expect(disconnectRes.status()).toBe(204)

      const disconnectLog = await findUndoableActionLog(request, tenantAdminToken, {
        resourceKind: 'communication_channels.channel',
        resourceId: disconnectChannelId,
        commandId: 'communication_channels.channel.disconnect',
      })
      expect((await undoAction(request, tenantAdminToken, disconnectLog.undoToken)).status()).toBe(403)
      expect((await undoAction(request, ownerToken, disconnectLog.undoToken)).status()).toBe(200)
      expect((await redoAction(request, tenantAdminToken, disconnectLog.id)).status()).toBe(403)
      expect((await redoAction(request, ownerToken, disconnectLog.id)).status()).toBe(200)

      // Personal channel delete
      const deleteChannelId = await seedConnectedChannel(request, ownerToken, {
        displayName: `QA 13937 delete ${seed}`,
        externalIdentifier: `qa-13937-del-${seed}@test-seed.local`,
      })
      channelIds.push(deleteChannelId)
      const deleteRes = await apiRequest(
        request,
        'DELETE',
        `/api/communication_channels/channels/${deleteChannelId}`,
        { token: ownerToken },
      )
      expect(deleteRes.status()).toBe(204)

      const deleteLog = await findUndoableActionLog(request, tenantAdminToken, {
        resourceKind: 'communication_channels.channel',
        resourceId: deleteChannelId,
        commandId: 'communication_channels.channel.delete',
      })
      expect((await undoAction(request, tenantAdminToken, deleteLog.undoToken)).status()).toBe(403)
      expect((await undoAction(request, ownerToken, deleteLog.undoToken)).status()).toBe(200)
    } finally {
      for (const channelId of channelIds) {
        await deleteChannelIfExists(request, ownerToken, channelId)
      }
      await deleteUserIfExists(request, setupToken, adminId)
      await deleteUserIfExists(request, setupToken, ownerId)
      await deleteRoleIfExists(request, setupToken, adminRoleId)
      await deleteRoleIfExists(request, setupToken, ownerRoleId)
    }
  })

  test('rejects admin undo of another user calendar connection and event-link updates with 403 while allowing owner undo', async ({
    request,
  }) => {
    test.slow()
    const setupToken = await getAuthToken(request, 'superadmin')
    const { tenantId, organizationId } = getTokenScope(setupToken)
    const seed = randomUUID()
    const password = `QaCal13937!-${seed}`
    const connectionId = randomUUID()

    let ownerRoleId: string | null = null
    let adminRoleId: string | null = null
    let ownerId: string | null = null
    let adminId: string | null = null
    let personId: string | null = null
    let meetingId: string | null = null

    try {
      ownerRoleId = await createRoleFixture(request, setupToken, {
        tenantId,
        name: `qa_13937_cal_owner_${seed}`,
      })
      await setRoleAclFeatures(request, setupToken, {
        roleId: ownerRoleId,
        features: [
          'calendar_sync.connect',
          'customers.people.view',
          'customers.people.manage',
          'customers.interactions.view',
          'customers.interactions.manage',
          'audit_logs.view_self',
          'audit_logs.undo_self',
          'audit_logs.redo_self',
        ],
        organizations: [organizationId],
      })

      adminRoleId = await createRoleFixture(request, setupToken, {
        tenantId,
        name: `qa_13937_cal_admin_${seed}`,
      })
      await setRoleAclFeatures(request, setupToken, {
        roleId: adminRoleId,
        features: [
          'calendar_sync.*',
          'customers.*',
          'audit_logs.view_self',
          'audit_logs.view_tenant',
          'audit_logs.undo_self',
          'audit_logs.undo_tenant',
          'audit_logs.redo_self',
          'audit_logs.redo_tenant',
        ],
        organizations: [organizationId],
      })

      const ownerEmail = `qa-13937-cal-owner-${seed}@example.com`
      const adminEmail = `qa-13937-cal-admin-${seed}@example.com`
      ownerId = await createUserFixture(request, setupToken, {
        email: ownerEmail,
        password,
        organizationId,
        roles: [ownerRoleId],
      })
      adminId = await createUserFixture(request, setupToken, {
        email: adminEmail,
        password,
        organizationId,
        roles: [adminRoleId],
      })
      const ownerToken = await getAuthToken(request, ownerEmail, password)
      const tenantAdminToken = await getAuthToken(request, adminEmail, password)

      await withClient(async (client) => {
        await client.query(
          `insert into calendar_sync_connections
             (id, tenant_id, organization_id, user_id, channel_id, provider_key, external_calendar_id, share_event_details)
           values ($1, $2, $3, $4, gen_random_uuid(), 'fixture', 'primary', true)`,
          [connectionId, tenantId, organizationId, ownerId],
        )
      })

      // 1. Calendar connection settings update (shareEventDetails true -> false)
      const listConnRes = await apiRequest(request, 'GET', '/api/calendar_sync/connections', { token: ownerToken })
      expect(listConnRes.status()).toBe(200)
      const listConnBody = await readJsonSafe<{
        items?: Array<{ id: string; shareEventDetails: boolean; updatedAt: string }>
      }>(listConnRes)
      const seededConn = (listConnBody?.items ?? []).find((item) => item.id === connectionId)
      expect(seededConn?.shareEventDetails).toBe(true)

      const updateConnRes = await apiRequest(request, 'PUT', '/api/calendar_sync/connections', {
        token: ownerToken,
        headers: seededConn?.updatedAt ? { [OPTIMISTIC_LOCK_HEADER_NAME]: seededConn.updatedAt } : undefined,
        data: { id: connectionId, shareEventDetails: false },
      })
      expect(updateConnRes.status()).toBe(200)

      const connLog = await findUndoableActionLog(request, tenantAdminToken, {
        resourceKind: 'calendar_sync.connection',
        resourceId: connectionId,
        commandId: 'calendar_sync.connection.update',
      })
      expect((await undoAction(request, tenantAdminToken, connLog.undoToken)).status()).toBe(403)

      // Confirm shareEventDetails was NOT flipped back to true by admin
      const afterDeniedRes = await apiRequest(request, 'GET', '/api/calendar_sync/connections', { token: ownerToken })
      const afterDeniedConn = (
        await readJsonSafe<{ items?: Array<{ id: string; shareEventDetails: boolean }> }>(afterDeniedRes)
      )?.items?.find((item) => item.id === connectionId)
      expect(afterDeniedConn?.shareEventDetails).toBe(false)

      // Owner undo restores shareEventDetails -> true; admin redo denied with 403; owner redo succeeds
      expect((await undoAction(request, ownerToken, connLog.undoToken)).status()).toBe(200)
      const afterOwnerUndoRes = await apiRequest(request, 'GET', '/api/calendar_sync/connections', { token: ownerToken })
      const afterOwnerUndoConn = (
        await readJsonSafe<{ items?: Array<{ id: string; shareEventDetails: boolean }> }>(afterOwnerUndoRes)
      )?.items?.find((item) => item.id === connectionId)
      expect(afterOwnerUndoConn?.shareEventDetails).toBe(true)

      expect((await redoAction(request, tenantAdminToken, connLog.id)).status()).toBe(403)
      expect((await redoAction(request, ownerToken, connLog.id)).status()).toBe(200)

      // 2. Calendar event-link update
      personId = await createPersonFixture(request, ownerToken, {
        firstName: 'Calendar',
        lastName: `Owner ${seed.slice(0, 8)}`,
        displayName: `Calendar Owner ${seed.slice(0, 8)}`,
        primaryEmail: `qa-13937-person-${seed}@example.test`,
      })
      const meetingRes = await apiRequest(request, 'POST', INTERACTIONS_PATH, {
        token: ownerToken,
        data: {
          interactionType: 'meeting',
          title: `Calendar link test ${seed}`,
          entityId: personId,
          scheduledAt: new Date(Date.now() + 2 * 3600 * 1000).toISOString(),
          durationMinutes: 30,
        },
      })
      expect(meetingRes.status()).toBe(201)
      meetingId = expectId((await readJsonSafe<{ id?: string }>(meetingRes))?.id, 'Meeting id')

      const linkRes = await apiRequest(request, 'PUT', `/api/calendar_sync/interactions/${meetingId}/link`, {
        token: ownerToken,
        data: { interactionId: meetingId, connectionId, pushEnabled: true },
      })
      expect(linkRes.status()).toBe(200)
      const linkId = expectId((await readJsonSafe<{ id?: string }>(linkRes))?.id, 'Event link id')

      const linkLog = await findUndoableActionLog(request, tenantAdminToken, {
        resourceKind: 'calendar_sync.event_link',
        resourceId: linkId,
        commandId: 'calendar_sync.event_link.update',
      })
      expect((await undoAction(request, tenantAdminToken, linkLog.undoToken)).status()).toBe(403)
      expect((await undoAction(request, ownerToken, linkLog.undoToken)).status()).toBe(200)
      expect((await redoAction(request, tenantAdminToken, linkLog.id)).status()).toBe(403)
      expect((await redoAction(request, ownerToken, linkLog.id)).status()).toBe(200)
    } finally {
      await withClient(async (client) => {
        await client.query(
          'delete from calendar_sync_connections where id = $1 and tenant_id = $2 and organization_id = $3',
          [connectionId, tenantId, organizationId],
        )
        if (meetingId) {
          await client.query(
            'delete from calendar_sync_interaction_statuses where interaction_id = $1 and tenant_id = $2 and organization_id = $3',
            [meetingId, tenantId, organizationId],
          )
        }
      }).catch(() => undefined)
      await deleteEntityIfExists(request, setupToken, INTERACTIONS_PATH, meetingId)
      await deleteEntityIfExists(request, setupToken, PEOPLE_PATH, personId)
      await deleteUserIfExists(request, setupToken, adminId)
      await deleteUserIfExists(request, setupToken, ownerId)
      await deleteRoleIfExists(request, setupToken, adminRoleId)
      await deleteRoleIfExists(request, setupToken, ownerRoleId)
    }
  })
})
