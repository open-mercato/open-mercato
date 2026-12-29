import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import {
  deleteChannelIfExists,
  ingestInboundChatMessage,
  isChannelSeedingAvailable,
  purgeSeededInboundMessage,
  seedConnectedChannel,
} from '@open-mercato/core/helpers/integration/communicationChannelsFixtures'
import { computeEmailHash } from '@open-mercato/core/modules/auth/lib/emailHash'
import { lookupHashCandidates } from '@open-mercato/shared/lib/encryption/aes'

export const integrationMeta = { dependsOnModules: ['messages'] }

/**
 * TC-CHANNEL-SYSTEM-EMAIL-13873 — reserved internal addresses cannot be claimed
 * by human accounts, inbound channel ingest ignores human occupants of the
 * channel system address, and technical senders on external/channel messages
 * cannot read, list, forward, delete, or receive replies to colleagues'
 * mailbox messages.
 * Source: https://github.com/open-mercato/open-mercato/issues/13873
 */
type ListItem = { id: string }

async function listFolderIds(
  request: APIRequestContext,
  token: string,
  folder: 'inbox' | 'sent' | 'all' | 'drafts',
): Promise<Set<string>> {
  const response = await apiRequest(request, 'GET', `/api/messages?folder=${folder}&pageSize=100`, { token })
  expect(response.status(), `GET /api/messages?folder=${folder} should return 200`).toBe(200)
  const body = await readJsonSafe<{ items?: ListItem[] }>(response)
  return new Set((body?.items ?? []).map((item) => item.id))
}

