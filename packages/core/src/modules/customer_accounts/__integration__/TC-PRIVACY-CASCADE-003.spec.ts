import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createCustomerRoleFixture,
  createCustomerUserFixture,
  deleteCustomerRoleFixture,
  deleteCustomerUserFixture,
  portalCookieHeaders,
  portalLogin,
  uniqueSuffix,
} from '@open-mercato/core/helpers/integration/customerAccountsFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { hashForLookup, isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'

/**
 * TC-PRIVACY-CASCADE-003: Deleting a portal user through the admin API anonymizes
 * contact fields, nulls credentials, revokes sessions, preserves isolation for other
 * users, and allows a fresh account to register with the old email.
 *
 * Source: .ai/specs/GDPR/2026-11-16-privacy-coverage.md (Phase 1 / Integration Coverage)
 */

type CustomerUserRow = {
  id: string
  email: string
  email_hash: string
  password_hash: string | null
  display_name: string
  is_active: boolean
  deleted_at: Date | null
  anonymized_at: Date | null
  sessions_revoked_at: Date | null
  person_entity_id: string | null
  failed_login_attempts: number
  locked_until: Date | null
}

async function readCustomerUserRow(userId: string): Promise<CustomerUserRow | null> {
  return withClient(async (client) => {
    const result = await client.query<CustomerUserRow>(
      `select id, email, email_hash, password_hash, display_name, is_active,
              deleted_at, anonymized_at, sessions_revoked_at, person_entity_id,
              failed_login_attempts, locked_until
       from customer_users
       where id = $1`,
      [userId],
    )
    return result.rows[0] ?? null
  })
}

async function countUserChildren(userId: string) {
  return withClient(async (client) => {
    const [sessions, roles, acls, verifications, resets] = await Promise.all([
      client.query<{ count: string }>('select count(*)::text as count from customer_user_sessions where user_id = $1', [userId]),
      client.query<{ count: string }>('select count(*)::text as count from customer_user_roles where user_id = $1', [userId]),
      client.query<{ count: string }>('select count(*)::text as count from customer_user_acls where user_id = $1', [userId]),
      client.query<{ count: string }>('select count(*)::text as count from customer_user_email_verifications where user_id = $1', [userId]),
      client.query<{ count: string }>('select count(*)::text as count from customer_user_password_resets where user_id = $1', [userId]),
    ])
    return {
      sessions: Number(sessions.rows[0]?.count ?? 0),
      roles: Number(roles.rows[0]?.count ?? 0),
      acls: Number(acls.rows[0]?.count ?? 0),
      verifications: Number(verifications.rows[0]?.count ?? 0),
      resets: Number(resets.rows[0]?.count ?? 0),
    }
  })
}

async function cleanupFixtureUsers(userIds: Array<string | null>): Promise<void> {
  const ids = userIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
  if (ids.length === 0) return
  await withClient(async (client) => {
    await client.query('delete from customer_user_sessions where user_id = any($1::uuid[])', [ids])
    await client.query('delete from customer_user_email_verifications where user_id = any($1::uuid[])', [ids])
    await client.query('delete from customer_user_password_resets where user_id = any($1::uuid[])', [ids])
    await client.query('delete from customer_user_roles where user_id = any($1::uuid[])', [ids])
    await client.query('delete from customer_user_acls where user_id = any($1::uuid[])', [ids])
    await client.query('delete from customer_users where id = any($1::uuid[])', [ids])
  })
}

