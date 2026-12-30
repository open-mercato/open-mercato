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
  clearCapturedSystemEmails,
  isChannelSeedingAvailable,
  listCapturedSystemEmails,
  seedSystemEmailChannel,
  waitForCapturedSystemEmail,
} from '@open-mercato/core/helpers/integration/communicationChannelsFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import {
  deleteMessageAccessTokenIfExists,
  deleteMessageIfExists,
  readMessageAccessTokenUseCount,
  seedMessageAccessToken,
} from './helpers'

export const integrationMeta = { dependsOnModules: ['messages', 'auth'] }

const STAFF_FEATURES = ['messages.view', 'messages.compose', 'messages.email', 'auth.users.list']

async function deactivateUser(request: APIRequestContext, token: string, userId: string): Promise<void> {
  const response = await apiRequest(request, 'PUT', '/api/auth/users', {
    token,
    data: { id: userId, isConfirmed: false },
  })
  expect(response.status(), `PUT /api/auth/users (deactivate) failed: ${await response.text()}`).toBe(200)
}

/**
 * TC-API-MSG-14968: Deactivated staff accounts must not receive messages,
 * message e-mails, reply-all copies, public token views, or appear in the
 * recipient picker (#14968).
 */
test.describe('TC-API-MSG-14968: deactivated staff accounts excluded from messages and e-mail delivery', () => {
  test('blocks deactivated recipients on compose, draft, reply/reply-all, forward, public token view, and recipient picker', async ({
    page,
    request,
  }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const scope = getTokenScope(adminToken)
    const stamp = randomUUID().slice(0, 8)
    const password = `Msg14968!${stamp}`

    let roleId: string | null = null
    let senderUserId: string | null = null
    let activeUserId: string | null = null
    let deactivatedUserId: string | null = null
    let deletedUserId: string | null = null
    let senderToken = ''
    const createdMessages: Array<{ id: string; token: string }> = []
    const seededTokens: string[] = []

    const senderEmail = `msg14968-sender-${stamp}@example.test`
    const activeEmail = `msg14968-active-${stamp}@example.test`
    const deactivatedEmail = `msg14968-deactivated-${stamp}@example.test`
    const deletedEmail = `msg14968-deleted-${stamp}@example.test`

    try {
      roleId = await createRoleFixture(request, superadminToken, {
        name: `msg14968_${stamp}`,
        tenantId: scope.tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId,
        features: STAFF_FEATURES,
        organizations: [scope.organizationId],
      })

      senderUserId = await createUserFixture(request, superadminToken, {
        email: senderEmail,
        name: `Sender ${stamp}`,
        password,
        organizationId: scope.organizationId,
        roles: [roleId],
      })
      activeUserId = await createUserFixture(request, superadminToken, {
        email: activeEmail,
        name: `Active Colleague ${stamp}`,
        password,
        organizationId: scope.organizationId,
        roles: [roleId],
      })
      deactivatedUserId = await createUserFixture(request, superadminToken, {
        email: deactivatedEmail,
        name: `Deactivated Colleague ${stamp}`,
        password,
        organizationId: scope.organizationId,
        roles: [roleId],
      })
      deletedUserId = await createUserFixture(request, superadminToken, {
        email: deletedEmail,
        name: `Deleted Colleague ${stamp}`,
        password,
        organizationId: scope.organizationId,
        roles: [roleId],
      })

      senderToken = await getAuthToken(request, senderEmail, password)

      // 1. Start a thread with all three colleagues while all accounts are active
      const threadRes = await apiRequest(request, 'POST', '/api/messages', {
        token: senderToken,
        data: {
          type: 'default',
          visibility: 'internal',
          subject: `Thread 14968 ${stamp}`,
          body: 'Initial thread body for all three colleagues',
          sendViaEmail: false,
          recipients: [
            { userId: activeUserId, type: 'to' },
            { userId: deactivatedUserId, type: 'cc' },
            { userId: deletedUserId, type: 'cc' },
          ],
        },
      })
      expect(threadRes.status(), await threadRes.text()).toBe(201)
      const threadMessageId = expectId((await readJsonSafe<{ id?: string }>(threadRes))?.id, 'thread message id')
      createdMessages.push({ id: threadMessageId, token: senderToken })

      // Seed public access tokens BEFORE deactivation and confirm the link works while active
      const activeToken = `tok-14968-active-${randomUUID()}`
      const deactivatedToken = `tok-14968-deactivated-${randomUUID()}`
      const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000)
      await seedMessageAccessToken({
        messageId: threadMessageId,
        recipientUserId: activeUserId,
        token: activeToken,
        expiresAt,
      })
      seededTokens.push(activeToken)
      await seedMessageAccessToken({
        messageId: threadMessageId,
        recipientUserId: deactivatedUserId,
        token: deactivatedToken,
        expiresAt,
      })
      seededTokens.push(deactivatedToken)

      const baseUrl = process.env.BASE_URL || 'http://localhost:3000'
      const preDeactivationTokenRes = await request.get(`${baseUrl}/api/messages/token/${encodeURIComponent(deactivatedToken)}`)
      expect(preDeactivationTokenRes.status(), await preDeactivationTokenRes.text()).toBe(200)
      expect(await readMessageAccessTokenUseCount(deactivatedToken)).toBe(1)

      // 2. Deactivate one colleague and soft-delete another
      await deactivateUser(request, superadminToken, deactivatedUserId)
      await deleteUserIfExists(request, superadminToken, deletedUserId)

      // 3. Previously issued public token link must now be refused without consuming another use
      const postDeactivationTokenRes = await request.get(`${baseUrl}/api/messages/token/${encodeURIComponent(deactivatedToken)}`)
      expect(postDeactivationTokenRes.status()).toBe(404)
      expect(await readJsonSafe<Record<string, unknown>>(postDeactivationTokenRes)).toEqual({
        error: 'Invalid or expired link',
      })
      expect(await readMessageAccessTokenUseCount(deactivatedToken)).toBe(1)

      // Control: active colleague's public token link continues to work
      const activeTokenRes = await request.get(`${baseUrl}/api/messages/token/${encodeURIComponent(activeToken)}`)
      expect(activeTokenRes.status(), await activeTokenRes.text()).toBe(200)

      // 4. Compose, draft update, explicit reply, and forward reject deactivated recipient identically to unknown UUID
      const unknownUserId = randomUUID()
      const composeDeactivated = await apiRequest(request, 'POST', '/api/messages', {
        token: senderToken,
        data: {
          type: 'default',
          visibility: 'internal',
          subject: `Compose deactivated ${stamp}`,
          body: 'Should fail',
          sendViaEmail: false,
          recipients: [{ userId: deactivatedUserId, type: 'to' }],
        },
      })
      const composeUnknown = await apiRequest(request, 'POST', '/api/messages', {
        token: senderToken,
        data: {
          type: 'default',
          visibility: 'internal',
          subject: `Compose unknown ${stamp}`,
          body: 'Should fail',
          sendViaEmail: false,
          recipients: [{ userId: unknownUserId, type: 'to' }],
        },
      })
      expect(composeDeactivated.status()).toBe(400)
      expect(composeUnknown.status()).toBe(400)
      const expectedErrorBody = await readJsonSafe<Record<string, unknown>>(composeDeactivated)
      expect(expectedErrorBody).toEqual({
        error: expect.any(String),
        fieldErrors: { recipients: expect.any(String) },
      })
      expect(await readJsonSafe<Record<string, unknown>>(composeUnknown)).toEqual(expectedErrorBody)

      // Draft update rejects deactivated recipient
      const draftCreateRes = await apiRequest(request, 'POST', '/api/messages', {
        token: senderToken,
        data: {
          type: 'default',
          visibility: 'internal',
          isDraft: true,
          subject: `Draft 14968 ${stamp}`,
          body: 'Draft body',
          sendViaEmail: false,
          recipients: [{ userId: activeUserId, type: 'to' }],
        },
      })
      expect(draftCreateRes.status(), await draftCreateRes.text()).toBe(201)
      const draftId = expectId((await readJsonSafe<{ id?: string }>(draftCreateRes))?.id, 'draft id')
      createdMessages.push({ id: draftId, token: senderToken })

      const draftDetailRes = await apiRequest(request, 'GET', `/api/messages/${draftId}`, { token: senderToken })
      expect(draftDetailRes.status()).toBe(200)
      const draftUpdatedAt = expectId(
        (await readJsonSafe<{ updatedAt?: string }>(draftDetailRes))?.updatedAt,
        'draft updatedAt',
      )
      const patchDraftDeactivated = await apiRequest(request, 'PATCH', `/api/messages/${draftId}`, {
        token: senderToken,
        headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: draftUpdatedAt },
        data: { recipients: [{ userId: deactivatedUserId, type: 'to' }] },
      })
      expect(patchDraftDeactivated.status()).toBe(400)
      expect(await readJsonSafe<Record<string, unknown>>(patchDraftDeactivated)).toEqual(expectedErrorBody)

      // Explicit reply and forward reject deactivated recipient
      const replyExplicitDeactivated = await apiRequest(request, 'POST', `/api/messages/${threadMessageId}/reply`, {
        token: senderToken,
        data: {
          body: 'Direct reply to deactivated colleague',
          sendViaEmail: false,
          recipients: [{ userId: deactivatedUserId, type: 'to' }],
        },
      })
      expect(replyExplicitDeactivated.status()).toBe(400)
      expect(await readJsonSafe<Record<string, unknown>>(replyExplicitDeactivated)).toEqual(expectedErrorBody)

      const forwardDeactivated = await apiRequest(request, 'POST', `/api/messages/${threadMessageId}/forward`, {
        token: senderToken,
        data: {
          body: 'Forward to deactivated colleague',
          includeAttachments: false,
          sendViaEmail: false,
          recipients: [{ userId: deactivatedUserId, type: 'to' }],
        },
      })
      expect(forwardDeactivated.status()).toBe(400)
      expect(await readJsonSafe<Record<string, unknown>>(forwardDeactivated)).toEqual(expectedErrorBody)

      // 5. Reply-all drops both deactivated and deleted colleagues, keeping only the active colleague
      const replyAllRes = await apiRequest(request, 'POST', `/api/messages/${threadMessageId}/reply`, {
        token: senderToken,
        data: {
          body: 'Reply-all after colleague deactivation',
          replyAll: true,
          sendViaEmail: false,
        },
      })
      expect(replyAllRes.status(), await replyAllRes.text()).toBe(201)
      const replyAllId = expectId((await readJsonSafe<{ id?: string }>(replyAllRes))?.id, 'reply-all id')
      createdMessages.push({ id: replyAllId, token: senderToken })

      const replyDetailRes = await apiRequest(request, 'GET', `/api/messages/${replyAllId}`, { token: senderToken })
      expect(replyDetailRes.status()).toBe(200)
      const replyDetail = await readJsonSafe<{ recipients?: Array<{ userId?: string }> }>(replyDetailRes)
      const replyRecipientIds = (replyDetail?.recipients ?? []).map((recipient) => recipient.userId)
      expect(replyRecipientIds).toEqual([activeUserId])

      // 6. Recipient picker API (isConfirmed=true) lists active colleague and excludes deactivated colleague
      const pickerRes = await apiRequest(
        request,
        'GET',
        '/api/auth/users?page=1&pageSize=100&scopeToActiveOrganization=1&isConfirmed=true',
        { token: senderToken },
      )
      expect(pickerRes.status(), await pickerRes.text()).toBe(200)
      const pickerBody = await readJsonSafe<{ items?: Array<{ id?: string; email?: string; isConfirmed?: boolean }> }>(pickerRes)
      const pickerIds = (pickerBody?.items ?? []).map((item) => item.id)
      expect(pickerIds).toContain(activeUserId)
      expect(pickerIds).not.toContain(deactivatedUserId)
      expect(pickerIds).not.toContain(deletedUserId)

      // 7. Browser UI check: recipient picker excludes deactivated user & public token page refuses link
      await page.goto(`/messages/view/${deactivatedToken}`)
      await expect(page.getByText(/Invalid or expired link|invalid or has already been used/i)).toBeVisible({ timeout: 10_000 })
      await expect(page.getByText('Initial thread body for all three colleagues')).toHaveCount(0)

      await login(page, 'admin')
      await page.goto('/backend/messages/compose')
      const recipientInput = page.getByPlaceholder('Search recipients...')
      await expect(recipientInput).toBeVisible({ timeout: 10_000 })
      const usersResponsePromise = page.waitForResponse(
        (response) => response.url().includes('/api/auth/users') && response.status() === 200,
        { timeout: 10_000 },
      )
      await recipientInput.click()
      const usersResponse = await usersResponsePromise
      expect(new URL(usersResponse.url()).searchParams.get('isConfirmed')).toBe('true')
      await recipientInput.fill(`msg14968-`)
      await expect(page.getByRole('button', { name: new RegExp(activeEmail, 'i') })).toBeVisible({ timeout: 10_000 })
      await expect(page.getByRole('button', { name: new RegExp(deactivatedEmail, 'i') })).toHaveCount(0)
    } finally {
      for (const token of seededTokens) {
        await deleteMessageAccessTokenIfExists(token)
      }
      for (const item of createdMessages) {
        await deleteMessageIfExists(request, item.token, item.id)
      }
      await deleteUserIfExists(request, superadminToken, senderUserId)
      await deleteUserIfExists(request, superadminToken, activeUserId)
      await deleteUserIfExists(request, superadminToken, deactivatedUserId)
      await deleteUserIfExists(request, superadminToken, deletedUserId)
      await deleteRoleIfExists(request, superadminToken, roleId)
    }
  })

  test('worker skips message e-mail delivery when a recipient is deactivated before queue drain', async ({ request }) => {
    test.slow()
    test.skip(
      parseBooleanToken(process.env.AUTO_SPAWN_WORKERS ?? 'true') !== false,
      'Requires AUTO_SPAWN_WORKERS=false so the spec controls when the messages-email queue is drained.',
    )

    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const scope = getTokenScope(adminToken)
    const seedingAvailable = await isChannelSeedingAvailable(request, adminToken)
    test.skip(!seedingAvailable, 'OM_ENABLE_TEST_CHANNEL_SEEDING is not enabled.')

    await seedSystemEmailChannel(request, adminToken)
    await clearCapturedSystemEmails(request, adminToken)

    const stamp = randomUUID().slice(0, 8)
    const password = `Msg14968Mail!${stamp}`
    const activeEmail = `msg14968-mail-active-${stamp}@example.test`
    const deactivatedEmail = `msg14968-mail-inactive-${stamp}@example.test`
    const subject = `QA 14968 mail ${stamp}`

    let roleId: string | null = null
    let activeUserId: string | null = null
    let deactivatedUserId: string | null = null
    let messageId: string | null = null

    try {
      roleId = await createRoleFixture(request, superadminToken, {
        name: `msg14968_mail_${stamp}`,
        tenantId: scope.tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId,
        features: STAFF_FEATURES,
        organizations: [scope.organizationId],
      })

      activeUserId = await createUserFixture(request, superadminToken, {
        email: activeEmail,
        password,
        organizationId: scope.organizationId,
        roles: [roleId],
      })
      deactivatedUserId = await createUserFixture(request, superadminToken, {
        email: deactivatedEmail,
        password,
        organizationId: scope.organizationId,
        roles: [roleId],
      })

      const composeRes = await apiRequest(request, 'POST', '/api/messages', {
        token: adminToken,
        data: {
          type: 'default',
          visibility: 'internal',
          subject,
          body: 'Queued before recipient deactivation',
          sendViaEmail: true,
          recipients: [
            { userId: activeUserId, type: 'to' },
            { userId: deactivatedUserId, type: 'cc' },
          ],
        },
      })
      expect(composeRes.status(), await composeRes.text()).toBe(201)
      messageId = expectId((await readJsonSafe<{ id?: string }>(composeRes))?.id, 'queued message id')

      await deactivateUser(request, superadminToken, deactivatedUserId)
      // Clear any pre-deactivation inline notification emails (e.g. role assignment or
      // immediate new-message notification when OM_EVENTS_SINGLE_DELIVERY=false) so
      // assertions isolate post-deactivation delivery from the messages-email worker.
      await clearCapturedSystemEmails(request, adminToken)
      await drainIntegrationQueue('events')
      await drainIntegrationQueue('messages-email')

      await waitForCapturedSystemEmail(
        request,
        adminToken,
        (email) =>
          email.metadata?.to === activeEmail
          && typeof email.metadata?.subject === 'string'
          && email.metadata.subject.includes(subject),
        { description: 'active recipient control message e-mail' },
      )
      const captured = await listCapturedSystemEmails(request, adminToken)
      expect(
        captured.filter((email) => email.metadata?.to === deactivatedEmail),
        'a deactivated recipient must not receive a message e-mail',
      ).toEqual([])

      const recipientDeliveryState = await withClient(async (client) => {
        const result = await client.query<{ email_sent_at: Date | null; email_error: string | null }>(
          'select email_sent_at, email_error from message_recipients where message_id = $1 and recipient_user_id = $2',
          [messageId, deactivatedUserId],
        )
        return result.rows[0] ?? null
      })
      expect(recipientDeliveryState).toEqual({
        email_sent_at: null,
        email_error: 'Recipient account is inactive or deleted',
      })
    } finally {
      await deleteMessageIfExists(request, adminToken, messageId)
      await deleteUserIfExists(request, superadminToken, activeUserId)
      await deleteUserIfExists(request, superadminToken, deactivatedUserId)
      await deleteRoleIfExists(request, superadminToken, roleId)
    }
  })
})
