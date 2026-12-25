import { randomInt } from 'node:crypto'
import { expect, test, type APIRequestContext, type Page } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import {
  apiRequestWithSelectedOrg,
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { SCHEDULER_JOBS_PATH, SCHEDULER_TEST_COMMAND, type SchedulerJob } from './helpers/scheduler'

/**
 * TC-SCHED-014 [P1]: regression for #14172 — `GET /api/scheduler/jobs` and
 * `/backend/config/scheduled-jobs` must return all organization-scoped schedules
 * in the caller's tenant when a tenant-wide user selects "All organizations"
 * (`om_selected_org=__all__`), without leaking foreign-tenant schedules or
 * widening access for restricted-organization users.
 */

test.use({ trace: 'retain-on-failure', screenshot: 'only-on-failure' })

const ALL_ORGANIZATIONS = '__all__'
const PASSWORD = 'StrongSecret123!'
const TENANT_WIDE_FEATURES = [
  'scheduler.jobs.view',
  'scheduler.jobs.manage',
  'directory.organizations.view',
]
const RESTRICTED_FEATURES = [
  'scheduler.jobs.view',
  'directory.organizations.view',
]

function baseUrl(): string {
  return process.env.BASE_URL || 'http://localhost:3000'
}

async function createTenantFixture(
  request: APIRequestContext,
  superadminToken: string,
  name: string,
): Promise<string> {
  const response = await apiRequest(request, 'POST', '/api/directory/tenants', {
    token: superadminToken,
    data: { name },
  })
  expect(response.status(), 'POST /api/directory/tenants should return 201').toBe(201)
  return expectId((await readJsonSafe<{ id?: string }>(response))?.id, 'tenant fixture should return an id')
}

async function deleteTenantIfExists(
  request: APIRequestContext,
  superadminToken: string | null,
  tenantId: string | null,
): Promise<void> {
  if (!superadminToken || !tenantId) return
  await apiRequest(request, 'DELETE', `/api/directory/tenants?id=${encodeURIComponent(tenantId)}`, {
    token: superadminToken,
  }).catch(() => undefined)
}

async function createScheduleInSelectedOrg(
  request: APIRequestContext,
  token: string,
  selectedOrgId: string,
  input: { name: string; scopeType: 'organization' | 'tenant' },
): Promise<string> {
  const response = await apiRequestWithSelectedOrg(request, 'POST', SCHEDULER_JOBS_PATH, {
    token,
    selectedOrgId,
    data: {
      name: input.name,
      description: 'Created by TC-SCHED-014 integration test',
      scopeType: input.scopeType,
      scheduleType: 'interval',
      scheduleValue: '15m',
      timezone: 'UTC',
      targetType: 'command',
      targetCommand: SCHEDULER_TEST_COMMAND,
      targetPayload: { source: 'tc-sched-014' },
      isEnabled: true,
      sourceType: 'user',
    },
  })
  const body = await readJsonSafe<{ id?: string }>(response)
  expect(response.status(), `POST ${SCHEDULER_JOBS_PATH} (${input.scopeType}) should return 201`).toBe(201)
  return expectId(body?.id, 'schedule create response should include an id')
}

async function deleteScheduleInSelectedOrg(
  request: APIRequestContext,
  token: string | null,
  selectedOrgId: string | null,
  scheduleId: string | null,
): Promise<void> {
  if (!token || !selectedOrgId || !scheduleId) return
  await apiRequestWithSelectedOrg(request, 'DELETE', SCHEDULER_JOBS_PATH, {
    token,
    selectedOrgId,
    data: { id: scheduleId },
  }).catch(() => undefined)
}

async function listScheduleNames(
  request: APIRequestContext,
  token: string,
  selectedOrgId: string,
  query: string,
): Promise<string[]> {
  const response = await apiRequestWithSelectedOrg(request, 'GET', `${SCHEDULER_JOBS_PATH}?${query}`, {
    token,
    selectedOrgId,
  })
  expect(response.status(), `GET ${SCHEDULER_JOBS_PATH}?${query} should return 200`).toBe(200)
  const body = await readJsonSafe<{ items?: SchedulerJob[] }>(response)
  return (body?.items ?? []).map((item) => item.name)
}

async function openScheduledJobsList(page: Page, stamp: string): Promise<void> {
  await page.goto(`/backend/config/scheduled-jobs?search=${encodeURIComponent(stamp)}`, {
    waitUntil: 'domcontentloaded',
  })
  await expect(page.getByRole('button', { name: /^Organization:/ }).first()).toBeVisible()
}

async function openOrganizationMenu(page: Page): Promise<void> {
  await page.getByRole('button', { name: /^Organization:/ }).first().click()
  await expect(page.getByRole('dialog').last()).toBeVisible()
}

async function switchOrganization(page: Page, optionName: string): Promise<void> {
  await openOrganizationMenu(page)
  await page.getByRole('button', { name: optionName, exact: true }).click()
  await expect(page.getByRole('button', { name: `Organization: ${optionName}` }).first()).toBeVisible()
}

async function expectSchedulesTable(page: Page, visible: string[], hidden: string[]): Promise<void> {
  for (const name of visible) {
    await expect(page.getByText(name, { exact: true }).first(), `${name} should be listed`).toBeVisible()
  }
  for (const name of hidden) {
    await expect(page.getByText(name, { exact: true }), `${name} must not be listed`).toHaveCount(0)
  }
}

async function setSelectedOrganizationCookie(page: Page, value: string): Promise<void> {
  await page.context().addCookies([{ name: 'om_selected_org', value, url: baseUrl(), sameSite: 'Lax' }])
}

test.describe('TC-SCHED-014: Scheduled jobs list under All organizations (#14172)', () => {
  test('a tenant-wide non-superadmin sees all same-tenant org schedules under All organizations without foreign-tenant leaks', async ({ page, request }) => {
    test.slow()
    const superadminToken = await getAuthToken(request, 'superadmin')
    const adminToken = await getAuthToken(request, 'admin')
    const { organizationId: homeOrganizationId, tenantId } = getTokenContext(adminToken)
    expectId(homeOrganizationId, 'admin token should carry a home organization')
    expectId(tenantId, 'admin token should carry a tenant')

    const stamp = `qa14172a${Date.now()}${randomInt(1_000_000)}`
    const orgAName = `QA TC-SCHED-014 OrgA ${stamp}`
    const orgBName = `QA TC-SCHED-014 OrgB ${stamp}`
    const schedAName = `SchedA ${stamp}`
    const schedBName = `SchedB ${stamp}`
    const schedTenantName = `SchedTenant ${stamp}`
    const schedForeignName = `SchedForeign ${stamp}`

    let orgAId: string | null = null
    let orgBId: string | null = null
    let tenantWideRoleId: string | null = null
    let tenantWideUserId: string | null = null
    let foreignTenantId: string | null = null
    let foreignOrgId: string | null = null
    let foreignRoleId: string | null = null
    let foreignUserId: string | null = null
    let foreignToken: string | null = null
    let schedAId: string | null = null
    let schedBId: string | null = null
    let schedTenantId: string | null = null
    let schedForeignId: string | null = null

    try {
      orgAId = await createOrganizationFixture(request, superadminToken, {
        name: orgAName,
        tenantId,
        parentId: homeOrganizationId,
      })
      orgBId = await createOrganizationFixture(request, superadminToken, {
        name: orgBName,
        tenantId,
        parentId: homeOrganizationId,
      })

      tenantWideRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-sched-14172-wide-${stamp}`,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: tenantWideRoleId,
        features: TENANT_WIDE_FEATURES,
        organizations: null,
      })
      const tenantWideEmail = `${stamp}-wide@example.com`
      tenantWideUserId = await createUserFixture(request, superadminToken, {
        email: tenantWideEmail,
        password: PASSWORD,
        organizationId: orgAId,
        roles: [tenantWideRoleId],
      })
      const tenantWideToken = await getAuthToken(request, tenantWideEmail, PASSWORD)

      foreignTenantId = await createTenantFixture(request, superadminToken, `QA TC-SCHED-014 Foreign ${stamp}`)
      foreignOrgId = await createOrganizationFixture(request, superadminToken, {
        name: `QA TC-SCHED-014 ForeignOrg ${stamp}`,
        tenantId: foreignTenantId,
      })
      foreignRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-sched-14172-foreign-${stamp}`,
        tenantId: foreignTenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: foreignRoleId,
        features: TENANT_WIDE_FEATURES,
        organizations: [foreignOrgId],
      })
      const foreignEmail = `${stamp}-foreign@example.com`
      foreignUserId = await createUserFixture(request, superadminToken, {
        email: foreignEmail,
        password: PASSWORD,
        organizationId: foreignOrgId,
        roles: [foreignRoleId],
      })
      foreignToken = await getAuthToken(request, foreignEmail, PASSWORD)

      schedAId = await createScheduleInSelectedOrg(request, adminToken, orgAId, {
        name: schedAName,
        scopeType: 'organization',
      })
      schedBId = await createScheduleInSelectedOrg(request, adminToken, orgBId, {
        name: schedBName,
        scopeType: 'organization',
      })
      schedTenantId = await createScheduleInSelectedOrg(request, adminToken, orgAId, {
        name: schedTenantName,
        scopeType: 'tenant',
      })
      schedForeignId = await createScheduleInSelectedOrg(request, foreignToken, foreignOrgId, {
        name: schedForeignName,
        scopeType: 'organization',
      })

      // API verification under All organizations
      const allNames = await listScheduleNames(
        request,
        tenantWideToken,
        ALL_ORGANIZATIONS,
        `search=${encodeURIComponent(stamp)}&pageSize=50`,
      )
      expect(allNames).toContain(schedAName)
      expect(allNames).toContain(schedBName)
      expect(allNames).toContain(schedTenantName)
      expect(allNames).not.toContain(schedForeignName)

      const orgOnlyNames = await listScheduleNames(
        request,
        tenantWideToken,
        ALL_ORGANIZATIONS,
        `search=${encodeURIComponent(stamp)}&scopeType=organization&pageSize=50`,
      )
      expect(orgOnlyNames).toContain(schedAName)
      expect(orgOnlyNames).toContain(schedBName)
      expect(orgOnlyNames).not.toContain(schedTenantName)
      expect(orgOnlyNames).not.toContain(schedForeignName)

      // Browser verification: switch OrgA -> OrgB -> All organizations without reloading
      await setAuthSessionCookies(page, tenantWideToken)
      await openScheduledJobsList(page, stamp)

      await switchOrganization(page, orgAName)
      await expectSchedulesTable(page, [schedAName, schedTenantName], [schedBName, schedForeignName])

      await switchOrganization(page, orgBName)
      await expectSchedulesTable(page, [schedBName, schedTenantName], [schedAName, schedForeignName])

      await switchOrganization(page, 'All organizations')
      await expectSchedulesTable(page, [schedAName, schedBName, schedTenantName], [schedForeignName])
    } finally {
      await deleteScheduleInSelectedOrg(request, adminToken, orgAId, schedAId)
      await deleteScheduleInSelectedOrg(request, adminToken, orgBId, schedBId)
      await deleteScheduleInSelectedOrg(request, adminToken, orgAId, schedTenantId)
      await deleteScheduleInSelectedOrg(request, foreignToken, foreignOrgId, schedForeignId)

      await deleteUserIfExists(request, superadminToken, tenantWideUserId)
      await deleteRoleIfExists(request, superadminToken, tenantWideRoleId)
      await deleteUserIfExists(request, superadminToken, foreignUserId)
      await deleteRoleIfExists(request, superadminToken, foreignRoleId)

      await deleteOrganizationIfExists(request, superadminToken, orgAId)
      await deleteOrganizationIfExists(request, superadminToken, orgBId)
      await deleteOrganizationIfExists(request, superadminToken, foreignOrgId)
      await deleteTenantIfExists(request, superadminToken, foreignTenantId)
    }
  })

  test('a user restricted to OrgA never sees OrgB schedules even with a forced All organizations or OrgB selection', async ({ page, request }) => {
    test.slow()
    const superadminToken = await getAuthToken(request, 'superadmin')
    const adminToken = await getAuthToken(request, 'admin')
    const { organizationId: homeOrganizationId, tenantId } = getTokenContext(adminToken)
    expectId(homeOrganizationId, 'admin token should carry a home organization')
    expectId(tenantId, 'admin token should carry a tenant')

    const stamp = `qa14172r${Date.now()}${randomInt(1_000_000)}`
    const orgAName = `QA TC-SCHED-014 OrgA ${stamp}`
    const orgBName = `QA TC-SCHED-014 OrgB ${stamp}`
    const schedAName = `SchedA ${stamp}`
    const schedBName = `SchedB ${stamp}`

    let orgAId: string | null = null
    let orgBId: string | null = null
    let restrictedRoleId: string | null = null
    let restrictedUserId: string | null = null
    let schedAId: string | null = null
    let schedBId: string | null = null

    try {
      orgAId = await createOrganizationFixture(request, superadminToken, {
        name: orgAName,
        tenantId,
        parentId: homeOrganizationId,
      })
      orgBId = await createOrganizationFixture(request, superadminToken, {
        name: orgBName,
        tenantId,
        parentId: homeOrganizationId,
      })

      restrictedRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-sched-14172-restricted-${stamp}`,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: restrictedRoleId,
        features: RESTRICTED_FEATURES,
        organizations: [orgAId],
      })
      const restrictedEmail = `${stamp}-restricted@example.com`
      restrictedUserId = await createUserFixture(request, superadminToken, {
        email: restrictedEmail,
        password: PASSWORD,
        organizationId: orgAId,
        roles: [restrictedRoleId],
      })
      const restrictedToken = await getAuthToken(request, restrictedEmail, PASSWORD)

      schedAId = await createScheduleInSelectedOrg(request, adminToken, orgAId, {
        name: schedAName,
        scopeType: 'organization',
      })
      schedBId = await createScheduleInSelectedOrg(request, adminToken, orgBId, {
        name: schedBName,
        scopeType: 'organization',
      })

      // API negative controls: forced __all__ and forged OrgB must still exclude SchedB
      const forcedAllNames = await listScheduleNames(
        request,
        restrictedToken,
        ALL_ORGANIZATIONS,
        `search=${encodeURIComponent(stamp)}&scopeType=organization&pageSize=50`,
      )
      expect(forcedAllNames).toContain(schedAName)
      expect(forcedAllNames).not.toContain(schedBName)

      const forgedOrgBResponse = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `${SCHEDULER_JOBS_PATH}?search=${encodeURIComponent(stamp)}&scopeType=organization&pageSize=50`,
        {
          token: restrictedToken,
          selectedOrgId: orgBId,
        },
      )
      expect(
        forgedOrgBResponse.status(),
        'forged unauthorized selected-org cookie should be rejected with 422',
      ).toBe(422)
      const forgedOrgBBody = await readJsonSafe<{ code?: string; items?: SchedulerJob[] }>(forgedOrgBResponse)
      expect(forgedOrgBBody?.code).toBe('organization_selection_invalid')
      expect(forgedOrgBBody?.items).toBeUndefined()
      expect(forgedOrgBResponse.headers()['set-cookie'] ?? '').toContain('om_selected_org=;')

      // Browser negative controls
      await setAuthSessionCookies(page, restrictedToken)
      await openScheduledJobsList(page, stamp)
      await expectSchedulesTable(page, [schedAName], [schedBName])

      await openOrganizationMenu(page)
      await expect(page.getByRole('button', { name: orgAName, exact: true })).toBeVisible()
      await expect(page.getByRole('button', { name: orgBName, exact: true })).toHaveCount(0)
      await expect(page.getByRole('button', { name: 'All organizations', exact: true })).toHaveCount(0)
      await page.keyboard.press('Escape')

      await setSelectedOrganizationCookie(page, ALL_ORGANIZATIONS)
      await openScheduledJobsList(page, stamp)
      await expectSchedulesTable(page, [schedAName], [schedBName])

      await setSelectedOrganizationCookie(page, orgBId)
      await openScheduledJobsList(page, stamp)
      await expectSchedulesTable(page, [schedAName], [schedBName])
    } finally {
      await deleteScheduleInSelectedOrg(request, adminToken, orgAId, schedAId)
      await deleteScheduleInSelectedOrg(request, adminToken, orgBId, schedBId)
      await deleteUserIfExists(request, superadminToken, restrictedUserId)
      await deleteRoleIfExists(request, superadminToken, restrictedRoleId)
      await deleteOrganizationIfExists(request, superadminToken, orgAId)
      await deleteOrganizationIfExists(request, superadminToken, orgBId)
    }
  })
})
