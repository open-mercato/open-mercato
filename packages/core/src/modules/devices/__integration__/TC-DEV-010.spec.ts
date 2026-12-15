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
import {
  SELECTED_ORGANIZATION_COOKIE,
  SELECTED_TENANT_COOKIE,
} from '@open-mercato/shared/lib/scope/cookies'

export const integrationMeta = { dependsOnModules: ['auth', 'directory', 'devices'] }

// TC-DEV-010: browser-level coverage for the device owner picker and owner column (#5633).
// Exercises the UI surfaces built on top of `/api/auth/users` batch resolution:
// 1. Register device combobox owner field (`allowCustomValues: false` — out-of-list values revert
//    on blur and cannot register a device);
// 2. Devices list and detail owner resolution via `useDeviceUserLabels` (including incremental
//    `resolvedIdsRef` resolution across page 2 at `pageSize=50`);
// 3. ACL degradation when a role holds `devices.admin` without `auth.users.list` (page stays
//    accessible without redirecting to `/login`, owner cells fall back to raw ids, picker stays empty).

const ADMIN_DEVICES_PATH = '/api/devices/admin/devices'
const RAW_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-/i
const BASE_URL = process.env.BASE_URL || 'http://localhost:3000'
const TEST_PASSWORD = 'Sup3rSecret!pass'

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

async function typeIntoCombobox(input: Locator, text: string): Promise<void> {
  await expect(input).toBeVisible({ timeout: 15_000 })
  await expect(input).toBeEnabled({ timeout: 15_000 })
  await expect(async () => {
    await input.click()
    await input.fill('')
    await input.fill(text)
    await expect(input).toHaveValue(text, { timeout: 1_500 })
  }).toPass({ timeout: 15_000 })
}

async function gotoDevicesCreateReady(page: Page): Promise<void> {
  // `/backend/devices/create` prefetches `/api/auth/users` inside a client `useEffect`,
  // so awaiting that response guarantees React hydration completed before typing into the combobox
  // (works for both 200 full-admin and 403 degraded-role responses).
  const initialUsersLoad = page.waitForResponse(
    (resp) => resp.url().includes('/api/auth/users'),
    { timeout: 15_000 },
  )
  await page.goto('/backend/devices/create', { waitUntil: 'domcontentloaded' })
  await initialUsersLoad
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
  const cookieUrl = page.url().startsWith('http') ? new URL(page.url()).origin : BASE_URL
  await page.context().addCookies([
    { name: 'om_demo_notice_ack', value: 'ack', url: cookieUrl, sameSite: 'Lax' as const },
    { name: 'om_cookie_notice_ack', value: 'ack', url: cookieUrl, sameSite: 'Lax' as const },
    { name: 'om_feedback_suppress', value: '1', url: cookieUrl, sameSite: 'Lax' as const },
    { name: SELECTED_TENANT_COOKIE, value: tenantId, url: cookieUrl, sameSite: 'Lax' as const },
    { name: SELECTED_ORGANIZATION_COOKIE, value: organizationId, url: cookieUrl, sameSite: 'Lax' as const },
  ])
}

