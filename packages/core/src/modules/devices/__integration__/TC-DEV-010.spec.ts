import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { login } from '@open-mercato/core/helpers/integration/auth'

export const integrationMeta = { dependsOnModules: ['auth', 'directory', 'devices'] }

// TC-DEV-010: browser-level coverage for the device owner picker and owner column (#5633).
// TC-DEV-009 covers `/api/auth/users` batch lookup at the API level; this spec exercises the
// two UI surfaces built on top of it:
// 1. Register device combobox owner field (`allowCustomValues: false` — out-of-list values revert
//    on blur and cannot submit);
// 2. Devices list and detail owner resolution via `useDeviceUserLabels` (including incremental
//    `resolvedIdsRef` resolution across page 2 at `pageSize=50`);
// 3. ACL degradation when a role holds `devices.admin` without `auth.users.list` (page stays
//    accessible without redirecting to `/login`, owner cells fall back to raw ids, picker stays empty).

const ADMIN_DEVICES_PATH = '/api/devices/admin/devices'
const RAW_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-/i
const BASE_URL = process.env.BASE_URL || 'http://127.0.0.1:5001'

let fixtureCounter = 0
function uniqueSuffix(): string {
  fixtureCounter += 1
  return `${Date.now()}-${fixtureCounter}`
}

async function registerDeviceForUser(
  request: APIRequestContext,
  token: string,
  input: { userId: string; deviceId: string },
): Promise<string> {
  const res = await apiRequest(request, 'POST', ADMIN_DEVICES_PATH, {
    token,
    data: { userId: input.userId, deviceId: input.deviceId, platform: 'ios' },
  })
  expect(res.status(), 'admin device registration should return 201').toBe(201)
  const body = await readJsonSafe<{ id?: string }>(res)
  const id = body?.id
  if (!id) throw new Error('admin device registration did not return an id')
  return id
}

// `DELETE /api/devices/admin/devices/:id` soft-deactivates the device record.
async function deactivateDeviceIfExists(request: APIRequestContext, token: string, id: string | null): Promise<void> {
  if (!id) return
  await apiRequest(request, 'DELETE', `${ADMIN_DEVICES_PATH}/${id}`, { token }).catch(() => undefined)
}

async function typeIntoCombobox(page: Page, input: Locator, text: string): Promise<void> {
  await expect(input).toBeVisible({ timeout: 15_000 })
  await expect(input).toBeEnabled({ timeout: 15_000 })
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await input.click()
    await input.fill('')
    await input.fill(text)
    if ((await input.inputValue().catch(() => '')) === text) return
    await page.waitForTimeout(250)
  }
  await expect(input).toHaveValue(text, { timeout: 5_000 })
}

async function loginAsScopedUser(
  page: Page,
  email: string,
  password: string,
  tenantId: string,
  organizationId: string,
): Promise<void> {
  const form = new URLSearchParams()
  form.set('email', email)
  form.set('password', password)
  const response = await page.request.post('/api/auth/login', {
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    data: form.toString(),
  })
  expect(response.ok(), `login as custom-role user should succeed (got ${response.status()})`).toBeTruthy()
  await page.context().addCookies([
    { name: 'om_demo_notice_ack', value: 'ack', url: BASE_URL, sameSite: 'Lax' as const },
    { name: 'om_cookie_notice_ack', value: 'ack', url: BASE_URL, sameSite: 'Lax' as const },
    { name: 'om_feedback_suppress', value: '1', url: BASE_URL, sameSite: 'Lax' as const },
    { name: 'om_selected_tenant', value: tenantId, url: BASE_URL, sameSite: 'Lax' as const },
    { name: 'om_selected_org', value: organizationId, url: BASE_URL, sameSite: 'Lax' as const },
  ])
}

