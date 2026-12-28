import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createTestCustomer, type TestCustomerFixture } from './fixtures'

export const integrationMeta = { dependsOnModules: ['customers', 'auth'] }

const ENTRIES_PATH = '/api/staff/timesheets/time-entries'
const BULK_ENTRIES_PATH = '/api/staff/timesheets/time-entries/bulk'
const PROJECTS_PATH = '/api/staff/timesheets/time-projects'
const MEMBERS_PATH = '/api/staff/team-members'

type TimeEntryRow = Record<string, unknown>

async function readEntryById(
  request: APIRequestContext,
  token: string,
  entryId: string,
): Promise<TimeEntryRow> {
  const response = await apiRequest(
    request,
    'GET',
    `${ENTRIES_PATH}?ids=${encodeURIComponent(entryId)}&pageSize=1`,
    { token },
  )
  expect(response.status(), `GET ${ENTRIES_PATH} should succeed for ${entryId}`).toBe(200)
  const body = await readJsonSafe<{ items?: TimeEntryRow[] }>(response)
  const entry = body?.items?.[0]
  expect(entry, `Expected time entry ${entryId} to be returned`).toBeDefined()
  return entry as TimeEntryRow
}

test('TC-STAFF-13984: time-entry rateOverrideAmount requires staff.timesheets.rates.view across create, update, and bulk', async ({
  request,
}) => {
  const adminToken = await getAuthToken(request, 'admin')
  const { tenantId, organizationId } = getTokenContext(adminToken)
  const stamp = randomUUID().slice(0, 8)
  const password = `QA-${randomUUID()}!aA1`
  const roleIds: string[] = []
  const userIds: string[] = []
  const records: Array<{ path: string; id: string }> = []
  let customer: TestCustomerFixture | null = null

  const createRecord = async (path: string, data: Record<string, unknown>): Promise<string> => {
    const response = await apiRequest(request, 'POST', path, { token: adminToken, data })
    expect(response.status(), `POST ${path} should create its fixture`).toBe(201)
    const id = expectId((await readJsonSafe<{ id?: string }>(response))?.id, `POST ${path} should return an id`)
    records.push({ path, id })
    return id
  }

  try {
    customer = await createTestCustomer(request, adminToken, { displayName: `QA13984 customer ${stamp}` })
    const projectId = await createRecord(PROJECTS_PATH, {
      name: `QA13984 project ${stamp}`,
      code: `Q13984-${stamp}`,
      customerId: customer.id,
      status: 'active',
      hourlyRate: 100,
      currencyCode: 'EUR',
      billableByDefault: true,
    })

    const noRatesEmail = `qa-staff-13984-no-rates-${stamp}@example.com`
    const withRatesEmail = `qa-staff-13984-with-rates-${stamp}@example.com`
    let noRatesMemberId = ''
    let withRatesMemberId = ''

    await withCredentialIsolatedRequest(async (provisionRequest) => {
      const superadminToken = await getAuthToken(provisionRequest, 'superadmin')

      const noRatesRoleId = await createRoleFixture(provisionRequest, superadminToken, {
        name: `qa-staff-13984-no-rates-${stamp}`,
        tenantId,
      })
      roleIds.push(noRatesRoleId)
      await setRoleAclFeatures(provisionRequest, superadminToken, {
        roleId: noRatesRoleId,
        features: [
          'staff.timesheets.view',
          'staff.timesheets.manage_own',
          'staff.timesheets.projects.view',
        ],
        organizations: [organizationId],
      })

      const withRatesRoleId = await createRoleFixture(provisionRequest, superadminToken, {
        name: `qa-staff-13984-with-rates-${stamp}`,
        tenantId,
      })
      roleIds.push(withRatesRoleId)
      await setRoleAclFeatures(provisionRequest, superadminToken, {
        roleId: withRatesRoleId,
        features: [
          'staff.timesheets.view',
          'staff.timesheets.manage_own',
          'staff.timesheets.projects.view',
          'staff.timesheets.rates.view',
        ],
        organizations: [organizationId],
      })

      const noRatesUserId = await createUserFixture(provisionRequest, superadminToken, {
        email: noRatesEmail,
        password,
        organizationId,
        roles: [noRatesRoleId],
        name: `QA13984 No Rates ${stamp}`,
      })
      userIds.push(noRatesUserId)

      const withRatesUserId = await createUserFixture(provisionRequest, superadminToken, {
        email: withRatesEmail,
        password,
        organizationId,
        roles: [withRatesRoleId],
        name: `QA13984 With Rates ${stamp}`,
      })
      userIds.push(withRatesUserId)

      noRatesMemberId = await createRecord(MEMBERS_PATH, {
        displayName: `QA13984 Member No Rates ${stamp}`,
        userId: noRatesUserId,
      })
      withRatesMemberId = await createRecord(MEMBERS_PATH, {
        displayName: `QA13984 Member With Rates ${stamp}`,
        userId: withRatesUserId,
      })

      for (const staffMemberId of [noRatesMemberId, withRatesMemberId]) {
        const assignment = await apiRequest(request, 'POST', `${PROJECTS_PATH}/${projectId}/employees`, {
          token: adminToken,
          data: { staffMemberId, status: 'active', assignedStartDate: '2020-01-01' },
        })
        expect(assignment.ok(), 'Project assignment fixture should succeed').toBe(true)
      }
    })

    // 1. Restricted role WITHOUT staff.timesheets.rates.view
    await withCredentialIsolatedRequest(async (restrictedRequest) => {
      const restrictedToken = await getAuthToken(restrictedRequest, noRatesEmail, password)

      // Control create without rateOverrideAmount succeeds (including isBillable)
      const createOk = await apiRequest(restrictedRequest, 'POST', ENTRIES_PATH, {
        token: restrictedToken,
        data: {
          staffMemberId: noRatesMemberId,
          timeProjectId: projectId,
          date: '2031-03-10',
          durationMinutes: 60,
          source: 'manual',
          isBillable: true,
          notes: `QA13984 own entry ${stamp}`,
        },
      })
      expect(createOk.status(), 'Create without rateOverrideAmount should return 201').toBe(201)
      const ownEntryId = expectId((await readJsonSafe<{ id?: string }>(createOk))?.id, 'Expected created entry id')
      records.push({ path: ENTRIES_PATH, id: ownEntryId })

      // Control GET omits money keys for user without rates.view
      const ownEntryRead = await readEntryById(restrictedRequest, restrictedToken, ownEntryId)
      expect(ownEntryRead).not.toHaveProperty('rate_override_amount')
      expect(ownEntryRead).not.toHaveProperty('cost')
      expect(ownEntryRead).not.toHaveProperty('currencyCode')

      // POST with rateOverrideAmount is refused with 403
      const createRateRefused = await apiRequest(restrictedRequest, 'POST', ENTRIES_PATH, {
        token: restrictedToken,
        data: {
          staffMemberId: noRatesMemberId,
          timeProjectId: projectId,
          date: '2031-03-11',
          durationMinutes: 60,
          source: 'manual',
          rateOverrideAmount: 999,
        },
      })
      expect(createRateRefused.status(), 'Create with rateOverrideAmount should be refused with 403').toBe(403)

      // POST with standalone rateOverrideAmountExact is refused with 403
      const createExactRefused = await apiRequest(restrictedRequest, 'POST', ENTRIES_PATH, {
        token: restrictedToken,
        data: {
          staffMemberId: noRatesMemberId,
          timeProjectId: projectId,
          date: '2031-03-11',
          durationMinutes: 60,
          source: 'manual',
          rateOverrideAmountExact: '999',
        },
      })
      expect(createExactRefused.status(), 'Create with rateOverrideAmountExact should be refused with 403').toBe(403)

      // PUT with rateOverrideAmount is refused with 403 and leaves stored rate untouched
      const updateRateRefused = await apiRequest(restrictedRequest, 'PUT', ENTRIES_PATH, {
        token: restrictedToken,
        data: { id: ownEntryId, rateOverrideAmount: 999 },
      })
      expect(updateRateRefused.status(), 'Update with rateOverrideAmount should be refused with 403').toBe(403)
      const adminAfterUpdateRefusal = await readEntryById(request, adminToken, ownEntryId)
      expect(adminAfterUpdateRefusal.rate_override_amount ?? null).toBeNull()

      // Admin sets a custom rate on the entry; restricted user cannot clear it with null
      const adminSetRate = await apiRequest(request, 'PUT', ENTRIES_PATH, {
        token: adminToken,
        data: { id: ownEntryId, rateOverrideAmount: 150 },
      })
      expect(adminSetRate.status(), 'Admin should be able to set rateOverrideAmount').toBe(200)

      const clearRateRefused = await apiRequest(restrictedRequest, 'PUT', ENTRIES_PATH, {
        token: restrictedToken,
        data: { id: ownEntryId, rateOverrideAmount: null },
      })
      expect(clearRateRefused.status(), 'Clearing rateOverrideAmount without rates.view should return 403').toBe(403)

      // Normal PUT omitting rateOverrideAmount (updating notes + isBillable) succeeds and preserves admin's rate
      const normalUpdate = await apiRequest(restrictedRequest, 'PUT', ENTRIES_PATH, {
        token: restrictedToken,
        data: { id: ownEntryId, notes: `QA13984 updated ${stamp}`, isBillable: false },
      })
      expect(normalUpdate.status(), 'Normal edit omitting rateOverrideAmount should return 200').toBe(200)
      const adminAfterNormalUpdate = await readEntryById(request, adminToken, ownEntryId)
      expect(adminAfterNormalUpdate.notes).toBe(`QA13984 updated ${stamp}`)
      expect(adminAfterNormalUpdate.is_billable).toBe(false)
      expect(Number(adminAfterNormalUpdate.rate_override_amount)).toBe(150)

      // Bulk create with rateOverrideAmount is refused with 403
      const bulkCreateRefused = await apiRequest(restrictedRequest, 'POST', BULK_ENTRIES_PATH, {
        token: restrictedToken,
        data: {
          entries: [
            { date: '2031-03-12', timeProjectId: projectId, durationMinutes: 45, rateOverrideAmount: 888 },
          ],
        },
      })
      expect(bulkCreateRefused.status(), 'Bulk create with rateOverrideAmount should return 403').toBe(403)

      // Bulk update with rateOverrideAmount is refused with 403 and preserves stored rate
      const bulkUpdateRefused = await apiRequest(restrictedRequest, 'POST', BULK_ENTRIES_PATH, {
        token: restrictedToken,
        data: {
          entries: [
            { id: ownEntryId, date: '2031-03-10', timeProjectId: projectId, durationMinutes: 75, rateOverrideAmount: 888 },
          ],
        },
      })
      expect(bulkUpdateRefused.status(), 'Bulk update with rateOverrideAmount should return 403').toBe(403)
      const adminAfterBulkRefusal = await readEntryById(request, adminToken, ownEntryId)
      expect(Number(adminAfterBulkRefusal.rate_override_amount)).toBe(150)
      expect(adminAfterBulkRefusal.duration_minutes).toBe(60)

      // Bulk save without rateOverrideAmount succeeds (update + create)
      const bulkAllowed = await apiRequest(restrictedRequest, 'POST', BULK_ENTRIES_PATH, {
        token: restrictedToken,
        data: {
          entries: [
            { id: ownEntryId, date: '2031-03-10', timeProjectId: projectId, durationMinutes: 75, isBillable: true },
            { date: '2031-03-12', timeProjectId: projectId, durationMinutes: 45, notes: `QA13984 bulk ${stamp}` },
          ],
        },
      })
      expect(bulkAllowed.status(), 'Bulk save omitting rateOverrideAmount should return 200').toBe(200)
      const listBulkCreated = await apiRequest(
        request,
        'GET',
        `${ENTRIES_PATH}?staffMemberId=${encodeURIComponent(noRatesMemberId)}&from=2031-03-12&to=2031-03-12`,
        { token: adminToken },
      )
      expect(listBulkCreated.status()).toBe(200)
      const bulkRows = (await readJsonSafe<{ items?: Array<{ id?: string }> }>(listBulkCreated))?.items ?? []
      for (const row of bulkRows) {
        if (typeof row.id === 'string') records.push({ path: ENTRIES_PATH, id: row.id })
      }
      const adminAfterBulkAllowed = await readEntryById(request, adminToken, ownEntryId)
      expect(adminAfterBulkAllowed.duration_minutes).toBe(75)
      expect(Number(adminAfterBulkAllowed.rate_override_amount)).toBe(150)
    })

    // 2. Control role WITH staff.timesheets.rates.view
    await withCredentialIsolatedRequest(async (allowedRequest) => {
      const allowedToken = await getAuthToken(allowedRequest, withRatesEmail, password)

      // Create with rateOverrideAmount succeeds
      const createOk = await apiRequest(allowedRequest, 'POST', ENTRIES_PATH, {
        token: allowedToken,
        data: {
          staffMemberId: withRatesMemberId,
          timeProjectId: projectId,
          date: '2031-03-13',
          durationMinutes: 60,
          source: 'manual',
          rateOverrideAmount: 250,
        },
      })
      expect(createOk.status(), 'Control role with rates.view should create entry with rateOverrideAmount').toBe(201)
      const entryId = expectId((await readJsonSafe<{ id?: string }>(createOk))?.id, 'Expected control entry id')
      records.push({ path: ENTRIES_PATH, id: entryId })

      const createdRead = await readEntryById(allowedRequest, allowedToken, entryId)
      expect(Number(createdRead.rate_override_amount)).toBe(250)

      // Update with rateOverrideAmount succeeds
      const updateOk = await apiRequest(allowedRequest, 'PUT', ENTRIES_PATH, {
        token: allowedToken,
        data: { id: entryId, rateOverrideAmount: 275 },
      })
      expect(updateOk.status(), 'Control role with rates.view should update rateOverrideAmount').toBe(200)
      const updatedRead = await readEntryById(allowedRequest, allowedToken, entryId)
      expect(Number(updatedRead.rate_override_amount)).toBe(275)

      // Bulk create + update with rateOverrideAmount succeeds
      const bulkOk = await apiRequest(allowedRequest, 'POST', BULK_ENTRIES_PATH, {
        token: allowedToken,
        data: {
          entries: [
            { id: entryId, date: '2031-03-13', timeProjectId: projectId, durationMinutes: 90, rateOverrideAmount: 300 },
            { date: '2031-03-14', timeProjectId: projectId, durationMinutes: 30, rateOverrideAmount: 310 },
          ],
        },
      })
      expect(bulkOk.status(), 'Control role with rates.view should bulk-save rateOverrideAmount').toBe(200)
      const afterBulkUpdate = await readEntryById(allowedRequest, allowedToken, entryId)
      expect(Number(afterBulkUpdate.rate_override_amount)).toBe(300)

      const listControlBulk = await apiRequest(
        request,
        'GET',
        `${ENTRIES_PATH}?staffMemberId=${encodeURIComponent(withRatesMemberId)}&from=2031-03-14&to=2031-03-14`,
        { token: adminToken },
      )
      expect(listControlBulk.status()).toBe(200)
      const controlBulkRows = (await readJsonSafe<{ items?: TimeEntryRow[] }>(listControlBulk))?.items ?? []
      expect(controlBulkRows.length).toBe(1)
      expect(Number(controlBulkRows[0].rate_override_amount)).toBe(310)
      if (typeof controlBulkRows[0].id === 'string') {
        records.push({ path: ENTRIES_PATH, id: controlBulkRows[0].id })
      }
    })
  } finally {
    const seen = new Set<string>()
    for (const record of [...records].reverse()) {
      const key = `${record.path}:${record.id}`
      if (seen.has(key)) continue
      seen.add(key)
      await apiRequest(request, 'DELETE', `${record.path}?id=${encodeURIComponent(record.id)}`, {
        token: adminToken,
      }).catch(() => {})
    }
    if (customer) await customer.cleanup()
    await withCredentialIsolatedRequest(async (provisionRequest) => {
      const superadminToken = await getAuthToken(provisionRequest, 'superadmin')
      for (const userId of userIds) await deleteUserIfExists(provisionRequest, superadminToken, userId)
      for (const roleId of roleIds) await deleteRoleIfExists(provisionRequest, superadminToken, roleId)
    })
  }
})
