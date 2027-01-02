import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext, type APIResponse } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient, type IntegrationDbClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { deleteStaffEntityIfExists } from '@open-mercato/core/helpers/integration/staffFixtures'
import {
  assignEmployeeToProjectFixture,
  createTimeProjectFixture,
} from '@open-mercato/core/helpers/integration/timesheetFixtures'
import { expectOperation, skipIfUndoTestsDisabled } from '@open-mercato/core/helpers/integration/undoHarness'
import { createTestCustomer, type TestCustomerFixture } from './fixtures'

export const integrationMeta = {
  dependsOnModules: ['customers', 'auth', 'audit_logs'],
}

const ENTRIES_PATH = '/api/staff/timesheets/time-entries'
const BULK_PATH = `${ENTRIES_PATH}/bulk`
const REPORTS_PATH = '/api/staff/timesheets/reports'
const MEMBERS_PATH = '/api/staff/team-members'
const PROJECTS_PATH = '/api/staff/timesheets/time-projects'
const UNDO_PATH = '/api/audit_logs/audit-logs/actions/undo'

const DEDICATED_EMPLOYEE_FEATURES = [
  'staff.timesheets.view',
  'staff.timesheets.manage_own',
  'staff.timesheets.projects.view',
  'staff.timesheets.tasks.view',
  'audit_logs.undo_self',
]

type SettledResponse = { status: number; ok: boolean; body: string }

async function settle(response: APIResponse): Promise<SettledResponse> {
  return { status: response.status(), ok: response.ok(), body: await response.text() }
}

function parseJsonBody<T>(body: string): T | null {
  try {
    return JSON.parse(body) as T
  } catch {
    return null
  }
}

async function readEntryMinutes(
  entryId: string,
): Promise<{ durationMinutes: number; roundedMinutes: number | null; lockedReportId: string | null }> {
  return withClient(async (client) => {
    const result = await client.query<{
      duration_minutes: number
      rounded_minutes: number | null
      locked_report_id: string | null
    }>('select duration_minutes, rounded_minutes, locked_report_id from staff_time_entries where id = $1', [entryId])
    const row = result.rows[0]
    expect(row, `entry ${entryId} should exist`).toBeTruthy()
    return {
      durationMinutes: Number(row.duration_minutes),
      roundedMinutes: row.rounded_minutes === null ? null : Number(row.rounded_minutes),
      lockedReportId: row.locked_report_id ?? null,
    }
  })
}

async function countEntriesOnCell(staffMemberId: string, projectId: string, date: string): Promise<number> {
  return withClient(async (client) => {
    const result = await client.query<{ cnt: string }>(
      `select count(*)::text as cnt
         from staff_time_entries
        where staff_member_id = $1
          and time_project_id = $2
          and date = $3::date
          and deleted_at is null`,
      [staffMemberId, projectId, date],
    )
    return Number(result.rows[0]?.cnt ?? 0)
  })
}

/**
 * Waits until at least `count` backend sessions are queued behind `blockerPid`'s
 * row lock in `pg_stat_activity`, proving the competing request passed its
 * pre-flight check and is parked inside the transactional lock window.
 */
async function waitForLockWaiters(
  observer: IntegrationDbClient,
  blockerPid: number,
  count: number,
  getEarlySettlement?: () => string | null,
): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const settled = getEarlySettlement?.()
    if (settled) {
      throw new Error(`[internal] Competing write settled before queuing behind the entry row lock: ${settled}`)
    }
    const result = await observer.query<{ pid: number; blockers: number[] }>(
      `select pid, pg_blocking_pids(pid) as blockers from pg_stat_activity where wait_event_type = 'Lock'`,
    )
    const blocked = new Set<number>([blockerPid])
    let grew = true
    while (grew) {
      grew = false
      for (const row of result.rows) {
        if (blocked.has(row.pid)) continue
        if ((row.blockers ?? []).some((pid) => blocked.has(Number(pid)))) {
          blocked.add(row.pid)
          grew = true
        }
      }
    }
    if (blocked.size - 1 >= count) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error('[internal] The competing write never queued behind the held staff_time_entries row lock')
}

/**
 * Holds `FOR UPDATE` on `entryId` (playing report close's lock in `loadReportData`),
 * waits for `send` to pass its pre-flight read and block on the row lock, then sets
 * `locked_report_id = reportId` and commits before awaiting the competing response.
 */