test.describe('TC-DEV-010: device owner picker and owner column render names, not raw ids', () => {
  test.slow()

  test('picker resolves search results, rejects out-of-list values, and the owner column never shows a raw id', async ({ page, request }) => {
    const suffix = uniqueSuffix()
    const adminToken = await getAuthToken(request, 'admin')
    const scope = getTokenScope(adminToken)

    let aliceId: string | null = null
    let bobId: string | null = null
    let degradedRoleUserId: string | null = null
    let degradedRoleId: string | null = null
    let createdDeviceId: string | null = null
    let apiRegisteredDeviceId: string | null = null
    const paginationDeviceIds: string[] = []

    try {
      // -- Setup ---------------------------------------------------------------
      const alicePassword = 'Sup3rSecret!pass'
      aliceId = await createUserFixture(request, adminToken, {
        email: `tc-dev-010-alice-${suffix}@example.test`,
        password: alicePassword,
        organizationId: scope.organizationId,
        roles: [],
        name: `TC DEV 010 Alice ${suffix}`,
      })
      bobId = await createUserFixture(request, adminToken, {
        email: `tc-dev-010-bob-${suffix}@example.test`,
        password: 'Sup3rSecret!pass',
        organizationId: scope.organizationId,
        roles: [],
        name: `TC DEV 010 Bob ${suffix}`,
      })

      const degradedRoleName = `qa_tc_dev_010_${suffix}`
      degradedRoleId = await createRoleFixture(request, adminToken, { name: degradedRoleName, tenantId: scope.tenantId })
      // Deliberately omit `auth.users.list`: `devices.admin`'s `dependsOn` is declarative-only,
      // so this role genuinely lacks user-directory access.
      await setRoleAclFeatures(request, adminToken, { roleId: degradedRoleId, features: ['devices.admin'] })
      const degradedPassword = 'Sup3rSecret!pass'
      degradedRoleUserId = await createUserFixture(request, adminToken, {
        email: `tc-dev-010-degraded-${suffix}@example.test`,
        password: degradedPassword,
        organizationId: scope.organizationId,
        roles: [degradedRoleName],
        name: `TC DEV 010 Degraded ${suffix}`,
      })

      // -- Picker (full admin) --------------------------------------------------
      await login(page, 'admin')
      await page.goto('/backend/devices/create', { waitUntil: 'domcontentloaded' })

      const userField = page.locator('[data-crud-field-id="userId"]').first()
      const userInput = userField.getByRole('combobox').first()
      const aliceName = `TC DEV 010 Alice ${suffix}`
      await typeIntoCombobox(page, userInput, aliceName)

      const options = page.getByRole('option')
      await expect(options).toHaveCount(1, { timeout: 10_000 })
      await expect(options.first()).toContainText(aliceName)
      await expect(options.first()).toContainText(`tc-dev-010-alice-${suffix}@example.test`)
      await options.first().click()

      const deviceIdValue = `qa-tc-dev-010-${suffix}`
      await page.locator('[data-crud-field-id="deviceId"]').first().getByRole('textbox').fill(deviceIdValue)

      const submitButton = page.getByRole('button', { name: /Create|Save/i }).last()
      await expect(submitButton).toBeEnabled({ timeout: 15_000 })
      await submitButton.click()

      await page.waitForURL(/\/backend\/devices$/, { timeout: 15_000 })
      await expect(page.getByText('Device registered', { exact: true })).toBeVisible({ timeout: 10_000 })

      const created = await apiRequest(request, 'GET', `${ADMIN_DEVICES_PATH}?userId=${aliceId}`, { token: adminToken })
      const createdItems = (await readJsonSafe<{ items?: Array<{ id: string; deviceId: string }> }>(created))?.items ?? []
      createdDeviceId = createdItems.find((item) => item.deviceId === deviceIdValue)?.id ?? null
      expect(createdDeviceId, 'the device just registered through the form should exist').toBeTruthy()

      // -- Out-of-list values are rejected ---------------------------------------
      await page.goto('/backend/devices/create', { waitUntil: 'domcontentloaded' })
      const userField2 = page.locator('[data-crud-field-id="userId"]').first()
      const userInput2 = userField2.getByRole('combobox').first()
      const bogusUuid = '00000000-0000-4000-8000-000000000000'
      await typeIntoCombobox(page, userInput2, bogusUuid)
      await expect(page.getByRole('option')).toHaveCount(0, { timeout: 5_000 })
      await userInput2.blur()
      // `allowCustomValues: false` reverts typed text that does not match a known option.
      await expect(userInput2).not.toHaveValue(bogusUuid, { timeout: 5_000 })

      const deviceIdValue2 = `qa-tc-dev-010-rejected-${suffix}`
      await page.locator('[data-crud-field-id="deviceId"]').first().getByRole('textbox').fill(deviceIdValue2)
      const submitButton2 = page.getByRole('button', { name: /Create|Save/i }).last()
      await submitButton2.click()
      await expect(page).toHaveURL(/\/backend\/devices\/create$/)
      const rejectedAttempt = await apiRequest(request, 'GET', `${ADMIN_DEVICES_PATH}?deviceId=${deviceIdValue2}`, { token: adminToken })
      const rejectedItems = (await readJsonSafe<{ items?: Array<{ deviceId: string }> }>(rejectedAttempt))?.items ?? []
      expect(
        rejectedItems.some((item) => item.deviceId === deviceIdValue2),
        'submitting with an out-of-list owner value must not register a device',
      ).toBe(false)

      // -- Owner column: a device whose owner never appeared in a picker search ---
      const bobDeviceId = `qa-tc-dev-010-bob-${suffix}`
      apiRegisteredDeviceId = await registerDeviceForUser(request, adminToken, { userId: bobId, deviceId: bobDeviceId })

      await page.goto('/backend/devices', { waitUntil: 'domcontentloaded' })
      await expect(page.getByText(deviceIdValue)).toBeVisible({ timeout: 15_000 })

      const bobName = `TC DEV 010 Bob ${suffix}`
      await expect
        .poll(async () => (await page.getByText(bobName).count()) > 0, { timeout: 15_000 })
        .toBe(true)

      const userCells = page.locator('table tbody tr td:nth-child(2)')
      const cellCount = await userCells.count()
      for (let i = 0; i < cellCount; i += 1) {
        const text = (await userCells.nth(i).innerText()).trim()
        expect(RAW_UUID_PATTERN.test(text), `owner cell "${text}" should not be a raw UUID`).toBe(false)
      }

      // -- Owner column across pagination (pageSize=50 -> 51 devices pushes page 2)
      // Exercises `useDeviceUserLabels`' incremental resolution of newly visible rows.
      for (let i = 0; i < 50; i += 1) {
        paginationDeviceIds.push(
          await registerDeviceForUser(request, adminToken, {
            userId: bobId,
            deviceId: `qa-tc-dev-010-page-${suffix}-${i}`,
          }),
        )
      }

      await page.goto('/backend/devices', { waitUntil: 'domcontentloaded' })
      await page.getByRole('button', { name: /Filters/i }).click()
      const filterPanel = page.locator('.fixed.inset-0')
      await expect(filterPanel).toBeVisible()
      const filterUserInput = filterPanel.getByRole('combobox').first()
      await typeIntoCombobox(page, filterUserInput, bobName)
      await expect(filterPanel.getByRole('option', { name: new RegExp(bobName) })).toBeVisible({ timeout: 10_000 })
      await filterPanel.getByRole('option', { name: new RegExp(bobName) }).first().click()
      await filterPanel.getByRole('button', { name: /Apply/i }).first().click()
      await expect(filterPanel).toBeHidden()

      await expect
        .poll(async () => (await page.getByText(bobName).count()) > 0, { timeout: 15_000 })
        .toBe(true)
      const page1Cells = page.locator('table tbody tr td:nth-child(2)')
      const page1Count = await page1Cells.count()
      for (let i = 0; i < page1Count; i += 1) {
        const text = (await page1Cells.nth(i).innerText()).trim()
        expect(RAW_UUID_PATTERN.test(text), `page 1 owner cell "${text}" should not be a raw UUID`).toBe(false)
      }

      const nextPageButton = page.getByRole('button', { name: 'Next page' })
      await expect(nextPageButton).toBeEnabled({ timeout: 10_000 })
      await nextPageButton.click()
      await expect
        .poll(async () => (await page.getByText(bobName).count()) > 0, { timeout: 15_000 })
        .toBe(true)
      const page2Cells = page.locator('table tbody tr td:nth-child(2)')
      const page2Count = await page2Cells.count()
      for (let i = 0; i < page2Count; i += 1) {
        const text = (await page2Cells.nth(i).innerText()).trim()
        expect(RAW_UUID_PATTERN.test(text), `page 2 owner cell "${text}" should not be a raw UUID`).toBe(false)
      }

      // Detail page shows the display name, not the raw id.
      await page.goto(`/backend/devices/${apiRegisteredDeviceId}`, { waitUntil: 'domcontentloaded' })
      await expect(page.getByText(bobName)).toBeVisible({ timeout: 15_000 })

      // -- Degradation (devices.admin without auth.users.list) --------------------
      await loginAsScopedUser(
        page,
        `tc-dev-010-degraded-${suffix}@example.test`,
        degradedPassword,
        scope.tenantId,
        scope.organizationId,
      )
      await page.goto('/backend/devices', { waitUntil: 'domcontentloaded' })
      await expect(page).not.toHaveURL(/\/login/)
      await expect(page.getByText(deviceIdValue)).toBeVisible({ timeout: 15_000 })
      const degradedCells = page.locator('table tbody tr td:nth-child(2)')
      const degradedCount = await degradedCells.count()
      let sawRawId = false
      for (let i = 0; i < degradedCount; i += 1) {
        const text = (await degradedCells.nth(i).innerText()).trim()
        if (RAW_UUID_PATTERN.test(text)) sawRawId = true
      }
      expect(sawRawId, 'at least one owner cell should fall back to a bare id without auth.users.list').toBe(true)

      await page.goto('/backend/devices/create', { waitUntil: 'domcontentloaded' })
      const degradedUserField = page.locator('[data-crud-field-id="userId"]').first()
      const degradedUserInput = degradedUserField.getByRole('combobox').first()
      await typeIntoCombobox(page, degradedUserInput, aliceName)
      await expect(page.getByRole('option')).toHaveCount(0, { timeout: 5_000 })
    } finally {
      await deactivateDeviceIfExists(request, adminToken, createdDeviceId)
      await deactivateDeviceIfExists(request, adminToken, apiRegisteredDeviceId)
      for (const id of paginationDeviceIds) {
        await deactivateDeviceIfExists(request, adminToken, id)
      }
      await deleteUserIfExists(request, adminToken, aliceId)
      await deleteUserIfExists(request, adminToken, bobId)
      await deleteUserIfExists(request, adminToken, degradedRoleUserId)
      await deleteRoleIfExists(request, adminToken, degradedRoleId)
    }
  })
})
