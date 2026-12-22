import { randomUUID } from 'node:crypto'
import { expect, test as base, type APIRequestContext, type Page } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { acknowledgeGlobalNotices, DEFAULT_CREDENTIALS } from '@open-mercato/core/helpers/integration/auth'
import { createOrganizationFixture, deleteOrganizationIfExists } from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { deleteGeneralEntityIfExists, expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import type { TimeTrackingSettings } from '../lib/time-tracking/settings'

export const integrationMeta = { dependsOnModules: ['auth', 'configs', 'directory'] }

const TENANTS = '/api/directory/tenants'
const SETTINGS = '/api/staff/timesheets/settings'
const SETTINGS_PAGE = '/backend/staff/time-tracking/settings'
const TENANT_CHANGED_WARNING = 'The tenant changed before the settings were saved. Nothing was saved.'
const SETTINGS_SAVED_FLASH = 'Settings saved.'

type TwoTenantFixture = {
  tenantAId: string
  tenantAName: string
  orgAId: string
  orgAName: string
  tenantBId: string
  tenantBName: string
  orgBId: string
  orgBName: string
  superadminToken: string
}

async function setTenantDailyHours(
  request: APIRequestContext,
  token: string,
  tenantId: string,
  dailyHours: number,
): Promise<void> {
  const response = await apiRequest(request, 'PUT', `${SETTINGS}?changedKeys=targets.dailyHours&expectedTenantId=${encodeURIComponent(tenantId)}`, {
    token,
    headers: { cookie: `om_selected_tenant=${encodeURIComponent(tenantId)}` },
    data: { targets: { dailyHours } },
  })
  expect(response.status(), `Seeding dailyHours=${dailyHours} for tenant ${tenantId}`).toBe(200)
}

async function readTenantDailyHours(
  request: APIRequestContext,
  token: string,
  tenantId: string,
): Promise<number | null> {
  const response = await apiRequest(request, 'GET', SETTINGS, {
    token,
    headers: { cookie: `om_selected_tenant=${encodeURIComponent(tenantId)}` },
  })
  expect(response.status(), `Reading settings for tenant ${tenantId}`).toBe(200)
  const body = await response.json() as TimeTrackingSettings
  return body.targets.dailyHours
}

async function selectScopeInSwitcher(
  page: Page,
  currentOrgName: string,
  targetTenantName: string,
  targetOrgName: string,
): Promise<void> {
  const trigger = page.getByRole('button', { name: `Organization: ${currentOrgName}`, exact: true })
  await expect(trigger).toBeVisible()
  await trigger.click()
  await page.getByRole('combobox', { name: 'Tenant', exact: true }).click()
  await page.getByRole('option', { name: targetTenantName, exact: true }).click()
  await expect(page.getByRole('button', { name: `Organization: ${targetOrgName}`, exact: true })).toBeVisible()
}

const test = base.extend<{ tenants: TwoTenantFixture }>({
  tenants: async ({ request }, provideFixture) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const suffix = randomUUID().slice(0, 8)
    let tenantAId: string | null = null
    let orgAId: string | null = null
    let tenantBId: string | null = null
    let orgBId: string | null = null
    const tenantAName = `QA TT037 Tenant A ${suffix}`
    const orgAName = `QA TT037 Org A ${suffix}`
    const tenantBName = `QA TT037 Tenant B ${suffix}`
    const orgBName = `QA TT037 Org B ${suffix}`

    try {
      const createTenantA = await apiRequest(request, 'POST', TENANTS, {
        token: superadminToken,
        data: { name: tenantAName },
      })
      expect(createTenantA.status()).toBe(201)
      tenantAId = expectId((await readJsonSafe<{ id?: string }>(createTenantA))?.id, 'Tenant A')
      orgAId = await createOrganizationFixture(request, superadminToken, { name: orgAName, tenantId: tenantAId })

      const createTenantB = await apiRequest(request, 'POST', TENANTS, {
        token: superadminToken,
        data: { name: tenantBName },
      })
      expect(createTenantB.status()).toBe(201)
      tenantBId = expectId((await readJsonSafe<{ id?: string }>(createTenantB))?.id, 'Tenant B')
      orgBId = await createOrganizationFixture(request, superadminToken, { name: orgBName, tenantId: tenantBId })

      await setTenantDailyHours(request, superadminToken, tenantAId, 8)
      await setTenantDailyHours(request, superadminToken, tenantBId, 6)

      await provideFixture({
        tenantAId,
        tenantAName,
        orgAId,
        orgAName,
        tenantBId,
        tenantBName,
        orgBId,
        orgBName,
        superadminToken,
      })
    } finally {
      const ids = [tenantAId, tenantBId].filter((id): id is string => Boolean(id))
      try {
        if (ids.length > 0) {
          await withClient(async (client) => {
            await client.query(
              'delete from module_configs where tenant_id = any($1::uuid[]) and module_id = $2',
              [ids, 'staff.time_tracking'],
            )
          })
        }
      } finally {
        await deleteOrganizationIfExists(request, superadminToken, orgBId)
        await deleteOrganizationIfExists(request, superadminToken, orgAId)
        await deleteGeneralEntityIfExists(request, superadminToken, TENANTS, tenantBId)
        await deleteGeneralEntityIfExists(request, superadminToken, TENANTS, tenantAId)
      }
    }
  },
})