async function raceReportFreezeAgainst(
  entryId: string,
  reportId: string,
  send: () => Promise<SettledResponse>,
): Promise<SettledResponse> {
  return withClient(async (blocker) =>
    withClient(async (observer) => {
      const blockerPid = Number(
        (await blocker.query<{ pid: number }>('select pg_backend_pid() as pid')).rows[0]?.pid,
      )
      let pending: Promise<SettledResponse> | null = null
      let earlySettlement: string | null = null
      await blocker.query('begin')
      await blocker.query(`set local lock_timeout = '10s'`)
      try {
        const locked = await blocker.query(
          'select id from staff_time_entries where id = $1 and deleted_at is null for update',
          [entryId],
        )
        expect(locked.rows, 'blocker holds the live time entry row').toHaveLength(1)

        pending = send()
          .then((settled) => {
            earlySettlement ??= `HTTP ${settled.status} ${settled.body}`
            return settled
          })
          .catch((err) => {
            earlySettlement ??= err instanceof Error ? err.message : String(err)
            throw err
          })
        // Prevent unhandled rejection if `send()` fails before `await pending`.
        pending.catch(() => {})
        await waitForLockWaiters(observer, blockerPid, 1, () => earlySettlement)

        await blocker.query(
          'update staff_time_entries set locked_report_id = $1, locked_at = now(), updated_at = now() where id = $2',
          [reportId, entryId],
        )
        await blocker.query('commit')
        return await pending
      } catch (error) {
        await blocker.query('rollback').catch(() => {})
        if (pending) await pending.catch(() => null)
        throw error
      }
    }),
  )
}

async function createEntry(
  request: APIRequestContext,
  token: string,
  params: { staffMemberId: string; timeProjectId: string; date: string; durationMinutes: number; notes: string },
): Promise<string> {
  const response = await apiRequest(request, 'POST', ENTRIES_PATH, {
    token,
    data: {
      staffMemberId: params.staffMemberId,
      timeProjectId: params.timeProjectId,
      date: params.date,
      durationMinutes: params.durationMinutes,
      isBillable: true,
      notes: params.notes,
    },
  })
  expect(response.status(), `POST ${ENTRIES_PATH} should create entry`).toBe(201)
  return expectId((await readJsonSafe<{ id?: string }>(response))?.id, 'entry id should be returned')
}

async function createDraftReport(
  request: APIRequestContext,
  adminToken: string,
  params: { customerId: string; projectId: string; date: string; title: string },
): Promise<string> {
  const response = await apiRequest(request, 'POST', REPORTS_PATH, {
    token: adminToken,
    data: {
      customerId: params.customerId,
      title: params.title,
      periodKind: 'custom',
      periodFrom: params.date,
      periodTo: params.date,
      timeProjectIds: [params.projectId],
    },
  })
  expect(response.status(), `POST ${REPORTS_PATH} should create draft report`).toBe(201)
  return expectId((await readJsonSafe<{ id?: string }>(response))?.id, 'report id should be returned')
}

async function cleanupCaseFixtures(
  request: APIRequestContext,
  adminToken: string,
  fixtures: { reportId?: string | null; entryId?: string | null; projectId?: string | null },
): Promise<void> {
  if (fixtures.reportId) {
    await apiRequest(request, 'POST', `${REPORTS_PATH}/${fixtures.reportId}/unlock`, {
      token: adminToken,
      data: { reason: 'TC-TT-039 cleanup' },
    }).catch(() => {})
  }
  if (fixtures.entryId) {
    await withClient(async (client) => {
      await client.query('update staff_time_entries set locked_report_id = null, locked_at = null where id = $1', [
        fixtures.entryId,
      ])
    }).catch(() => {})
  }
  if (fixtures.reportId) {
    await deleteStaffEntityIfExists(request, adminToken, REPORTS_PATH, fixtures.reportId)
  }
  await deleteStaffEntityIfExists(request, adminToken, ENTRIES_PATH, fixtures.entryId ?? null)
  await deleteStaffEntityIfExists(request, adminToken, PROJECTS_PATH, fixtures.projectId ?? null)
}

/**
 * TC-TT-039: A time entry cannot change while its report is being closed (#13985).
 *
 * Verifies transactional `PESSIMISTIC_WRITE` row-lock freeze re-checks across:
 *   1. Controls: unlocked update succeeds, real report close freezes entries,
 *      and subsequent update / bulk writes are refused with `409 time_entry_locked`.
 *   2. `PUT /api/staff/timesheets/time-entries` vs in-flight report freeze.
 *   3. `POST /api/staff/timesheets/time-entries/bulk` (by id) vs in-flight report freeze.
 *   4. `POST /api/staff/timesheets/time-entries/bulk` (id-less cell) vs in-flight report freeze.
 *   5. `POST /api/audit_logs/audit-logs/actions/undo` of an update vs in-flight report freeze.
 */
