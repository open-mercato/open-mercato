import { randomInt } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  deleteCustomerUserFixture,
  uniqueSuffix,
} from '@open-mercato/core/helpers/integration/customerAccountsFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import { CUSTOMER_SIGNUP_EMAIL_QUEUE } from '../lib/signupEmailQueue'

export const integrationMeta = { dependsOnModules: ['customer_accounts', 'auth'] }

/**
 * TC-CACC-14634: Portal sign-up emails enforce the hourly per-recipient budget (#14634)
 *
 * `POST /api/customer_accounts/signup` consumes the per-tenant, per-recipient hourly outbound
 * email budget (`RATE_LIMIT_CUSTOMER_SIGNUP_EMAIL_RECIPIENT_POINTS`, default 5/hour) before
 * looking up or creating an account. When rate limiting is active (`OM_TEST_RATE_LIMIT_MODE=enabled`),
 * sending requests from distinct IPv6 /64 prefixes (bypassing the per-minute IP+email compound
 * limit) caps outbound emails to 5 per recipient while returning `202 { ok: true }` identically
 * for both existing and non-existing addresses, without creating a new account once exhausted.
 */

type CapturedEmail = { to?: string; subject?: string }

const EMAIL_CAPTURE_PATH = process.env.OM_TEST_EMAIL_CAPTURE_PATH?.trim()
  || join(process.cwd(), '.ai', 'qa', 'email-capture.jsonl')

async function readCapturedEmailsFor(to: string): Promise<CapturedEmail[]> {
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

async function findCustomerUserIdByEmail(
  request: APIRequestContext,
  adminToken: string,
  email: string,
): Promise<string | null> {
  const response = await apiRequest(
    request,
    'GET',
    `/api/customer_accounts/admin/users?search=${encodeURIComponent(email)}&pageSize=100`,
    { token: adminToken },
  )
  expect(response.status()).toBe(200)
  const body = await readJsonSafe<{ items?: Array<{ id: string; email: string }> }>(response)
  return body?.items?.find((item) => item.email.toLowerCase() === email.toLowerCase())?.id ?? null
}

test.describe('TC-CACC-14634: portal sign-up hourly per-recipient email budget', () => {
  test('caps repeated sign-up emails per recipient while returning identical 202 responses', async ({ request }) => {
    const rateLimitsEnabled = process.env.OM_TEST_RATE_LIMIT_MODE === 'enabled'
    const budgetPoints = Number(process.env.RATE_LIMIT_CUSTOMER_SIGNUP_EMAIL_RECIPIENT_POINTS ?? 5)
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId, organizationId } = getTokenContext(adminToken)
    const stamp = uniqueSuffix()
    const runTag = randomInt(0x1000, 0xffff).toString(16)
    const cappedEmail = `qa-cacc-14634-capped-${stamp}@test.local`
    const isolatedEmail = `qa-cacc-14634-isolated-${stamp}@test.local`
    let cappedUserId: string | null = null
    let isolatedUserId: string | null = null

    const postSignup = async (email: string, displayName: string, subnetIndex: number) =>
      request.post('/api/customer_accounts/signup', {
        data: { email, displayName, tenantId, organizationId },
        headers: {
          'Content-Type': 'application/json',
          'x-om-test-rate-limit': 'on',
          'x-forwarded-for': `2001:db8:${runTag}:${subnetIndex.toString(16)}::1`,
        },
      })

    try {
      const initialCount = rateLimitsEnabled ? budgetPoints : 2
      for (let i = 1; i <= initialCount; i += 1) {
        const res = await postSignup(cappedEmail, `QA Budget ${stamp}`, i)
        expect(res.status(), `signup attempt ${i} should return 202`).toBe(202)
        expect(await res.json()).toEqual({ ok: true })
      }

      cappedUserId = await findCustomerUserIdByEmail(request, adminToken, cappedEmail)
      expect(cappedUserId, 'first signup should create a pending customer user').toBeTruthy()

      await drainIntegrationQueue(CUSTOMER_SIGNUP_EMAIL_QUEUE)

      await expect
        .poll(async () => (await readCapturedEmailsFor(cappedEmail)).length, {
          message: `expected ${initialCount} captured signup emails before cap`,
          timeout: 15_000,
        })
        .toBe(initialCount)

      if (!rateLimitsEnabled) {
        return
      }

      // Existing address over budget: still 202 { ok: true }, no additional email sent.
      const overBudgetExisting = await postSignup(cappedEmail, `QA Budget Over Existing ${stamp}`, budgetPoints + 1)
      expect(overBudgetExisting.status()).toBe(202)
      expect(await overBudgetExisting.json()).toEqual({ ok: true })
      await drainIntegrationQueue(CUSTOMER_SIGNUP_EMAIL_QUEUE)
      await new Promise((resolve) => setTimeout(resolve, 1_000))
      expect(await readCapturedEmailsFor(cappedEmail)).toHaveLength(budgetPoints)

      // Remove the active account so the same address is now a non-existing/new signup address.
      await deleteCustomerUserFixture(request, adminToken, cappedUserId)
      cappedUserId = null

      // Non-existing address with exhausted budget: identical 202 { ok: true }, no email, no new account.
      const overBudgetNew = await postSignup(cappedEmail, `QA Budget Over New ${stamp}`, budgetPoints + 2)
      expect(overBudgetNew.status()).toBe(202)
      expect(await overBudgetNew.json()).toEqual({ ok: true })
      await drainIntegrationQueue(CUSTOMER_SIGNUP_EMAIL_QUEUE)
      await new Promise((resolve) => setTimeout(resolve, 1_000))
      expect(await readCapturedEmailsFor(cappedEmail)).toHaveLength(budgetPoints)
      expect(await findCustomerUserIdByEmail(request, adminToken, cappedEmail)).toBeNull()

      // A separate recipient in the same tenant keeps its own budget.
      const isolatedRes = await postSignup(isolatedEmail, `QA Budget Isolated ${stamp}`, budgetPoints + 3)
      expect(isolatedRes.status()).toBe(202)
      expect(await isolatedRes.json()).toEqual({ ok: true })
      isolatedUserId = await findCustomerUserIdByEmail(request, adminToken, isolatedEmail)
      expect(isolatedUserId, 'separate recipient should still be allowed to sign up').toBeTruthy()
      await drainIntegrationQueue(CUSTOMER_SIGNUP_EMAIL_QUEUE)
      await expect
        .poll(async () => (await readCapturedEmailsFor(isolatedEmail)).length, {
          message: 'separate recipient should receive its verification email',
          timeout: 15_000,
        })
        .toBe(1)
    } finally {
      await deleteCustomerUserFixture(request, adminToken, cappedUserId)
      await deleteCustomerUserFixture(request, adminToken, isolatedUserId)
    }
  })
})
