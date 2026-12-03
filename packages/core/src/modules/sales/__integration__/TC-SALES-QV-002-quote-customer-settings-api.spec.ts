import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  expectOperation,
  skipIfUndoTestsDisabled,
  undoOk,
} from '@open-mercato/core/helpers/integration/undoHarness'
import {
  createStaffUserWithFeatures,
  deleteStaffUser,
  getQuoteCustomerSettings,
  putQuoteCustomerSettings,
  QUOTE_CUSTOMER_SETTINGS_PATH,
  readBody,
  saveQuoteCustomerSettings,
  scopeCookie,
  scopedApiRequest,
  type QuoteCustomerSettings,
  type StaffUserFixture,
  withQuoteCustomerSettings,
} from './helpers/quoteViews'

export const integrationMeta = { dependsOnModules: ['sales'] }

/**
 * TC-SALES-QV-002: quote customer settings API (`GET|PUT /api/sales/settings/quote-customer`).
 * Spec: .ai/specs/2026-12-02-sales-quote-view-tracking-and-pdf.md (API Contracts › Phase 1)
 *
 * Covers: GET/PUT round trip, enum and 30–1095 validation, https-only privacy URL,
 * `portalLinksEnabled: true` rejected before Phase 4, 403 without `sales.settings.manage`,
 * 409 on a stale `updatedAt`, undo restores the previous values, 400 under "All organizations"
 * without a concrete organization, and the `sales.quote_views.manage` gate on tracking fields.
 */
function trackingFields(settings: QuoteCustomerSettings) {
  return {
    trackingMode: settings.trackingMode,
    retentionDays: settings.retentionDays,
    privacyPolicyUrl: settings.privacyPolicyUrl,
  }
}

