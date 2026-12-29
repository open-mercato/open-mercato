import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
} from '@open-mercato/core/helpers/integration/authFixtures'
import {
  deleteChannelIfExists,
  isChannelSeedingAvailable,
  seedConnectedChannel,
} from '@open-mercato/core/helpers/integration/communicationChannelsFixtures'
import {
  createPersonFixture,
  deleteEntityIfExists,
} from '@open-mercato/core/helpers/integration/crmFixtures'
import { getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { useRaisedExternalEmailBudget } from '@open-mercato/core/modules/messages/__integration__/scheduledSendFixtures'

export const integrationMeta = {
  description: 'Regression coverage for #13931 (linear-time HTML-to-text conversion and outbound HTML body caps)',
  dependsOnModules: ['communication_channels', 'customers', 'messages'],
}

const DUMMY_CHANNEL_ID = '00000000-0000-4000-8000-000000000000'
const MAX_HTML_BODY_CHARS = 100_000
const MAX_PLAIN_BODY_CHARS = 50_000

async function readMessageBody(
  request: Parameters<typeof apiRequest>[0],
  token: string,
  messageId: string,
): Promise<string> {
  const resp = await apiRequest(request, 'GET', `/api/messages/${messageId}?skipMarkRead=1`, { token })
  expect(resp.ok(), `GET /api/messages/${messageId} should return 200`).toBeTruthy()
  const detail = await readJsonSafe<{ body?: unknown }>(resp)
  expect(typeof detail?.body).toBe('string')
  return detail!.body as string
}

test.describe('TC-CHANNEL-EMAIL-13931: HTML-to-text linear conversion and outbound size caps', () => {
  useRaisedExternalEmailBudget()

  test('rejects oversized HTML and plain-text bodies with 422 on both outbound compose routes', async ({ request }) => {
    const stamp = Date.now()
    let adminToken: string | null = null
    let personId: string | null = null

    try {
      adminToken = await getAuthToken(request, 'admin')
      personId = await createPersonFixture(request, adminToken, {
        firstName: 'EmailCap13931',
        lastName: `Person${stamp}`,
        displayName: `EmailCap13931 Person ${stamp}`,
      })

      const sendAsUserHtmlTooLong = await apiRequest(
        request,
        'POST',
        '/api/communication_channels/send-as-user',
        {
          token: adminToken,
          data: {
            userChannelId: DUMMY_CHANNEL_ID,
            to: ['recipient@example.com'],
            subject: 'Oversized HTML test',
            body: { html: '<'.repeat(MAX_HTML_BODY_CHARS + 1) },
          },
        },
      )
      expect(sendAsUserHtmlTooLong.status()).toBe(422)

      const sendAsUserPlainTooLong = await apiRequest(
        request,
        'POST',
        '/api/communication_channels/send-as-user',
        {
          token: adminToken,
          data: {
            userChannelId: DUMMY_CHANNEL_ID,
            to: ['recipient@example.com'],
            subject: 'Oversized plain test',
            body: { plain: 'a'.repeat(MAX_PLAIN_BODY_CHARS + 1) },
          },
        },
      )
      expect(sendAsUserPlainTooLong.status()).toBe(422)

      const crmHtmlTooLong = await apiRequest(
        request,
        'POST',
        `/api/customers/people/${personId}/emails`,
        {
          token: adminToken,
          data: {
            userChannelId: DUMMY_CHANNEL_ID,
            to: ['recipient@example.com'],
            subject: 'Oversized CRM HTML test',
            body: '<'.repeat(MAX_HTML_BODY_CHARS + 1),
            bodyFormat: 'html',
          },
        },
      )
      expect(crmHtmlTooLong.status()).toBe(422)

      const crmTextTooLong = await apiRequest(
        request,
        'POST',
        `/api/customers/people/${personId}/emails`,
        {
          token: adminToken,
          data: {
            userChannelId: DUMMY_CHANNEL_ID,
            to: ['recipient@example.com'],
            subject: 'Oversized CRM text test',
            body: 'a'.repeat(MAX_PLAIN_BODY_CHARS + 1),
            bodyFormat: 'text',
          },
        },
      )
      expect(crmTextTooLong.status()).toBe(422)
    } finally {
      if (adminToken) {
        await deleteEntityIfExists(request, adminToken, '/api/customers/people', personId)
      }
    }
  })

  test('processes adversarial HTML payloads quickly and preserves normal HTML-to-text conversion', async ({ request }) => {
    const stamp = Date.now()
    let adminToken: string | null = null
    let userToken: string | null = null
    let userId: string | null = null
    let roleId: string | null = null
    let personId: string | null = null
    let channelId: string | null = null
    const createdMessageIds: string[] = []

    try {
      adminToken = await getAuthToken(request, 'admin')
      const scope = getTokenScope(adminToken)

      const seedingAvailable = await isChannelSeedingAvailable(request, adminToken)
      test.skip(
        !seedingAvailable,
        'OM_ENABLE_TEST_CHANNEL_SEEDING is not enabled in this environment; cannot provision a connected channel.',
      )

      const roleName = `qa_channel_email_13931_${stamp}`
      roleId = await createRoleFixture(request, adminToken, {
        name: roleName,
        tenantId: scope.tenantId,
      })

      const aclResp = await apiRequest(request, 'PUT', '/api/auth/roles/acl', {
        token: adminToken,
        data: {
          roleId,
          features: [
            'customers.interactions.view',
            'customers.email.compose',
            'customers.people.view',
            'communication_channels.connect_user_channel',
            'communication_channels.manage',
            'messages.view',
          ],
        },
      })
      expect(aclResp.ok(), 'PUT /api/auth/roles/acl should succeed').toBeTruthy()

      const userEmail = `qa-email-13931-${stamp}@acme.com`
      const userPassword = 'QaValid1!Pass'
      userId = await createUserFixture(request, adminToken, {
        email: userEmail,
        password: userPassword,
        organizationId: scope.organizationId,
        roles: [roleName],
        name: 'QA Email 13931 User',
      })
      userToken = await getAuthToken(request, userEmail, userPassword)

      personId = await createPersonFixture(request, adminToken, {
        firstName: 'EmailDos13931',
        lastName: `Person${stamp}`,
        displayName: `EmailDos13931 Person ${stamp}`,
      })

      channelId = await seedConnectedChannel(request, userToken, {
        displayName: `TC-CHANNEL-EMAIL-13931 ${stamp}`,
        externalIdentifier: `tc-channel-email-13931-${stamp}@test-seed.local`,
      })

      const emailPath = `/api/customers/people/${personId}/emails`

      // 1. Exact repro vector from #13931: 32 KB of unmatched '<' characters
      const ltStart = Date.now()
      const ltResp = await apiRequest(request, 'POST', emailPath, {
        token: userToken,
        data: {
          userChannelId: channelId,
          to: ['target@example.com'],
          subject: `TC-13931 unmatched lt ${stamp}`,
          body: '<'.repeat(32_000),
          bodyFormat: 'html',
          visibility: 'private',
        },
      })
      const ltElapsedMs = Date.now() - ltStart
      expect(ltResp.status(), '32 KB unmatched < payload should succeed without stalling').toBe(200)
      expect(ltElapsedMs, '32 KB unmatched < request should complete in linear time').toBeLessThan(5_000)
      const ltJson = await readJsonSafe<{ messageId?: string }>(ltResp)
      expect(ltJson?.messageId).toBeTruthy()
      if (ltJson?.messageId) createdMessageIds.push(ltJson.messageId)

      // 1b. HTML <= 100 KB whose converted plaintext exceeds 50 KB returns clean 422 (not 500)
      const overPlainStart = Date.now()
      const overPlainResp = await apiRequest(request, 'POST', emailPath, {
        token: userToken,
        data: {
          userChannelId: channelId,
          to: ['target@example.com'],
          subject: `TC-13931 over plain cap ${stamp}`,
          body: '<'.repeat(60_000),
          bodyFormat: 'html',
          visibility: 'private',
        },
      })
      expect(overPlainResp.status()).toBe(422)
      expect(Date.now() - overPlainStart).toBeLessThan(5_000)

      // 2. Nested '<<<...>>>' payload
      const nestedStart = Date.now()
      const nestedResp = await apiRequest(request, 'POST', emailPath, {
        token: userToken,
        data: {
          userChannelId: channelId,
          to: ['target@example.com'],
          subject: `TC-13931 nested brackets ${stamp}`,
          body: '<'.repeat(16_000) + '>'.repeat(16_000),
          bodyFormat: 'html',
          visibility: 'private',
        },
      })
      const nestedElapsedMs = Date.now() - nestedStart
      expect(nestedResp.status()).toBe(200)
      expect(nestedElapsedMs).toBeLessThan(5_000)
      const nestedJson = await readJsonSafe<{ messageId?: string }>(nestedResp)
      expect(nestedJson?.messageId).toBeTruthy()
      if (nestedJson?.messageId) createdMessageIds.push(nestedJson.messageId)

      // 3. Adversarial stripTagBlocks payload (many unterminated </script tails)
      const scriptStart = Date.now()
      const scriptResp = await apiRequest(request, 'POST', emailPath, {
        token: userToken,
        data: {
          userChannelId: channelId,
          to: ['target@example.com'],
          subject: `TC-13931 script tail ${stamp}`,
          body: `prefix<script>${'</script '.repeat(4_000)}`,
          bodyFormat: 'html',
          visibility: 'private',
        },
      })
      const scriptElapsedMs = Date.now() - scriptStart
      expect(scriptResp.status()).toBe(200)
      expect(scriptElapsedMs).toBeLessThan(5_000)
      const scriptJson = await readJsonSafe<{ messageId?: string }>(scriptResp)
      expect(scriptJson?.messageId).toBeTruthy()
      if (scriptJson?.messageId) createdMessageIds.push(scriptJson.messageId)

      // 4. Normal HTML email control on CRM compose route
      const normalResp = await apiRequest(request, 'POST', emailPath, {
        token: userToken,
        data: {
          userChannelId: channelId,
          to: ['target@example.com'],
          subject: `TC-13931 normal html ${stamp}`,
          body: '<p>Hello <b>world</b><br />Line 2</p>&amp;team',
          bodyFormat: 'html',
          visibility: 'private',
        },
      })
      expect(normalResp.status()).toBe(200)
      const normalJson = await readJsonSafe<{ messageId?: string }>(normalResp)
      expect(normalJson?.messageId).toBeTruthy()
      if (normalJson?.messageId) createdMessageIds.push(normalJson.messageId)

      // 5. Direct send-as-user HTML control
      const directResp = await apiRequest(request, 'POST', '/api/communication_channels/send-as-user', {
        token: userToken,
        data: {
          userChannelId: channelId,
          to: ['target@example.com'],
          subject: `TC-13931 direct html ${stamp}`,
          body: { html: '<p>Direct <i>HTML</i></p>' },
        },
      })
      expect(directResp.status()).toBe(202)
      const directJson = await readJsonSafe<{ messageId?: string }>(directResp)
      expect(directJson?.messageId).toBeTruthy()
      if (directJson?.messageId) createdMessageIds.push(directJson.messageId)

      // Verify decrypted plaintext bodies via the messages API
      expect(await readMessageBody(request, userToken, ltJson!.messageId!)).toBe('<'.repeat(32_000))
      expect(await readMessageBody(request, userToken, nestedJson!.messageId!)).toBe('>'.repeat(15_999))
      expect(await readMessageBody(request, userToken, scriptJson!.messageId!)).toBe('prefix')
      expect(await readMessageBody(request, userToken, normalJson!.messageId!)).toBe('Hello world\nLine 2\n\n&team')
      expect(await readMessageBody(request, userToken, directJson!.messageId!)).toBe('Direct HTML')
    } finally {
      if (userToken) {
        for (const messageId of createdMessageIds) {
          try {
            await apiRequest(request, 'DELETE', `/api/messages/${messageId}`, { token: userToken })
          } catch {
            // Best-effort cleanup
          }
        }
      }
      await deleteChannelIfExists(request, userToken, channelId)
      if (adminToken) {
        await deleteEntityIfExists(request, adminToken, '/api/customers/people', personId)
      }
      await deleteUserIfExists(request, adminToken, userId)
      await deleteRoleIfExists(request, adminToken, roleId)
    }
  })
})
