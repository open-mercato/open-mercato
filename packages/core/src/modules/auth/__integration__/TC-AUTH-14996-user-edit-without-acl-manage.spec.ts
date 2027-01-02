import { expect, test } from '@playwright/test'
import { randomInt } from 'node:crypto'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
  setUserAclVisibility,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

/**
 * TC-AUTH-14996: Editing a user with `auth.users.edit` and without `auth.acl.manage` (#14996)
 *
 * Verifies:
 * 1. An editor whose role grants `auth.users.list`, `auth.users.edit`, `auth.roles.list`,
 *    and `directory.organizations.view` — but NOT `auth.acl.manage` — can open
 *    `/backend/users/<id>/edit`, update the display name, and save without triggering
 *    `GET /api/auth/users/acl`, `GET /api/auth/features`, or `PUT /api/auth/users/acl`.
 * 2. Any pre-existing custom ACL on the edited user stays untouched after the save.
 * 3. Security invariant: direct `GET /api/auth/users/acl` and `PUT /api/auth/users/acl`
 *    requests by that same editor are still strictly rejected with 403 (`auth.acl.manage`).
 */
test.describe('TC-AUTH-14996: edit user form without auth.acl.manage', () => {
  test('saves user details without submitting ACL data and keeps backend ACL route 403', async ({ page, request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const { organizationId } = getTokenContext(superadminToken)
    const stamp = `${Date.now()}-${randomInt(1_000_000)}`
    const password = `StrongSecret!${stamp}`
    const actorEmail = `qa-tc-auth-14996-actor-${stamp}@example.com`
    const targetEmail = `qa-tc-auth-14996-target-${stamp}@example.com`
    const initialTargetName = `Target Initial ${stamp}`
    const updatedTargetName = `Target Updated ${stamp}`

    let editorRoleId: string | null = null
    let actorUserId: string | null = null
    let targetUserId: string | null = null

    try {
      editorRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-user-editor-no-acl-${stamp}`,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: editorRoleId,
        features: [
          'auth.users.list',
          'auth.users.edit',
          'auth.roles.list',
          'directory.organizations.view',
        ],
      })

      actorUserId = await createUserFixture(request, superadminToken, {
        email: actorEmail,
        password,
        organizationId,
        roles: [editorRoleId],
        name: `QA Editor No ACL ${stamp}`,
      })
      targetUserId = await createUserFixture(request, superadminToken, {
        email: targetEmail,
        password,
        organizationId,
        roles: [],
        name: initialTargetName,
      })

      // Seed a pre-existing custom ACL override on the target user (within the
      // actor's grant ceiling so PUT /api/auth/users is authorized) so we also
      // prove saving from a user without `auth.acl.manage` leaves it intact.
      await setUserAclVisibility(request, superadminToken, {
        userId: targetUserId,
        features: ['auth.users.list'],
        organizations: [organizationId],
      })

      const actorToken = await getAuthToken(request, actorEmail, password)

      // Security invariant: backend MUST still strictly reject unauthorized ACL reads/writes.
      const directAclGet = await apiRequest(
        request,
        'GET',
        `/api/auth/users/acl?userId=${encodeURIComponent(targetUserId)}`,
        { token: actorToken },
      )
      expect(directAclGet.status(), 'GET /api/auth/users/acl without auth.acl.manage must return 403').toBe(403)

      const directAclPut = await apiRequest(request, 'PUT', '/api/auth/users/acl', {
        token: actorToken,
        data: {
          userId: targetUserId,
          features: ['auth.users.edit'],
          organizations: null,
        },
      })
      expect(directAclPut.status(), 'PUT /api/auth/users/acl without auth.acl.manage must return 403').toBe(403)
      const directAclPutBody = await readJsonSafe<{ requiredFeatures?: string[]; error?: string }>(directAclPut)
      expect(directAclPutBody?.requiredFeatures ?? []).toContain('auth.acl.manage')

      // Track every ACL/features request fired while loading and saving the Edit User page.
      const aclRequests: Array<{ method: string; url: string }> = []
      const userPutStatuses: number[] = []
      page.on('request', (req) => {
        const pathname = new URL(req.url()).pathname
        if (pathname === '/api/auth/users/acl' || pathname === '/api/auth/features') {
          aclRequests.push({ method: req.method(), url: pathname })
        }
      })
      page.on('response', (res) => {
        const pathname = new URL(res.url()).pathname
        if (pathname === '/api/auth/users' && res.request().method() === 'PUT') {
          userPutStatuses.push(res.status())
        }
      })

      await setAuthSessionCookies(page, actorToken, { locale: 'en' })
      await page.goto(`/backend/users/${encodeURIComponent(targetUserId)}/edit`, { waitUntil: 'domcontentloaded' })

      const nameField = page.locator('[data-crud-field-id="name"] input').first()
      await expect(nameField).toBeVisible()
      await expect(nameField).toHaveValue(initialTargetName)

      // The Access (ACL) section must not mount for an editor lacking auth.acl.manage.
      await expect(page.getByText('Override permissions for this user only')).toHaveCount(0)
      await expect(page.locator('#isSuperAdmin')).toHaveCount(0)
      expect(aclRequests, 'no ACL or feature-catalog requests should fire on load').toEqual([])

      await nameField.fill(updatedTargetName)
      const saveButton = page.getByRole('button', { name: /^Save$/i }).first()
      await expect(saveButton).toBeVisible()
      await saveButton.click()

      await page.waitForURL(/\/backend\/users(?:\?|$)/, { timeout: 15_000 })

      expect(aclRequests, 'saving the form must never call /api/auth/users/acl or /api/auth/features').toEqual([])
      expect(userPutStatuses, 'PUT /api/auth/users must succeed with 200').toContain(200)

      // Verify the display name actually persisted in the backend.
      const userAfterSaveRes = await apiRequest(
        request,
        'GET',
        `/api/auth/users?id=${encodeURIComponent(targetUserId)}&page=1&pageSize=1`,
        { token: superadminToken },
      )
      expect(userAfterSaveRes.status()).toBe(200)
      const userAfterSaveBody = await readJsonSafe<{ items?: Array<{ name?: string | null }> }>(userAfterSaveRes)
      expect(userAfterSaveBody?.items?.[0]?.name).toBe(updatedTargetName)

      // Verify the target user's pre-existing custom ACL override stayed intact.
      const aclAfterSaveRes = await apiRequest(
        request,
        'GET',
        `/api/auth/users/acl?userId=${encodeURIComponent(targetUserId)}`,
        { token: superadminToken },
      )
      expect(aclAfterSaveRes.status()).toBe(200)
      const aclAfterSave = await readJsonSafe<{
        hasCustomAcl?: boolean
        features?: string[]
        organizations?: string[] | null
      }>(aclAfterSaveRes)
      expect(aclAfterSave?.hasCustomAcl).toBe(true)
      expect(aclAfterSave?.features).toEqual(['auth.users.list'])
      expect(aclAfterSave?.organizations).toEqual([organizationId])
    } finally {
      await deleteUserIfExists(request, superadminToken, targetUserId)
      await deleteUserIfExists(request, superadminToken, actorUserId)
      await deleteRoleIfExists(request, superadminToken, editorRoleId)
    }
  })

  test('keeps the Access section available for an administrator with auth.acl.manage', async ({ page, request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const { organizationId } = getTokenContext(adminToken)
    const stamp = `${Date.now()}-${randomInt(1_000_000)}`
    const password = `StrongSecret!${stamp}`
    const targetEmail = `qa-tc-auth-14996-admin-target-${stamp}@example.com`
    const initialTargetName = `Admin Target Initial ${stamp}`
    const updatedTargetName = `Admin Target Updated ${stamp}`

    let targetUserId: string | null = null

    try {
      targetUserId = await createUserFixture(request, adminToken, {
        email: targetEmail,
        password,
        organizationId,
        roles: [],
        name: initialTargetName,
      })

      const aclPutRequests: string[] = []
      page.on('request', (req) => {
        if (new URL(req.url()).pathname === '/api/auth/users/acl' && req.method() === 'PUT') {
          aclPutRequests.push(req.url())
        }
      })

      await setAuthSessionCookies(page, adminToken, { locale: 'en' })
      await page.goto(`/backend/users/${encodeURIComponent(targetUserId)}/edit`, { waitUntil: 'domcontentloaded' })

      const nameField = page.locator('[data-crud-field-id="name"] input').first()
      await expect(nameField).toBeVisible()
      await expect(nameField).toHaveValue(initialTargetName)

      // Administrator holding auth.acl.manage still sees the Access section load.
      await expect(page.locator('#overrideAcl')).toBeVisible({ timeout: 15_000 })

      // Saving display name without touching ACL still skips PUT /api/auth/users/acl (#8714).
      await nameField.fill(updatedTargetName)
      await page.getByRole('button', { name: /^Save$/i }).first().click()
      await page.waitForURL(/\/backend\/users(?:\?|$)/, { timeout: 15_000 })

      expect(aclPutRequests, 'untouched ACL panel should not PUT /api/auth/users/acl').toEqual([])

      const userAfterSaveRes = await apiRequest(
        request,
        'GET',
        `/api/auth/users?id=${encodeURIComponent(targetUserId)}&page=1&pageSize=1`,
        { token: adminToken },
      )
      expect(userAfterSaveRes.status()).toBe(200)
      const userAfterSaveBody = await readJsonSafe<{ items?: Array<{ name?: string | null }> }>(userAfterSaveRes)
      expect(userAfterSaveBody?.items?.[0]?.name).toBe(updatedTargetName)
    } finally {
      await deleteUserIfExists(request, adminToken, targetUserId)
    }
  })
})