async function openSettingsInTenantA(page: Page, baseURL: string | undefined, tenants: TwoTenantFixture): Promise<void> {
  const origin = new URL(baseURL ?? 'http://localhost:3000').origin
  // Authenticate the browser cookie jar directly because getAuthToken() caches bearer tokens
  // across contexts without replaying Set-Cookie headers onto a new page context.
  const loginResponse = await page.request.post('/api/auth/login', { form: DEFAULT_CREDENTIALS.superadmin })
  expect(loginResponse.status(), 'Superadmin browser login').toBe(200)
  await acknowledgeGlobalNotices(page, origin)
  await page.context().addCookies([
    { name: 'om_selected_tenant', value: tenants.tenantAId, url: origin },
    { name: 'om_selected_org', value: tenants.orgAId, url: origin },
  ])
  await page.goto(SETTINGS_PAGE)
  await expect(page.getByRole('button', { name: `Organization: ${tenants.orgAName}`, exact: true })).toBeVisible()
  await expect(page.getByRole('textbox', { name: 'Daily hours target', exact: true })).toHaveValue('8')
}

test('TC-TT-037: two tabs re-sync header and value after tenant-changed warning', async ({ page, context, baseURL, tenants }) => {
  test.slow()
  await openSettingsInTenantA(page, baseURL, tenants)

  const dailyHours = page.getByRole('textbox', { name: 'Daily hours target', exact: true })
  const saveButton = page.getByRole('button', { name: 'Save', exact: true })
  const cancelButton = page.getByRole('button', { name: 'Cancel', exact: true })
  await dailyHours.fill('7')
  await expect(saveButton).toBeEnabled()

  // Tab 2 switches the browser's active tenant to Tenant B.
  const tab2 = await context.newPage()
  try {
    await tab2.goto(SETTINGS_PAGE)
    await expect(tab2.getByRole('button', { name: `Organization: ${tenants.orgAName}`, exact: true })).toBeVisible()
    await selectScopeInSwitcher(tab2, tenants.orgAName, tenants.tenantBName, tenants.orgBName)
    await expect(tab2.getByRole('textbox', { name: 'Daily hours target', exact: true })).toHaveValue('6')
  } finally {
    await tab2.close()
  }

  // Tab 1 attempts Save without reloading: header must switch to Tenant B alongside value 6.
  await saveButton.click()
  await expect(page.getByText(TENANT_CHANGED_WARNING, { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: `Organization: ${tenants.orgBName}`, exact: true })).toBeVisible()
  await expect(dailyHours).toHaveValue('6')
  await expect(saveButton).toBeDisabled()
  await expect(cancelButton).toBeDisabled()
  expect(await readTenantDailyHours(page.request, tenants.superadminToken, tenants.tenantAId)).toBe(8)
  expect(await readTenantDailyHours(page.request, tenants.superadminToken, tenants.tenantBId)).toBe(6)

  // Saving in the synced tenant updates Tenant B only and shows "Settings saved.".
  await dailyHours.fill('5')
  await saveButton.click()
  await expect(page.getByText(SETTINGS_SAVED_FLASH, { exact: true })).toBeVisible()
  expect(await readTenantDailyHours(page.request, tenants.superadminToken, tenants.tenantAId)).toBe(8)
  expect(await readTenantDailyHours(page.request, tenants.superadminToken, tenants.tenantBId)).toBe(5)
})