test.describe('TC-CHANNEL-SYSTEM-EMAIL-13873: channel system address reservation and technical-sender isolation', () => {
  test('refuses reserved internal emails across auth endpoints and denies technical-sender hijack on inbound messages', async ({
    request,
  }) => {
    test.slow()
    const adminToken = await getAuthToken(request, 'admin')
    const { organizationId, tenantId } = getTokenContext(adminToken)

    let employeeRoleId: string | null = null
    let attackerUserId: string | null = null
    let victimUserId: string | null = null
    let victimToken: string | null = null
    let victimChannelId: string | null = null
    let legacyHumanUserId: string | null = null
    const ingested: Array<{ channelId: string; messageId: string; conversationId: string; channelLinkId: string }> = []
    const composedIds: string[] = []

    try {
      const stamp = Date.now()
      const password = `${randomUUID()}Aa1!`
      const systemEmail = `system+communication_channels@${tenantId}.local`
      const agentEmail = `principal+hijack+${organizationId}@agent.internal`

      employeeRoleId = await createRoleFixture(request, adminToken, {
        name: `qa-tc-13873-emp-${stamp}`,
        tenantId,
      })
      await setRoleAclFeatures(request, adminToken, {
        roleId: employeeRoleId,
        features: ['messages.view', 'messages.compose', 'communication_channels.view', 'communication_channels.connect_user_channel'],
        organizations: [organizationId],
      })

      const attackerEmail = `qa-tc-13873-attacker-${stamp}@test.invalid`
      const victimEmail = `qa-tc-13873-victim-${stamp}@test.invalid`
      attackerUserId = await createUserFixture(request, adminToken, {
        email: attackerEmail,
        password,
        organizationId,
        roles: [employeeRoleId],
        name: 'QA 13873 Attacker',
      })
      victimUserId = await createUserFixture(request, adminToken, {
        email: victimEmail,
        password,
        organizationId,
        roles: [employeeRoleId],
        name: 'QA 13873 Victim',
      })
      const attackerToken = await getAuthToken(request, attackerEmail, password)
      victimToken = await getAuthToken(request, victimEmail, password)

      // (1) Self-service profile update refuses reserved internal addresses.
      for (const reserved of [systemEmail, agentEmail, `system@internal.local`]) {
        const profileRes = await apiRequest(request, 'PUT', '/api/auth/profile', {
          token: attackerToken,
          data: { email: reserved, currentPassword: password },
        })
        expect(profileRes.status(), `PUT /api/auth/profile must refuse ${reserved}`).toBe(400)
      }

      // (2) Admin user creation and update refuse reserved internal addresses.
      for (const reserved of [systemEmail, agentEmail]) {
        const createRes = await apiRequest(request, 'POST', '/api/auth/users', {
          token: adminToken,
          data: {
            email: reserved,
            password,
            organizationId,
            roles: [employeeRoleId],
          },
        })
        expect(createRes.status(), `POST /api/auth/users must refuse ${reserved}`).toBe(400)

        const updateRes = await apiRequest(request, 'PUT', '/api/auth/users', {
          token: adminToken,
          data: {
            id: attackerUserId,
            email: reserved,
          },
        })
        expect(updateRes.status(), `PUT /api/auth/users must refuse ${reserved}`).toBe(400)
      }

      // (3) Positive control: normal staff-to-staff messaging remains intact.
      const staffMsgRes = await apiRequest(request, 'POST', '/api/messages', {
        token: victimToken,
        data: {
          visibility: 'internal',
          recipients: [{ userId: attackerUserId, type: 'to' }],
          subject: `Staff control ${stamp}`,
          body: 'Normal staff message',
          sendViaEmail: false,
        },
      })
      expect(staffMsgRes.status(), 'normal staff message compose must succeed').toBe(201)
      const staffMsgId = (await readJsonSafe<{ id?: string }>(staffMsgRes))?.id as string
      composedIds.push(staffMsgId)
      expect((await listFolderIds(request, victimToken, 'sent')).has(staffMsgId)).toBe(true)
      const staffReplyRes = await apiRequest(request, 'POST', `/api/messages/${staffMsgId}/reply`, {
        token: attackerToken,
        data: { body: 'Acknowledged', bodyFormat: 'text' },
      })
      expect(staffReplyRes.status(), 'normal staff reply must succeed').toBe(201)
      const staffReplyBody = await readJsonSafe<{ id?: string }>(staffReplyRes)
      expect(staffReplyBody?.id).toBeTruthy()
      const staffReplyId = staffReplyBody?.id as string
      composedIds.push(staffReplyId)
      const staffReplyDetailRes = await apiRequest(request, 'GET', `/api/messages/${staffReplyId}?skipMarkRead=1`, {
        token: attackerToken,
      })
      expect(staffReplyDetailRes.status()).toBe(200)
      const staffReplyDetail = await readJsonSafe<{ recipients?: Array<{ userId: string }> }>(staffReplyDetailRes)
      expect((staffReplyDetail?.recipients ?? []).map((recipient) => recipient.userId)).toEqual([victimUserId])

      const seedingAvailable = await isChannelSeedingAvailable(request, adminToken)
      test.skip(
        !seedingAvailable,
        'OM_ENABLE_TEST_CHANNEL_SEEDING is not enabled in this environment; skipping channel ingest assertions.',
      )

      // (4) Seed a personal channel owned by victim.
      victimChannelId = await seedConnectedChannel(request, victimToken, {
        displayName: `TC-13873 victim personal ${stamp}`,
        providerFlavor: 'chat',
      })

      // Simulate pre-upgrade state: if no service user exists yet, insert a human
      // user occupying the convention address and verify ingest ignores it.
      const existingSystemUsers = await withClient(async (client) => {
        const res = await client.query<{ id: string; kind: string }>(
          'select id, kind from users where tenant_id = $1 and email_hash = any($2::text[]) and deleted_at is null',
          [tenantId, lookupHashCandidates(systemEmail)],
        )
        return res.rows
      })
      if (existingSystemUsers.length === 0) {
        legacyHumanUserId = randomUUID()
        await withClient(async (client) => {
          await client.query(
            `insert into users (id, tenant_id, organization_id, email, email_hash, name, password_hash, is_confirmed, kind, created_at, updated_at)
             values ($1, $2, $3, $4, $5, 'Legacy Human Squatter', null, true, 'human', now(), now())`,
            [legacyHumanUserId, tenantId, organizationId, systemEmail, computeEmailHash(systemEmail)],
          )
        })
      }

      const inbound = await ingestInboundChatMessage(request, victimToken, {
        channelId: victimChannelId,
        senderIdentifier: `ext-customer-${stamp}`,
        senderDisplayName: 'Confidential Customer',
        body: `Confidential customer note ${stamp}`,
        externalMessageId: `ext-13873-${stamp}`,
        externalConversationId: `inbound-seed:conv-13873-${stamp}`,
      })
      expect(inbound.status).toBe('created')
      const inboundId = inbound.messageId as string
      ingested.push({
        channelId: victimChannelId,
        messageId: inboundId,
        conversationId: inbound.conversationId as string,
        channelLinkId: inbound.channelLinkId as string,
      })

      // Ingest MUST NOT have attributed the inbound message to the human squatter.
      const senderAfterIngest = await withClient(async (client) => {
        const res = await client.query<{ sender_user_id: string }>(
          'select sender_user_id from messages where id = $1 and tenant_id = $2',
          [inboundId, tenantId],
        )
        return res.rows[0]?.sender_user_id
      })
      if (legacyHumanUserId) {
        expect(senderAfterIngest).not.toBe(legacyHumanUserId)
      }
      expect(senderAfterIngest).not.toBe(attackerUserId)

      // (5) Defense-in-depth on legacy pre-upgrade data: force sender_user_id to
      // attackerUserId on the inbound message and verify every messages boundary
      // denies attacker while keeping victim working normally.
      await withClient(async (client) => {
        await client.query(
          'update messages set sender_user_id = $1 where id = $2 and tenant_id = $3',
          [attackerUserId, inboundId, tenantId],
        )
      })

      expect((await apiRequest(request, 'GET', `/api/messages/${inboundId}?skipMarkRead=1`, { token: attackerToken })).status()).toBe(403)
      expect((await listFolderIds(request, attackerToken, 'sent')).has(inboundId)).toBe(false)
      expect((await listFolderIds(request, attackerToken, 'all')).has(inboundId)).toBe(false)
      expect((await listFolderIds(request, attackerToken, 'inbox')).has(inboundId)).toBe(false)
      expect((await apiRequest(request, 'GET', `/api/messages/${inboundId}/forward-preview`, { token: attackerToken })).status()).toBe(403)
      expect((await apiRequest(request, 'DELETE', `/api/messages/${inboundId}`, { token: attackerToken })).status()).toBe(403)
      expect((await apiRequest(request, 'DELETE', `/api/messages/${inboundId}/conversation`, { token: attackerToken })).status()).toBe(403)

      // (6) Victim (personal mailbox owner) CAN still read and reply, and
      // attacker is NEVER added as a reply recipient.
      expect((await apiRequest(request, 'GET', `/api/messages/${inboundId}?skipMarkRead=1`, { token: victimToken })).status()).toBe(200)
      const victimReplyRes = await apiRequest(request, 'POST', `/api/messages/${inboundId}/reply`, {
        token: victimToken,
        data: { body: `Victim confidential reply ${stamp}`, bodyFormat: 'text', replyAll: true },
      })
      expect(victimReplyRes.status(), 'victim reply to inbound channel message must succeed').toBe(201)
      const victimReply = await readJsonSafe<{ id?: string }>(victimReplyRes)
      expect(victimReply?.id).toBeTruthy()
      const victimReplyId = victimReply?.id as string
      composedIds.push(victimReplyId)
      const victimReplyDetailRes = await apiRequest(request, 'GET', `/api/messages/${victimReplyId}?skipMarkRead=1`, {
        token: victimToken,
      })
      expect(victimReplyDetailRes.status()).toBe(200)
      const victimReplyDetail = await readJsonSafe<{ recipients?: Array<{ userId: string }> }>(victimReplyDetailRes)
      expect((victimReplyDetail?.recipients ?? []).map((recipient) => recipient.userId)).not.toContain(attackerUserId)
      expect((await apiRequest(request, 'GET', `/api/messages/${victimReplyId}?skipMarkRead=1`, { token: attackerToken })).status()).toBe(403)
    } finally {
      if (composedIds.length > 0) {
        await withClient(async (client) => {
          await client.query(
            'delete from message_recipients where message_id = any($1::uuid[])',
            [composedIds],
          )
          await client.query(
            'delete from message_channel_links where message_id = any($1::uuid[]) and tenant_id = $2',
            [composedIds, tenantId],
          )
          await client.query(
            'delete from messages where id = any($1::uuid[]) and tenant_id = $2',
            [composedIds, tenantId],
          )
        }).catch(() => {})
      }
      for (const { channelId, ...message } of ingested) {
        await purgeSeededInboundMessage(request, victimToken, channelId, message, { verify: true }).catch(() => {})
      }
      await deleteChannelIfExists(request, victimToken, victimChannelId, { verify: true }).catch(() => {})
      if (legacyHumanUserId) {
        await withClient(async (client) => {
          await client.query('delete from users where id = $1 and tenant_id = $2', [legacyHumanUserId, tenantId])
        }).catch(() => {})
      }
      await deleteUserIfExists(request, adminToken, attackerUserId)
      await deleteUserIfExists(request, adminToken, victimUserId)
      await deleteRoleIfExists(request, adminToken, employeeRoleId)
    }
  })
})
