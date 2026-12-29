import { randomBytes, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { expect, test, type Page } from '@playwright/test'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  getAuthToken,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = { dependsOnModules: ['auth', 'directory'] }

const unavailableMessage = 'Dienst vorübergehend nicht verfügbar. Bitte versuchen Sie es gleich erneut.'
const germanAuth = JSON.parse(readFileSync(new URL('../i18n/de.json', import.meta.url), 'utf8')) as Record<string, string>

test.use({ locale: 'de-DE' })

async function openLogin(page: Page, baseURL: string | undefined, credentials: { email: string; password: string }, loginPath = '/login') {
  if (!baseURL) throw new Error('[internal] Integration runner must supply baseURL')
  await page.context().addCookies([{ name: 'locale', value: 'de', url: baseURL }])
  await page.goto(loginPath, { waitUntil: 'domcontentloaded' })
  await expect(page.getByRole('button', { name: 'Anmelden', exact: true })).toBeEnabled()
  await page.getByLabel('E-Mail', { exact: true }).fill(credentials.email)
  await page.getByLabel('Passwort', { exact: true }).fill(credentials.password)
}

async function expectUnavailable(page: Page) {
  await expect(page.getByTestId('login-service-unavailable')).toHaveText(unavailableMessage)
  await expect(page.getByLabel('E-Mail', { exact: true })).toHaveAttribute('aria-invalid', 'false')
  await expect(page.getByLabel('Passwort', { exact: true })).toHaveAttribute('aria-invalid', 'false')
  await expect(page.getByRole('button', { name: 'Anmelden', exact: true })).toBeEnabled()
  await expect(page).toHaveURL(/\/login(?:\?|$)/)
}

test.describe('TC-AUTH-12416: staff login availability feedback', () => {
  for (const response of [
    { status: 500, contentType: 'application/json', body: '{"ok":false,"error":"Upstream detail"}' },
    { status: 502, contentType: 'text/html', body: '<html>Upstream detail</html>' },
    { status: 503, contentType: 'application/json', body: '' },
  ]) {
    test(`shows translated availability feedback for HTTP ${response.status}`, async ({ page, baseURL }, testInfo) => {
      await page.route('**/api/auth/login', (route) => route.fulfill(response))
      await openLogin(page, baseURL, {
        email: `qa-login-${randomUUID()}@example.test`,
        password: `Qa9!${randomBytes(18).toString('base64url')}`,
      })
      await page.getByRole('button', { name: 'Anmelden', exact: true }).click()
      await expectUnavailable(page)
      await expect(page.getByText('Upstream detail', { exact: true })).toHaveCount(0)
      await testInfo.attach(`login-unavailable-${response.status}`, {
        body: await page.screenshot(), contentType: 'image/png',
      })
    })
  }

  test('clears availability feedback when a retry rejects credentials', async ({ page, baseURL }) => {
    let attempts = 0
    await page.route('**/api/auth/login', (route) => {
      attempts += 1
      return route.fulfill(attempts === 1
        ? { status: 503, body: '' }
        : { status: 401, contentType: 'application/json', body: '{"ok":false}' })
    })
    await openLogin(page, baseURL, {
      email: `qa-login-${randomUUID()}@example.test`,
      password: `Qa9!${randomBytes(18).toString('base64url')}`,
    })
    await page.getByRole('button', { name: 'Anmelden', exact: true }).click()
    await expectUnavailable(page)
    await page.getByRole('button', { name: 'Anmelden', exact: true }).click()

    await expect(page.getByTestId('login-service-unavailable')).toHaveCount(0)
    await expect(page.getByRole('alert').filter({ hasText: germanAuth['auth.login.errors.invalidCredentials'] })).toBeVisible()
    await expect(page.getByLabel('E-Mail', { exact: true })).toHaveAttribute('aria-invalid', 'true')
    await expect(page.getByLabel('Passwort', { exact: true })).toHaveAttribute('aria-invalid', 'true')
    expect(attempts).toBe(2)
  })

  test('clears availability feedback and really signs in a fixture user on retry', async ({ page, request, baseURL }) => {
    const token = await getAuthToken(request, 'admin')
    const { organizationId } = getTokenContext(token)
    const credentials = {
      email: `qa-login-${randomUUID()}@example.test`,
      password: `Qa9!${randomBytes(18).toString('base64url')}`,
    }
    let roleId: string | null = null
    let userId: string | null = null

    try {
      roleId = await createRoleFixture(request, token, { name: `qa-login-${randomUUID()}` })
      await setRoleAclFeatures(request, token, { roleId, features: ['auth.users.list'] })
      userId = await createUserFixture(request, token, { ...credentials, organizationId, roles: [roleId] })
      let attempts = 0
      await page.route('**/api/auth/login', (route) => {
        attempts += 1
        return attempts === 1 ? route.fulfill({ status: 503, body: '' }) : route.continue()
      })
      await openLogin(page, baseURL, credentials, '/login?redirect=%2Fbackend%2Fusers')
      await page.getByRole('button', { name: 'Anmelden', exact: true }).click()
      await expectUnavailable(page)
      await page.getByRole('button', { name: 'Anmelden', exact: true }).click()

      await expect(page).toHaveURL(/\/backend\/users(?:\?|$)/)
      await expect(page.getByTestId('login-service-unavailable')).toHaveCount(0)
      expect(attempts).toBe(2)
    } finally {
      await deleteUserIfExists(request, token, userId)
      await deleteRoleIfExists(request, token, roleId)
    }
  })
})
