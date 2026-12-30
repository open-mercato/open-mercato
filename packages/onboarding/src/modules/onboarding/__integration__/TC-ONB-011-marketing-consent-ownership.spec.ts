import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { lookupHashCandidates } from '@open-mercato/shared/lib/encryption/aes'
import { purgeOnboardingFixture } from './helpers/workspaceFixture'

export const integrationMeta = {
  description: 'A stranger who pre-submits marketing consent cannot cause marketing_email consent to be recorded when the address owner signs up without consent (#14966)',
  dependsOnModules: ['onboarding', 'auth'],
  requiredEnvVars: ['SELF_SERVICE_ONBOARDING_ENABLED'],
  requiredAnyEnvVars: ['CONSENT_INTEGRITY_SECRET', 'AUTH_SECRET', 'NEXTAUTH_SECRET', 'JWT_SECRET'],
}

const BASE_URL = process.env.BASE_URL?.trim() || 'http://localhost:3000'
const EMAIL_CAPTURE_PATH = process.env.OM_TEST_EMAIL_CAPTURE_PATH?.trim() || path.join(process.cwd(), '.ai', 'qa', 'email-capture.jsonl')
const OWNER_PASSWORD = 'OwnerConsentPass123!'

type OnboardingConsentRow = {
  id: string
  status: string
  tenant_id: string | null
  user_id: string | null
  marketing_consent: boolean | null
  marketing_label_hash: string | null
}

type UserConsentRow = {
  consent_type: string
  is_granted: boolean
}

type ConsentEventRow = {
  consent_type: string
  action: string
  label_key: string | null
  label_hash: string | null
  idempotency_key: string | null
}

