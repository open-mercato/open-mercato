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
import { deleteStaffEntityIfExists } from '@open-mercato/core/helpers/integration/staffFixtures'
import {
  assignEmployeeToProjectFixture,
  createTimeProjectFixture,
} from '@open-mercato/core/helpers/integration/timesheetFixtures'
import { createTestCustomer, type TestCustomerFixture } from './fixtures'

export const integrationMeta = {
  dependsOnModules: ['customers', 'auth'],
}

const ENTRIES_PATH = '/api/staff/timesheets/time-entries'
const START_TIMER_PATH = `${ENTRIES_PATH}/start-timer`
const REPORTS_PATH = '/api/staff/timesheets/reports'
const MEMBERS_PATH = '/api/staff/team-members'
const PROJECTS_PATH = '/api/staff/timesheets/time-projects'

const DEDICATED_EMPLOYEE_FEATURES = [
  'staff.timesheets.view',
  'staff.timesheets.manage_own',
  'staff.timesheets.projects.view',
  'staff.timesheets.tasks.view',
]

type TimeEntryListItem = {
  id?: string
  started_at?: string | null
  ended_at?: string | null
  locked_report_id?: string | null
}

async function readReportStatus(request: APIRequestContext, token: string, reportId: string): Promise<string | null> {
  const response = await apiRequest(request, 'GET', `${REPORTS_PATH}?id=${encodeURIComponent(reportId)}`, { token })
  expect(response.ok(), `GET ${REPORTS_PATH} should succeed: ${response.status()}`).toBeTruthy()
  const body = (await readJsonSafe<{ items?: Array<{ id?: string; status?: string }> }>(response)) ?? {}
  return body.items?.find((item) => item.id === reportId)?.status ?? null
}

async function readEntry(
  request: APIRequestContext,
  token: string,
  staffMemberId: string,
  entryId: string,
  date: string,
): Promise<TimeEntryListItem | null> {
  const response = await apiRequest(
    request,
    'GET',
    `${ENTRIES_PATH}?staffMemberId=${encodeURIComponent(staffMemberId)}&from=${date}&to=${date}&pageSize=50`,
    { token },
  )
  expect(response.ok(), `GET ${ENTRIES_PATH} should succeed: ${response.status()}`).toBeTruthy()
  const body = (await readJsonSafe<{ items?: TimeEntryListItem[] }>(response)) ?? {}
  return body.items?.find((item) => item.id === entryId) ?? null
}

/**
 * TC-TT-038 — Closing a report while an included timer is running (#7926).
 *
 * Uses a dedicated employee user + linked staff member so concurrent specs that
 * touch the seeded employee cannot interfere with each other's running timers,
 * and creates every fixture inside cleanup-tracked `try`/`finally` blocks.
 *
 * Reproduces the real end-to-end flow:
 *   1. Dedicated employee starts a timer on project B.
 *   2. Manager creates a report covering today and project B (plus a finished
 *      entry on project B) and tries to close it.
 *   3. Close refuses with `409 report_has_running_timer`, names the running entry,
 *      keeps the report in `draft`, and leaves both entries unlocked.
 *   4. Employee can still stop the running timer (not `409 time_entry_locked`)
 *      and then start/stop a timer on another project (not stuck).
 *   5. Closing the report now succeeds and locks both finished entries.
 */
