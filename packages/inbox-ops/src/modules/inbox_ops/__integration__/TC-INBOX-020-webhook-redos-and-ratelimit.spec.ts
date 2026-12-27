import { createHmac, randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  isolatedAppInstanceUnavailableReason,
  startIsolatedAppInstance,
  type IsolatedAppInstance,
} from '@open-mercato/core/helpers/integration/appInstance'
import {
  createOrganizationFixture,
  deleteOrganizationIfExists,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  description: 'Inbox inbound webhook ReDoS and pre-parse admission rate-limit protection (issue #13926)',
  dependsOnModules: ['auth', 'directory', 'inbox_ops'],
}

const unavailable = isolatedAppInstanceUnavailableReason()
const WEBHOOK_PATH = '/api/inbox_ops/webhook/inbound'
const WEBHOOK_SECRET = `tc-inbox-020-secret-${randomUUID()}`

function signWebhook(body: string, timestamp: string, secret: string): string {
  const digest = createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')
  return `sha256=${digest}`
}

test.describe('TC-INBOX-020: inbound webhook ReDoS and pre-parse admission rate-limit protection', () => {
  test.skip(unavailable !== null, unavailable ?? '')

  let app: IsolatedAppInstance | null = null

  test.beforeAll(async () => {
    test.setTimeout(240_000)
    app = await startIsolatedAppInstance({
      env: {
        INBOX_OPS_WEBHOOK_SECRET: WEBHOOK_SECRET,
        CACHE_STRATEGY: 'memory',
        CACHE_PROVIDER: '',
      },
    })
  })

  test.afterAll(async () => {
    await app?.stop()
    app = null
  })

  test('rejects 32,000-space and `<` payloads quickly, rate-limits before JSON/recipient parsing, and preserves display-name delivery', async ({
    request,
  }) => {
    test.slow()
    if (!app) throw new Error('[internal] isolated app instance did not start')

    const superadminToken = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenContext(superadminToken)
    const stamp = randomUUID().replaceAll('-', '').slice(0, 12)
    let orgId: string | null = null
    let settingsId: string | null = null

    try {
      orgId = await createOrganizationFixture(request, superadminToken, {
        name: `QA Inbox Webhook 13926 ${stamp}`,
        tenantId,
      })

      const settingsResponse = await request.get(`${app.baseUrl}/api/inbox_ops/settings`, {
        headers: {
          Authorization: `Bearer ${superadminToken}`,
          'Content-Type': 'application/json',
          Cookie: `om_selected_org=${orgId}`,
        },
      })
      expect(settingsResponse.status(), await settingsResponse.text()).toBe(200)
      const settingsPayload = await readJsonSafe<{ settings?: { id?: string; inboxAddress?: string } }>(settingsResponse)
      settingsId = expectId(settingsPayload?.settings?.id, 'disposable inbox settings id')
      const inboxAddress = settingsPayload?.settings?.inboxAddress
      expect(inboxAddress).toBeTruthy()

      const targetUrl = `${app.baseUrl}${WEBHOOK_PATH}`
      const timestamp = String(Math.floor(Date.now() / 1000))

      // 1. Control: normal address with quoted display name is still accepted and parsed accurately.
      const messageId = `<tc-inbox-020-${stamp}@example.test>`
      const normalBody = JSON.stringify({
        from: '"Doe, Jane" <jane@example.test>',
        to: `"Order, Ops" <${inboxAddress!.toUpperCase()}>`,
        subject: `TC-INBOX-020 control ${stamp}`,
        text: 'Please process 2 units of Widget.',
        messageId,
      })
      const normalRes = await request.post(targetUrl, {
        headers: {
          'content-type': 'application/json',
          'x-webhook-timestamp': timestamp,
          'x-webhook-signature': signWebhook(normalBody, timestamp, WEBHOOK_SECRET),
        },
        data: normalBody,
      })
      expect(normalRes.status(), await normalRes.text()).toBe(200)
      expect(await readJsonSafe(normalRes)).toEqual({ ok: true })

      const emailsResponse = await request.get(`${app.baseUrl}/api/inbox_ops/emails?page=1&pageSize=10`, {
        headers: {
          Authorization: `Bearer ${superadminToken}`,
          'Content-Type': 'application/json',
          Cookie: `om_selected_org=${orgId}`,
        },
      })
      expect(emailsResponse.status(), await emailsResponse.text()).toBe(200)
      const emailsPayload = await readJsonSafe<{
        items?: Array<{
          messageId?: string | null
          forwardedByName?: string | null
          forwardedByAddress?: string
          toAddress?: string
        }>
      }>(emailsResponse)
      const storedEmail = emailsPayload?.items?.find((item) => item.messageId === messageId)
      expect(storedEmail).toMatchObject({
        messageId,
        forwardedByName: 'Doe, Jane',
        forwardedByAddress: 'jane@example.test',
        toAddress: inboxAddress,
      })

      // 2. Anonymous 32,000-space and 32,000-'<' payloads are refused immediately without blocking.
      const dosSpacesBody = JSON.stringify({ to: `a${' '.repeat(32_000)}b` })
      const dosAnglesBody = JSON.stringify({ to: '<'.repeat(32_000) })

      const shortSigStart = performance.now()
      const shortSigRes = await request.post(targetUrl, {
        headers: {
          'content-type': 'application/json',
          'x-webhook-timestamp': timestamp,
          'x-webhook-signature': '00',
        },
        data: dosSpacesBody,
      })
      const shortSigElapsedMs = performance.now() - shortSigStart
      expect(shortSigRes.status()).toBe(400)
      expect(await readJsonSafe(shortSigRes)).toEqual({ error: 'Invalid signature' })
      expect(shortSigElapsedMs).toBeLessThan(2000)

      const hexSig = `sha256=${'0'.repeat(64)}`
      for (const body of [dosSpacesBody, dosAnglesBody]) {
        const startedAt = performance.now()
        const response = await request.post(targetUrl, {
          headers: {
            'content-type': 'application/json',
            'x-webhook-timestamp': timestamp,
            'x-webhook-signature': hexSig,
          },
          data: body,
        })
        const elapsedMs = performance.now() - startedAt
        expect(response.status()).toBe(400)
        expect(await readJsonSafe(response)).toEqual({ error: 'Missing recipient address' })
        expect(elapsedMs).toBeLessThan(2000)
      }

      // 3. Exhaust the unverified admission quota (default 10/min) and verify
      // subsequent requests return 429 BEFORE JSON or recipient parsing.
      let hitRateLimit = false
      for (let attempt = 0; attempt < 15; attempt++) {
        const res = await request.post(targetUrl, {
          headers: {
            'content-type': 'application/json',
            'x-webhook-timestamp': timestamp,
            'x-webhook-signature': '00',
          },
          data: JSON.stringify({ to: `probe-${attempt}@example.test` }),
        })
        if (res.status() === 429) {
          hitRateLimit = true
          break
        }
        expect(res.status()).toBe(400)
      }
      expect(hitRateLimit, 'unverified admission rate limit should engage within 15 attempts').toBe(true)

      // Malformed JSON must return 429 (rate limit checked before JSON.parse), never 400 Invalid JSON.
      const rateLimitedMalformed = await request.post(targetUrl, {
        headers: {
          'content-type': 'application/json',
          'x-webhook-timestamp': timestamp,
          'x-webhook-signature': hexSig,
        },
        data: '{not-valid-json',
      })
      expect(rateLimitedMalformed.status()).toBe(429)
      expect(rateLimitedMalformed.headers()['retry-after']).toBeTruthy()

      // 32,000-space payload while rate-limited also returns 429 immediately.
      const rateLimitedStart = performance.now()
      const rateLimitedSpaces = await request.post(targetUrl, {
        headers: {
          'content-type': 'application/json',
          'x-webhook-timestamp': timestamp,
          'x-webhook-signature': '00',
        },
        data: dosSpacesBody,
      })
      const rateLimitedElapsedMs = performance.now() - rateLimitedStart
      expect(rateLimitedSpaces.status()).toBe(429)
      expect(rateLimitedSpaces.headers()['retry-after']).toBeTruthy()
      expect(rateLimitedElapsedMs).toBeLessThan(2000)
    } finally {
      if (orgId) {
        await withClient(async (client) => {
          await client.query('delete from inbox_discrepancies where tenant_id = $1 and organization_id = $2', [tenantId, orgId])
          await client.query('delete from inbox_proposal_actions where tenant_id = $1 and organization_id = $2', [tenantId, orgId])
          await client.query('delete from inbox_proposals where tenant_id = $1 and organization_id = $2', [tenantId, orgId])
          await client.query('delete from inbox_emails where tenant_id = $1 and organization_id = $2', [tenantId, orgId])
          if (settingsId) {
            await client.query('delete from inbox_settings where id = $1 and tenant_id = $2', [settingsId, tenantId])
          } else {
            await client.query('delete from inbox_settings where tenant_id = $1 and organization_id = $2', [tenantId, orgId])
          }
        })
        await deleteOrganizationIfExists(request, superadminToken, orgId)
      }
    }
  })
})
