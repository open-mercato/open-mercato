import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext, type APIResponse } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import {
  createCustomerUserFixture,
  deleteCustomerUserFixture,
} from '@open-mercato/core/helpers/integration/customerAccountsFixtures'

/**
 * TC-PORTAL-13969: Customer portal login returns uniform 401 responses across unknown,
 * wrong-password, inactive, unverified, and locked accounts after equalizing tenant
 * checks and failed-attempt writes, while preserving lockout and valid-login controls (#13969).
 */

type LoginResponse = { ok?: boolean; error?: string }

const GENERIC_LOGIN_ERROR = 'Invalid email or password'

function portalLoginAttempt(
  request: APIRequestContext,
  email: string,
  password: string,
  tenantId: string,
): Promise<APIResponse> {
  return request.post('/api/customer_accounts/login', {
    data: { email, password, tenantId },
    headers: { 'Content-Type': 'application/json' },
  })
}

async function readAttemptState(userId: string): Promise<{ failedAttempts: number; lockedUntil: Date | null }> {
  return withClient(async (client) => {
    const result = await client.query<{ failed_login_attempts: number; locked_until: Date | null }>(
      'select failed_login_attempts, locked_until from customer_users where id = $1',
      [userId],
    )
    const row = result.rows[0]
    return {
      failedAttempts: Number(row?.failed_login_attempts ?? -1),
      lockedUntil: row?.locked_until ? new Date(row.locked_until) : null,
    }
  })
}

async function expectUniform401(response: APIResponse, label: string): Promise<LoginResponse> {
  expect(response.status(), `${label} must return 401`).toBe(401)
  const body = await readJsonSafe<LoginResponse>(response)
  expect(body, `${label} must return generic 401 body`).toEqual({
    ok: false,
    error: GENERIC_LOGIN_ERROR,
  })
  const setCookie = response.headers()['set-cookie'] ?? ''
  expect(setCookie, `${label} must not set customer_auth_token`).not.toContain('customer_auth_token=')
  expect(setCookie, `${label} must not set customer_session_token`).not.toContain('customer_session_token=')
  return body!
}

test.describe('TC-PORTAL-13969: Portal failed sign-in parity and lockout controls', () => {
  test('keeps 401 parity across unknown, wrong-password, inactive, unverified, and locked accounts without corrupting counters', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId } = getTokenContext(adminToken)
    const stamp = randomUUID().slice(0, 8)
    const unknownEmail = `qa-portal-13969-unknown-${stamp}@test.local`

    let activeUserId: string | null = null
    let inactiveUserId: string | null = null
    let unverifiedUserId: string | null = null
    let lockTargetUserId: string | null = null

    try {
      const activeUser = await createCustomerUserFixture(request, adminToken, {})
      activeUserId = activeUser.id

      const inactiveUser = await createCustomerUserFixture(request, adminToken, {})
      inactiveUserId = inactiveUser.id
      await withClient(async (client) => {
        await client.query('update customer_users set is_active = false where id = $1', [inactiveUser.id])
      })

      const unverifiedUser = await createCustomerUserFixture(request, adminToken, {})
      unverifiedUserId = unverifiedUser.id
      await withClient(async (client) => {
        await client.query('update customer_users set email_verified_at = null where id = $1', [unverifiedUser.id])
      })

      const lockTargetUser = await createCustomerUserFixture(request, adminToken, {})
      lockTargetUserId = lockTargetUser.id

      // 1) Unknown email returns generic 401 and leaves real user counters untouched.
      const unknownBody = await expectUniform401(
        await portalLoginAttempt(request, unknownEmail, `${activeUser.password}-wrong`, tenantId),
        'unknown portal email',
      )
      expect((await readAttemptState(activeUser.id)).failedAttempts).toBe(0)

      // 2) Wrong password on active user returns identical 401 and increments failed_login_attempts.
      const wrongPasswordBody = await expectUniform401(
        await portalLoginAttempt(request, activeUser.email, `${activeUser.password}-wrong`, tenantId),
        'active user wrong password',
      )
      expect(wrongPasswordBody).toEqual(unknownBody)
      expect((await readAttemptState(activeUser.id)).failedAttempts).toBe(1)

      // 3) Inactive user returns identical 401 without incrementing its counter.
      const inactiveBody = await expectUniform401(
        await portalLoginAttempt(request, inactiveUser.email, inactiveUser.password, tenantId),
        'inactive portal user',
      )
      expect(inactiveBody).toEqual(unknownBody)
      expect((await readAttemptState(inactiveUser.id)).failedAttempts).toBe(0)

      // 4) Unverified user with correct password returns identical 401 without incrementing its counter.
      const unverifiedBody = await expectUniform401(
        await portalLoginAttempt(request, unverifiedUser.email, unverifiedUser.password, tenantId),
        'unverified portal user',
      )
      expect(unverifiedBody).toEqual(unknownBody)
      expect((await readAttemptState(unverifiedUser.id)).failedAttempts).toBe(0)

      // 5) Lockout control: 5 wrong passwords lock the account, and further attempts stay 401 without advancing the counter.
      const wrongLockPassword = `${lockTargetUser.password}-wrong`
      for (let attempt = 1; attempt <= 5; attempt += 1) {
        await expectUniform401(
          await portalLoginAttempt(request, lockTargetUser.email, wrongLockPassword, tenantId),
          `lockout failure ${attempt}`,
        )
      }
      const lockedState = await readAttemptState(lockTargetUser.id)
      expect(lockedState.failedAttempts).toBe(5)
      expect(lockedState.lockedUntil).not.toBeNull()
      expect(lockedState.lockedUntil!.getTime()).toBeGreaterThan(Date.now())

      const lockedAttemptBody = await expectUniform401(
        await portalLoginAttempt(request, lockTargetUser.email, lockTargetUser.password, tenantId),
        'locked user with correct password',
      )
      expect(lockedAttemptBody).toEqual(unknownBody)
      expect((await readAttemptState(lockTargetUser.id)).failedAttempts).toBe(5)

      // 6) Valid login control succeeds and resets failed_login_attempts back to 0.
      const validLogin = await portalLoginAttempt(request, activeUser.email, activeUser.password, tenantId)
      expect(validLogin.status(), 'valid portal login must succeed').toBe(200)
      const validBody = await readJsonSafe<LoginResponse>(validLogin)
      expect(validBody?.ok).toBe(true)
      expect(validLogin.headers()['set-cookie'] ?? '').toContain('customer_auth_token=')
      expect((await readAttemptState(activeUser.id)).failedAttempts).toBe(0)
    } finally {
      await deleteCustomerUserFixture(request, adminToken, activeUserId)
      await deleteCustomerUserFixture(request, adminToken, inactiveUserId)
      await deleteCustomerUserFixture(request, adminToken, unverifiedUserId)
      await deleteCustomerUserFixture(request, adminToken, lockTargetUserId)
    }
  })
})
