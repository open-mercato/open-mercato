import { expect, test } from '@playwright/test'
import { resolveLocaleLabel } from '@open-mercato/shared/lib/i18n/locale-label'
import { getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth'
import {
  isolatedAppInstanceUnavailableReason,
  startIsolatedAppInstance,
  type IsolatedAppInstance,
} from '@open-mercato/core/helpers/integration/appInstance'

const ALLOWED_LOCALES = ['en', 'pl']
const NARROWED_AWAY_LOCALES = ['es', 'de', 'ko']
const SHARED_BASE_URL = process.env.BASE_URL || 'http://localhost:3000'
const STATIC_READY_PATH = '/file.svg'

/**
 * TC-TRANS-024: Served locale set of an app that calls restrictLocales at bootstrap
 *
 * `restrictLocales` is a process-level bootstrap call, so this spec starts dedicated app instances
 * whose bootstrap narrows the set to `en` + `pl` (through the integration hook next to
 * `registerAppDictionaryLoader`, the documented call site). Readiness is probed on a static asset,
 * so no app code runs before the first assertion, and the API and page entry points each get a
 * fresh instance: neither can pass on the strength of the other having loaded the bootstrap first.
 * The shared instance keeps serving the full set (TC-TRANS-023).
 */
const unavailableReason = isolatedAppInstanceUnavailableReason()

function useRestrictedInstance(): () => IsolatedAppInstance {
  let instance: IsolatedAppInstance | null = null

  test.beforeAll(async () => {
    test.setTimeout(240_000)
    instance = await startIsolatedAppInstance({
      env: { OM_INTEGRATION_RESTRICT_LOCALES: ALLOWED_LOCALES.join(',') },
      readyPath: STATIC_READY_PATH,
    })
  })

  test.afterAll(async () => {
    await instance?.stop()
  })

  return () => {
    if (!instance) throw new Error('[internal] restricted app instance is not running')
    return instance
  }
}

test.describe('TC-TRANS-024: Served locale set of an app restricted at bootstrap', () => {
  test.skip(unavailableReason !== null, `Dedicated app instance ${unavailableReason}`)

  test.describe('API routes, before any page has rendered', () => {
    const restricted = useRestrictedInstance()

    test('GET /api/translations/locales advertises only the allowed locales', async ({ request }) => {
      const token = await getAuthToken(request, 'admin')
      const response = await request.get(`${restricted().baseUrl}/api/translations/locales`, {
        headers: { Authorization: `Bearer ${token}` },
      })
      expect(response.status()).toBe(200)

      const body = (await response.json()) as { locales: string[]; servable: string[] }
      expect(body.servable).toEqual(ALLOWED_LOCALES)
    })

    test('POST /api/auth/locale rejects a narrowed-away locale and accepts an allowed one', async ({ request }) => {
      const rejected = await request.post(`${restricted().baseUrl}/api/auth/locale`, { data: { locale: 'de' } })
      expect(rejected.status()).toBe(400)

      const accepted = await request.post(`${restricted().baseUrl}/api/auth/locale`, { data: { locale: 'pl' } })
      expect(accepted.status()).toBe(200)
    })
  })

  test.describe('pages', () => {
    const restricted = useRestrictedInstance()

    test('the root layout falls back to the default locale for Accept-Language: de', async ({ request }) => {
      const headers = { 'Accept-Language': 'de-DE,de;q=0.9' }

      const narrowed = await request.get(`${restricted().baseUrl}/login`, { headers })
      expect(narrowed.status()).toBe(200)
      expect(await narrowed.text()).toMatch(/<html[^>]*\slang="en"/)

      const shared = await request.get(`${SHARED_BASE_URL}/login`, { headers })
      expect(await shared.text()).toMatch(/<html[^>]*\slang="de"/)
    })

    test('the language selector offers only the allowed locales', async ({ browser }) => {
      test.setTimeout(60_000)
      const context = await browser.newContext({ baseURL: restricted().baseUrl })
      try {
        const page = await context.newPage()
        await login(page, 'admin')

        await page.getByTestId('profile-dropdown-trigger').click()
        await page.getByRole('menuitem', { name: /Language/i }).click()

        const dropdown = page.getByTestId('profile-dropdown')
        for (const locale of ALLOWED_LOCALES) {
          await expect(dropdown.getByRole('button', { name: resolveLocaleLabel(locale), exact: true })).toBeVisible()
        }
        for (const locale of NARROWED_AWAY_LOCALES) {
          await expect(dropdown.getByRole('button', { name: resolveLocaleLabel(locale), exact: true })).toHaveCount(0)
        }
      } finally {
        await context.close()
      }
    })
  })
})