test('TC-TT-037: first save after in-flight tenant-change warning shows Settings saved', async ({ page, baseURL, tenants }) => {
  test.slow()
  await openSettingsInTenantA(page, baseURL, tenants)

  const dailyHours = page.getByRole('textbox', { name: 'Daily hours target', exact: true })
  const saveButton = page.getByRole('button', { name: 'Save', exact: true })

  let releaseDelayedPut: () => void = () => undefined
  const delayedPutGate = new Promise<void>((resolve) => { releaseDelayedPut = resolve })
  let sawFirstPut = false
  let firstPutStatus = 0
  await page.route(`**${SETTINGS}*`, async (route) => {
    const req = route.request()
    if (req.method() === 'PUT' && !sawFirstPut) {
      sawFirstPut = true
      await delayedPutGate
      // Send the delayed PUT with live browser cookies through Playwright's HTTP client so the
      // real server route sees the newly selected tenant cookie (Chromium ignores Cookie header
      // overrides in route.continue).
      const requestUrl = new URL(req.url())
      const liveCookies = (await page.context().cookies()).filter((cookie) =>
        cookie.domain.replace(/^\./, '') === requestUrl.hostname && requestUrl.pathname.startsWith(cookie.path),
      )
      const headers = { ...req.headers() }
      if (liveCookies.length > 0) {
        headers.cookie = liveCookies.map((cookie) => `${cookie.name}=${cookie.value}`).join('; ')
      }
      const response = await route.fetch({ headers })
      firstPutStatus = response.status()
      await route.fulfill({ response })
      return
    }
    await route.continue()
  })

  await dailyHours.fill('7.5')
  await saveButton.click()
  await expect.poll(() => sawFirstPut).toBe(true)

  // Switch tenant in the same tab while the first PUT is still in flight.
  await selectScopeInSwitcher(page, tenants.orgAName, tenants.tenantBName, tenants.orgBName)
  await expect(dailyHours).toHaveValue('6')

  // Let the first PUT reach the server and receive 409 tenant_scope_changed.
  releaseDelayedPut()
  await expect.poll(() => firstPutStatus, { message: 'The authenticated replay must reach the tenant precondition' }).toBe(409)
  await expect(page.getByText(TENANT_CHANGED_WARNING, { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: `Organization: ${tenants.orgBName}`, exact: true })).toBeVisible()
  await expect(dailyHours).toHaveValue('6')
  await expect(saveButton).toBeDisabled()

  // The very first save in Tenant B must display "Settings saved.".
  await dailyHours.fill('5')
  await saveButton.click()
  await expect(page.getByText(SETTINGS_SAVED_FLASH, { exact: true })).toBeVisible()
  expect(await readTenantDailyHours(page.request, tenants.superadminToken, tenants.tenantAId)).toBe(8)
  expect(await readTenantDailyHours(page.request, tenants.superadminToken, tenants.tenantBId)).toBe(5)
  await page.reload()
  await expect(dailyHours).toHaveValue('5')
})
