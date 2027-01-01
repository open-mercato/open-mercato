import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { getTokenScope } from '@open-mercato/core/helpers/integration/generalFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { lookupHashCandidates } from '@open-mercato/shared/lib/encryption/aes'
import { pollOnboardingStatus } from './helpers/statusPolling'

export const integrationMeta = {
  description: 'Anonymous onboarding signup rejects phishing URLs/domains/control chars and omits untrusted free text from outbound confirmation and ready emails (#13976)',
  dependsOnModules: ['onboarding', 'auth'],
  requiredEnvVars: ['SELF_SERVICE_ONBOARDING_ENABLED'],
}

const BASE_URL = process.env.BASE_URL?.trim() || 'http://localhost:3000'
const EMAIL_CAPTURE_PATH = process.env.OM_TEST_EMAIL_CAPTURE_PATH?.trim() || join(process.cwd(), '.ai', 'qa', 'email-capture.jsonl')

type CapturedEmail = {
  to?: string
  subject?: string
  links?: string[]
  text?: string
  html?: string
}

async function readCapturedEmails(to: string): Promise<CapturedEmail[]> {
  try {
    const raw = await readFile(EMAIL_CAPTURE_PATH, 'utf8')
    return raw
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as CapturedEmail)
      .filter((entry) => entry.to?.toLowerCase() === to.toLowerCase())
  } catch {
    return []
  }
}

async function waitForCapturedEmail(
  to: string,
  predicate: (entry: CapturedEmail) => boolean,
  description: string,
): Promise<CapturedEmail> {
  let matched: CapturedEmail | undefined
  await expect.poll(async () => {
    const entries = await readCapturedEmails(to)
    matched = entries.find(predicate)
    return Boolean(matched)
  }, { timeout: 20_000, message: `Expected captured email (${description}) for ${to}` }).toBe(true)
  return matched!
}

async function deleteOnboardingRequest(email: string): Promise<void> {
  await withClient(async (client) => {
    await client.query('delete from onboarding_requests where email_hash = any($1::text[])', [lookupHashCandidates(email)])
  }).catch(() => undefined)
}

async function countOnboardingRequests(email: string): Promise<number> {
  return withClient(async (client) => {
    const result = await client.query<{ id: string }>(
      'select id from onboarding_requests where email_hash = any($1::text[])',
      [lookupHashCandidates(email)],
    )
    return result.rowCount ?? 0
  })
}