test.describe('TC-TT-039: time entry writes serialize with report close freeze (#13985)', () => {
  let adminToken = ''
  let employeeEmail = ''
  let employeePassword = ''
  let roleId: string | null = null
  let userId: string | null = null
  let staffMemberId: string | null = null
  let customer: TestCustomerFixture | null = null
  const today = new Date().toISOString().slice(0, 10)

  test.beforeAll(async ({ request }) => {
    const stamp = randomUUID().slice(0, 8)
    employeeEmail = `qa-tt39-${stamp}@example.com`
    employeePassword = `QA-${randomUUID()}!aA1`
    adminToken = await getAuthToken(request, 'admin')
    const { tenantId, organizationId } = getTokenContext(adminToken)

    await withCredentialIsolatedRequest(async (provisionRequest) => {
      const superadminToken = await getAuthToken(provisionRequest, 'superadmin')
      roleId = await createRoleFixture(provisionRequest, superadminToken, {
        name: `qa-tt39-${stamp}`,
        tenantId,
      })
      await setRoleAclFeatures(provisionRequest, superadminToken, {
        roleId,
        features: DEDICATED_EMPLOYEE_FEATURES,
        organizations: [organizationId],
      })
      userId = await createUserFixture(provisionRequest, superadminToken, {
        email: employeeEmail,
        password: employeePassword,
        organizationId,
        roles: [roleId],
        name: `QA TT39 Employee ${stamp}`,
      })
    })

    const memberRes = await apiRequest(request, 'POST', MEMBERS_PATH, {
      token: adminToken,
      data: { displayName: `QA TT39 Employee ${stamp}`, userId },
    })
    expect(memberRes.status(), `POST ${MEMBERS_PATH} should create staff member`).toBe(201)
    staffMemberId = expectId(
      (await readJsonSafe<{ id?: string }>(memberRes))?.id,
      'staff member id should be returned',
    )
    customer = await createTestCustomer(request, adminToken, { displayName: `QA TT39 Customer ${stamp}` })
  })

  test.afterAll(async ({ request }) => {
    if (adminToken) {
      await deleteStaffEntityIfExists(request, adminToken, MEMBERS_PATH, staffMemberId)
    }
    if (customer) await customer.cleanup()
    if (userId || roleId) {
      await withCredentialIsolatedRequest(async (provisionRequest) => {
        const superadminToken = await getAuthToken(provisionRequest, 'superadmin')
        await deleteUserIfExists(provisionRequest, superadminToken, userId)
        await deleteRoleIfExists(provisionRequest, superadminToken, roleId)
      })
    }
  })

  async function setupProjectAndEntry(
    request: APIRequestContext,
    employeeRequest: APIRequestContext,
    employeeToken: string,
    suffix: string,
  ): Promise<{ projectId: string; entryId: string; reportId: string }> {
    const stamp = randomUUID().slice(0, 8)
    const projectId = await createTimeProjectFixture(request, adminToken, {
      customerId: customer!.id,
      name: `QA Freeze ${suffix} ${stamp}`,
      code: `QAF${suffix}-${stamp}`,
    })
    let entryId: string | null = null
    try {
      await assignEmployeeToProjectFixture(request, adminToken, projectId, staffMemberId!)
      entryId = await createEntry(employeeRequest, employeeToken, {
        staffMemberId: staffMemberId!,
        timeProjectId: projectId,
        date: today,
        durationMinutes: 60,
        notes: `QA ${suffix} ${stamp}`,
      })
      const reportId = await createDraftReport(request, adminToken, {
        customerId: customer!.id,
        projectId,
        date: today,
        title: `QA Freeze ${suffix} ${stamp}`,
      })
      return { projectId, entryId, reportId }
    } catch (error) {
      await deleteStaffEntityIfExists(request, adminToken, ENTRIES_PATH, entryId)
      await deleteStaffEntityIfExists(request, adminToken, PROJECTS_PATH, projectId)
      throw error
    }
  }

  test('controls: unlocked update succeeds, real report close freezes, and post-close PUT/bulk return 409', async ({
    request,
  }) => {
    let projectId: string | null = null
    let entryId: string | null = null
    let reportId: string | null = null
    try {
      await withCredentialIsolatedRequest(async (employeeRequest) => {
        const employeeToken = await getAuthToken(employeeRequest, employeeEmail, employeePassword)
        const fixtures = await setupProjectAndEntry(request, employeeRequest, employeeToken, 'CTRL')
        projectId = fixtures.projectId
        entryId = fixtures.entryId
        reportId = fixtures.reportId

        const unlockedPut = await apiRequest(employeeRequest, 'PUT', ENTRIES_PATH, {
          token: employeeToken,
          data: { id: entryId, durationMinutes: 75 },
        })
        expect(unlockedPut.status(), 'Unlocked PUT should succeed').toBe(200)
        expect((await readEntryMinutes(entryId)).durationMinutes).toBe(75)

        const closeRes = await apiRequest(request, 'POST', `${REPORTS_PATH}/${reportId}/close`, {
          token: adminToken,
          data: {},
        })
        expect(closeRes.status(), 'Real report close should succeed').toBe(200)

        const postClosePut = await apiRequest(employeeRequest, 'PUT', ENTRIES_PATH, {
          token: employeeToken,
          data: { id: entryId, durationMinutes: 120 },
        })
        expect(postClosePut.status(), 'PUT after close must be refused with 409').toBe(409)
        const postClosePutBody = (await readJsonSafe<{ code?: string; lockedReportId?: string }>(postClosePut)) ?? {}
        expect(postClosePutBody.code).toBe('time_entry_locked')
        expect(postClosePutBody.lockedReportId).toBe(reportId)

        const postCloseBulk = await apiRequest(employeeRequest, 'POST', BULK_PATH, {
          token: employeeToken,
          data: { entries: [{ id: entryId, date: today, timeProjectId: projectId, durationMinutes: 120 }] },
        })
        expect(postCloseBulk.status(), 'Bulk update after close must be refused with 409').toBe(409)
        const postCloseBulkBody = (await readJsonSafe<{ code?: string; lockedReportId?: string }>(postCloseBulk)) ?? {}
        expect(postCloseBulkBody.code).toBe('time_entry_locked')
        expect(postCloseBulkBody.lockedReportId).toBe(reportId)
        expect((await readEntryMinutes(entryId)).durationMinutes).toBe(75)
      })
    } finally {
      await cleanupCaseFixtures(request, adminToken, { reportId, entryId, projectId })
    }
  })

  test('PUT /time-entries waits for the entry lock and returns 409 when report close freezes the row', async ({
    request,
  }) => {
    let projectId: string | null = null
    let entryId: string | null = null
    let reportId: string | null = null
    try {
      await withCredentialIsolatedRequest(async (employeeRequest) => {
        const employeeToken = await getAuthToken(employeeRequest, employeeEmail, employeePassword)
        const fixtures = await setupProjectAndEntry(request, employeeRequest, employeeToken, 'PUT')
        projectId = fixtures.projectId
        entryId = fixtures.entryId
        reportId = fixtures.reportId

        const response = await raceReportFreezeAgainst(entryId, reportId, () =>
          withCredentialIsolatedRequest((isolated) =>
            apiRequest(isolated, 'PUT', ENTRIES_PATH, {
              token: employeeToken,
              data: { id: entryId, durationMinutes: 180 },
              timeout: 15_000,
              retryTransport: false,
            }).then(settle),
          ),
        )
        expect(response.status, `Concurrent PUT must return 409: ${response.body}`).toBe(409)
        expect(parseJsonBody<{ code?: string; lockedReportId?: string }>(response.body)).toMatchObject({
          code: 'time_entry_locked',
          lockedReportId: reportId,
        })
        expect(await readEntryMinutes(entryId)).toMatchObject({
          durationMinutes: 60,
          lockedReportId: reportId,
        })
      })
    } finally {
      await cleanupCaseFixtures(request, adminToken, { reportId, entryId, projectId })
    }
  })

  test('POST /time-entries/bulk by id waits for the entry lock and returns 409 when report close freezes the row', async ({
    request,
  }) => {
    let projectId: string | null = null
    let entryId: string | null = null
    let reportId: string | null = null
    try {
      await withCredentialIsolatedRequest(async (employeeRequest) => {
        const employeeToken = await getAuthToken(employeeRequest, employeeEmail, employeePassword)
        const fixtures = await setupProjectAndEntry(request, employeeRequest, employeeToken, 'BID')
        projectId = fixtures.projectId
        entryId = fixtures.entryId
        reportId = fixtures.reportId

        const response = await raceReportFreezeAgainst(entryId, reportId, () =>
          withCredentialIsolatedRequest((isolated) =>
            apiRequest(isolated, 'POST', BULK_PATH, {
              token: employeeToken,
              data: { entries: [{ id: entryId, date: today, timeProjectId: projectId, durationMinutes: 180 }] },
              timeout: 15_000,
              retryTransport: false,
            }).then(settle),
          ),
        )
        expect(response.status, `Concurrent bulk-by-id must return 409: ${response.body}`).toBe(409)
        expect(parseJsonBody<{ code?: string; lockedReportId?: string }>(response.body)).toMatchObject({
          code: 'time_entry_locked',
          lockedReportId: reportId,
        })
        expect(await readEntryMinutes(entryId)).toMatchObject({
          durationMinutes: 60,
          lockedReportId: reportId,
        })
      })
    } finally {
      await cleanupCaseFixtures(request, adminToken, { reportId, entryId, projectId })
    }
  })

  test('POST /time-entries/bulk id-less cell waits for the entry lock and returns 409 when report close freezes the cell', async ({
    request,
  }) => {
    let projectId: string | null = null
    let entryId: string | null = null
    let reportId: string | null = null
    try {
      await withCredentialIsolatedRequest(async (employeeRequest) => {
        const employeeToken = await getAuthToken(employeeRequest, employeeEmail, employeePassword)
        const fixtures = await setupProjectAndEntry(request, employeeRequest, employeeToken, 'BCEL')
        projectId = fixtures.projectId
        entryId = fixtures.entryId
        reportId = fixtures.reportId

        const response = await raceReportFreezeAgainst(entryId, reportId, () =>
          withCredentialIsolatedRequest((isolated) =>
            apiRequest(isolated, 'POST', BULK_PATH, {
              token: employeeToken,
              data: { entries: [{ date: today, timeProjectId: projectId, durationMinutes: 90 }] },
              timeout: 15_000,
              retryTransport: false,
            }).then(settle),
          ),
        )
        expect(response.status, `Concurrent id-less bulk must return 409: ${response.body}`).toBe(409)
        expect(parseJsonBody<{ code?: string; lockedReportId?: string }>(response.body)).toMatchObject({
          code: 'time_entry_locked',
          lockedReportId: reportId,
        })
        expect(await countEntriesOnCell(staffMemberId!, projectId, today)).toBe(1)
        expect(await readEntryMinutes(entryId)).toMatchObject({
          durationMinutes: 60,
          lockedReportId: reportId,
        })
      })
    } finally {
      await cleanupCaseFixtures(request, adminToken, { reportId, entryId, projectId })
    }
  })

  test('undo of an update waits for the entry lock and returns 409 when report close freezes the row', async ({
    request,
  }) => {
    skipIfUndoTestsDisabled()
    let projectId: string | null = null
    let entryId: string | null = null
    let reportId: string | null = null
    try {
      await withCredentialIsolatedRequest(async (employeeRequest) => {
        const employeeToken = await getAuthToken(employeeRequest, employeeEmail, employeePassword)
        const fixtures = await setupProjectAndEntry(request, employeeRequest, employeeToken, 'UNDO')
        projectId = fixtures.projectId
        entryId = fixtures.entryId
        reportId = fixtures.reportId

        const editRes = await apiRequest(employeeRequest, 'PUT', ENTRIES_PATH, {
          token: employeeToken,
          data: { id: entryId, durationMinutes: 90 },
        })
        expect(editRes.status(), 'Initial update before undo race should succeed').toBe(200)
        const operation = expectOperation(editRes, 'staff.timesheets.time_entries.update')

        const response = await raceReportFreezeAgainst(entryId, reportId, () =>
          withCredentialIsolatedRequest((isolated) =>
            apiRequest(isolated, 'POST', UNDO_PATH, {
              token: employeeToken,
              data: { undoToken: operation.undoToken },
              timeout: 15_000,
              retryTransport: false,
            }).then(settle),
          ),
        )
        expect(response.status, `Concurrent undo of update must return 409: ${response.body}`).toBe(409)
        expect(parseJsonBody<{ code?: string; lockedReportId?: string }>(response.body)).toMatchObject({
          code: 'time_entry_locked',
          lockedReportId: reportId,
        })
        expect(await readEntryMinutes(entryId)).toMatchObject({
          durationMinutes: 90,
          lockedReportId: reportId,
        })
      })
    } finally {
      await cleanupCaseFixtures(request, adminToken, { reportId, entryId, projectId })
    }
  })
})
