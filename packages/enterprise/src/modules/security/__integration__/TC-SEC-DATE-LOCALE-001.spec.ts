import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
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
const ZONE = 'Pacific/Kiritimati'
const MARKER = 'omsec'
// 2028-07-12T22:30:00.000Z is always 2028-07-13 12:30 in Pacific/Kiritimati (UTC+14, no DST).
const DEADLINE_ISO = '2028-07-12T22:30:00.000Z'
const EXPECTED_DEADLINE = `2028-07-13 12:30 ${MARKER}`

test.describe('TC-SEC-DATE-LOCALE-001: Security screens follow tenant date & time settings', () => {
  test.describe.configure({ mode: 'serial' })
  restoreDateLocaleSettingsAfterEach()

  test('renders enforcement deadlines and user last-login timestamps in the tenant zone and pattern', async ({ page, request }) => {
    test.setTimeout(120_000)
    const token = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenContext(token)
    const originalSettings = (await (await apiRequest(request, 'GET', SETTINGS_PATH, { token })).json()) as {
      settings: Record<string, unknown>
    }

    const stamp = randomUUID().slice(0, 8)
    const orgName = `QA SEC DateLocale ${stamp}`
    let organizationId: string | null = null
    let policyId: string | null = null

    try {
      const saved = await apiRequest(request, 'PUT', SETTINGS_PATH, {
        token,
        data: {
          ...originalSettings.settings,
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

      const searchInput = page.getByPlaceholder(/search/i).first()
      if (await searchInput.isVisible().catch(() => false)) {
        await searchInput.fill(orgName)
      }
      await expect(page.getByText(orgName).first()).toBeVisible({ timeout: 20_000 })
      await expect(page.getByText(EXPECTED_DEADLINE).first()).toBeVisible({ timeout: 20_000 })

      await page.goto('/backend/security/users')
      await expect(page.getByRole('table')).toBeVisible({ timeout: 20_000 })
      await expect(page.getByText(new RegExp(`\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2} ${MARKER}`)).first()).toBeVisible({
        timeout: 20_000,
      })
    } finally {
      if (policyId) {
        await apiRequest(request, 'DELETE', `/api/security/enforcement/${policyId}`, { token }).catch(() => {})
      }
      await deleteOrganizationIfExists(request, token, organizationId)
      await apiRequest(request, 'PUT', SETTINGS_PATH, { token, data: originalSettings.settings }).catch(() => {})
    }
  })
})
