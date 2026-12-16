import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { DEFAULT_CREDENTIALS, login } from '@open-mercato/core/helpers/integration/auth'
import {
  createOrganizationFixture,
  deleteOrganizationIfExists,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { restoreDateLocaleSettingsAfterEach } from '@open-mercato/core/helpers/integration/dateLocaleFixtures'

/**
 * TC-SEC-DATE-LOCALE-001: Security admin screens honor tenant date & time settings
 * Source: `.ai/specs/2026-05-18-date-locale-settings.md` (enterprise follow-up)
 *
 * Configures a non-UTC tenant time zone and distinct custom dateTimeFormat pattern,
 * creates an organization-scoped MFA enforcement policy with a known UTC deadline,
 * and verifies that `/backend/security/enforcement` and `/backend/security/users`
 * render timestamps using the tenant's configured zone and pattern.
 */
const SETTINGS_PATH = '/api/configs/date-locale'
const PROFILE_PATH = '/api/auth/profile'
const ZONE = 'Pacific/Kiritimati'
const MARKER = 'omsec'
// 2028-07-12T22:30:00.000Z is always 2028-07-13 12:30 in Pacific/Kiritimati (UTC+14, no DST).
const DEADLINE_ISO = '2028-07-12T22:30:00.000Z'
const EXPECTED_DEADLINE = `2028-07-13 12:30 ${MARKER}`

test.describe('TC-SEC-DATE-LOCALE-001: Security screens follow tenant date & time settings', () => {
  test.describe.configure({ mode: 'serial' })
  restoreDateLocaleSettingsAfterEach()

  let savedPersonalTz: { token: string; timezone: string | null } | null = null

  test.afterEach(async ({ request }) => {
    if (!savedPersonalTz) return
    const { token, timezone } = savedPersonalTz
    savedPersonalTz = null
    if (timezone !== null) {
      await apiRequest(request, 'PUT', PROFILE_PATH, { token, data: { timezone } }).catch(() => {})
    }
  })

  test('renders enforcement deadlines and user last-login timestamps in the tenant zone and pattern', async ({ page, request }) => {
    test.setTimeout(120_000)
    const token = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenContext(token)

    const originalRes = await apiRequest(request, 'GET', SETTINGS_PATH, { token })
    expect(originalRes.status()).toBe(200)
    const originalSettings = await readJsonSafe<{ settings: Record<string, unknown> }>(originalRes)
    expect(originalSettings?.settings).toBeTruthy()

    const profileRes = await apiRequest(request, 'GET', PROFILE_PATH, { token })
    expect(profileRes.status()).toBe(200)
    const originalProfile = await readJsonSafe<{ timezone?: string | null }>(profileRes)
    const originalPersonalTz = originalProfile?.timezone ?? null
    savedPersonalTz = { token, timezone: originalPersonalTz }

    const stamp = randomUUID().slice(0, 8)
    const orgName = `QA SEC DateLocale ${stamp}`
    let organizationId: string | null = null
    let policyId: string | null = null

    try {
      if (originalPersonalTz !== null) {
        const clearTzRes = await apiRequest(request, 'PUT', PROFILE_PATH, {
          token,
          data: { timezone: null },
        })
        expect(clearTzRes.status()).toBe(200)
      }

      const saved = await apiRequest(request, 'PUT', SETTINGS_PATH, {
        token,
        data: {
          ...originalSettings!.settings,
          timeZone: ZONE,
          dateTimeFormat: `yyyy-MM-dd HH:mm '${MARKER}'`,
        },
      })
      expect(saved.status()).toBe(200)

      organizationId = await createOrganizationFixture(request, token, { name: orgName, tenantId })
      const policyResponse = await apiRequest(request, 'POST', '/api/security/enforcement', {
        token,
        data: {
          scope: 'organisation',
          tenantId,
          organizationId,
          isEnforced: false,
          enforcementDeadline: DEADLINE_ISO,
        },
      })
      expect(policyResponse.status()).toBe(201)
      policyId = (await readJsonSafe<{ id?: string }>(policyResponse))?.id ?? null
      expect(policyId).toBeTruthy()

      await login(page, 'superadmin')
      await page.goto('/backend/security/enforcement')

      const policySearch = page.getByPlaceholder(/search policies/i)
      await expect(policySearch).toBeVisible({ timeout: 20_000 })
      await policySearch.fill(orgName)
      const policyRow = page.locator('tr', { hasText: orgName }).first()
      await expect(policyRow).toBeVisible({ timeout: 20_000 })
      await expect(policyRow).toContainText(EXPECTED_DEADLINE)

      await page.goto('/backend/security/users')
      const userSearch = page.getByPlaceholder(/search users/i)
      await expect(userSearch).toBeVisible({ timeout: 20_000 })
      const superadminEmail = DEFAULT_CREDENTIALS.superadmin.email
      await userSearch.fill(superadminEmail)
      const userRow = page.locator('tr', { hasText: superadminEmail }).first()
      await expect(userRow).toBeVisible({ timeout: 20_000 })
      await expect(userRow).toContainText(new RegExp(`\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2} ${MARKER}`))
    } finally {
      if (policyId) {
        await apiRequest(request, 'DELETE', `/api/security/enforcement/${policyId}`, { token }).catch(() => {})
      }
      await deleteOrganizationIfExists(request, token, organizationId)
      if (originalPersonalTz !== null) {
        await apiRequest(request, 'PUT', PROFILE_PATH, { token, data: { timezone: originalPersonalTz } }).catch(() => {})
      }
      savedPersonalTz = null
      if (originalSettings?.settings) {
        await apiRequest(request, 'PUT', SETTINGS_PATH, { token, data: originalSettings.settings }).catch(() => {})
      }
    }
  })
})