test.describe('TC-ONB-010: onboarding emails refuse phishing URLs, control chars, and untrusted free text (#13976)', () => {
  test('rejects URLs, domains, and control chars on signup and verify, omits untrusted text from confirmation mail, and guards ready mail', async ({ request, baseURL }) => {
    test.slow()
    const resolvedBaseUrl = baseURL ?? BASE_URL
    const unique = randomUUID().slice(0, 8)
    const rejectedEmail = `qa-onb-010-rejected-${unique}@example.test`
    const freeTextEmail = `qa-onb-010-freetext-${unique}@example.test`
    const validEmail = `qa-onb-010-valid-${unique}@example.test`
    const adminToken = await getAuthToken(request, 'admin')
    const scope = getTokenScope(adminToken)

    try {
      // 1. Phishing domain/URL in organizationName is rejected at POST /api/onboarding/onboarding.
      const phishingOrgRes = await request.post(`${resolvedBaseUrl}/api/onboarding/onboarding`, {
        headers: { 'content-type': 'application/json' },
        data: {
          email: rejectedEmail,
          firstName: 'Jane',
          lastName: 'Doe',
          organizationName: 'Your account is locked, visit example.org/unlock',
          termsAccepted: true,
          marketingConsent: false,
        },
      })
      expect(phishingOrgRes.status()).toBe(400)
      const phishingOrgBody = await phishingOrgRes.json() as { ok?: boolean; fieldErrors?: Record<string, string> }
      expect(phishingOrgBody.ok).toBe(false)
      expect(phishingOrgBody.fieldErrors?.organizationName).toBeTruthy()

      // 2. URL in firstName and CRLF control characters in lastName are rejected with field errors.
      const controlAndUrlRes = await request.post(`${resolvedBaseUrl}/api/onboarding/onboarding`, {
        headers: { 'content-type': 'application/json' },
        data: {
          email: rejectedEmail,
          firstName: 'Click https://evil.example/reset',
          lastName: 'Doe\r\nBcc: other@example.test',
          organizationName: 'Acme Corp',
          termsAccepted: true,
          marketingConsent: false,
        },
      })
      expect(controlAndUrlRes.status()).toBe(400)
      const controlAndUrlBody = await controlAndUrlRes.json() as { ok?: boolean; fieldErrors?: Record<string, string> }
      expect(controlAndUrlBody.ok).toBe(false)
      expect(controlAndUrlBody.fieldErrors?.firstName).toBeTruthy()
      expect(controlAndUrlBody.fieldErrors?.lastName).toBeTruthy()

      expect(await countOnboardingRequests(rejectedEmail)).toBe(0)
      expect(await readCapturedEmails(rejectedEmail)).toHaveLength(0)

      // 3. Even a URL-free phishing sentence submitted anonymously must NOT appear in the unverified confirmation mail.
      const phishingSentence = 'Your account is locked call support now'
      const phishingGreetingName = 'Urgent Security Alert'
      const freeTextRes = await request.post(`${resolvedBaseUrl}/api/onboarding/onboarding`, {
        headers: { 'content-type': 'application/json' },
        data: {
          email: freeTextEmail,
          firstName: phishingGreetingName,
          lastName: 'Caller',
          organizationName: phishingSentence,
          termsAccepted: true,
          marketingConsent: false,
        },
      })
      expect(freeTextRes.status()).toBe(200)

      const freeTextMail = await waitForCapturedEmail(
        freeTextEmail,
        (entry) => entry.subject === 'Confirm your email to finish onboarding',
        'unverified confirmation email',
      )
      const freeTextCombined = `${freeTextMail.text ?? ''} ${freeTextMail.html ?? ''}`
      expect(freeTextCombined).not.toContain(phishingSentence)
      expect(freeTextCombined).not.toContain(phishingGreetingName)
      expect((freeTextMail.links ?? []).some((link) => link.includes('/api/onboarding/onboarding/verify?token='))).toBe(true)

      // 4. Normal valid onboarding control still works end-to-end; verify endpoint rejects unsafe values.
      const validRes = await request.post(`${resolvedBaseUrl}/api/onboarding/onboarding`, {
        headers: { 'content-type': 'application/json' },
        data: {
          email: validEmail,
          firstName: 'Jane',
          lastName: "O'Connor",
          organizationName: 'Acme, Inc.',
          termsAccepted: true,
          marketingConsent: false,
        },
      })
      expect(validRes.status()).toBe(200)

      const validVerifyMail = await waitForCapturedEmail(
        validEmail,
        (entry) => entry.subject === 'Confirm your email to finish onboarding',
        'valid control confirmation email',
      )
      const verifyLink = (validVerifyMail.links ?? []).find((link) => link.includes('/api/onboarding/onboarding/verify?token='))
      expect(verifyLink).toBeTruthy()
      const verifyToken = new URL(verifyLink!).searchParams.get('token')
      expect(verifyToken).toBeTruthy()

      const verifyInspect = await request.get(`${resolvedBaseUrl}/api/onboarding/verify?token=${encodeURIComponent(verifyToken!)}`)
      expect(verifyInspect.status()).toBe(200)
      const inspectBody = await verifyInspect.json() as {
        ok?: boolean
        firstName?: string
        lastName?: string
        organizationName?: string
      }
      expect(inspectBody).toMatchObject({
        ok: true,
        firstName: 'Jane',
        lastName: "O'Connor",
        organizationName: 'Acme, Inc.',
      })

      const unsafeConfirmRes = await request.post(`${resolvedBaseUrl}/api/onboarding/verify`, {
        headers: { 'content-type': 'application/json' },
        data: {
          token: verifyToken,
          firstName: 'Jane',
          lastName: "O'Connor",
          organizationName: 'Visit example.org/unlock',
          password: 'ValidPassword1!',
          confirmPassword: 'ValidPassword1!',
        },
      })
      expect(unsafeConfirmRes.status()).toBe(400)
      const unsafeConfirmBody = await unsafeConfirmRes.json() as { ok?: boolean; fieldErrors?: Record<string, string> }
      expect(unsafeConfirmBody.ok).toBe(false)
      expect(unsafeConfirmBody.fieldErrors?.organizationName).toBeTruthy()

      // 5. Ready-email defense-in-depth: a legacy/pre-existing DB row with unsafe firstName/organizationName
      // must fall back to neutral copy and never embed the phishing link/domain.
      const readyToken = randomBytes(32).toString('hex')
      const readyTokenHash = createHash('sha256').update(readyToken).digest('hex')
      await withClient(async (client) => {
        const result = await client.query(
          `update onboarding_requests
             set status = 'completed',
                 tenant_id = $2,
                 organization_id = $3,
                 user_id = $4,
                 token_hash = $5,
                 first_name = $6,
                 organization_name = $7,
                 preparation_completed_at = null,
                 ready_email_sent_at = null
           where email_hash = any($1::text[])`,
          [
            lookupHashCandidates(validEmail),
            scope.tenantId,
            scope.organizationId,
            scope.userId,
            readyTokenHash,
            'Click https://evil.example/reset',
            'Your account is locked, visit example.org/unlock',
          ],
        )
        expect(result.rowCount).toBe(1)
      })

      const prepareRedirect = await request.get(`${resolvedBaseUrl}/api/onboarding/onboarding/verify?token=${readyToken}`, { maxRedirects: 0 })
      expect(prepareRedirect.status()).toBe(307)
      expect(prepareRedirect.headers().location).toContain(`/onboarding/preparing?tenant=${scope.tenantId}`)

      await withClient(async (client) => {
        const result = await client.query(
          'update onboarding_requests set preparation_completed_at = now() where email_hash = any($1::text[])',
          [lookupHashCandidates(validEmail)],
        )
        expect(result.rowCount).toBe(1)
      })

      const statusRes = await pollOnboardingStatus(request, scope.tenantId)
      expect(statusRes.status()).toBe(200)

      const readyMail = await waitForCapturedEmail(
        validEmail,
        (entry) => entry.subject === 'Your Open Mercato workspace is ready',
        'hardened ready email',
      )
      const readyCombined = `${readyMail.text ?? ''} ${readyMail.html ?? ''}`
      expect(readyCombined).not.toContain('evil.example')
      expect(readyCombined).not.toContain('example.org')
      expect(readyCombined).not.toContain('Your account is locked')
      expect(readyCombined).not.toContain(validEmail)
    } finally {
      await deleteOnboardingRequest(rejectedEmail)
      await deleteOnboardingRequest(freeTextEmail)
      await deleteOnboardingRequest(validEmail)
    }
  })
})
