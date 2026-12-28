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
  description: 'Inbox inbound webhook protection against deeply nested HTML and nested blockquote DoS (issue #14651)',
  dependsOnModules: ['auth', 'directory', 'inbox_ops'],
}

const unavailable = isolatedAppInstanceUnavailableReason()
const WEBHOOK_PATH = '/api/inbox_ops/webhook/inbound'
const WEBHOOK_SECRET = `tc-inbox-022-secret-${randomUUID()}`

function signWebhook(body: string, timestamp: string, secret: string): string {
  const digest = createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')
  return `sha256=${digest}`
}

test.describe('TC-INBOX-022: inbound webhook deeply nested HTML and blockquote DoS protection', () => {
  test.skip(unavailable !== null, unavailable ?? '')

  let app: IsolatedAppInstance | null = null

  test.beforeAll(async () => {
    test.setTimeout(240_000)
    app = await startIsolatedAppInstance({
      env: {
        INBOX_OPS_WEBHOOK_SECRET: WEBHOOK_SECRET,
        INBOX_OPS_WEBHOOK_MAX_BODY_BYTES: String(2 * 1024 * 1024),
        CACHE_STRATEGY: 'memory',
        CACHE_PROVIDER: '',
        RATE_LIMIT_ENABLED: 'true',
        RATE_LIMIT_STRATEGY: 'memory',
        OM_RATE_LIMIT_PROVIDER: '',
      },
    })
  })

  test.afterAll(async () => {
    await app?.stop()
    app = null
  })

  test('processes 10,000 nested <div> and ~1 MB 400-nested <blockquote> HTML emails rapidly without stalling the web process', async ({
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
        name: `QA Inbox Nested HTML 14651 ${stamp}`,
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

      // 1. 10,000 nested <div> email should succeed quickly without stack overflow.
      const deepDivMsgId = `<tc-inbox-022-divs-${stamp}@example.test>`
      const deepDivBody = JSON.stringify({
        from: 'attacker@example.test',
        to: inboxAddress,
        subject: `TC-INBOX-022 deep divs ${stamp}`,
        html: `${'<div>'.repeat(10_000)}Order 3 widgets${'</div>'.repeat(10_000)}`,
        messageId: deepDivMsgId,
      })
      const divStart = performance.now()
      const divRes = await request.post(targetUrl, {
        headers: {
          'content-type': 'application/json',
          'x-webhook-timestamp': timestamp,
          'x-webhook-signature': signWebhook(deepDivBody, timestamp, WEBHOOK_SECRET),
        },
        data: deepDivBody,
      })
      const divElapsedMs = performance.now() - divStart
      expect(divRes.status(), await divRes.text()).toBe(200)
      expect(await readJsonSafe(divRes)).toEqual({ ok: true })
      expect(divElapsedMs).toBeLessThan(3000)

      // 2. ~1 MB of lines wrapped in 400 nested <blockquote> should succeed quickly without blocking.
      const nestedQuotesMsgId = `<tc-inbox-022-quotes-${stamp}@example.test>`
      const nestedQuotesBody = JSON.stringify({
        from: 'attacker@example.test',
        to: inboxAddress,
        subject: `TC-INBOX-022 nested quotes ${stamp}`,
        html: `${'<blockquote>'.repeat(400)}${'item line\n'.repeat(100_000)}${'</blockquote>'.repeat(400)}`,
        messageId: nestedQuotesMsgId,
      })
      const quoteStart = performance.now()
      const quoteRes = await request.post(targetUrl, {
        headers: {
          'content-type': 'application/json',
          'x-webhook-timestamp': timestamp,
          'x-webhook-signature': signWebhook(nestedQuotesBody, timestamp, WEBHOOK_SECRET),
        },
        data: nestedQuotesBody,
      })
      const quoteElapsedMs = performance.now() - quoteStart
      expect(quoteRes.status(), await quoteRes.text()).toBe(200)
      expect(await readJsonSafe(quoteRes)).toEqual({ ok: true })
      expect(quoteElapsedMs).toBeLessThan(3000)

      // 3. Verify both emails were stored cleanly with extracted text.
      const emailsResponse = await request.get(`${app.baseUrl}/api/inbox_ops/emails?page=1&pageSize=10`, {
        headers: {
          Authorization: `Bearer ${superadminToken}`,
          'Content-Type': 'application/json',
          Cookie: `om_selected_org=${orgId}`,
        },
      })
      expect(emailsResponse.status(), await emailsResponse.text()).toBe(200)
      const emailsPayload = await readJsonSafe<{
        items?: Array<{ messageId?: string | null; cleanedText?: string | null }>
      }>(emailsResponse)
      const storedDiv = emailsPayload?.items?.find((item) => item.messageId === deepDivMsgId)
      const storedQuotes = emailsPayload?.items?.find((item) => item.messageId === nestedQuotesMsgId)
      expect(storedDiv?.cleanedText).toContain('Order 3 widgets')
      expect(storedQuotes?.cleanedText).toContain('item line')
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
