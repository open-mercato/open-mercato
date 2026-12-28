import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import {
  readOnboardingRequestId,
  waitForOnboardingVerificationLink,
} from '@open-mercato/core/helpers/integration/onboardingEmailFixture'
import { lookupHashCandidates } from '@open-mercato/shared/lib/encryption/aes'
import { purgeOnboardingFixture } from './helpers/workspaceFixture'

export const integrationMeta = {
  description: 'A stranger who signs up first cannot keep the password or workspace details of the workspace the email owner later verifies (#13918)',
  dependsOnModules: ['onboarding', 'auth'],
  requiredEnvVars: ['SELF_SERVICE_ONBOARDING_ENABLED'],
  requiredAnyEnvVars: ['CONSENT_INTEGRITY_SECRET', 'AUTH_SECRET', 'NEXTAUTH_SECRET', 'JWT_SECRET'],
}

const BASE_URL = process.env.BASE_URL?.trim() || 'http://localhost:3000'
const EMAIL_CAPTURE_PATH = process.env.OM_TEST_EMAIL_CAPTURE_PATH?.trim() || path.join(process.cwd(), '.ai', 'qa', 'email-capture.jsonl')
const STRANGER_PASSWORD = 'StrangerPass123!'
const OWNER_PASSWORD = 'OwnerPass123!'
const CONTROL_PASSWORD = 'ControlPass123!'

async function waitForNthVerificationLink(recipient: string, count: number): Promise<URL> {
  let matchedLinks: URL[] = []
  await expect.poll(async () => {
    let raw: string
    try {
      raw = await readFile(EMAIL_CAPTURE_PATH, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0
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
        const url = new URL(link)
        if (url.pathname === '/api/onboarding/onboarding/verify' && url.searchParams.has('token')) {
          found.push(url)
        }
      }
    }
    matchedLinks = found
    return found.length
  }, { timeout: 30_000, message: `Expected at least ${count} onboarding verification emails for ${recipient}` }).toBeGreaterThanOrEqual(count)
  return matchedLinks[matchedLinks.length - 1]
}

async function readPendingRow(email: string): Promise<{
  id: string
  status: string
  password_hash: string | null
  tenant_id: string | null
}> {
  return withClient(async (client) => {
    const result = await client.query<{
      id: string
      status: string
      password_hash: string | null
      tenant_id: string | null
    }>(
      `select id, status, password_hash, tenant_id
         from onboarding_requests
        where email_hash = any($1::text[])`,
      [lookupHashCandidates(email)],
    )
    expect(result.rowCount, 'onboarding request should exist').toBe(1)
    return result.rows[0]
  })
}

async function attemptTenantLogin(
  request: APIRequestContext,
  email: string,
  password: string,
  tenantId: string,
): Promise<number> {
  const response = await request.post(`${BASE_URL}/api/auth/login`, {
    form: { email, password, tenantId },
  })
  return response.status()
}

