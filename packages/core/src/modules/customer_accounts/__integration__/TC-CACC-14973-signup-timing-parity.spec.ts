import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createCustomerUserFixture,
  deleteCustomerUserFixture,
  portalLogin,
  uniqueSuffix,
} from '@open-mercato/core/helpers/integration/customerAccountsFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import { CUSTOMER_SIGNUP_EMAIL_QUEUE } from '../lib/signupEmailQueue'

export const integrationMeta = { dependsOnModules: ['customer_accounts', 'auth'] }

/**
 * TC-CACC-14973: portal self-signup queues outbound emails across known, fresh, and concurrent
 * duplicate requests without breaking email verification or existing-account notices (#14973).
 */

type CapturedEmail = {
  to?: string
  subject?: string
  links?: string[]
}

async function readCapturedEmailsFor(recipient: string): Promise<CapturedEmail[]> {
  const candidates = [
    process.env.OM_TEST_EMAIL_CAPTURE_PATH?.trim(),
    join(process.cwd(), '.ai', 'qa', 'email-capture.jsonl'),
    join(tmpdir(), 'open-mercato-email-capture.jsonl'),
  ].filter((value): value is string => Boolean(value))

  const normalized = recipient.toLowerCase()
  const entries: CapturedEmail[] = []
  for (const capturePath of candidates) {
    try {
      const raw = await readFile(capturePath, 'utf8')
      for (const line of raw.split('\n')) {
        if (!line.trim()) continue
        try {
          const parsed = JSON.parse(line) as CapturedEmail
          if (parsed.to?.toLowerCase() === normalized) entries.push(parsed)
        } catch {
          continue
        }
      }
      if (entries.length > 0) return entries
    } catch {
      continue
    }
  }
  return entries
}

async function waitForCapturedEmails(
  recipient: string,
  predicate: (entries: CapturedEmail[]) => boolean,
  description: string,
): Promise<CapturedEmail[]> {
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    const entries = await readCapturedEmailsFor(recipient)
    if (predicate(entries)) return entries
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  throw new Error(`[internal] timed out waiting for ${description} to ${recipient}`)
}

test.describe('TC-CACC-14973: queued portal signup delivery for known and concurrent fresh requests', () => {
  test('concurrent duplicate signups for known and fresh addresses both accept 202 and deliver queued emails', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId, organizationId } = getTokenContext(adminToken)
    const stamp = uniqueSuffix()
    const knownEmail = `qa-cacc-14973-known-${stamp}@test.local`
    const freshEmail = `qa-cacc-14973-fresh-${stamp}@test.local`
    const chosenPassword = `PortalPass${stamp}!`
    let knownUserId: string | null = null
    let freshUserId: string | null = null

    try {
      const existing = await createCustomerUserFixture(request, adminToken, {
        email: knownEmail,
        displayName: `Known User ${stamp}`,
      })
      knownUserId = existing.id

      const [knownFirst, knownSecond] = await Promise.all([
        request.post('/api/customer_accounts/signup', {
          data: { email: knownEmail, displayName: `Known Probe A ${stamp}`, tenantId, organizationId },
          headers: { 'Content-Type': 'application/json' },
        }),
        request.post('/api/customer_accounts/signup', {
          data: { email: knownEmail, displayName: `Known Probe B ${stamp}`, tenantId, organizationId },
          headers: { 'Content-Type': 'application/json' },
        }),
      ])
      expect(knownFirst.status(), 'first duplicate signup for known email returns 202').toBe(202)
      expect(knownSecond.status(), 'second duplicate signup for known email returns 202').toBe(202)
      expect(await knownFirst.json()).toEqual({ ok: true })
      expect(await knownSecond.json()).toEqual({ ok: true })

      const [freshFirst, freshSecond] = await Promise.all([
        request.post('/api/customer_accounts/signup', {
          data: { email: freshEmail, displayName: `Fresh User A ${stamp}`, tenantId, organizationId },
          headers: { 'Content-Type': 'application/json' },
        }),
        request.post('/api/customer_accounts/signup', {
          data: { email: freshEmail, displayName: `Fresh User B ${stamp}`, tenantId, organizationId },
          headers: { 'Content-Type': 'application/json' },
        }),
      ])
      expect(freshFirst.status(), 'first concurrent signup for fresh email returns 202').toBe(202)
      expect(freshSecond.status(), 'second concurrent signup for fresh email returns 202').toBe(202)
      expect(await freshFirst.json()).toEqual({ ok: true })
      expect(await freshSecond.json()).toEqual({ ok: true })

      await drainIntegrationQueue(CUSTOMER_SIGNUP_EMAIL_QUEUE)
      await drainIntegrationQueue('events')

      const freshList = await apiRequest(
        request,
        'GET',
        `/api/customer_accounts/admin/users?search=${encodeURIComponent(freshEmail)}&pageSize=100`,
        { token: adminToken },
      )
      expect(freshList.status()).toBe(200)
      const freshListBody = await readJsonSafe<{ items?: Array<{ id: string; email: string }> }>(freshList)
      const matchingFresh = freshListBody?.items?.filter((item) => item.email.toLowerCase() === freshEmail.toLowerCase()) ?? []
      expect(matchingFresh, 'concurrent fresh signups must create exactly one pending account').toHaveLength(1)
      freshUserId = expectId(matchingFresh[0]?.id, 'fresh signup should create a customer user')

      const knownEmails = await waitForCapturedEmails(
        knownEmail,
        (entries) => entries.filter((entry) => entry.subject === 'You already have a portal account').length >= 2,
        'two existing-account notice emails for known address',
      )
      expect(knownEmails.filter((entry) => entry.subject === 'You already have a portal account')).toHaveLength(2)

      const freshEmails = await waitForCapturedEmails(
        freshEmail,
        (entries) =>
          entries.some((entry) => entry.subject === 'Verify your portal account')
          && entries.some((entry) => entry.subject === 'You already have a portal account'),
        'verification email plus existing-account notice for concurrent fresh signups',
      )
      const verifyLink = freshEmails
        .flatMap((entry) => entry.links ?? [])
        .find((link) => link.includes('/verify?token='))
      expect(verifyLink, 'fresh signup must deliver a redeemable verification link').toBeTruthy()

      const verificationToken = new URL(verifyLink!).searchParams.get('token')
      expect(verificationToken).toBeTruthy()

      const verifyRes = await request.post('/api/customer_accounts/email/verify', {
        data: { token: verificationToken, password: chosenPassword },
        headers: { 'Content-Type': 'application/json' },
      })
      expect(verifyRes.status(), 'queued verification token must redeem cleanly').toBe(200)

      const session = await portalLogin(request, { email: freshEmail, password: chosenPassword, tenantId })
      expect(session.authToken, 'verified account must log in cleanly').toBeTruthy()
    } finally {
      await deleteCustomerUserFixture(request, adminToken, freshUserId)
      await deleteCustomerUserFixture(request, adminToken, knownUserId)
    }
  })
})
