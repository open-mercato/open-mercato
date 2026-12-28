import { expect, test, type APIRequestContext, type APIResponse } from '@playwright/test'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import {
  createCustomerUserFixture,
  deleteCustomerUserFixture,
} from '@open-mercato/core/helpers/integration/customerAccountsFixtures'

type AdminUserDetail = { ok?: boolean; lockedUntil?: string | null; updatedAt?: string }

function login(request: APIRequestContext, email: string, password: string, tenantId: string): Promise<APIResponse> {
  return request.post('/api/customer_accounts/login', {
    data: { email, password, tenantId },
    headers: { 'Content-Type': 'application/json' },
  })
}

async function readUserLockState(userId: string): Promise<{ failedLoginAttempts: number; lockedUntil: Date | null }> {
  return withClient(async (client) => {
    const result = await client.query<{ failed_login_attempts: number; locked_until: Date | null }>(
      'select failed_login_attempts, locked_until from customer_users where id = $1',
      [userId],
    )
    const row = result.rows[0]
    return {
      failedLoginAttempts: Number(row?.failed_login_attempts ?? -1),
      lockedUntil: row?.locked_until ?? null,
    }
  })
}

async function expireLock(userId: string): Promise<void> {
  await withClient(async (client) => {
    await client.query(
      "update customer_users set locked_until = now() - interval '1 minute' where id = $1",
      [userId],
    )
  })
}

test.describe('TC-PORTAL-13956: Portal login lockout counter resets after expiry and on admin unlock', () => {
  test('one wrong password after lockout expiry does not re-lock, concurrent post-expiry failures count atomically, and admin unlock clears the counter', async ({
    request,
  }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId } = getTokenContext(adminToken)
    let userId: string | null = null

    try {
      const user = await createCustomerUserFixture(request, adminToken, {})
      userId = user.id
      const wrongPassword = `${user.password}-wrong`

      // 1. Five wrong passwords lock the account
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const res = await login(request, user.email, wrongPassword, tenantId)
        expect(res.status()).toBe(401)
      }
      const lockedState = await readUserLockState(user.id)
      expect(lockedState.failedLoginAttempts).toBe(5)
      expect(lockedState.lockedUntil?.getTime() ?? 0).toBeGreaterThan(Date.now())

      // 2. After the lock expires, a single wrong password restarts the counter at 1 without re-locking
      await expireLock(user.id)
      const oneWrongAfterExpiry = await login(request, user.email, wrongPassword, tenantId)
      expect(oneWrongAfterExpiry.status()).toBe(401)

      const afterOneWrong = await readUserLockState(user.id)
      expect(afterOneWrong.failedLoginAttempts).toBe(1)
      expect(afterOneWrong.lockedUntil).toBeNull()

      // The correct password succeeds immediately (account is not re-locked)
      const okAfterOneWrong = await login(request, user.email, user.password, tenantId)
      expect(okAfterOneWrong.status()).toBe(200)
      const resetAfterSuccess = await readUserLockState(user.id)
      expect(resetAfterSuccess.failedLoginAttempts).toBe(0)
      expect(resetAfterSuccess.lockedUntil).toBeNull()

      // 3. Concurrency + control: four concurrent wrong passwords immediately after expiry
      // reset the expired lock once and count all four atomically; the fifth re-locks
      for (let attempt = 0; attempt < 5; attempt += 1) {
        expect((await login(request, user.email, wrongPassword, tenantId)).status()).toBe(401)
      }
      await expireLock(user.id)
      const concurrentAfterExpiry = await Promise.all(
        Array.from({ length: 4 }, () => login(request, user.email, wrongPassword, tenantId)),
      )
      for (const response of concurrentAfterExpiry) {
        expect(response.status()).toBe(401)
      }
      const afterConcurrent = await readUserLockState(user.id)
      expect(afterConcurrent.failedLoginAttempts).toBe(4)
      expect(afterConcurrent.lockedUntil).toBeNull()

      expect((await login(request, user.email, wrongPassword, tenantId)).status()).toBe(401)
      const relockedState = await readUserLockState(user.id)
      expect(relockedState.failedLoginAttempts).toBe(5)
      expect(relockedState.lockedUntil?.getTime() ?? 0).toBeGreaterThan(Date.now())
      expect((await login(request, user.email, user.password, tenantId)).status()).toBe(401)

      // 4. Admin unlock (lockedUntil: null) clears failed_login_attempts so one wrong password does not re-lock
      const beforeUnlockRes = await apiRequest(request, 'GET', `/api/customer_accounts/admin/users/${user.id}`, {
        token: adminToken,
      })
      expect(beforeUnlockRes.status()).toBe(200)
      const beforeUnlock = await readJsonSafe<AdminUserDetail>(beforeUnlockRes)
      expect(beforeUnlock?.updatedAt).toBeTruthy()

      const unlockRes = await apiRequest(request, 'PUT', `/api/customer_accounts/admin/users/${user.id}`, {
        token: adminToken,
        headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: beforeUnlock!.updatedAt! },
        data: { lockedUntil: null },
      })
      expect(unlockRes.status()).toBe(200)

      const detailRes = await apiRequest(request, 'GET', `/api/customer_accounts/admin/users/${user.id}`, {
        token: adminToken,
      })
      expect(detailRes.status()).toBe(200)
      const detail = await readJsonSafe<AdminUserDetail>(detailRes)
      expect(detail?.lockedUntil ?? null).toBeNull()

      const afterUnlock = await readUserLockState(user.id)
      expect(afterUnlock.failedLoginAttempts).toBe(0)
      expect(afterUnlock.lockedUntil).toBeNull()

      expect((await login(request, user.email, wrongPassword, tenantId)).status()).toBe(401)
      const afterUnlockOneWrong = await readUserLockState(user.id)
      expect(afterUnlockOneWrong.failedLoginAttempts).toBe(1)
      expect(afterUnlockOneWrong.lockedUntil).toBeNull()

      expect((await login(request, user.email, user.password, tenantId)).status()).toBe(200)
    } finally {
      await deleteCustomerUserFixture(request, adminToken, userId)
    }
  })
})
