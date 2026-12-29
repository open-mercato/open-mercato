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
 * TC-SSO-UI-003: SSO admin screens honor tenant date & time settings
 * Source: `.ai/specs/2026-05-18-date-locale-settings.md` (enterprise follow-up)
 *
 * Configures a non-UTC tenant time zone and distinct custom dateFormat/dateTimeFormat
 * patterns, creates an isolated SSO configuration with a domain verification challenge
 * and SCIM token, and verifies that `/backend/sso` and `/backend/sso/config/<id>` render
 * all dates and timestamps with the tenant settings.
 */
const SETTINGS_PATH = '/api/configs/date-locale'
const PROFILE_PATH = '/api/auth/profile'
const ZONE = 'Pacific/Kiritimati'
const DATE_MARKER = 'omsso'
const DATETIME_MARKER = 'omssodt'

function formatDateInZone(iso: string, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(iso))
  const part = (type: string) => parts.find((entry) => entry.type === type)?.value ?? ''
  return `${part('day')}.${part('month')}.${part('year')} ${DATE_MARKER}`
}

function formatDateTimeInZone(iso: string, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(iso))
  const part = (type: string) => parts.find((entry) => entry.type === type)?.value ?? ''
  return `${part('year')}-${part('month')}-${part('day')} ${part('hour')}:${part('minute')} ${DATETIME_MARKER}`
}

test.describe('TC-SSO-UI-003: SSO admin screens follow tenant date & time settings', () => {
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

  test('renders SSO config list, domain challenge expiry, and SCIM token creation dates with tenant settings', async ({ page, request }) => {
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
    const configName = `QA SSO DateLocale ${stamp}`
    const domainName = `sso-dl-${stamp}.example.com`
    let organizationId: string | null = null
    let configId: string | null = null
    let tokenId: string | null = null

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
          dateFormat: `dd.MM.yyyy '${DATE_MARKER}'`,
          dateTimeFormat: `yyyy-MM-dd HH:mm '${DATETIME_MARKER}'`,
        },
      })
      expect(saved.status()).toBe(200)

      organizationId = await createOrganizationFixture(request, token, { name: configName, tenantId })

      const createdConfig = await apiRequest(request, 'POST', '/api/sso/config', {
        token,
        data: {
          name: configName,
          organizationId,
          tenantId,
          protocol: 'oidc',
          issuer: `https://idp-${stamp}.example.com`,
          clientId: `client-${stamp}`,
          clientSecret: randomUUID(),
          allowedDomains: [domainName],
          jitEnabled: false,
          autoLinkByEmail: true,
          appRoleMappings: {},
        },
      })
      expect(createdConfig.status()).toBe(201)
      configId = (await readJsonSafe<{ id?: string }>(createdConfig))?.id ?? null
      expect(configId).toBeTruthy()

      const detailRes = await apiRequest(request, 'GET', `/api/sso/config/${configId}`, { token })
      expect(detailRes.status()).toBe(200)
      const detail = await readJsonSafe<{ createdAt?: string }>(detailRes)
      expect(detail?.createdAt).toBeTruthy()
      const expectedConfigDate = formatDateInZone(detail!.createdAt!, ZONE)

      const scimTokenRes = await apiRequest(request, 'POST', '/api/sso/scim/tokens', {
        token,
        data: { ssoConfigId: configId, name: `QA SCIM Token ${stamp}` },
      })
      expect(scimTokenRes.status()).toBe(201)
      tokenId = (await readJsonSafe<{ id?: string }>(scimTokenRes))?.id ?? null
      expect(tokenId).toBeTruthy()

      const tokenListRes = await apiRequest(request, 'GET', `/api/sso/scim/tokens?ssoConfigId=${configId}`, { token })
      expect(tokenListRes.status()).toBe(200)
      const tokenList = await readJsonSafe<{ items?: Array<{ id: string; createdAt: string }> }>(tokenListRes)
      const scimToken = tokenList?.items?.find((item) => item.id === tokenId)
      expect(scimToken?.createdAt).toBeTruthy()
      const expectedTokenDate = formatDateInZone(scimToken!.createdAt, ZONE)

      // Issue a domain verification challenge so challengeExpiresAt renders on the Domains tab
      const challengeRes = await apiRequest(request, 'POST', `/api/sso/config/${configId}/domains/challenge`, {
        token,
        data: { domain: domainName },
      })
      expect(challengeRes.ok(), `Domain challenge should succeed (status ${challengeRes.status()})`).toBeTruthy()
      const domainsRes = await apiRequest(request, 'GET', `/api/sso/config/${configId}/domains`, { token })
      expect(domainsRes.status()).toBe(200)
      const domainsData = await readJsonSafe<{ verification?: Array<{ domain: string; challengeExpiresAt?: string | null }> }>(domainsRes)
      const challengeExpiresAt = domainsData?.verification?.find((entry) => entry.domain === domainName)?.challengeExpiresAt
      expect(challengeExpiresAt, 'Domain challenge should return challengeExpiresAt').toBeTruthy()
      const expectedExpiry = formatDateTimeInZone(challengeExpiresAt!, ZONE)

      await login(page, 'superadmin')

      await page.goto('/backend/sso')
      const configSearch = page.getByPlaceholder(/search by name or issuer/i)
      await expect(configSearch).toBeVisible({ timeout: 20_000 })
      await configSearch.fill(configName)
      const configRow = page.locator('tr', { hasText: configName }).first()
      await expect(configRow).toBeVisible({ timeout: 20_000 })
      await expect(configRow).toContainText(expectedConfigDate)

      await page.goto(`/backend/sso/config/${configId}`)
      await expect(page.getByRole('button', { name: /Provisioning|SCIM/i })).toBeVisible({ timeout: 20_000 })

      await page.getByRole('button', { name: /Domains/i }).click()
      await expect(page.getByText(expectedExpiry).first()).toBeVisible({ timeout: 20_000 })

      await page.getByRole('button', { name: /Provisioning|SCIM/i }).click()
      await expect(page.getByText(`QA SCIM Token ${stamp}`).first()).toBeVisible({ timeout: 20_000 })
      await expect(page.getByText(expectedTokenDate).first()).toBeVisible({ timeout: 20_000 })
    } finally {
      if (tokenId) {
        await apiRequest(request, 'DELETE', `/api/sso/scim/tokens/${tokenId}`, { token }).catch(() => {})
      }
      if (configId) {
        await apiRequest(request, 'DELETE', `/api/sso/config/${configId}`, { token }).catch(() => {})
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