test.describe('TC-SALES-QV-002: quote customer settings API', () => {
  test('GET/PUT round trip, validation and the optimistic lock', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    await withQuoteCustomerSettings(request, adminToken, {}, async (initial) => {
      expect(['off', 'notice', 'consent']).toContain(initial.trackingMode)
      expect(typeof initial.retentionDays).toBe('number')
      expect(typeof initial.portalLinksEnabled).toBe('boolean')
      expect(typeof initial.documentLogo?.qualifies).toBe('boolean')

      const base = { trackingMode: 'notice' as const, retentionDays: 90, privacyPolicyUrl: 'https://example.com/privacy' }
      const invalidBodies: Array<[string, Record<string, unknown>]> = [
        ['unknown tracking mode', { ...base, trackingMode: 'always' }],
        ['retention below 30 days', { ...base, retentionDays: 29 }],
        ['retention above 1095 days', { ...base, retentionDays: 1096 }],
        ['non-integer retention', { ...base, retentionDays: 45.5 }],
        ['http privacy policy', { ...base, privacyPolicyUrl: 'http://example.com/privacy' }],
        ['privacy policy over 2048 characters', { ...base, privacyPolicyUrl: `https://example.com/${'a'.repeat(2048)}` }],
        ['portal links before Phase 4', { ...base, portalLinksEnabled: true }],
      ]
      for (const [label, body] of invalidBodies) {
        const response = await putQuoteCustomerSettings(request, adminToken, body, { updatedAt: initial.updatedAt })
        expect(response.status(), `${label} should be rejected with 400`).toBe(400)
        expect(typeof (await readBody<{ error?: unknown }>(response)).error).toBe('string')
      }

      const saved = await saveQuoteCustomerSettings(request, adminToken, base)
      expect(trackingFields(saved)).toEqual(base)
      expect(saved.updatedAt, 'a saved row carries updatedAt').toBeTruthy()
      expect(saved.portalLinksEnabled).toBe(false)

      const reread = await getQuoteCustomerSettings(request, adminToken)
      expect(trackingFields(reread)).toEqual(base)
      expect(reread.updatedAt).toBe(saved.updatedAt)

      const next = await putQuoteCustomerSettings(
        request,
        adminToken,
        { ...base, retentionDays: 120 },
        { updatedAt: saved.updatedAt },
      )
      expect(next.status(), 'a save with the current version succeeds').toBe(200)
      const nextBody = await readBody<QuoteCustomerSettings>(next)
      expect(nextBody.retentionDays).toBe(120)
      expect(nextBody.updatedAt).not.toBe(saved.updatedAt)

      const stale = await putQuoteCustomerSettings(
        request,
        adminToken,
        { ...base, retentionDays: 150 },
        { updatedAt: saved.updatedAt },
      )
      expect(stale.status(), 'a save with a stale updatedAt is a conflict').toBe(409)
      expect((await getQuoteCustomerSettings(request, adminToken)).retentionDays).toBe(120)
    })
  })

  test('undo restores the previous values', async ({ request }) => {
    skipIfUndoTestsDisabled()
    const adminToken = await getAuthToken(request, 'admin')
    await withQuoteCustomerSettings(request, adminToken, { trackingMode: 'off', retentionDays: 200, privacyPolicyUrl: null }, async (before) => {
      const response = await putQuoteCustomerSettings(
        request,
        adminToken,
        { trackingMode: 'consent', retentionDays: 60, privacyPolicyUrl: 'https://example.com/policy' },
        { updatedAt: before.updatedAt },
      )
      expect(response.status()).toBe(200)
      const operation = expectOperation(response, 'quote customer settings save')
      expect(trackingFields(await getQuoteCustomerSettings(request, adminToken))).toEqual({
        trackingMode: 'consent',
        retentionDays: 60,
        privacyPolicyUrl: 'https://example.com/policy',
      })

      await undoOk(request, adminToken, operation.undoToken, 'quote customer settings save')
      expect(trackingFields(await getQuoteCustomerSettings(request, adminToken))).toEqual({
        trackingMode: 'off',
        retentionDays: 200,
        privacyPolicyUrl: null,
      })
    })
  })

  test('feature gates and organization scope', async ({ request }) => {
    test.slow()
    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const { tenantId, organizationId } = getTokenContext(adminToken)
    let viewerOnly: StaffUserFixture | null = null
    let settingsOnly: StaffUserFixture | null = null
    try {
      const allOrganizations = await scopedApiRequest(request, 'GET', QUOTE_CUSTOMER_SETTINGS_PATH, {
        token: superadminToken,
        cookie: scopeCookie(tenantId, null),
      })
      expect(allOrganizations.status(), 'no concrete organization under "All organizations" answers 400').toBe(400)

      viewerOnly = await createStaffUserWithFeatures(request, adminToken, {
        tenantId,
        organizationId,
        features: ['sales.quotes.view', 'sales.quote_views.view'],
      })
      const forbiddenGet = await scopedApiRequest(request, 'GET', QUOTE_CUSTOMER_SETTINGS_PATH, { token: viewerOnly.token })
      expect(forbiddenGet.status(), 'GET without sales.settings.manage').toBe(403)
      const forbiddenPut = await putQuoteCustomerSettings(request, viewerOnly.token, {
        trackingMode: 'off',
        retentionDays: 180,
        privacyPolicyUrl: null,
      })
      expect(forbiddenPut.status(), 'PUT without sales.settings.manage').toBe(403)

      settingsOnly = await createStaffUserWithFeatures(request, adminToken, {
        tenantId,
        organizationId,
        features: ['sales.settings.manage'],
      })
      const settingsUser = settingsOnly
      await withQuoteCustomerSettings(request, adminToken, { trackingMode: 'off', retentionDays: 180, privacyPolicyUrl: null }, async (stored) => {
        const changeMode = await putQuoteCustomerSettings(
          request,
          settingsUser.token,
          { trackingMode: 'consent', retentionDays: stored.retentionDays, privacyPolicyUrl: stored.privacyPolicyUrl },
          { updatedAt: stored.updatedAt },
        )
        expect(changeMode.status(), 'changing trackingMode needs sales.quote_views.manage').toBe(403)
        const changeRetention = await putQuoteCustomerSettings(
          request,
          settingsUser.token,
          { trackingMode: stored.trackingMode, retentionDays: stored.retentionDays + 10, privacyPolicyUrl: stored.privacyPolicyUrl },
          { updatedAt: stored.updatedAt },
        )
        expect(changeRetention.status(), 'changing retentionDays needs sales.quote_views.manage').toBe(403)
        const changePolicy = await putQuoteCustomerSettings(
          request,
          settingsUser.token,
          { trackingMode: stored.trackingMode, retentionDays: stored.retentionDays, privacyPolicyUrl: 'https://example.com/other' },
          { updatedAt: stored.updatedAt },
        )
        expect(changePolicy.status(), 'changing privacyPolicyUrl needs sales.quote_views.manage').toBe(403)

        const unchanged = await putQuoteCustomerSettings(
          request,
          settingsUser.token,
          { trackingMode: stored.trackingMode, retentionDays: stored.retentionDays, privacyPolicyUrl: stored.privacyPolicyUrl },
          { updatedAt: stored.updatedAt },
        )
        expect(unchanged.status(), 'a body that leaves the tracking fields unchanged is accepted').toBe(200)
        expect(trackingFields(await getQuoteCustomerSettings(request, adminToken))).toEqual(trackingFields(stored))
      })
    } finally {
      await deleteStaffUser(request, adminToken, viewerOnly)
      await deleteStaffUser(request, adminToken, settingsOnly)
    }
  })
})
