import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { deleteCustomerUserFixture, uniqueSuffix } from '@open-mercato/core/helpers/integration/customerAccountsFixtures'
import { dismissNotificationIfExists, listNotifications } from '@open-mercato/core/helpers/integration/notificationsFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import { CUSTOMER_SIGNUP_EMAIL_QUEUE } from '../lib/signupEmailQueue'

export const integrationMeta = { dependsOnModules: ['customer_accounts', 'notifications', 'auth'] }

/**
 * TC-CACC-12644: public portal self-signup notifies staff only after the email is verified
 * (PR #12644, unauthenticated notification fan-out).
 *
 * `POST /api/customer_accounts/signup` creates an unverified customer and must not notify staff.
 * Redeeming the verification link through `POST /api/customer_accounts/email/verify` must produce
 * exactly one `customer_accounts.user.signup` staff notification, and a replayed link must not add
 * another. The verification token is read from the captured email, the only channel carrying it.
 */

const SIGNUP_NOTIFICATION_TYPE = 'customer_accounts.user.signup'
const EMAIL_CAPTURE_PATH = process.env.OM_TEST_EMAIL_CAPTURE_PATH?.trim()
  || join(process.cwd(), '.ai', 'qa', 'email-capture.jsonl')

type CapturedEmail = { to?: string; links?: string[] }

async function readCapturedEmails(): Promise<CapturedEmail[]> {
  try {
    const raw = await readFile(EMAIL_CAPTURE_PATH, 'utf8')
    return raw.split('\n').filter(Boolean).map((line) => JSON.parse(line) as CapturedEmail)
  } catch {
    return []
  }
}

async function waitForVerificationToken(to: string): Promise<string> {
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    const tokens = (await readCapturedEmails())
      .filter((entry) => entry.to?.toLowerCase() === to.toLowerCase())
      .flatMap((entry) => entry.links ?? [])
      .filter((link) => link.includes('/verify?token='))
      .map((link) => new URL(link).searchParams.get('token'))
      .filter((token): token is string => !!token)
    if (tokens.length > 0) return tokens[tokens.length - 1]
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  throw new Error(`[internal] timed out waiting for a captured verification email to ${to}`)
}

async function settleEventQueue(): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await drainIntegrationQueue('events')
      return
    } catch {
      continue
    }
  }
}

async function listSignupNotifications(request: APIRequestContext, token: string, customerUserId: string) {
  const { items } = await listNotifications(request, token, {
    type: SIGNUP_NOTIFICATION_TYPE,
    sourceEntityId: customerUserId,
    pageSize: 100,
  })
  return items.filter((item) => item.sourceEntityId === customerUserId)
}

test.describe('TC-CACC-12644: self-signup staff notification waits for email verification', () => {
  test('signup notifies nobody; verification notifies staff exactly once', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId, organizationId } = getTokenContext(adminToken)
    const stamp = uniqueSuffix()
    const email = `qa-cacc-12644-${stamp}@test.local`
    const password = `PortalPassword${stamp}!`
    let customerUserId: string | null = null
    const notificationIds: string[] = []

    try {
      const signup = await request.post('/api/customer_accounts/signup', {
        data: { email, displayName: `QA CACC-12644 ${stamp}`, tenantId, organizationId },
        headers: { 'Content-Type': 'application/json' },
      })
      expect(signup.status(), 'signup is accepted').toBe(202)

      const list = await apiRequest(
        request,
        'GET',
        `/api/customer_accounts/admin/users?search=${encodeURIComponent(email)}&pageSize=100`,
        { token: adminToken },
      )
      const listBody = await readJsonSafe<{ items?: Array<{ id: string; email: string }> }>(list)
      customerUserId = expectId(
        listBody?.items?.find((item) => item.email === email)?.id,
        'signup should create a pending customer user',
      )
      const pendingUserId = customerUserId

      await drainIntegrationQueue(CUSTOMER_SIGNUP_EMAIL_QUEUE)
      const token = await waitForVerificationToken(email)
      await settleEventQueue()
      await new Promise((resolve) => setTimeout(resolve, 2_000))
      expect(
        await listSignupNotifications(request, adminToken, pendingUserId),
        'an unverified self-signup must not notify staff',
      ).toHaveLength(0)

      const verified = await request.post('/api/customer_accounts/email/verify', {
        data: { token, password },
        headers: { 'Content-Type': 'application/json' },
      })
      expect(verified.status(), 'verification link is accepted').toBe(200)

      await expect
        .poll(async () => {
          return (await listSignupNotifications(request, adminToken, pendingUserId)).length
        }, { message: 'verification should notify staff', timeout: 60_000, intervals: [500, 1_000, 2_000] })
        .toBeGreaterThan(0)

      const replay = await request.post('/api/customer_accounts/email/verify', {
        data: { token, password },
        headers: { 'Content-Type': 'application/json' },
      })
      expect(replay.status(), 'a verification token is single-use').toBe(400)

      await settleEventQueue()
      await new Promise((resolve) => setTimeout(resolve, 2_000))
      const notifications = await listSignupNotifications(request, adminToken, pendingUserId)
      for (const item of notifications) {
        if (typeof item.id === 'string') notificationIds.push(item.id)
      }
      expect(notifications, 'exactly one staff notification per verified signup').toHaveLength(1)
      expect(notifications[0]).toMatchObject({ type: SIGNUP_NOTIFICATION_TYPE, sourceEntityId: pendingUserId })
    } finally {
      for (const notificationId of notificationIds) {
        await dismissNotificationIfExists(request, adminToken, notificationId)
      }
      await deleteCustomerUserFixture(request, adminToken, customerUserId)
    }
  })
})
