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
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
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

    let targetUserId: string | null = null
    let restrictedUserId: string | null = null
    let restrictedRoleId: string | null = null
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
      await cleanupConsentDataForUser(restrictedUserId, [])
      if (restrictedUserId) await deleteUserAclInDb(restrictedUserId).catch(() => undefined)
      await deleteUserIfExists(request, superadminToken, targetUserId).catch(() => undefined)
      await deleteUserIfExists(request, superadminToken, restrictedUserId).catch(() => undefined)
      await deleteRoleIfExists(request, superadminToken, restrictedRoleId).catch(() => undefined)
      await deleteOrganizationInDb(otherOrgId).catch(() => undefined)
    }
  })
})
