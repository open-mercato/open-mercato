import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import { createOrganizationFixture, deleteOrganizationIfExists } from '@open-mercato/core/helpers/integration/authFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

const mappingsPath = '/api/customer_accounts/admin/domain-mappings'

const EXPECTED_LIMIT_MESSAGES = {
  en: 'Each organization can have up to 2 custom domains. Remove a domain or finish its replacement first.',
  pl: 'Organizacja może mieć maksymalnie 2 domeny niestandardowe. Najpierw usuń domenę lub dokończ jej wymianę.',
  de: 'Jede Organisation kann bis zu 2 benutzerdefinierte Domains haben. Entfernen Sie zuerst eine Domain oder schließen Sie ihren Austausch ab.',
  es: 'Cada organización puede tener hasta 2 dominios personalizados. Elimina un dominio o completa primero su reemplazo.',
  ko: '조직당 최대 2개의 사용자 지정 도메인을 등록할 수 있습니다. 먼저 도메인을 삭제하거나 교체를 완료하세요.',
} as const

test.describe('TC-DOMAIN-14237: custom domain registration limit i18n', () => {
  test('shows the Polish domain limit message in the registration dialog when an organization already has 2 domains', async ({ page, request }) => {
    const token = await getAuthToken(request, 'admin')
    const stamp = randomUUID().replaceAll('-', '').slice(0, 12)
    let organizationId: string | null = null
    const mappingIds: string[] = []

    try {
      organizationId = await createOrganizationFixture(request, token, { name: `Domena limit PL ${stamp}` })

      await setAuthSessionCookies(page, token, { locale: 'pl' })
      await page.goto(`/backend/customer_accounts/settings/domain?org=${organizationId}`)
      await expect(page.getByText('Brak domeny własnej', { exact: true })).toBeVisible()
      const registerTrigger = page.getByRole('button', { name: 'Zarejestruj domenę', exact: true })
      await expect(registerTrigger).toBeVisible()

      await registerTrigger.click()
      const dialog = page.getByRole('dialog', { name: 'Zarejestruj domenę własną' })
      await expect(dialog).toBeVisible()

      // Register two domains for the same organization while the registration dialog stays open
      // (mirrors the multi-tab race where a 3rd registration is submitted against a full quota).
      for (const prefix of ['first', 'second']) {
        const res = await apiRequest(request, 'POST', mappingsPath, {
          token,
          data: { hostname: `${prefix}-${stamp}.example.test`, organizationId },
        })
        expect(res.status()).toBe(201)
        const created = await readJsonSafe<{ domainMapping?: { id: string } }>(res)
        if (created?.domainMapping?.id) mappingIds.push(created.domainMapping.id)
      }
      expect(mappingIds).toHaveLength(2)

      await dialog.getByLabel('Domena', { exact: true }).fill(`third-${stamp}.example.test`)

      const refusalWait = page.waitForResponse(
        (response) => response.request().method() === 'POST' && response.url().endsWith(mappingsPath),
      )
      await dialog.getByRole('button', { name: 'Zarejestruj', exact: true }).click()
      const refusal = await refusalWait

      expect(refusal.status()).toBe(409)
      const refusalBody = await refusal.json() as { ok?: boolean; error?: string }
      expect(refusalBody).toMatchObject({
        ok: false,
        error: EXPECTED_LIMIT_MESSAGES.pl,
      })

      const alert = dialog.getByRole('alert')
      await expect(alert).toBeVisible()
      await expect(alert).toHaveText(EXPECTED_LIMIT_MESSAGES.pl)
      await expect(alert).not.toContainText('Each organization can have at most')

      // Confirm only the original two domains exist.
      const listRes = await apiRequest(request, 'GET', `${mappingsPath}?organizationId=${organizationId}`, { token })
      expect(listRes.status()).toBe(200)
      const listed = await readJsonSafe<{ domainMappings: Array<{ id: string }> }>(listRes)
      expect(listed?.domainMappings.map((item) => item.id).sort()).toEqual([...mappingIds].sort())
    } finally {
      try {
        for (const id of mappingIds) {
          const removed = await apiRequest(request, 'DELETE', `${mappingsPath}?id=${id}`, { token })
          expect(removed.status()).toBe(200)
        }
      } finally {
        await deleteOrganizationIfExists(request, token, organizationId)
      }
    }
  })

  test('localizes the 409 domain-limit API error across all 5 supported locales and Accept-Language', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const stamp = randomUUID().replaceAll('-', '').slice(0, 12)
    let organizationId: string | null = null
    const mappingIds: string[] = []

    try {
      organizationId = await createOrganizationFixture(request, token, { name: `Domain limit locales ${stamp}` })

      for (const prefix of ['alpha', 'beta']) {
        const res = await apiRequest(request, 'POST', mappingsPath, {
          token,
          data: { hostname: `${prefix}-${stamp}.example.test`, organizationId },
        })
        expect(res.status()).toBe(201)
        const created = await readJsonSafe<{ domainMapping?: { id: string } }>(res)
        if (created?.domainMapping?.id) mappingIds.push(created.domainMapping.id)
      }
      expect(mappingIds).toHaveLength(2)

      for (const [locale, expectedError] of Object.entries(EXPECTED_LIMIT_MESSAGES)) {
        const res = await apiRequest(request, 'POST', mappingsPath, {
          token,
          headers: { Cookie: `locale=${locale}` },
          data: { hostname: `third-${locale}-${stamp}.example.test`, organizationId },
        })
        expect(res.status()).toBe(409)
        const body = await readJsonSafe<{ ok?: boolean; error?: string; guardId?: string }>(res)
        expect(body).toEqual({
          ok: false,
          error: expectedError,
          guardId: 'customer_accounts.domain_mapping.org-limit',
        })
      }

      const acceptLangRes = await apiRequest(request, 'POST', mappingsPath, {
        token,
        headers: { 'Accept-Language': 'pl-PL,pl;q=0.9,en;q=0.8' },
        data: { hostname: `third-accept-${stamp}.example.test`, organizationId },
      })
      expect(acceptLangRes.status()).toBe(409)
      expect(await readJsonSafe<{ ok?: boolean; error?: string }>(acceptLangRes)).toMatchObject({
        ok: false,
        error: EXPECTED_LIMIT_MESSAGES.pl,
      })
    } finally {
      try {
        for (const id of mappingIds) {
          const removed = await apiRequest(request, 'DELETE', `${mappingsPath}?id=${id}`, { token })
          expect(removed.status()).toBe(200)
        }
      } finally {
        await deleteOrganizationIfExists(request, token, organizationId)
      }
    }
  })
})