async function listVerificationLinks(recipient: string): Promise<URL[]> {
  let raw: string
  try {
    raw = await readFile(EMAIL_CAPTURE_PATH, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  const found: URL[] = []
  for (const line of raw.trim().split('\n')) {
    if (!line) continue
    let message: { to?: string; links?: unknown }
    try {
      message = JSON.parse(line) as { to?: string; links?: unknown }
    } catch {
      continue
    }
    if (message.to?.toLowerCase() !== recipient.toLowerCase() || !Array.isArray(message.links)) continue
    for (const link of message.links) {
      if (typeof link !== 'string') continue
      let url: URL
      try {
        url = new URL(link)
      } catch {
        continue
      }
      if (url.pathname.endsWith('/api/onboarding/onboarding/verify') && url.searchParams.has('token')) {
        found.push(url)
      }
    }
  }
  return found
}

async function waitForNthVerificationLink(recipient: string, count: number): Promise<URL> {
  let matchedLinks: URL[] = []
  await expect.poll(async () => {
    matchedLinks = await listVerificationLinks(recipient)
    return matchedLinks.length
  }, { timeout: 30_000, message: `Expected at least ${count} onboarding verification emails for ${recipient}` }).toBeGreaterThanOrEqual(count)
  return matchedLinks[matchedLinks.length - 1]
}

async function readOnboardingRow(email: string): Promise<OnboardingConsentRow> {
  return withClient(async (client) => {
    const result = await client.query<OnboardingConsentRow>(
      `select id, status, tenant_id, user_id, marketing_consent, marketing_label_hash
         from onboarding_requests
        where email_hash = any($1::text[])`,
      [lookupHashCandidates(email)],
    )
    expect(result.rowCount, 'onboarding request should exist').toBe(1)
    return result.rows[0]
  })
}

async function readUserConsents(userId: string): Promise<UserConsentRow[]> {
  return withClient(async (client) => {
    const result = await client.query<UserConsentRow>(
      `select consent_type, is_granted
         from user_consents
        where user_id = $1
        order by consent_type asc`,
      [userId],
    )
    return result.rows
  })
}

async function readConsentEvents(tenantId: string, requestId: string): Promise<ConsentEventRow[]> {
  return withClient(async (client) => {
    const result = await client.query<ConsentEventRow>(
      `select consent_type, action, label_key, label_hash, idempotency_key
         from consent_events
        where tenant_id = $1
          and idempotency_key like $2
        order by consent_type asc`,
      [tenantId, `onboarding:${requestId}:%`],
    )
    return result.rows
  })
}

async function confirmVerification(
  request: APIRequestContext,
  verificationLink: URL,
  organizationName: string,
): Promise<string> {
  const token = verificationLink.searchParams.get('token')
  expect(token, 'verification link must include token').toBeTruthy()
  const response = await request.post(`${BASE_URL}/api/onboarding/verify`, {
    data: {
      token,
      firstName: 'Owner',
      lastName: 'Verified',
      organizationName,
      password: OWNER_PASSWORD,
      confirmPassword: OWNER_PASSWORD,
      locale: 'en',
    },
  })
  expect(response.status()).toBe(200)
  const body = await response.json() as { ok?: boolean; tenantId?: string | null }
  expect(body.ok).toBe(true)
  expect(body.tenantId).toBeTruthy()
  return body.tenantId!
}

test.describe('TC-ONB-011: stranger pre-seeded marketing consent cannot survive owner signup without consent (#14966)', () => {
  test('clears stranger marketing consent when owner signs up without consent within the resend cooldown', async ({ request }) => {
    const unique = randomUUID().slice(0, 8)
    const email = `qa-onb-011-cooldown-${unique}@example.test`
    const orgName = `Owner Cooldown ${unique}`
    let provisionedTenantId: string | null = null

    try {
      const strangerRes = await request.post(`${BASE_URL}/api/onboarding/onboarding`, {
        data: {
          email,
          firstName: 'Stranger',
          lastName: 'Preempt',
          organizationName: `Stranger Org ${unique}`,
          termsAccepted: true,
          marketingConsent: true,
          locale: 'en',
        },
      })
      expect(strangerRes.status()).toBe(200)

      const firstLink = await waitForNthVerificationLink(email, 1)
      const afterStranger = await readOnboardingRow(email)
      expect(afterStranger.marketing_consent).toBe(true)
      expect(afterStranger.marketing_label_hash).toBeTruthy()

      // Owner submits within the 10-minute resend window without checking marketing consent.
      const ownerRes = await request.post(`${BASE_URL}/api/onboarding/onboarding`, {
        data: {
          email,
          firstName: 'Owner',
          lastName: 'Verified',
          organizationName: orgName,
          termsAccepted: true,
          marketingConsent: false,
          locale: 'en',
        },
      })
      expect(ownerRes.status()).toBe(200)

      const afterOwner = await readOnboardingRow(email)
      expect(afterOwner.marketing_consent).toBe(false)
      expect(afterOwner.marketing_label_hash).toBeNull()
      // Resend throttle stays intact: no second email should have been sent within cooldown.
      expect((await listVerificationLinks(email)).length).toBe(1)

      provisionedTenantId = await confirmVerification(request, firstLink, orgName)
      expect((await listVerificationLinks(email)).length).toBe(1)

      const completed = await readOnboardingRow(email)
      expect(completed.status).toBe('completed')
      expect(completed.marketing_consent).toBe(false)
      expect(completed.user_id).toBeTruthy()

      const consents = await readUserConsents(completed.user_id!)
      expect(consents.find((row) => row.consent_type === 'terms')?.is_granted).toBe(true)
      expect(consents.find((row) => row.consent_type === 'marketing_email')).toBeUndefined()

      const events = await readConsentEvents(provisionedTenantId, completed.id)
      expect(events.find((row) => row.consent_type === 'terms')?.action).toBe('granted')
      expect(events.find((row) => row.consent_type === 'marketing_email')).toBeUndefined()
    } finally {
      await purgeOnboardingFixture(email, provisionedTenantId)
    }
  })

  test('clears stranger marketing consent when owner signs up without consent after the resend cooldown', async ({ request }) => {
    const unique = randomUUID().slice(0, 8)
    const email = `qa-onb-011-resend-${unique}@example.test`
    const orgName = `Owner Resend ${unique}`
    let provisionedTenantId: string | null = null

    try {
      const strangerRes = await request.post(`${BASE_URL}/api/onboarding/onboarding`, {
        data: {
          email,
          firstName: 'Stranger',
          lastName: 'Preempt',
          organizationName: `Stranger Org ${unique}`,
          termsAccepted: true,
          marketingConsent: true,
          locale: 'en',
        },
      })
      expect(strangerRes.status()).toBe(200)
      await waitForNthVerificationLink(email, 1)

      await withClient(async (client) => {
        await client.query(
          "update onboarding_requests set last_email_sent_at = now() - interval '30 minutes' where email_hash = any($1::text[])",
          [lookupHashCandidates(email)],
        )
      })

      const ownerRes = await request.post(`${BASE_URL}/api/onboarding/onboarding`, {
        data: {
          email,
          firstName: 'Owner',
          lastName: 'Verified',
          organizationName: orgName,
          termsAccepted: true,
          marketingConsent: false,
          locale: 'en',
        },
      })
      expect(ownerRes.status()).toBe(200)

      const secondLink = await waitForNthVerificationLink(email, 2)
      const afterOwner = await readOnboardingRow(email)
      expect(afterOwner.marketing_consent).toBe(false)
      expect(afterOwner.marketing_label_hash).toBeNull()

      provisionedTenantId = await confirmVerification(request, secondLink, orgName)

      const completed = await readOnboardingRow(email)
      expect(completed.status).toBe('completed')
      expect(completed.marketing_consent).toBe(false)
      expect(completed.user_id).toBeTruthy()

      const consents = await readUserConsents(completed.user_id!)
      expect(consents.find((row) => row.consent_type === 'terms')?.is_granted).toBe(true)
      expect(consents.find((row) => row.consent_type === 'marketing_email')).toBeUndefined()

      const events = await readConsentEvents(provisionedTenantId, completed.id)
      expect(events.find((row) => row.consent_type === 'terms')?.action).toBe('granted')
      expect(events.find((row) => row.consent_type === 'marketing_email')).toBeUndefined()
    } finally {
      await purgeOnboardingFixture(email, provisionedTenantId)
    }
  })

  test('records marketing consent when the owner legitimately consents and resends with matching consent', async ({ request }) => {
    const unique = randomUUID().slice(0, 8)
    const email = `qa-onb-011-legit-${unique}@example.test`
    const orgName = `Owner Legit ${unique}`
    let provisionedTenantId: string | null = null

    try {
      const firstRes = await request.post(`${BASE_URL}/api/onboarding/onboarding`, {
        data: {
          email,
          firstName: 'Owner',
          lastName: 'Verified',
          organizationName: orgName,
          termsAccepted: true,
          marketingConsent: true,
          locale: 'en',
        },
      })
      expect(firstRes.status()).toBe(200)
      await waitForNthVerificationLink(email, 1)

      const afterFirst = await readOnboardingRow(email)
      expect(afterFirst.marketing_consent).toBe(true)
      expect(afterFirst.marketing_label_hash).toBeTruthy()

      await withClient(async (client) => {
        await client.query(
          "update onboarding_requests set last_email_sent_at = now() - interval '30 minutes' where email_hash = any($1::text[])",
          [lookupHashCandidates(email)],
        )
      })

      const resendRes = await request.post(`${BASE_URL}/api/onboarding/onboarding`, {
        data: {
          email,
          firstName: 'Owner',
          lastName: 'Verified',
          organizationName: orgName,
          termsAccepted: true,
          marketingConsent: true,
          locale: 'en',
        },
      })
      expect(resendRes.status()).toBe(200)

      const secondLink = await waitForNthVerificationLink(email, 2)
      const afterResend = await readOnboardingRow(email)
      expect(afterResend.marketing_consent).toBe(true)
      expect(afterResend.marketing_label_hash).toBe(afterFirst.marketing_label_hash)

      provisionedTenantId = await confirmVerification(request, secondLink, orgName)

      const completed = await readOnboardingRow(email)
      expect(completed.status).toBe('completed')
      expect(completed.marketing_consent).toBe(true)
      expect(completed.user_id).toBeTruthy()

      const consents = await readUserConsents(completed.user_id!)
      expect(consents.find((row) => row.consent_type === 'marketing_email')?.is_granted).toBe(true)

      const events = await readConsentEvents(provisionedTenantId, completed.id)
      const marketingEvent = events.find((row) => row.consent_type === 'marketing_email')
      expect(marketingEvent?.action).toBe('granted')
      expect(marketingEvent?.label_key).toBe('onboarding.form.marketingLabel')
      expect(marketingEvent?.label_hash).toBe(afterFirst.marketing_label_hash)
    } finally {
      await purgeOnboardingFixture(email, provisionedTenantId)
    }
  })
})