async function assertAllOwnerCellsResolved(page: Page, label: string): Promise<void> {
  // Column 3 (`td:nth-child(3)`) is the `userId` owner column (after `deviceId` and `platform`).
  const ownerLinks = page.locator('table tbody tr td:nth-child(3) a[href^="/backend/users/"]')
  await expect(ownerLinks.first()).toBeVisible({ timeout: 15_000 })
  await expect(async () => {
    const count = await ownerLinks.count()
    expect(count, `${label} should render at least one owner cell`).toBeGreaterThan(0)
    for (let i = 0; i < count; i += 1) {
      const text = (await ownerLinks.nth(i).innerText()).trim()
      expect(RAW_UUID_PATTERN.test(text), `${label} owner cell "${text}" should not be a raw UUID`).toBe(false)
    }
  }).toPass({ timeout: 15_000 })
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
      const aliceName = `TC DEV 010 Alice ${suffix}`
      const bobName = `TC DEV 010 Bob ${suffix}`
      aliceId = await createUserFixture(request, adminToken, {
        email: `tc-dev-010-alice-${suffix}@example.test`,
        password: TEST_PASSWORD,
        organizationId: scope.organizationId,
        roles: [],
        name: aliceName,
      })
      bobId = await createUserFixture(request, adminToken, {
        email: `tc-dev-010-bob-${suffix}@example.test`,
        password: TEST_PASSWORD,
        organizationId: scope.organizationId,
        roles: [],
        name: bobName,
      })

      const degradedRoleName = `qa_tc_dev_010_${suffix}`
      degradedRoleId = await createRoleFixture(request, adminToken, { name: degradedRoleName, tenantId: scope.tenantId })
      // Deliberately omit `auth.users.list`: `devices.admin`'s `dependsOn` is declarative-only,
      // so this role genuinely lacks user-directory access.
      await setRoleAclFeatures(request, adminToken, { roleId: degradedRoleId, features: ['devices.admin'] })
      degradedRoleUserId = await createUserFixture(request, adminToken, {
        email: `tc-dev-010-degraded-${suffix}@example.test`,
        password: TEST_PASSWORD,
        organizationId: scope.organizationId,
        roles: [degradedRoleName],
        name: `TC DEV 010 Degraded ${suffix}`,
      })

      // -- Picker (full admin) --------------------------------------------------
      await login(page, 'admin')
      await gotoDevicesCreateReady(page)

      const userField = page.locator('[data-crud-field-id="userId"]').first()
      const userInput = userField.getByRole('combobox').first()
      await typeIntoCombobox(userInput, aliceName)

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

      await expect
        .poll(async () => {
          const created = await apiRequest(request, 'GET', `${ADMIN_DEVICES_PATH}?userId=${aliceId}`, { token: adminToken })
          const createdItems = (await readJsonSafe<{ items?: Array<{ id: string; deviceId: string }> }>(created))?.items ?? []
          createdDeviceId = createdItems.find((item) => item.deviceId === deviceIdValue)?.id ?? null
          return createdDeviceId
        }, { timeout: 15_000 })
        .toBeTruthy()

      // -- Out-of-list values are rejected ---------------------------------------
      await gotoDevicesCreateReady(page)
      const userField2 = page.locator('[data-crud-field-id="userId"]').first()
      const userInput2 = userField2.getByRole('combobox').first()
      const bogusUuid = '00000000-0000-4000-8000-000000000000'
      await typeIntoCombobox(userInput2, bogusUuid)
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
      await expect(page.locator('table tbody tr td:nth-child(3)').filter({ hasText: bobName }).first()).toBeVisible({ timeout: 15_000 })
      await assertAllOwnerCellsResolved(page, 'initial list')

      // Detail page shows the display name, not the raw id.
      await page.goto(`/backend/devices/${apiRegisteredDeviceId}`, { waitUntil: 'domcontentloaded' })
      await expect(page.getByText(bobName)).toBeVisible({ timeout: 15_000 })

      // -- Degradation (devices.admin without auth.users.list) --------------------
      // Verified before inserting 50 pagination devices so `deviceIdValue` stays on page 1.
      await loginAsScopedUser(
        page,
        `tc-dev-010-degraded-${suffix}@example.test`,
        TEST_PASSWORD,
        scope.tenantId,
        scope.organizationId,
      )
      await page.goto('/backend/devices', { waitUntil: 'domcontentloaded' })
      await expect(page).not.toHaveURL(/\/login/)
      await expect(page.getByText(deviceIdValue)).toBeVisible({ timeout: 15_000 })
      const degradedOwnerLinks = page.locator('table tbody tr td:nth-child(3) a[href^="/backend/users/"]')
      await expect(degradedOwnerLinks.first()).toBeVisible({ timeout: 15_000 })
      const degradedCount = await degradedOwnerLinks.count()
      let sawRawId = false
      for (let i = 0; i < degradedCount; i += 1) {
        const text = (await degradedOwnerLinks.nth(i).innerText()).trim()
        if (RAW_UUID_PATTERN.test(text)) sawRawId = true
      }
      expect(sawRawId, 'at least one owner cell should fall back to a bare id without auth.users.list').toBe(true)

      await gotoDevicesCreateReady(page)
      const degradedUserField = page.locator('[data-crud-field-id="userId"]').first()
      const degradedUserInput = degradedUserField.getByRole('combobox').first()
      await typeIntoCombobox(degradedUserInput, aliceName)
      await expect(page.getByRole('option')).toHaveCount(0, { timeout: 5_000 })

      // -- Owner column across pagination (pageSize=50 -> 51+ devices pushes page 2)
      // Exercises `useDeviceUserLabels` incremental resolution when advancing to page 2.
      await login(page, 'admin')
      for (let i = 0; i < 50; i += 1) {
        paginationDeviceIds.push(
          await registerDeviceForUser(request, adminToken, {
            userId: bobId,
            deviceId: `qa-tc-dev-010-page-${suffix}-${i}`,
          }),
        )
      }

      await page.goto('/backend/devices', { waitUntil: 'domcontentloaded' })
      await assertAllOwnerCellsResolved(page, 'page 1')

      const nextPageButton = page.getByRole('button', { name: 'Next page' })
      await expect(nextPageButton).toBeEnabled({ timeout: 15_000 })
      const page2ResponsePromise = page.waitForResponse(
        (resp) => resp.url().includes(ADMIN_DEVICES_PATH) && resp.url().includes('page=2') && resp.ok(),
        { timeout: 15_000 },
      )
      await nextPageButton.click()
      await page2ResponsePromise
      await assertAllOwnerCellsResolved(page, 'page 2')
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
