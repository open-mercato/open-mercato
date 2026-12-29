import { expect, test, type BrowserContext } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { login, setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import {
  createOrganizationInDb,
  deleteOrganizationInDb,
  deleteUserAclInDb,
  setUserAclInDb,
  withClient,
} from '@open-mercato/core/helpers/integration/dbFixtures'
import {
  apiRequestWithSelectedOrg,
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { ENTERPRISE_GDPR_NOTICE_ACK_COOKIE } from '@open-mercato/shared/lib/enterprise/gdpr-warning'
import { computeConsentIntegrityHash } from '@open-mercato/core/modules/auth/lib/consentIntegrity'
import {
  cleanupConsentDataForUser,
  uniqueStamp,
  withConsentLogService,
} from './helpers/consentFixtures'

export const integrationMeta = { optionalModules: ['security'] }

/**
 * TC-AUTH-046: GET /api/auth/users/consents (additive document fields + legacy v1 stability),
 * GET /api/auth/users/consents/events (pagination, cev1 verification, strict tenant/org scoping
 * incl. 403 branch), and UserConsentsPanel lazy Consent history expansion in the UI.
 */
test.describe('TC-AUTH-046: Consent events API, legacy v1 stability, org scoping, and UserConsentsPanel UI', () => {
  test.beforeAll(async () => {
    await withConsentLogService(async () => undefined)
  })

  test('verifies additive consent fields, legacy v1 hash stability, paginated events, 403 org scoping, and UI history', async ({ browser, page, request, baseURL }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const { tenantId, organizationId } = getTokenContext(superadminToken)
    const stamp = uniqueStamp()
    const password = 'StrongSecret123!'
    const restrictedEmail = `qa-tc-auth-046-restricted-${stamp}@example.test`
    const homeOnlyAdminEmail = `qa-tc-auth-046-home-only-${stamp}@example.test`
    const nonHomeAdminEmail = `qa-tc-auth-046-non-home-edit-${stamp}@example.test`
    const otherOrgTargetEmail = `qa-tc-auth-046-other-target-${stamp}@example.test`

    let targetUserId: string | null = null
    let otherOrgTargetUserId: string | null = null
    let restrictedUserId: string | null = null
    let restrictedRoleId: string | null = null
    let homeOnlyAdminUserId: string | null = null
    let nonHomeAdminUserId: string | null = null
    let homeEditRoleId: string | null = null
    let targetOrgOtherRoleId: string | null = null
    let otherOrgId: string | null = null
    const recordedSubjectRefs: string[] = []
    const acknowledgeGdprNotice = (context: BrowserContext = page.context()) => context.addCookies([{
      name: ENTERPRISE_GDPR_NOTICE_ACK_COOKIE,
      value: 'ack',
      url: baseURL ?? 'http://localhost:3000',
      sameSite: 'Lax',
    }])

    try {
      targetUserId = await createUserFixture(request, superadminToken, {
        email: `qa-tc-auth-046-target-${stamp}@example.test`,
        password,
        organizationId,
        roles: [],
        name: `QA Consent Target ${stamp}`,
      })

      // 1. Insert a legacy v1 user_consents row directly to verify backward-compatible v1 verification.
      const legacyGrantedAt = new Date('2026-01-15T10:00:00.000Z')
      const legacyHash = computeConsentIntegrityHash({
        userId: targetUserId,
        consentType: 'privacy',
        isGranted: true,
        grantedAt: legacyGrantedAt,
        withdrawnAt: null,
        source: 'legacy_signup',
        ipAddress: '203.0.113.10',
      })
      await withClient(async (client) => {
        await client.query(
          `insert into user_consents
             (id, user_id, tenant_id, organization_id, consent_type, is_granted, granted_at, source, ip_address, integrity_hash, created_at)
           values (gen_random_uuid(), $1, $2, $3, 'privacy', true, $4, 'legacy_signup', '203.0.113.10', $5, now())`,
          [targetUserId, tenantId, organizationId, legacyGrantedAt, legacyHash],
        )
      })

      // 2. Record two v2/cev1 consent events through ConsentLogService (terms + marketing_email).
      const docHash = `sha256:${'a'.repeat(64)}`
      const rec1 = await withConsentLogService((svc) =>
        svc.record({
          userId: targetUserId!,
          tenantId,
          organizationId,
          consentType: 'terms',
          action: 'granted',
          source: 'onboarding',
          ipAddress: '198.51.100.42',
          document: {
            kind: 'terms',
            version: 3,
            contentHash: docHash,
          },
          idempotencyKey: `tc-auth-046:${stamp}:terms`,
        }),
      )
      recordedSubjectRefs.push(rec1.subjectRef)

      const rec2 = await withConsentLogService((svc) =>
        svc.record({
          userId: targetUserId!,
          tenantId,
          organizationId,
          consentType: 'marketing_email',
          action: 'granted',
          source: 'onboarding',
          ipAddress: '198.51.100.42',
          idempotencyKey: `tc-auth-046:${stamp}:marketing`,
        }),
      )
      recordedSubjectRefs.push(rec2.subjectRef)

      // 3. GET /api/auth/users/consents -> includes legacy v1 row (integrityValid: true) + additive document fields on terms.
      const consentsRes = await apiRequest(
        request,
        'GET',
        `/api/auth/users/consents?userId=${encodeURIComponent(targetUserId)}`,
        { token: superadminToken },
      )
      expect(consentsRes.status()).toBe(200)
      const consentsBody = await readJsonSafe<{
        ok?: boolean
        items?: Array<{
          consentType: string
          integrityValid: boolean
          documentKind?: string | null
          documentVersion?: number | null
          documentContentHash?: string | null
        }>
      }>(consentsRes)
      expect(consentsBody?.ok).toBe(true)
      const legacyItem = consentsBody?.items?.find((i) => i.consentType === 'privacy')
      expect(legacyItem?.integrityValid, 'legacy v1 consent row must still verify').toBe(true)

      const termsItem = consentsBody?.items?.find((i) => i.consentType === 'terms')
      expect(termsItem).toMatchObject({
        consentType: 'terms',
        integrityValid: true,
        documentKind: 'terms',
        documentVersion: 3,
        documentContentHash: docHash,
      })

      // 4. GET /api/auth/users/consents/events -> pagination + cev1 integrityValid.
      const eventsPage1 = await apiRequest(
        request,
        'GET',
        `/api/auth/users/consents/events?userId=${encodeURIComponent(targetUserId)}&page=1&pageSize=1`,
        { token: superadminToken },
      )
      expect(eventsPage1.status()).toBe(200)
      const page1Body = await readJsonSafe<{
        ok?: boolean
        total?: number
        page?: number
        pageSize?: number
        items?: Array<{
          consentType: string
          action: string
          integrityValid: boolean
          documentVersion?: number | null
        }>
      }>(eventsPage1)
      expect(page1Body?.ok).toBe(true)
      expect(page1Body?.total).toBe(2)
      expect(page1Body?.items).toHaveLength(1)
      expect(page1Body?.items?.[0]?.integrityValid).toBe(true)

      const eventsPage2 = await apiRequest(
        request,
        'GET',
        `/api/auth/users/consents/events?userId=${encodeURIComponent(targetUserId)}&page=2&pageSize=1`,
        { token: superadminToken },
      )
      expect(eventsPage2.status()).toBe(200)
      const page2Body = await readJsonSafe<{ items?: Array<{ integrityValid: boolean }> }>(eventsPage2)
      expect(page2Body?.items).toHaveLength(1)
      expect(page2Body?.items?.[0]?.integrityValid).toBe(true)

      // 5. Strict org scoping: user with auth.users.edit restricted to a DIFFERENT org gets 403.
      otherOrgId = await createOrganizationInDb({ name: `QA Other Org ${stamp}`, tenantId })
      restrictedRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-tc-auth-046-role-${stamp}`,
        tenantId,
      })
      restrictedUserId = await createUserFixture(request, superadminToken, {
        email: restrictedEmail,
        password,
        organizationId: otherOrgId,
        roles: [restrictedRoleId],
        name: 'QA Restricted Admin',
      })
      await setUserAclInDb({
        userId: restrictedUserId,
        tenantId,
        features: ['auth.users.edit', 'security.profile.view'],
        organizations: [otherOrgId],
      })
      const restrictedToken = await withCredentialIsolatedRequest((ctx) =>
        getAuthToken(ctx, restrictedEmail, password),
      )

      const crossOrgEvents = await apiRequest(
        request,
        'GET',
        `/api/auth/users/consents/events?userId=${encodeURIComponent(targetUserId)}`,
        { token: restrictedToken },
      )
      expect(crossOrgEvents.status(), 'actor restricted to another org must receive 403').toBe(403)

      const crossOrgWithdrawal = await apiRequest(request, 'POST', '/api/auth/users/consents/withdrawal', {
        token: restrictedToken,
        data: { userId: targetUserId },
      })
      expect(crossOrgWithdrawal.status()).toBe(403)

      // 5b. Regression (#14642): caller with auth.users.edit ONLY in their home org (otherOrgId)
      // and a different non-edit role in the target's org (organizationId) must get 403 when
      // selecting the target's org and attempting to withdraw the target's marketing consent.
      homeEditRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-tc-auth-046-home-edit-${stamp}`,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: homeEditRoleId,
        features: ['auth.users.edit'],
        organizations: [otherOrgId],
      })
      targetOrgOtherRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-tc-auth-046-target-view-${stamp}`,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: targetOrgOtherRoleId,
        features: ['auth.users.list'],
        organizations: [organizationId],
      })
      homeOnlyAdminUserId = await createUserFixture(request, superadminToken, {
        email: homeOnlyAdminEmail,
        password,
        organizationId: otherOrgId,
        roles: [homeEditRoleId, targetOrgOtherRoleId],
        name: 'QA Home-Only Admin',
      })
      const homeOnlyAdminToken = await withCredentialIsolatedRequest((ctx) =>
        getAuthToken(ctx, homeOnlyAdminEmail, password),
      )

      const homeOnlyCrossOrgWithdrawal = await apiRequestWithSelectedOrg(
        request,
        'POST',
        '/api/auth/users/consents/withdrawal',
        {
          token: homeOnlyAdminToken,
          selectedOrgId: organizationId,
          data: { userId: targetUserId },
        },
      )
      expect(
        homeOnlyCrossOrgWithdrawal.status(),
        'caller with auth.users.edit only in home org must receive 403 for target in selected org',
      ).toBe(403)

      const consentsAfterDenied = await apiRequest(
        request,
        'GET',
        `/api/auth/users/consents?userId=${encodeURIComponent(targetUserId)}`,
        { token: superadminToken },
      )
      expect(consentsAfterDenied.status()).toBe(200)
      const consentsAfterDeniedBody = await readJsonSafe<{
        items?: Array<{ consentType: string; isGranted: boolean }>
      }>(consentsAfterDenied)
      expect(
        consentsAfterDeniedBody?.items?.find((i) => i.consentType === 'marketing_email')?.isGranted,
        'marketing_email consent must remain granted after 403 withdrawal attempt',
      ).toBe(true)

      const eventsAfterDenied = await apiRequest(
        request,
        'GET',
        `/api/auth/users/consents/events?userId=${encodeURIComponent(targetUserId)}`,
        { token: superadminToken },
      )
      expect(eventsAfterDenied.status()).toBe(200)
      const eventsAfterDeniedBody = await readJsonSafe<{
        total?: number
        items?: Array<{ action: string }>
      }>(eventsAfterDenied)
      expect(eventsAfterDeniedBody?.total).toBe(2)
      expect(
        eventsAfterDeniedBody?.items?.some((item) => item.action === 'withdrawn'),
        'no withdrawn consent event may be recorded after 403 withdrawal attempt',
      ).toBe(false)

      // 5c. Positive counterpart: caller whose home org (organizationId) lacks auth.users.edit
      // but holds auth.users.edit in otherOrgId can withdraw a target in otherOrgId when selected.
      otherOrgTargetUserId = await createUserFixture(request, superadminToken, {
        email: otherOrgTargetEmail,
        password,
        organizationId: otherOrgId,
        roles: [],
        name: `QA Other Org Consent Target ${stamp}`,
      })
      const otherOrgGrant = await withConsentLogService((svc) => svc.record({
        userId: otherOrgTargetUserId!,
        tenantId,
        organizationId: otherOrgId,
        consentType: 'marketing_email',
        action: 'granted',
        idempotencyKey: `tc-auth-046:${stamp}:other-org-target`,
      }))
      recordedSubjectRefs.push(otherOrgGrant.subjectRef)
      nonHomeAdminUserId = await createUserFixture(request, superadminToken, {
        email: nonHomeAdminEmail,
        password,
        organizationId,
        roles: [homeEditRoleId, targetOrgOtherRoleId],
        name: 'QA Non-Home Edit Admin',
      })
      const nonHomeAdminToken = await withCredentialIsolatedRequest((ctx) =>
        getAuthToken(ctx, nonHomeAdminEmail, password),
      )
      const nonHomeAllowedWithdrawal = await apiRequestWithSelectedOrg(
        request,
        'POST',
        '/api/auth/users/consents/withdrawal',
        {
          token: nonHomeAdminToken,
          selectedOrgId: otherOrgId,
          data: { userId: otherOrgTargetUserId },
        },
      )
      expect(
        nonHomeAllowedWithdrawal.status(),
        'caller with auth.users.edit in selected non-home org must succeed with 200',
      ).toBe(200)
      expect(await nonHomeAllowedWithdrawal.json()).toEqual({ isGranted: false })
      const otherOrgTargetEvents = await apiRequest(
        request,
        'GET',
        `/api/auth/users/consents/events?userId=${encodeURIComponent(otherOrgTargetUserId)}`,
        { token: superadminToken },
      )
      expect(otherOrgTargetEvents.status()).toBe(200)
      expect(await otherOrgTargetEvents.json()).toMatchObject({
        items: expect.arrayContaining([expect.objectContaining({ action: 'withdrawn', source: 'admin' })]),
      })

      const selfGrant = await withConsentLogService((svc) => svc.record({
        userId: restrictedUserId!,
        tenantId,
        organizationId: otherOrgId,
        consentType: 'marketing_email',
        action: 'granted',
        idempotencyKey: `tc-auth-046:${stamp}:self`,
      }))
      recordedSubjectRefs.push(selfGrant.subjectRef)
      await setAuthSessionCookies(page, restrictedToken, { locale: 'en' })
      await acknowledgeGdprNotice()
      await page.goto('/backend/profile')
      const marketingSwitch = page.getByRole('switch', { name: /marketing email/i })
      await expect(marketingSwitch).toBeChecked()
      await marketingSwitch.click()
      await expect(marketingSwitch).not.toBeChecked()
      await expect(marketingSwitch).toBeDisabled()
      const selfHistory = await apiRequest(request, 'GET', `/api/auth/users/consents/events?userId=${restrictedUserId}`, {
        token: restrictedToken,
      })
      expect(await selfHistory.json()).toMatchObject({
        items: expect.arrayContaining([expect.objectContaining({ action: 'withdrawn', source: 'profile' })]),
      })
      // Use a clean browser context for the administrator. The restricted profile
      // can still complete client-side navigation after its withdrawal succeeds.
      // Reusing that live page for a different actor races with the login navigation.
      const adminContext = await browser.newContext({ baseURL })
      try {
        await acknowledgeGdprNotice(adminContext)
        const adminPage = await adminContext.newPage()

        // 6. UI verification: open user edit page, confirm version badge and lazy Consent history expansion.
        await login(adminPage, 'superadmin')
        await adminPage.goto(`/backend/users/${encodeURIComponent(targetUserId)}/edit`)

        const consentsTab = adminPage.getByRole('button', { name: /Consents/i })
        if ((await consentsTab.count()) > 0) {
          await consentsTab.first().click()
        }
        await expect(adminPage.getByText('Terms of Service')).toBeVisible()
        await expect(adminPage.getByText('terms v3').first()).toBeVisible()

        // Expand lazy Consent history CollapsibleSection.
        const historyToggle = adminPage.getByRole('button', { name: /Consent history/i })
        await expect(historyToggle).toBeVisible()
        await historyToggle.click()
        await expect(adminPage.getByText('Marketing Email').first()).toBeVisible()
        await adminPage.getByRole('button', { name: 'Record withdrawal' }).click()
        await expect(adminPage.getByRole('button', { name: 'Record withdrawal' })).toHaveCount(0)
        const adminHistory = await apiRequest(request, 'GET', `/api/auth/users/consents/events?userId=${targetUserId}`, {
          token: superadminToken,
        })
        expect(await adminHistory.json()).toMatchObject({
          items: expect.arrayContaining([expect.objectContaining({ action: 'withdrawn', source: 'admin' })]),
        })
      } finally {
        await adminContext.close()
      }
    } finally {
      await cleanupConsentDataForUser(targetUserId, recordedSubjectRefs)
      await cleanupConsentDataForUser(otherOrgTargetUserId, [])
      await cleanupConsentDataForUser(restrictedUserId, [])
      if (restrictedUserId) await deleteUserAclInDb(restrictedUserId).catch(() => undefined)
      await deleteUserIfExists(request, superadminToken, targetUserId).catch(() => undefined)
      await deleteUserIfExists(request, superadminToken, otherOrgTargetUserId).catch(() => undefined)
      await deleteUserIfExists(request, superadminToken, restrictedUserId).catch(() => undefined)
      await deleteUserIfExists(request, superadminToken, homeOnlyAdminUserId).catch(() => undefined)
      await deleteUserIfExists(request, superadminToken, nonHomeAdminUserId).catch(() => undefined)
      await deleteRoleIfExists(request, superadminToken, restrictedRoleId).catch(() => undefined)
      await deleteRoleIfExists(request, superadminToken, homeEditRoleId).catch(() => undefined)
      await deleteRoleIfExists(request, superadminToken, targetOrgOtherRoleId).catch(() => undefined)
      await deleteOrganizationInDb(otherOrgId).catch(() => undefined)
    }
  })
})
