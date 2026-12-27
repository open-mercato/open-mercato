import path from 'node:path'
import { config as loadEnv } from 'dotenv'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { createPersonFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import {
  deleteGeneralEntityIfExists,
  expectId,
  getTokenContext,
  getTokenScope,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'
import { drainIntegrationQueue, shouldDrainIntegrationQueues } from '@open-mercato/core/helpers/integration/queue'
import {
  clearCapturedSystemEmails,
  deleteChannelIfExists,
  isChannelSeedingAvailable,
  listCapturedSystemEmails,
  seedConnectedChannel,
  seedSystemEmailChannel,
  waitForCapturedSystemEmail,
} from '@open-mercato/core/helpers/integration/communicationChannelsFixtures'
import { useRaisedExternalEmailBudget } from '@open-mercato/core/modules/messages/__integration__/scheduledSendFixtures'

export const integrationMeta = {
  dependsOnModules: ['communication_channels', 'customers', 'messages'],
}

const APP_ROOT = process.env.OM_TEST_APP_ROOT?.trim()
  ? path.resolve(process.env.OM_TEST_APP_ROOT as string)
  : path.resolve(process.cwd(), 'apps/mercato')

if (!process.env.OM_TEST_APP_ROOT?.trim()) {
  loadEnv({ path: path.resolve(APP_ROOT, '.env') })
  if (!process.env.QUEUE_BASE_DIR?.trim()) {
    process.env.QUEUE_BASE_DIR = path.resolve(APP_ROOT, '.mercato/queue')
  }
}

const OUTBOUND_QUEUE = 'communication-channels-outbound'
const EVENTS_QUEUE = 'events'
const MESSAGES_EMAIL_QUEUE = 'messages-email'

function scopeCookie(tenantId: string, organizationId: string | null): string {
  return [
    `om_selected_tenant=${encodeURIComponent(tenantId)}`,
    `om_selected_org=${encodeURIComponent(organizationId ?? '__all__')}`,
  ].join('; ')
}

async function apiRequestWithCookie(
  request: APIRequestContext,
  method: string,
  urlPath: string,
  options: { token: string; cookie: string; data?: unknown },
) {
  return request.fetch(urlPath, {
    method,
    headers: {
      Authorization: `Bearer ${options.token}`,
      'Content-Type': 'application/json',
      Cookie: options.cookie,
    },
    data: options.data,
  })
}

async function updatePersonSuppression(
  request: APIRequestContext,
  token: string,
  personId: string,
  flags: { doNotContact?: boolean; doNotEmail?: boolean },
): Promise<void> {
  const detailResp = await apiRequest(request, 'GET', `/api/customers/people/${encodeURIComponent(personId)}`, { token })
  expect(detailResp.ok(), `GET person detail failed (${detailResp.status()})`).toBeTruthy()
  const detail = await readJsonSafe<{ person?: { updatedAt?: string } }>(detailResp)
  const updatedAt = detail?.person?.updatedAt

  const putResp = await apiRequest(request, 'PUT', '/api/customers/people', {
    token,
    headers: updatedAt ? { 'x-om-expected-version': updatedAt } : undefined,
    data: { id: personId, ...flags },
  })
  expect(putResp.ok(), `PUT /api/customers/people failed (${putResp.status()})`).toBeTruthy()
}

test.describe('TC-CRM-SUPPRESSION-001: GDPR WP8 person suppression flags and sender-side enforcement', () => {
  useRaisedExternalEmailBudget()

  test('enforces do_not_contact and do_not_email across CRM email and messages while preserving permitted, technical, and cross-tenant sends', async ({
    request,
  }) => {
    test.slow()
    const stamp = Date.now()
    const shouldDrainQueues = shouldDrainIntegrationQueues()

    let adminToken: string | null = null
    let superadminToken: string | null = null
    let userAToken: string | null = null
    let userBToken: string | null = null
    let roleAId: string | null = null
    let roleBId: string | null = null
    let userAId: string | null = null
    let userBId: string | null = null
    let channelAId: string | null = null
    let channelBId: string | null = null
    let personAId: string | null = null
    let ccSuppressedPersonId: string | null = null
    let personBId: string | null = null
    let tenantBId: string | null = null
    let orgBId: string | null = null
    const messageIdsToDelete: Array<{ id: string; token: string }> = []

    try {
      adminToken = await getAuthToken(request, 'admin')
      superadminToken = await getAuthToken(request, 'superadmin')
      const scopeA = getTokenScope(adminToken)

      const seedingAvailable = await isChannelSeedingAvailable(request, adminToken)
      test.skip(
        !seedingAvailable,
        'OM_ENABLE_TEST_CHANNEL_SEEDING is not enabled in this environment; cannot capture outbound deliveries.',
      )

      await seedSystemEmailChannel(request, adminToken)
      await clearCapturedSystemEmails(request, adminToken)

      // ── Setup Tenant A user + connected mailbox ─────────────────────────
      const roleAName = `qa_wp8_a_${stamp}`
      roleAId = await createRoleFixture(request, adminToken, {
        name: roleAName,
        tenantId: scopeA.tenantId,
      })
      const aclAResp = await apiRequest(request, 'PUT', '/api/auth/roles/acl', {
        token: adminToken,
        data: {
          roleId: roleAId,
          features: [
            'customers.people.view',
            'customers.people.manage',
            'customers.email.compose',
            'messages.compose',
            'messages.email',
            'messages.view',
            'communication_channels.connect_user_channel',
          ],
        },
      })
      expect(aclAResp.ok(), 'PUT ACL for Tenant A role should succeed').toBeTruthy()

      const userAEmail = `qa-wp8-user-a-${stamp}@acme.test`
      const userAPassword = 'QaValid1!Pass'
      userAId = await createUserFixture(request, adminToken, {
        email: userAEmail,
        password: userAPassword,
        organizationId: scopeA.organizationId,
        roles: [roleAName],
        name: 'QA WP8 User A',
      })
      userAToken = await getAuthToken(request, userAEmail, userAPassword)

      channelAId = await seedConnectedChannel(request, userAToken, {
        displayName: `WP8 Channel A ${stamp}`,
        externalIdentifier: `wp8-channel-a-${stamp}@test-seed.local`,
      })

      const sharedContactEmail = `wp8-shared-contact-${stamp}@example.test`
      const ccSuppressedEmail = `wp8-cc-suppressed-${stamp}@example.test`

      personAId = await createPersonFixture(request, userAToken, {
        firstName: 'Alice',
        lastName: `Suppression${stamp}`,
        displayName: `Alice Suppression ${stamp}`,
        primaryEmail: sharedContactEmail,
      })
      ccSuppressedPersonId = await createPersonFixture(request, userAToken, {
        firstName: 'Bob',
        lastName: `SuppressedCc${stamp}`,
        displayName: `Bob SuppressedCc ${stamp}`,
        primaryEmail: ccSuppressedEmail,
      })

      // (1) Verify defaults (false) on detail + list APIs.
      const detailDefaultResp = await apiRequest(
        request,
        'GET',
        `/api/customers/people/${encodeURIComponent(personAId)}`,
        { token: userAToken },
      )
      expect(detailDefaultResp.ok()).toBeTruthy()
      const detailDefault = await readJsonSafe<{ profile?: { doNotContact?: boolean; doNotEmail?: boolean } }>(
        detailDefaultResp,
      )
      expect(detailDefault?.profile?.doNotContact).toBe(false)
      expect(detailDefault?.profile?.doNotEmail).toBe(false)

      const listDefaultResp = await apiRequest(
        request,
        'GET',
        `/api/customers/people?id=${encodeURIComponent(personAId)}`,
        { token: userAToken },
      )
      expect(listDefaultResp.ok()).toBeTruthy()
      const listDefault = await readJsonSafe<{ items?: Array<{ do_not_contact?: boolean; do_not_email?: boolean }> }>(
        listDefaultResp,
      )
      expect(listDefault?.items?.[0]?.do_not_contact).toBe(false)
      expect(listDefault?.items?.[0]?.do_not_email).toBe(false)

      // (2) Positive control: permitted CRM email delivers through channel adapter.
      const permittedSubject = `WP8 Permitted CRM Email ${stamp}`
      const permittedResp = await apiRequest(
        request,
        'POST',
        `/api/customers/people/${encodeURIComponent(personAId)}/emails`,
        {
          token: userAToken,
          data: {
            userChannelId: channelAId,
            to: [sharedContactEmail],
            subject: permittedSubject,
            body: 'Permitted outreach message',
            bodyFormat: 'text',
            visibility: 'private',
          },
        },
      )
      expect(permittedResp.status(), 'Permitted CRM email should return 200').toBe(200)
      const permittedBody = await readJsonSafe<{ messageId?: string }>(permittedResp)
      if (permittedBody?.messageId) messageIdsToDelete.push({ id: permittedBody.messageId, token: userAToken })

      if (shouldDrainQueues) {
        await drainIntegrationQueue(OUTBOUND_QUEUE, { appRoot: APP_ROOT })
      }
      const capturedPermitted = await waitForCapturedSystemEmail(
        request,
        adminToken,
        (email) => email.metadata?.subject === permittedSubject,
        { description: 'permitted CRM email delivery' },
      )
      expect(capturedPermitted.scope.tenantId).toBe(scopeA.tenantId)

      // (3) Set do_not_email = true on Person A → CRM compose returns 409 SUPPRESSED_CHANNEL.
      await updatePersonSuppression(request, userAToken, personAId, { doNotEmail: true })
      const suppressedEmailSubject = `WP8 Suppressed Email ${stamp}`
      const suppressedEmailResp = await apiRequest(
        request,
        'POST',
        `/api/customers/people/${encodeURIComponent(personAId)}/emails`,
        {
          token: userAToken,
          data: {
            userChannelId: channelAId,
            to: [sharedContactEmail],
            subject: suppressedEmailSubject,
            body: 'Should be blocked by do_not_email',
            bodyFormat: 'text',
            visibility: 'private',
          },
        },
      )
      expect(suppressedEmailResp.status()).toBe(409)
      const suppressedEmailBody = await readJsonSafe<{
        code?: string
        reasonCode?: string
        recipients?: Array<{ role?: string; reasonCode?: string }>
      }>(suppressedEmailResp)
      expect(suppressedEmailBody?.code).toBe('CRM_OUTREACH_DENIED')
      expect(suppressedEmailBody?.reasonCode).toBe('SUPPRESSED_CHANNEL')

      // (4) Generic POST /api/messages external email to suppressed CRM person → 409 SUPPRESSED_CHANNEL.
      const suppressedMsgSubject = `WP8 Suppressed Messages External ${stamp}`
      const suppressedMsgResp = await apiRequest(request, 'POST', '/api/messages', {
        token: userAToken,
        data: {
          visibility: 'public',
          externalEmail: sharedContactEmail,
          recipients: [],
          subject: suppressedMsgSubject,
          body: 'Should be blocked by do_not_email in messages',
          sendViaEmail: true,
        },
      })
      expect(suppressedMsgResp.status()).toBe(409)
      const suppressedMsgBody = await readJsonSafe<{ code?: string; reasonCode?: string }>(suppressedMsgResp)
      expect(suppressedMsgBody?.code).toBe('CRM_OUTREACH_DENIED')
      expect(suppressedMsgBody?.reasonCode).toBe('SUPPRESSED_CHANNEL')

      // (5) Set do_not_contact = true on Person A → CRM compose returns 409 SUPPRESSED_GLOBAL.
      await updatePersonSuppression(request, userAToken, personAId, { doNotContact: true, doNotEmail: false })
      const suppressedGlobalSubject = `WP8 Suppressed Global ${stamp}`
      const suppressedGlobalResp = await apiRequest(
        request,
        'POST',
        `/api/customers/people/${encodeURIComponent(personAId)}/emails`,
        {
          token: userAToken,
          data: {
            userChannelId: channelAId,
            to: [sharedContactEmail],
            subject: suppressedGlobalSubject,
            body: 'Should be blocked by do_not_contact',
            bodyFormat: 'text',
            visibility: 'private',
          },
        },
      )
      expect(suppressedGlobalResp.status()).toBe(409)
      const suppressedGlobalBody = await readJsonSafe<{ code?: string; reasonCode?: string }>(suppressedGlobalResp)
      expect(suppressedGlobalBody?.code).toBe('CRM_OUTREACH_DENIED')
      expect(suppressedGlobalBody?.reasonCode).toBe('SUPPRESSED_GLOBAL')

      // (6) Suppressed CC recipient blocks entire send atomically even when target person is permitted.
      await updatePersonSuppression(request, userAToken, personAId, { doNotContact: false, doNotEmail: false })
      await updatePersonSuppression(request, userAToken, ccSuppressedPersonId, { doNotEmail: true })
      const suppressedCcSubject = `WP8 Suppressed CC ${stamp}`
      const suppressedCcResp = await apiRequest(
        request,
        'POST',
        `/api/customers/people/${encodeURIComponent(personAId)}/emails`,
        {
          token: userAToken,
          data: {
            userChannelId: channelAId,
            to: [sharedContactEmail],
            cc: [ccSuppressedEmail],
            subject: suppressedCcSubject,
            body: 'Should be blocked because CC recipient is suppressed',
            bodyFormat: 'text',
            visibility: 'private',
          },
        },
      )
      expect(suppressedCcResp.status()).toBe(409)
      const suppressedCcBody = await readJsonSafe<{
        code?: string
        reasonCode?: string
        recipients?: Array<{ role?: string; inputIndex?: number; reasonCode?: string }>
      }>(suppressedCcResp)
      expect(suppressedCcBody?.code).toBe('CRM_OUTREACH_DENIED')
      expect(suppressedCcBody?.reasonCode).toBe('SUPPRESSED_CHANNEL')
      expect(suppressedCcBody?.recipients).toEqual(
        expect.arrayContaining([{ role: 'cc', inputIndex: 0, reasonCode: 'SUPPRESSED_CHANNEL' }]),
      )

      // (7) Post-enqueue suppression: enqueue while permitted, flip do_not_contact=true before worker drains.
      const postEnqueueSubject = `WP8 Post-Enqueue Suppressed ${stamp}`
      if (shouldDrainQueues) {
        const queuedResp = await apiRequest(
          request,
          'POST',
          `/api/customers/people/${encodeURIComponent(personAId)}/emails`,
          {
            token: userAToken,
            data: {
              userChannelId: channelAId,
              to: [sharedContactEmail],
              subject: postEnqueueSubject,
              body: 'Queued before suppression toggle',
              bodyFormat: 'text',
              visibility: 'private',
            },
          },
        )
        expect(queuedResp.status()).toBe(200)
        const queuedBody = await readJsonSafe<{ messageId?: string }>(queuedResp)
        if (queuedBody?.messageId) messageIdsToDelete.push({ id: queuedBody.messageId, token: userAToken })

        await updatePersonSuppression(request, userAToken, personAId, { doNotContact: true })
        await drainIntegrationQueue(OUTBOUND_QUEUE, { appRoot: APP_ROOT })
      } else {
        await updatePersonSuppression(request, userAToken, personAId, { doNotContact: true })
      }

      // (8) Technical/internal staff message remains operational (not blocked by CRM suppression).
      const internalSubject = `WP8 Internal Staff Notice ${stamp}`
      const internalMsgResp = await apiRequest(request, 'POST', '/api/messages', {
        token: userAToken,
        data: {
          visibility: 'internal',
          recipients: [{ userId: userAId, type: 'to' }],
          subject: internalSubject,
          body: 'Internal staff message must remain deliverable',
          sendViaEmail: true,
        },
      })
      expect(internalMsgResp.status(), 'Internal staff message must remain allowed').toBe(201)
      const internalMsgBody = await readJsonSafe<{ id?: string }>(internalMsgResp)
      if (internalMsgBody?.id) messageIdsToDelete.push({ id: internalMsgBody.id, token: userAToken })

      // (9) Permitted generic external email via POST /api/messages to non-suppressed address delivers.
      const allowedExternalEmail = `wp8-allowed-external-${stamp}@example.test`
      const allowedMsgSubject = `WP8 Permitted Messages External ${stamp}`
      const allowedMsgResp = await apiRequest(request, 'POST', '/api/messages', {
        token: userAToken,
        data: {
          visibility: 'public',
          externalEmail: allowedExternalEmail,
          recipients: [],
          subject: allowedMsgSubject,
          body: 'Permitted external message',
          sendViaEmail: true,
        },
      })
      expect(allowedMsgResp.status()).toBe(201)
      const allowedMsgBody = await readJsonSafe<{ id?: string }>(allowedMsgResp)
      if (allowedMsgBody?.id) messageIdsToDelete.push({ id: allowedMsgBody.id, token: userAToken })

      if (shouldDrainQueues) {
        await drainIntegrationQueue(EVENTS_QUEUE, { appRoot: APP_ROOT })
        await drainIntegrationQueue(MESSAGES_EMAIL_QUEUE, { appRoot: APP_ROOT })
      }
      await waitForCapturedSystemEmail(
        request,
        adminToken,
        (email) => email.metadata?.to === allowedExternalEmail && email.metadata?.subject === allowedMsgSubject,
        { description: 'permitted external message delivery' },
      )

      // (10) Tenant isolation: Tenant B has its own person with the SAME email (not suppressed).
      //      Tenant A's do_not_contact=true MUST NOT suppress Tenant B's send, and Tenant B cannot
      //      mutate Tenant A's suppression flags.
      const superCtx = getTokenContext(superadminToken)
      const superCookie = scopeCookie(superCtx.tenantId, superCtx.organizationId || null)
      const tenantBResp = await apiRequest(request, 'POST', '/api/directory/tenants', {
        token: superadminToken,
        data: { name: `QA WP8 Tenant B ${stamp}` },
      })
      expect(tenantBResp.status()).toBe(201)
      tenantBId = expectId((await readJsonSafe<{ id?: string }>(tenantBResp))?.id, 'Tenant B id')

      const orgBResp = await apiRequestWithCookie(request, 'POST', '/api/directory/organizations', {
        token: superadminToken,
        cookie: superCookie,
        data: { name: `QA WP8 Org B ${stamp}`, tenantId: tenantBId },
      })
      expect(orgBResp.status()).toBe(201)
      orgBId = expectId((await readJsonSafe<{ id?: string }>(orgBResp))?.id, 'Org B id')

      const tenantBCookie = scopeCookie(tenantBId, orgBId)
      const roleBName = `qa_wp8_b_${stamp}`
      const roleBResp = await apiRequestWithCookie(request, 'POST', '/api/auth/roles', {
        token: superadminToken,
        cookie: tenantBCookie,
        data: { name: roleBName, tenantId: tenantBId },
      })
      expect(roleBResp.status()).toBe(201)
      roleBId = expectId((await readJsonSafe<{ id?: string }>(roleBResp))?.id, 'Tenant B role id')

      const aclBResp = await apiRequestWithCookie(request, 'PUT', '/api/auth/roles/acl', {
        token: superadminToken,
        cookie: tenantBCookie,
        data: {
          roleId: roleBId,
          features: [
            'customers.people.view',
            'customers.people.manage',
            'customers.email.compose',
            'messages.compose',
            'messages.email',
            'messages.view',
            'communication_channels.connect_user_channel',
          ],
        },
      })
      expect(aclBResp.ok(), 'PUT ACL for Tenant B role should succeed').toBeTruthy()

      const userBEmail = `qa-wp8-user-b-${stamp}@beta.test`
      const userBPassword = 'QaValid1!Pass'
      const userBResp = await apiRequestWithCookie(request, 'POST', '/api/auth/users', {
        token: superadminToken,
        cookie: tenantBCookie,
        data: {
          email: userBEmail,
          password: userBPassword,
          organizationId: orgBId,
          roles: [roleBName],
          name: 'QA WP8 User B',
        },
      })
      expect(userBResp.status()).toBe(201)
      userBId = expectId((await readJsonSafe<{ id?: string }>(userBResp))?.id, 'Tenant B user id')
      userBToken = await getAuthToken(request, userBEmail, userBPassword)

      // Cross-tenant flag mutation attempt by User B against Tenant A's person must fail.
      const crossTenantUpdateResp = await apiRequest(request, 'PUT', '/api/customers/people', {
        token: userBToken,
        data: { id: personAId, doNotContact: false, doNotEmail: false },
      })
      expect([403, 404]).toContain(crossTenantUpdateResp.status())

      channelBId = await seedConnectedChannel(request, userBToken, {
        displayName: `WP8 Channel B ${stamp}`,
        externalIdentifier: `wp8-channel-b-${stamp}@test-seed.local`,
      })
      personBId = await createPersonFixture(request, userBToken, {
        firstName: 'Alice',
        lastName: `TenantB${stamp}`,
        displayName: `Alice TenantB ${stamp}`,
        primaryEmail: sharedContactEmail,
      })

      const tenantBSubject = `WP8 Tenant B Permitted ${stamp}`
      const tenantBSendResp = await apiRequest(
        request,
        'POST',
        `/api/customers/people/${encodeURIComponent(personBId)}/emails`,
        {
          token: userBToken,
          data: {
            userChannelId: channelBId,
            to: [sharedContactEmail],
            subject: tenantBSubject,
            body: 'Tenant B person is not suppressed and must deliver',
            bodyFormat: 'text',
            visibility: 'private',
          },
        },
      )
      expect(tenantBSendResp.status(), 'Tenant B send must not be blocked by Tenant A suppression').toBe(200)
      const tenantBSendBody = await readJsonSafe<{ messageId?: string }>(tenantBSendResp)
      if (tenantBSendBody?.messageId) messageIdsToDelete.push({ id: tenantBSendBody.messageId, token: userBToken })

      if (shouldDrainQueues) {
        await drainIntegrationQueue(OUTBOUND_QUEUE, { appRoot: APP_ROOT })
      }
      const capturedTenantB = await waitForCapturedSystemEmail(
        request,
        userBToken,
        (email) => email.metadata?.subject === tenantBSubject,
        { description: 'Tenant B permitted CRM email delivery' },
      )
      expect(capturedTenantB.scope.tenantId).toBe(tenantBId)

      // Final negative assertion: NONE of the suppressed subjects ever reached the test-seed adapter.
      const allCaptured = await listCapturedSystemEmails(request, adminToken)
      const forbiddenSubjects = new Set([
        suppressedEmailSubject,
        suppressedMsgSubject,
        suppressedGlobalSubject,
        suppressedCcSubject,
        ...(shouldDrainQueues ? [postEnqueueSubject] : []),
      ])
      const leaked = allCaptured.filter(
        (email) => typeof email.metadata?.subject === 'string' && forbiddenSubjects.has(email.metadata.subject),
      )
      expect(leaked, `No suppressed outreach may be delivered; found: ${JSON.stringify(leaked)}`).toEqual([])
    } finally {
      for (const entry of messageIdsToDelete) {
        await apiRequest(request, 'DELETE', `/api/messages/${encodeURIComponent(entry.id)}`, {
          token: entry.token,
        }).catch(() => {})
      }
      if (userBToken) {
        await deleteChannelIfExists(request, userBToken, channelBId)
        await deleteEntityIfExists(request, userBToken, '/api/customers/people', personBId)
        await clearCapturedSystemEmails(request, userBToken)
      }
      if (userAToken) {
        await deleteChannelIfExists(request, userAToken, channelAId)
      }
      if (adminToken) {
        await deleteEntityIfExists(request, adminToken, '/api/customers/people', personAId)
        await deleteEntityIfExists(request, adminToken, '/api/customers/people', ccSuppressedPersonId)
        await deleteUserIfExists(request, adminToken, userAId)
        await deleteRoleIfExists(request, adminToken, roleAId)
        await clearCapturedSystemEmails(request, adminToken)
      }
      if (superadminToken) {
        await deleteGeneralEntityIfExists(request, superadminToken, '/api/auth/users', userBId)
        await deleteGeneralEntityIfExists(request, superadminToken, '/api/auth/roles', roleBId)
        await deleteGeneralEntityIfExists(request, superadminToken, '/api/directory/organizations', orgBId)
        await deleteGeneralEntityIfExists(request, superadminToken, '/api/directory/tenants', tenantBId)
      }
    }
  })
})