test.describe('TC-PRIVACY-CASCADE-003: admin portal user delete anonymizes and frees old email', () => {
  test('anonymizes email/name, nulls password hash, revokes sessions, isolates control user, and allows old email re-registration', async ({ request }) => {
    const suffix = uniqueSuffix()
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId, organizationId } = getTokenContext(adminToken)

    let roleId: string | null = null
    let targetUserId: string | null = null
    let controlUserId: string | null = null
    let reregisteredUserId: string | null = null

    try {
      const role = await createCustomerRoleFixture(request, adminToken)
      roleId = role.id

      const targetEmail = `qa-privacy-cascade-003-${suffix}@test.local`
      const targetDisplayName = `Privacy Cascade Target ${suffix}`
      const targetUser = await createCustomerUserFixture(request, adminToken, {
        email: targetEmail,
        displayName: targetDisplayName,
        roleIds: [role.id],
      })
      targetUserId = targetUser.id

      const controlUser = await createCustomerUserFixture(request, adminToken, {
        email: `qa-privacy-cascade-003-ctrl-${suffix}@test.local`,
        displayName: `Privacy Cascade Control ${suffix}`,
        roleIds: [role.id],
      })
      controlUserId = controlUser.id

      const targetSession = await portalLogin(request, {
        email: targetUser.email,
        password: targetUser.password,
        tenantId,
      })
      const controlSession = await portalLogin(request, {
        email: controlUser.email,
        password: controlUser.password,
        tenantId,
      })

      const targetProfileBefore = await request.get('/api/customer_accounts/portal/profile', {
        headers: portalCookieHeaders(targetSession),
      })
      expect(targetProfileBefore.status(), 'target portal session should work before delete').toBe(200)

      const controlProfileBefore = await request.get('/api/customer_accounts/portal/profile', {
        headers: portalCookieHeaders(controlSession),
      })
      expect(controlProfileBefore.status(), 'control portal session should work before delete').toBe(200)

      const beforeRow = await readCustomerUserRow(targetUser.id)
      expect(beforeRow).not.toBeNull()
      expect(beforeRow!.password_hash).toBeTruthy()
      expect((await countUserChildren(targetUser.id)).sessions).toBe(1)

      const deleteRes = await apiRequest(request, 'DELETE', `/api/customer_accounts/admin/users/${targetUser.id}`, {
        token: adminToken,
      })
      expect(deleteRes.status(), 'admin DELETE should succeed').toBe(200)
      await expect(deleteRes.json()).resolves.toMatchObject({ ok: true })

      // 1. Deleted user session and credentials no longer authenticate; admin detail returns 404.
      const targetProfileAfter = await request.get('/api/customer_accounts/portal/profile', {
        headers: portalCookieHeaders(targetSession),
      })
      expect(targetProfileAfter.status(), 'revoked portal session must be rejected').toBe(401)

      const reloginRes = await request.post('/api/customer_accounts/login', {
        data: { email: targetUser.email, password: targetUser.password, tenantId },
        headers: { 'Content-Type': 'application/json' },
      })
      expect(reloginRes.status(), 'login with old credentials must fail after delete').toBe(401)

      const detailAfterDelete = await apiRequest(request, 'GET', `/api/customer_accounts/admin/users/${targetUser.id}`, {
        token: adminToken,
      })
      expect(detailAfterDelete.status(), 'deleted portal user should not be returned by admin detail').toBe(404)

      // 2. Database row is anonymized, credentials nulled, and child auth rows removed.
      const afterRow = await readCustomerUserRow(targetUser.id)
      expect(afterRow).not.toBeNull()
      const expectedPlaceholderEmail = `erased+${targetUser.id}@erased.invalid`
      expect(afterRow!.deleted_at).toBeInstanceOf(Date)
      expect(afterRow!.anonymized_at).toBeInstanceOf(Date)
      expect(afterRow!.sessions_revoked_at).toBeInstanceOf(Date)
      expect(afterRow!.is_active).toBe(false)
      expect(afterRow!.password_hash).toBeNull()
      expect(afterRow!.person_entity_id).toBeNull()
      expect(afterRow!.failed_login_attempts).toBe(0)
      expect(afterRow!.locked_until).toBeNull()
      expect(afterRow!.email_hash).toBe(hashForLookup(expectedPlaceholderEmail))
      expect(afterRow!.email_hash).not.toBe(beforeRow!.email_hash)
      const storedEmail = afterRow!.email
      const storedDisplayName = afterRow!.display_name
      expect(storedEmail).not.toContain(targetEmail)
      expect(storedDisplayName).not.toContain(targetDisplayName)
      if (!isEncryptedPayloadShape(storedEmail as unknown)) {
        expect(storedEmail).toBe(expectedPlaceholderEmail)
      }
      if (!isEncryptedPayloadShape(storedDisplayName as unknown)) {
        expect(storedDisplayName).toBe('Anonymized user')
      }

      expect(await countUserChildren(targetUser.id)).toEqual({
        sessions: 0,
        roles: 0,
        acls: 0,
        verifications: 0,
        resets: 0,
      })

      // 3. Positive isolation control: the sibling portal user and its session remain intact.
      const controlProfileAfter = await request.get('/api/customer_accounts/portal/profile', {
        headers: portalCookieHeaders(controlSession),
      })
      expect(controlProfileAfter.status(), 'control portal session must remain valid').toBe(200)
      const controlRow = await readCustomerUserRow(controlUser.id)
      expect(controlRow).not.toBeNull()
      expect(controlRow!.deleted_at).toBeNull()
      expect(controlRow!.anonymized_at).toBeNull()
      expect(controlRow!.is_active).toBe(true)
      expect(controlRow!.password_hash).toBeTruthy()
      expect((await countUserChildren(controlUser.id)).sessions).toBe(1)

      // 4. A brand-new account can register with the old email address.
      const reregisterDisplayName = `Re-registered Portal User ${suffix}`
      const signupRes = await request.post('/api/customer_accounts/signup', {
        data: {
          email: targetEmail,
          displayName: reregisterDisplayName,
          tenantId,
          organizationId,
        },
        headers: { 'Content-Type': 'application/json' },
      })
      expect(signupRes.status(), 'signup with old email should be accepted').toBe(202)
      await expect(signupRes.json()).resolves.toMatchObject({ ok: true })

      const listRes = await apiRequest(
        request,
        'GET',
        `/api/customer_accounts/admin/users?search=${encodeURIComponent(targetEmail)}`,
        { token: adminToken },
      )
      expect(listRes.status()).toBe(200)
      const listBody = await readJsonSafe<{
        items?: Array<{ id: string; email: string; displayName: string }>
      }>(listRes)
      const reregistered = listBody?.items?.find((item) => item.email === targetEmail)
      reregisteredUserId = expectId(reregistered?.id, 're-registered account should appear in admin users list')
      expect(reregisteredUserId, 're-registration must create a new account row').not.toBe(targetUser.id)
      expect(reregistered?.displayName).toBe(reregisterDisplayName)

      const newRow = await readCustomerUserRow(reregisteredUserId)
      expect(newRow).not.toBeNull()
      expect(newRow!.deleted_at).toBeNull()
      expect(newRow!.anonymized_at).toBeNull()
      expect(newRow!.email_hash).toBe(hashForLookup(targetEmail))
    } finally {
      await deleteCustomerUserFixture(request, adminToken, reregisteredUserId)
      await deleteCustomerUserFixture(request, adminToken, controlUserId)
      await cleanupFixtureUsers([reregisteredUserId, controlUserId, targetUserId])
      await deleteCustomerRoleFixture(request, adminToken, roleId)
    }
  })
})