test.describe('TC-TT-038: closing a report refuses running timers (#7926)', () => {
  test('refuses report close while an included timer runs, then allows stop, replace, and close', async ({
    request,
  }) => {
    const stamp = randomUUID().slice(0, 8)
    const today = new Date().toISOString().slice(0, 10)
    const email = `qa-tt38-${stamp}@example.com`
    const password = `QA-${randomUUID()}!aA1`

    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId, organizationId } = getTokenContext(adminToken)

    await withCredentialIsolatedRequest(async (provisionRequest) => {
      const superadminToken = await getAuthToken(provisionRequest, 'superadmin')

      let roleId: string | null = null
      let userId: string | null = null
      let staffMemberId: string | null = null
      let customer: TestCustomerFixture | null = null
      let projectAId: string | null = null
      let projectBId: string | null = null
      let finishedEntryId: string | null = null
      let runningEntryId: string | null = null
      let replacementEntryId: string | null = null
      let reportId: string | null = null

      try {
        roleId = await createRoleFixture(provisionRequest, superadminToken, {
          name: `qa-tt38-${stamp}`,
          tenantId,
        })
        await setRoleAclFeatures(provisionRequest, superadminToken, {
          roleId,
          features: DEDICATED_EMPLOYEE_FEATURES,
          organizations: [organizationId],
        })
        userId = await createUserFixture(provisionRequest, superadminToken, {
          email,
          password,
          organizationId,
          roles: [roleId],
          name: `QA TT38 Employee ${stamp}`,
        })

        const memberRes = await apiRequest(request, 'POST', MEMBERS_PATH, {
          token: adminToken,
          data: { displayName: `QA TT38 Employee ${stamp}`, userId },
        })
        expect(memberRes.status(), `POST ${MEMBERS_PATH} should create dedicated staff member`).toBe(201)
        staffMemberId = expectId(
          (await readJsonSafe<{ id?: string }>(memberRes))?.id,
          'Dedicated staff member id should be returned',
        )

        customer = await createTestCustomer(request, adminToken, { displayName: `QA TT38 Customer ${stamp}` })
        projectAId = await createTimeProjectFixture(request, adminToken, {
          customerId: customer.id,
          name: `QA Timer Replace A ${stamp}`,
          code: `QATRA-${stamp}`,
        })
        projectBId = await createTimeProjectFixture(request, adminToken, {
          customerId: customer.id,
          name: `QA Running Close B ${stamp}`,
          code: `QATRB-${stamp}`,
        })

        await assignEmployeeToProjectFixture(request, adminToken, projectAId, staffMemberId)
        await assignEmployeeToProjectFixture(request, adminToken, projectBId, staffMemberId)

        await withCredentialIsolatedRequest(async (employeeRequest) => {
          const employeeToken = await getAuthToken(employeeRequest, email, password)

          try {
            // Seed a finished billable entry so the report is non-empty and we verify it is NOT locked either.
            const finishedRes = await apiRequest(employeeRequest, 'POST', ENTRIES_PATH, {
              token: employeeToken,
              data: {
                staffMemberId,
                timeProjectId: projectBId,
                date: today,
                durationMinutes: 60,
                isBillable: true,
                notes: `QA finished entry ${stamp}`,
              },
            })
            expect(finishedRes.status(), `POST ${ENTRIES_PATH} should create the finished entry`).toBe(201)
            finishedEntryId = expectId(
              (await readJsonSafe<{ id?: string }>(finishedRes))?.id,
              'finished entry id should be returned',
            )

            // 1. Dedicated employee starts a timer on project B.
            const startRes = await apiRequest(employeeRequest, 'POST', START_TIMER_PATH, {
              token: employeeToken,
              data: { staffMemberId, timeProjectId: projectBId, date: today, notes: `QA running timer ${stamp}` },
            })
            expect(startRes.ok(), `POST ${START_TIMER_PATH} should start timer on project B`).toBeTruthy()
            runningEntryId = expectId(
              (await readJsonSafe<{ id?: string }>(startRes))?.id,
              'running entry id should be returned',
            )

            // 2. Manager creates a report covering today and project B.
            const createReportRes = await apiRequest(request, 'POST', REPORTS_PATH, {
              token: adminToken,
              data: {
                customerId: customer!.id,
                title: `QA Running Timer Report ${stamp}`,
                periodKind: 'custom',
                periodFrom: today,
                periodTo: today,
                timeProjectIds: [projectBId!],
              },
            })
            expect(createReportRes.status(), `POST ${REPORTS_PATH} should create report`).toBe(201)
            reportId = expectId(
              (await readJsonSafe<{ id?: string }>(createReportRes))?.id,
              'report id should be returned',
            )

            // 3. Close MUST refuse with 409 report_has_running_timer and leave nothing locked.
            const blockedClose = await apiRequest(request, 'POST', `${REPORTS_PATH}/${reportId}/close`, {
              token: adminToken,
              data: {},
            })
            expect(blockedClose.status(), 'Close must refuse when an included timer is running').toBe(409)
            const blockedBody = (await readJsonSafe<{ code?: string; runningEntryIds?: string[] }>(blockedClose)) ?? {}
            expect(blockedBody.code).toBe('report_has_running_timer')
            expect(blockedBody.runningEntryIds).toContain(runningEntryId)

            expect(await readReportStatus(request, adminToken, reportId)).toBe('draft')
            const runningAfterRefusal = await readEntry(request, adminToken, staffMemberId!, runningEntryId, today)
            const finishedAfterRefusal = await readEntry(request, adminToken, staffMemberId!, finishedEntryId, today)
            expect(runningAfterRefusal?.locked_report_id ?? null).toBeNull()
            expect(finishedAfterRefusal?.locked_report_id ?? null).toBeNull()

            // 4. Employee stops the running timer (not 409 time_entry_locked) and can replace it on project A.
            const stopRes = await apiRequest(
              employeeRequest,
              'POST',
              `${ENTRIES_PATH}/${encodeURIComponent(runningEntryId)}/timer-stop`,
              { token: employeeToken },
            )
            expect(stopRes.status(), 'Employee must still be able to stop the timer').toBe(200)

            const replaceRes = await apiRequest(employeeRequest, 'POST', START_TIMER_PATH, {
              token: employeeToken,
              data: { staffMemberId, timeProjectId: projectAId, date: today, notes: `QA replacement timer ${stamp}` },
            })
            expect(replaceRes.ok(), 'Employee must be able to start a timer on another project after stopping').toBeTruthy()
            replacementEntryId = expectId(
              (await readJsonSafe<{ id?: string }>(replaceRes))?.id,
              'replacement entry id should be returned',
            )

            // 5. Closing the report now succeeds even while project A (outside this report) has a running timer.
            const closeRes = await apiRequest(request, 'POST', `${REPORTS_PATH}/${reportId}/close`, {
              token: adminToken,
              data: {},
            })
            expect(closeRes.status(), 'Close should succeed once the included timer is stopped').toBe(200)
            const closeBody = (await readJsonSafe<{ status?: string; lockedEntryCount?: number }>(closeRes)) ?? {}
            expect(closeBody.status).toBe('closed')
            expect(closeBody.lockedEntryCount).toBe(2)

            const stoppedAfterClose = await readEntry(request, adminToken, staffMemberId!, runningEntryId, today)
            const finishedAfterClose = await readEntry(request, adminToken, staffMemberId!, finishedEntryId, today)
            expect(stoppedAfterClose?.locked_report_id).toBe(reportId)
            expect(finishedAfterClose?.locked_report_id).toBe(reportId)

            const stopReplacementRes = await apiRequest(
              employeeRequest,
              'POST',
              `${ENTRIES_PATH}/${encodeURIComponent(replacementEntryId)}/timer-stop`,
              { token: employeeToken },
            )
            expect(stopReplacementRes.status(), 'Replacement timer on project A should stop cleanly').toBe(200)
          } finally {
            if (replacementEntryId) {
              await apiRequest(
                employeeRequest,
                'POST',
                `${ENTRIES_PATH}/${encodeURIComponent(replacementEntryId)}/timer-stop`,
                { token: employeeToken },
              ).catch(() => {})
            }
            if (runningEntryId) {
              await apiRequest(
                employeeRequest,
                'POST',
                `${ENTRIES_PATH}/${encodeURIComponent(runningEntryId)}/timer-stop`,
                { token: employeeToken },
              ).catch(() => {})
            }
          }
        })
      } finally {
        if (reportId) {
          await apiRequest(request, 'POST', `${REPORTS_PATH}/${reportId}/unlock`, {
            token: adminToken,
            data: { reason: 'TC-TT-038 cleanup' },
          }).catch(() => {})
        }
        await deleteStaffEntityIfExists(request, adminToken, REPORTS_PATH, reportId)
        for (const entryId of [replacementEntryId, runningEntryId, finishedEntryId]) {
          await deleteStaffEntityIfExists(request, adminToken, ENTRIES_PATH, entryId)
        }
        await deleteStaffEntityIfExists(request, adminToken, PROJECTS_PATH, projectAId)
        await deleteStaffEntityIfExists(request, adminToken, PROJECTS_PATH, projectBId)
        await deleteStaffEntityIfExists(request, adminToken, MEMBERS_PATH, staffMemberId)
        if (customer) await customer.cleanup()
        await deleteUserIfExists(provisionRequest, superadminToken, userId)
        await deleteRoleIfExists(provisionRequest, superadminToken, roleId)
      }
    })
  })
})