test.describe('TC-ONB-009: verified email owner controls workspace password and details (#13918)', () => {
  test('stranger-first then owner-second signup prevents password hijack and applies owner-confirmed details', async ({ page, request }) => {
    test.setTimeout(240_000)
    const unique = randomUUID().slice(0, 8)
    const ownerEmail = `qa-onb-009-owner-${unique}@example.test`
    const ownerOrgName = `Owner Workspace ${unique}`
    let provisionedTenantId: string | null = null

    try {
      // Step 1: Stranger pre-submits the owner's address (even sending legacy password fields).
      const strangerStart = await request.post(`${BASE_URL}/api/onboarding/onboarding`, {
        data: {
          email: ownerEmail,
          firstName: 'Stranger',
          lastName: 'Preempt',
          organizationName: `Stranger Org ${unique}`,
          password: STRANGER_PASSWORD,
          confirmPassword: STRANGER_PASSWORD,
          termsAccepted: true,
          marketingConsent: false,
          locale: 'en',
        },
      })
      expect(strangerStart.status()).toBe(200)
      await waitForNthVerificationLink(ownerEmail, 1)

      const afterStranger = await readPendingRow(ownerEmail)
      expect(afterStranger.status).toBe('pending')
      expect(afterStranger.password_hash, 'signup must never store a password hash before verification').toBeNull()

      // Step 2: Simulate >10 minutes elapsing, then the real email owner signs up via the UI.
      await withClient(async (client) => {
        await client.query(
          "update onboarding_requests set last_email_sent_at = now() - interval '30 minutes' where email_hash = any($1::text[])",
          [lookupHashCandidates(ownerEmail)],
        )
      })

      await page.goto('/onboarding')
      await expect(page.getByText('Create your Open Mercato workspace')).toBeVisible()
      await expect(page.locator('input[name="password"]')).toHaveCount(0)
      await expect(page.locator('input[name="confirmPassword"]')).toHaveCount(0)

      await page.getByLabel('Work email').fill(ownerEmail)
      await page.getByLabel('First name').fill('Owner')
      await page.getByLabel('Last name').fill('Verified')
      await page.getByLabel('Organization name').fill(ownerOrgName)
      await page.locator('#terms').click()
      await page.getByRole('button', { name: 'Send verification email' }).click()
      await expect(page.getByRole('status')).toContainText('Check your inbox')

      const verificationLink = await waitForNthVerificationLink(ownerEmail, 2)
      const afterOwnerResend = await readPendingRow(ownerEmail)
      expect(afterOwnerResend.password_hash).toBeNull()

      // Step 3: Owner opens the verification link — redirected to /onboarding/verify (NOT provisioned on GET).
      await page.goto(verificationLink.pathname + verificationLink.search)
      await expect(page).toHaveURL(/\/onboarding\/verify\?token=/)
      await expect(page.locator('form[data-verify-ready="1"]')).toBeVisible()
      await expect(page.locator('#verifiedEmail')).toHaveValue(ownerEmail)

      const beforeConfirm = await readPendingRow(ownerEmail)
      expect(beforeConfirm.status, 'GET verification link must not provision before password setup').toBe('pending')
      expect(beforeConfirm.tenant_id).toBeNull()

      // Owner replaces the stranger's prefilled name/org and chooses their own password.
      await page.getByLabel('First name').fill('Owner')
      await page.getByLabel('Last name').fill('Verified')
      await page.getByLabel('Organization name').fill(ownerOrgName)
      await page.locator('input[name="password"]').fill(OWNER_PASSWORD)
      await page.locator('input[name="confirmPassword"]').fill(OWNER_PASSWORD)
      await page.getByRole('button', { name: 'Activate workspace' }).click()

      await expect(page).toHaveURL(/\/onboarding\/preparing\?tenant=[0-9a-f-]+/, { timeout: 60_000 })
      const tenantId = new URL(page.url()).searchParams.get('tenant')
      expect(tenantId).toBeTruthy()
      provisionedTenantId = tenantId

      // Step 4: Stranger's password must NOT sign in; owner's password MUST sign in.
      const strangerLoginStatus = await attemptTenantLogin(request, ownerEmail, STRANGER_PASSWORD, tenantId!)
      expect(strangerLoginStatus, 'stranger password must be rejected').toBe(401)

      const ownerLoginStatus = await attemptTenantLogin(request, ownerEmail, OWNER_PASSWORD, tenantId!)
      expect(ownerLoginStatus, 'owner password must sign in').toBe(200)

      // Confirm workspace tenant name reflects owner's confirmed organization name, not the stranger's.
      const lookupRes = await request.get(`${BASE_URL}/api/directory/tenants/lookup?tenantId=${encodeURIComponent(tenantId!)}`)
      expect(lookupRes.status()).toBe(200)
      const lookupBody = await lookupRes.json() as { ok?: boolean; tenant?: { name?: string } }
      expect(lookupBody.ok).toBe(true)
      expect(lookupBody.tenant?.name).toBe(ownerOrgName)
    } finally {
      await purgeOnboardingFixture(ownerEmail, provisionedTenantId)
    }
  })

  test('normal signup control creates the workspace with the owner password chosen on verification', async ({ page, request }) => {
    test.setTimeout(240_000)
    const unique = randomUUID().slice(0, 8)
    const email = `qa-onb-009-control-${unique}@example.test`
    const orgName = `Control Workspace ${unique}`
    let provisionedTenantId: string | null = null

    try {
      await page.goto('/onboarding')
      await expect(page.getByText('Create your Open Mercato workspace')).toBeVisible()
      await page.getByLabel('Work email').fill(email)
      await page.getByLabel('First name').fill('Normal')
      await page.getByLabel('Last name').fill('Control')
      await page.getByLabel('Organization name').fill(orgName)
      await page.locator('#terms').click()
      await page.getByRole('button', { name: 'Send verification email' }).click()
      await expect(page.getByRole('status')).toContainText('Check your inbox')

      await readOnboardingRequestId(email)
      const verificationLink = await waitForOnboardingVerificationLink(email)
      await page.goto(verificationLink.pathname + verificationLink.search)
      await expect(page).toHaveURL(/\/onboarding\/verify\?token=/)
      await expect(page.locator('form[data-verify-ready="1"]')).toBeVisible()
      await expect(page.getByLabel('First name')).toHaveValue('Normal')
      await expect(page.getByLabel('Last name')).toHaveValue('Control')
      await expect(page.getByLabel('Organization name')).toHaveValue(orgName)

      await page.locator('input[name="password"]').fill(CONTROL_PASSWORD)
      await page.locator('input[name="confirmPassword"]').fill(CONTROL_PASSWORD)
      await page.getByRole('button', { name: 'Activate workspace' }).click()

      await expect(page).toHaveURL(/\/onboarding\/preparing\?tenant=[0-9a-f-]+/, { timeout: 60_000 })
      const tenantId = new URL(page.url()).searchParams.get('tenant')
      expect(tenantId).toBeTruthy()
      provisionedTenantId = tenantId

      expect(await attemptTenantLogin(request, email, CONTROL_PASSWORD, tenantId!)).toBe(200)
      expect(await attemptTenantLogin(request, email, STRANGER_PASSWORD, tenantId!)).toBe(401)
    } finally {
      await purgeOnboardingFixture(email, provisionedTenantId)
    }
  })
})
