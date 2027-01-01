import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { createCompanyFixture } from '@open-mercato/core/helpers/integration/crmFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  acquireRecordLock,
  cleanupCompany,
  forceReleaseRecordLock,
  getRecordLockSettings,
  releaseRecordLock,
  saveRecordLockSettings,
  type RecordLockSettings,
} from './helpers/recordLocks'

const RESOURCE_KIND = 'customers.company'

/**
 * TC-LOCK-FORCE-RELEASE-read-access: `POST /api/record_locks/force-release`
 * enforces target read access and organization scoping before releasing an
 * active lock (#13122).
 *
 * Self-contained: creates a company in org A, a second org B, and disposable
 * roles/users; cleans up all created fixtures and restores settings in finally.
 */
test.describe('TC-LOCK-FORCE-RELEASE-read-access: force-release requires target read access and organization scope', () => {
  test('denies unreadable or out-of-scope force-release with 404 while preserving the lock and allows authorized callers', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId, organizationId: orgA } = getTokenContext(adminToken)
    expectId(tenantId, 'Admin token should carry a tenantId')
    expectId(orgA, 'Admin token should carry an organizationId')

    const stamp = randomUUID().slice(0, 8)
    const password = `LockForce!9-${stamp}`

    let previousSettings: RecordLockSettings | null = null
    let settingsUpdated = false
    let companyId: string | null = null
    let lockToken: string | null = null
    let orgB: string | null = null
    let noReadRoleId: string | null = null
    let noReadUserId: string | null = null
    let orgBRoleId: string | null = null
    let orgBUserId: string | null = null
    let authorizedRoleId: string | null = null
    let authorizedUserId: string | null = null

    try {
      previousSettings = await getRecordLockSettings(request, superadminToken)
      const resourceAlreadyEnabled =
        previousSettings.enabledResources.length === 0
        || previousSettings.enabledResources.includes('*')
        || previousSettings.enabledResources.includes('customers.*')
        || previousSettings.enabledResources.includes(RESOURCE_KIND)
      if (!previousSettings.enabled || !previousSettings.allowForceUnlock || !resourceAlreadyEnabled) {
        await saveRecordLockSettings(request, superadminToken, {
          ...previousSettings,
          enabled: true,
          allowForceUnlock: true,
          enabledResources: Array.from(new Set([...previousSettings.enabledResources, RESOURCE_KIND])),
        })
        settingsUpdated = true
      }

      companyId = await createCompanyFixture(request, adminToken, `QA TC-LOCK-FORCE-RELEASE ${stamp}`)

      const acquired = await acquireRecordLock(request, adminToken, RESOURCE_KIND, companyId)
      expect(acquired.status, 'Holder should acquire company lock').toBe(200)
      expect(acquired.body?.ok).toBe(true)
      lockToken = (acquired.body?.lock as { token?: string | null } | null | undefined)?.token ?? null
      expect(lockToken, 'Acquired lock should include a token').toBeTruthy()

      const checkHolderHeartbeat = async () => {
        const heartbeat = await apiRequest(request, 'POST', '/api/record_locks/heartbeat', {
          token: adminToken,
          data: { resourceKind: RESOURCE_KIND, resourceId: companyId, token: lockToken },
        })
        expect(heartbeat.status(), 'Heartbeat should return 200').toBe(200)
        return readJsonSafe<{ ok?: boolean; expiresAt?: string | null }>(heartbeat)
      }

      // 1. Caller with record_locks.view + record_locks.force_release but NO customers.companies.view
      const noReadEmail = `qa-lock-fr-noread-${stamp}@example.test`
      noReadRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-lock-fr-noread-${stamp}`,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: noReadRoleId,
        organizations: [orgA],
        features: ['record_locks.view', 'record_locks.force_release'],
      })
      noReadUserId = await createUserFixture(request, superadminToken, {
        email: noReadEmail,
        password,
        organizationId: orgA,
        roles: [noReadRoleId],
      })
      const noReadToken = await getAuthToken(request, noReadEmail, password)

      const deniedNoRead = await forceReleaseRecordLock(request, noReadToken, RESOURCE_KIND, companyId)
      expect(deniedNoRead.status, 'Missing customers.companies.view must return 404').toBe(404)
      expect(deniedNoRead.body).toEqual({
        error: expect.any(String),
        code: 'record_not_found',
        allowForceUnlock: false,
        lock: null,
      })

      const missingTarget = await forceReleaseRecordLock(request, noReadToken, RESOURCE_KIND, randomUUID())
      expect(missingTarget.status, 'Nonexistent target must return 404').toBe(404)
      expect(missingTarget.body, 'Denied and missing responses must match').toEqual(deniedNoRead.body)

      const heartbeatAfterNoRead = await checkHolderHeartbeat()
      expect(heartbeatAfterNoRead?.ok).toBe(true)
      expect(typeof heartbeatAfterNoRead?.expiresAt, 'Holder lock must survive unauthorized force-release').toBe('string')

      // 2. Caller limited to org B attempting force-release on org A's company
      orgB = await createOrganizationFixture(request, superadminToken, {
        name: `QA TC-LOCK-FORCE-RELEASE Org B ${stamp}`,
        tenantId,
      })
      const orgBEmail = `qa-lock-fr-orgb-${stamp}@example.test`
      orgBRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-lock-fr-orgb-${stamp}`,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: orgBRoleId,
        organizations: [orgB],
        features: ['record_locks.view', 'record_locks.force_release', 'customers.companies.view'],
      })
      orgBUserId = await createUserFixture(request, superadminToken, {
        email: orgBEmail,
        password,
        organizationId: orgB,
        roles: [orgBRoleId],
      })
      const orgBToken = await getAuthToken(request, orgBEmail, password)

      const deniedOrgB = await forceReleaseRecordLock(request, orgBToken, RESOURCE_KIND, companyId)
      expect(deniedOrgB.status, 'Org B role must get 404 on org A company').toBe(404)
      expect(deniedOrgB.body).toEqual({
        error: expect.any(String),
        code: 'record_not_found',
        allowForceUnlock: false,
        lock: null,
      })

      const deniedRejectedSelection = await forceReleaseRecordLock(
        request,
        orgBToken,
        RESOURCE_KIND,
        companyId,
        undefined,
        { Cookie: `om_selected_org=${orgA}` },
      )
      expect(deniedRejectedSelection.status, 'Rejected org A selection must return 404').toBe(404)
      expect(deniedRejectedSelection.body).toEqual(deniedOrgB.body)

      const heartbeatAfterOrgB = await checkHolderHeartbeat()
      expect(heartbeatAfterOrgB?.ok).toBe(true)
      expect(typeof heartbeatAfterOrgB?.expiresAt, 'Holder lock must survive cross-org force-release').toBe('string')

      // 3. Authorized control in org A with record_locks.view + record_locks.force_release + customers.companies.view
      const authorizedEmail = `qa-lock-fr-auth-${stamp}@example.test`
      authorizedRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-lock-fr-auth-${stamp}`,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: authorizedRoleId,
        organizations: [orgA],
        features: ['record_locks.view', 'record_locks.force_release', 'customers.companies.view'],
      })
      authorizedUserId = await createUserFixture(request, superadminToken, {
        email: authorizedEmail,
        password,
        organizationId: orgA,
        roles: [authorizedRoleId],
      })
      const authorizedToken = await getAuthToken(request, authorizedEmail, password)

      const allowed = await forceReleaseRecordLock(
        request,
        authorizedToken,
        RESOURCE_KIND,
        companyId,
        'qa_force_release_read_access_control',
      )
      expect(allowed.status, 'Authorized caller must force-release with 200').toBe(200)
      expect(allowed.body).toEqual({
        ok: true,
        released: true,
        lock: null,
      })

      const heartbeatAfterRelease = await checkHolderHeartbeat()
      expect(heartbeatAfterRelease).toEqual({ ok: true, expiresAt: null })
      lockToken = null
    } finally {
      if (companyId && lockToken) {
        await releaseRecordLock(request, adminToken, RESOURCE_KIND, companyId, lockToken, 'cancelled').catch(() => undefined)
      }
      await cleanupCompany(request, adminToken, companyId)
      await deleteUserIfExists(request, superadminToken, authorizedUserId)
      await deleteRoleIfExists(request, superadminToken, authorizedRoleId)
      await deleteUserIfExists(request, superadminToken, orgBUserId)
      await deleteRoleIfExists(request, superadminToken, orgBRoleId)
      await deleteOrganizationIfExists(request, superadminToken, orgB)
      await deleteUserIfExists(request, superadminToken, noReadUserId)
      await deleteRoleIfExists(request, superadminToken, noReadRoleId)
      if (settingsUpdated && previousSettings) {
        await saveRecordLockSettings(request, superadminToken, previousSettings).catch(() => undefined)
      }
    }
  })
})
