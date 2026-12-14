import { randomUUID } from 'node:crypto'
import { expect, test as base, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { acknowledgeGlobalNotices } from '@open-mercato/core/helpers/integration/auth'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { deleteGeneralEntityIfExists, expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import type { TimeTrackingSettings } from '../lib/time-tracking/settings'

export const integrationMeta = { dependsOnModules: ['auth', 'configs', 'directory'] }

const TENANTS = '/api/directory/tenants'
const SETTINGS = '/api/staff/timesheets/settings'
const SETTINGS_PAGE = '/backend/staff/time-tracking/settings'

async function readSettings(request: APIRequestContext, token: string): Promise<TimeTrackingSettings> {
  const response = await apiRequest(request, 'GET', SETTINGS, { token })
  expect(response.status(), 'The settings API returns the editor’s tenant settings').toBe(200)
  return await response.json() as TimeTrackingSettings
}

const viewerFeatures = ['staff.view', 'staff.timesheets.view']
const editorFeatures = [...viewerFeatures, 'staff.timesheets.settings.manage']

type SettingsUsers = { password: string; createUser: (label: string, features: string[]) => Promise<string> }

const test = base.extend<{ settingsUsers: SettingsUsers }>({
  settingsUsers: async ({ request }, provideFixture) => {
    const superadmin = await getAuthToken(request, 'superadmin')
    const suffix = randomUUID()
    const password = `QA-${suffix}!aA1`
    let tenantId: string | null = null
    let organizationId: string | null = null
    const roleIds: string[] = []
    const userIds: string[] = []

    try {
      const tenant = await apiRequest(request, 'POST', TENANTS, {
        token: superadmin,
        data: { name: `QA TT036 ${suffix}` },
      })
      expect(tenant.status()).toBe(201)
      const createdTenantId = expectId((await readJsonSafe<{ id?: string }>(tenant))?.id, 'Created tenant')
      tenantId = createdTenantId
      const createdOrgId = await createOrganizationFixture(request, superadmin, {
        name: `QA TT036 editor organization ${suffix}`, tenantId,
      })
      organizationId = createdOrgId
      const createUser = async (label: string, features: string[]) => {
        const roleId = await createRoleFixture(request, superadmin, { name: `qa-tt036-${label}-${suffix}`, tenantId: createdTenantId })
        roleIds.push(roleId)
        await setRoleAclFeatures(request, superadmin, { roleId, organizations: [createdOrgId], features })
        const email = `qa-tt036-${label}-${suffix}@example.com`
        userIds.push(await createUserFixture(request, superadmin, { email, password, organizationId: createdOrgId, roles: [roleId] }))
        return email
      }
      await provideFixture({ password, createUser })
    } finally {
      try {
        if (tenantId) {
          await withClient(async (client) => {
            await client.query('delete from module_configs where tenant_id = $1 and module_id = $2', [tenantId, 'staff.time_tracking'])
          })
        }
      } finally {
        for (const userId of userIds) await deleteUserIfExists(request, superadmin, userId)
        for (const roleId of roleIds) await deleteRoleIfExists(request, superadmin, roleId)
        await deleteOrganizationIfExists(request, superadmin, organizationId)
        await deleteGeneralEntityIfExists(request, superadmin, TENANTS, tenantId)
      }
    }
  },
})

test('TC-TT-036: a Polish settings editor preserves a second editor’s saved change', async ({ page, browser, baseURL, settingsUsers }) => {
  const { createUser, password } = settingsUsers
  const editorEmail = await createUser('editor', editorFeatures)
  const secondEditorEmail = await createUser('second', editorFeatures)
  const editorToken = await getAuthToken(page.request, editorEmail, password)
  await acknowledgeGlobalNotices(page)
  const locale = await page.request.post('/api/auth/locale', { data: { locale: 'pl' } })
  expect(locale.status()).toBe(200)
  await page.goto(SETTINGS_PAGE)

  const dailyHours = page.getByRole('textbox', { name: 'Dzienny cel godzin', exact: true })
  const chainStart = page.getByRole('switch', { name: 'Start = koniec poprzedniego wpisu', exact: true })
  await expect(dailyHours).toBeEditable()
  await expect(chainStart).toBeVisible()
  const editorBaseline = await readSettings(page.request, editorToken)
  const originallyChains = editorBaseline.defaults.chainStartFromPreviousEnd
  const nextDailyHours = editorBaseline.targets.dailyHours === 7.5 ? 6.5 : 7.5
  const localizedDailyHours = String(nextDailyHours).replace('.', ',')

  const secondContext = await browser.newContext({ baseURL })
  try {
    const secondPage = await secondContext.newPage()
    await getAuthToken(secondPage.request, secondEditorEmail, password)
    await acknowledgeGlobalNotices(secondPage)
    const secondLocale = await secondPage.request.post('/api/auth/locale', { data: { locale: 'en' } })
    expect(secondLocale.status()).toBe(200)
    await secondPage.goto(SETTINGS_PAGE)
    const secondSwitch = secondPage.getByRole('switch', { name: 'Start = end of the previous entry', exact: true })
    await expect(secondSwitch).toHaveAttribute('aria-checked', String(originallyChains))
    await secondSwitch.click()

    const secondSave = secondPage.waitForResponse((response) =>
      new URL(response.url()).pathname === SETTINGS && response.request().method() === 'PUT',
    )
    await secondPage.getByRole('button', { name: 'Save', exact: true }).click()
    const secondSaveResponse = await secondSave
    expect(secondSaveResponse.status()).toBe(200)
    expect(new URL(secondSaveResponse.url()).searchParams.get('changedKeys')).toBe('defaults.chainStartFromPreviousEnd')
    await expect(secondSwitch).toHaveAttribute('aria-checked', String(!originallyChains))
  } finally {
    await secondContext.close()
  }

  await expect(chainStart).toHaveAttribute('aria-checked', String(originallyChains))
  await dailyHours.fill(localizedDailyHours)
  const saved = page.waitForResponse((response) =>
    new URL(response.url()).pathname === SETTINGS && response.request().method() === 'PUT',
  )
  await page.getByRole('button', { name: 'Zapisz', exact: true }).click()
  const saveResponse = await saved
  expect(saveResponse.status()).toBe(200)
  expect(new URL(saveResponse.url()).searchParams.get('changedKeys')).toBe('targets.dailyHours')

  const expectedSettings = {
    ...editorBaseline,
    defaults: { ...editorBaseline.defaults, chainStartFromPreviousEnd: !originallyChains },
    targets: { ...editorBaseline.targets, dailyHours: nextDailyHours },
  }
  await expect(readSettings(page.request, editorToken)).resolves.toEqual(expectedSettings)
  await page.reload()
  await expect(dailyHours).toHaveValue(localizedDailyHours)
  await expect(chainStart).toHaveAttribute('aria-checked', String(!originallyChains))
  await test.info().attach('settings-reload-pl', { body: await page.screenshot(), contentType: 'image/png' })
})

test('TC-TT-036: tenant mismatches and viewers cannot change settings', async ({ page, request, settingsUsers }) => {
  const { createUser, password } = settingsUsers
  const editorEmail = await createUser('editor', editorFeatures)
  const editorToken = await getAuthToken(request, editorEmail, password)
  const expectedSettings = await readSettings(request, editorToken)
  const dailyHours = expectedSettings.targets.dailyHours === 9 ? 8 : 9
  const mismatchedTenant = new URLSearchParams({ changedKeys: 'targets.dailyHours', expectedTenantId: randomUUID() })
  const rejected = await apiRequest(request, 'PUT', `${SETTINGS}?${mismatchedTenant}`, {
    token: editorToken,
    data: { targets: { dailyHours } },
  })
  expect(rejected.status()).toBe(409)
  await expect(rejected.json()).resolves.toMatchObject({ code: 'tenant_scope_changed' })

  const viewerEmail = await createUser('viewer', viewerFeatures)
  const viewerToken = await getAuthToken(page.request, viewerEmail, password)
  await acknowledgeGlobalNotices(page)
  const viewerLocale = await page.request.post('/api/auth/locale', { data: { locale: 'pl' } })
  expect(viewerLocale.status()).toBe(200)
  await page.goto(SETTINGS_PAGE)
  await expect(page.getByText('Brak dostępu', { exact: true })).toBeVisible()
  await expect(page.getByRole('textbox', { name: 'Dzienny cel godzin', exact: true })).toHaveCount(0)
  const forbidden = await apiRequest(page.request, 'PUT', `${SETTINGS}?changedKeys=targets.dailyHours`, {
    token: viewerToken,
    data: { targets: { dailyHours } },
  })
  expect(forbidden.status()).toBe(403)
  await expect(readSettings(request, editorToken)).resolves.toEqual(expectedSettings)
})
