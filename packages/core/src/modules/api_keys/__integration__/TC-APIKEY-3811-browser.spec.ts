import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import {
  apiRequest,
  getAuthToken,
  retryApiKeyVerification,
  withCredentialIsolatedRequest,
} from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

test.use({ screenshot: 'off', trace: 'off', video: 'off' })

const keysPath = '/api/api_keys/keys'
const listPath = '/backend/api-keys'

test('TC-APIKEY-3811: creates, lists and revokes an organization key in the browser', async ({ browser, page, request, baseURL }, testInfo) => {
  // Three logins, a fixture user, a browser login and a bcrypt-12 key create + verify do
  // not fit the config's 20s per-test budget under CI coverage: green CI runs take a median
  // of ~15s (p90 ~18s) and 13 shard attempts timed out at 20.1s before passing on retry.
  test.slow()
  const token = await getAuthToken(request, 'superadmin')
  const { tenantId, organizationId } = getTokenContext(await getAuthToken(request, 'admin'))
  const organization = expectId(organizationId, 'administrator organization')
  const suffix = randomUUID()
  const name = `qa-browser-key-${suffix}`
  const roleName = `qa-key-reader-${suffix}`
  let roleId: string | null = null
  let userId: string | null = null
  let keyId: string | null = null
  try {
    roleId = await createRoleFixture(request, token, { name: roleName, tenantId })
    await setRoleAclFeatures(request, token, { roleId, features: ['api_keys.view'], organizations: [organization] })
    const readerEmail = `${roleName}@example.com`
    const readerPassword = `Qa!-${randomUUID()}`
    userId = await createUserFixture(request, token, {
      email: readerEmail, password: readerPassword, organizationId: organization, roles: [roleId],
    })
    const readerToken = await getAuthToken(request, readerEmail, readerPassword)

    await login(page, 'admin')
    await page.goto(`${listPath}/create`)
    await page.getByRole('textbox', { name: 'Name *', exact: true }).fill(name)
    await page.getByRole('combobox', { name: 'Organization', exact: true }).selectOption(organization)
    const roleInput = page.locator('[data-crud-field-id="roles"] input')
    await roleInput.fill(roleName)
    await page.getByRole('button', { name: roleName, exact: true }).click()
    const createdResponse = page.waitForResponse((response) =>
      new URL(response.url()).pathname === keysPath && response.request().method() === 'POST',
    )
    await page.locator('main').getByRole('button', { name: 'Create', exact: true }).first().click()
    const created = await createdResponse
    expect(created.status()).toBe(201)
    const payload = (await created.json()) as { id?: string; secret?: string; keyPrefix?: string }
    keyId = expectId(payload.id, 'created key ID')
    const secret = expectId(payload.secret, 'created key secret')
    const prefix = expectId(payload.keyPrefix, 'created key prefix')
    let displayed = false
    try {
      await page.getByRole('heading', { name: 'Copy your API key' }).waitFor()
      displayed = Boolean((await page.locator('main').textContent())?.includes(secret))
    } finally {
      await page.goto(listPath)
    }
    expect(displayed, 'one-time secret is displayed').toBe(true)
    expect(secret.startsWith(prefix), 'secret begins with the public prefix').toBe(true)

    const row = page.getByRole('row').filter({ hasText: name })
    await page.getByRole('searchbox').fill(name)
    await expect(row.getByText(`${prefix}…`, { exact: true })).toBeVisible()
    expect(Boolean((await row.textContent())?.includes(secret)), 'list hides the secret').toBe(false)

    const reader = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 } })
    try {
      await reader.addCookies([
        { name: 'auth_token', value: readerToken, url: expectId(baseURL, 'browser base URL') },
        { name: 'locale', value: 'pl', url: expectId(baseURL, 'browser base URL') },
      ])
      const readerPage = await reader.newPage()
      await readerPage.goto(listPath)
      await expect(readerPage.getByRole('heading', { name: 'Klucze API' })).toBeVisible()
      await readerPage.goto(`${listPath}/create`)
      await expect(readerPage.getByText('Brak dostępu', { exact: true })).toBeVisible()
    } finally {
      await reader.close()
    }

    await withCredentialIsolatedRequest(async (keyRequest) => {
      const readWithKey = () => keyRequest.get(keysPath, { headers: { 'x-api-key': secret } })
      const openDelete = async () => {
        await row.getByRole('button').click()
        await page.getByRole('menuitem', { name: 'Delete', exact: true }).click()
      }
      const dialog = page.getByRole('alertdialog', { name: /Delete API key/ })
      await openDelete()
      await expect(dialog).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(dialog).toBeHidden()
      await expect(row).toBeVisible()
      expect((await retryApiKeyVerification(readWithKey)).status()).toBe(200)
      await page.reload()
      await page.getByRole('searchbox').fill(name)
      await expect(row.getByText(`${prefix}…`, { exact: true })).toBeVisible()
      await openDelete()
      await expect(dialog).toBeVisible()
      const deletion = page.waitForResponse((response) =>
        new URL(response.url()).pathname === keysPath && response.request().method() === 'DELETE',
      )
      let deleteCount = 0
      page.on('request', (outgoing) => {
        if (new URL(outgoing.url()).pathname === keysPath && outgoing.method() === 'DELETE') deleteCount += 1
      })
      await page.keyboard.press('ControlOrMeta+Enter')
      await page.keyboard.press('ControlOrMeta+Enter')
      expect((await deletion).status()).toBe(200)
      keyId = null
      expect((await readWithKey()).status()).toBe(401)
      await expect(row).toHaveCount(0)
      await expect(page.getByTestId('search-empty-results')).toBeVisible()
      expect(deleteCount).toBe(1)
    })
    await testInfo.attach('desktop-filtered-empty-state', { body: await page.screenshot(), contentType: 'image/png' })
    await page.setViewportSize({ width: 390, height: 844 })
    await testInfo.attach('narrow-filtered-empty-state', { body: await page.screenshot(), contentType: 'image/png' })
  } finally {
    if (keyId) await apiRequest(request, 'DELETE', `${keysPath}?id=${encodeURIComponent(keyId)}`, { token })
    if (!keyId) {
      const listed = await apiRequest(request, 'GET', `${keysPath}?search=${encodeURIComponent(name)}`, { token })
      const body = await readJsonSafe<{ items?: Array<{ id: string; name: string }> }>(listed)
      for (const key of body?.items ?? []) {
        if (key.name === name) await apiRequest(request, 'DELETE', `${keysPath}?id=${encodeURIComponent(key.id)}`, { token })
      }
    }
    await deleteUserIfExists(request, token, userId)
    await deleteRoleIfExists(request, token, roleId)
  }
})
