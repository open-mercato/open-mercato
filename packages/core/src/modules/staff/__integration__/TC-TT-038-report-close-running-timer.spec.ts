import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { deleteStaffEntityIfExists } from '@open-mercato/core/helpers/integration/staffFixtures'
import {
  assignEmployeeToProjectFixture,
  createTimeProjectFixture,
} from '@open-mercato/core/helpers/integration/timesheetFixtures'
import { createTestCustomer } from './fixtures'

export const integrationMeta = {
  dependsOnModules: ['customers'],
}

const ENTRIES_PATH = '/api/staff/timesheets/time-entries'
const START_TIMER_PATH = `${ENTRIES_PATH}/start-timer`
const REPORTS_PATH = '/api/staff/timesheets/reports'

type TimeEntryListItem = {
  id?: string
  started_at?: string | null
  ended_at?: string | null
  locked_report_id?: string | null
}

async function getSelfStaffMemberId(request: APIRequestContext, token: string): Promise<string> {
  const response = await apiRequest(request, 'GET', '/api/staff/team-members/self', { token })
  expect(response.ok(), 'GET /api/staff/team-members/self should succeed').toBeTruthy()
  const body = (await readJsonSafe<{ member?: { id?: string } }>(response)) ?? {}
  const staffMemberId = body.member?.id ?? ''
  expect(staffMemberId.length > 0, 'Employee must have a staff member profile').toBeTruthy()
  return staffMemberId
}

async function stopRunningTimers(request: APIRequestContext, token: string, staffMemberId: string): Promise<void> {
  const response = await apiRequest(
    request,
    'GET',
    `${ENTRIES_PATH}?staffMemberId=${encodeURIComponent(staffMemberId)}&running=true&pageSize=50`,
    { token },
  )
  if (!response.ok()) return
  const body = (await readJsonSafe<{ items?: TimeEntryListItem[] }>(response)) ?? {}
  for (const item of body.items ?? []) {
    if (!item.id) continue
    await apiRequest(request, 'POST', `${ENTRIES_PATH}/${encodeURIComponent(item.id)}/timer-stop`, { token }).catch(
      () => {},
    )
  }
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
 * Reproduces the real end-to-end flow:
 *   1. An employee starts a timer on project B.
 *   2. A manager creates a report covering today and project B (plus a finished
 *      entry on project B) and tries to close it.
 *   3. Close refuses with `409 report_has_running_timer`, names the running entry,
 *      keeps the report in `draft`, and leaves both entries unlocked.
 *   4. The employee can still stop the running timer (not `409 time_entry_locked`)
 *      and then start/stop a timer on another project (not stuck).
 *   5. Closing the report now succeeds and locks both finished entries.
 */
test.describe('TC-TT-038: closing a report refuses running timers (#7926)', () => {
  test('refuses report close while an included timer runs, then allows stop, replace, and close', async ({
    request,
  }) => {
    const stamp = Date.now()
    const today = new Date().toISOString().slice(0, 10)

    const adminToken = await getAuthToken(request, 'admin')
    const employeeToken = await getAuthToken(request, 'employee')
    const staffMemberId = await getSelfStaffMemberId(request, employeeToken)

    await stopRunningTimers(request, employeeToken, staffMemberId)

    const customer = await createTestCustomer(request, adminToken)
    const projectAId = await createTimeProjectFixture(request, adminToken, {
      customerId: customer.id,
      name: `QA Timer Replace A ${stamp}`,
      code: `QATRA-${stamp}`,
    })
    const projectBId = await createTimeProjectFixture(request, adminToken, {
      customerId: customer.id,
      name: `QA Running Close B ${stamp}`,
      code: `QATRB-${stamp}`,
    })

    let finishedEntryId: string | null = null
    let runningEntryId: string | null = null
    let replacementEntryId: string | null = null
    let reportId: string | null = null
    let reportClosed = false

    try {
      await assignEmployeeToProjectFixture(request, adminToken, projectAId, staffMemberId)
      await assignEmployeeToProjectFixture(request, adminToken, projectBId, staffMemberId)

      // Seed a finished billable entry so the report is non-empty and we verify it is NOT locked either.
      const finishedRes = await apiRequest(request, 'POST', ENTRIES_PATH, {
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
      finishedEntryId = ((await readJsonSafe<{ id?: string }>(finishedRes)) ?? {}).id ?? null
      expect(finishedEntryId, 'finished entry id should be returned').toBeTruthy()

      // 1. Employee starts a timer on project B.
      const startRes = await apiRequest(request, 'POST', START_TIMER_PATH, {
        token: employeeToken,
        data: { staffMemberId, timeProjectId: projectBId, date: today, notes: `QA running timer ${stamp}` },
      })
      expect(startRes.ok(), `POST ${START_TIMER_PATH} should start timer on project B`).toBeTruthy()
      runningEntryId = ((await readJsonSafe<{ id?: string }>(startRes)) ?? {}).id ?? null
      expect(runningEntryId, 'running entry id should be returned').toBeTruthy()

      // 2. Manager creates a report covering today and project B.
      const createReportRes = await apiRequest(request, 'POST', REPORTS_PATH, {
        token: adminToken,
        data: {
          customerId: customer.id,
          title: `QA Running Timer Report ${stamp}`,
          periodKind: 'custom',
          periodFrom: today,
          periodTo: today,
          timeProjectIds: [projectBId],
        },
      })
      expect(createReportRes.status(), `POST ${REPORTS_PATH} should create report`).toBe(201)
      reportId = ((await readJsonSafe<{ id?: string }>(createReportRes)) ?? {}).id ?? null
      expect(reportId, 'report id should be returned').toBeTruthy()

      // 3. Close MUST refuse with 409 report_has_running_timer and leave nothing locked.
      const blockedClose = await apiRequest(request, 'POST', `${REPORTS_PATH}/${reportId}/close`, {
        token: adminToken,
        data: {},
      })
      expect(blockedClose.status(), 'Close must refuse when an included timer is running').toBe(409)
      const blockedBody = (await readJsonSafe<{ code?: string; runningEntryIds?: string[] }>(blockedClose)) ?? {}
      expect(blockedBody.code).toBe('report_has_running_timer')
      expect(blockedBody.runningEntryIds).toContain(runningEntryId)

      expect(await readReportStatus(request, adminToken, reportId!)).toBe('draft')
      const runningAfterRefusal = await readEntry(request, adminToken, staffMemberId, runningEntryId!, today)
      const finishedAfterRefusal = await readEntry(request, adminToken, staffMemberId, finishedEntryId!, today)
      expect(runningAfterRefusal?.locked_report_id ?? null).toBeNull()
      expect(finishedAfterRefusal?.locked_report_id ?? null).toBeNull()

      // 4. Employee stops the running timer (not 409 time_entry_locked) and can replace it on project A.
      const stopRes = await apiRequest(
        request,
        'POST',
        `${ENTRIES_PATH}/${encodeURIComponent(runningEntryId!)}/timer-stop`,
        { token: employeeToken },
      )
      expect(stopRes.status(), 'Employee must still be able to stop the timer').toBe(200)

      const replaceRes = await apiRequest(request, 'POST', START_TIMER_PATH, {
        token: employeeToken,
        data: { staffMemberId, timeProjectId: projectAId, date: today, notes: `QA replacement timer ${stamp}` },
      })
      expect(replaceRes.ok(), 'Employee must be able to start a timer on another project after stopping').toBeTruthy()
      replacementEntryId = ((await readJsonSafe<{ id?: string }>(replaceRes)) ?? {}).id ?? null
      expect(replacementEntryId, 'replacement entry id should be returned').toBeTruthy()

      // 5. Closing the report now succeeds even while project A (outside this report) has a running timer.
      const closeRes = await apiRequest(request, 'POST', `${REPORTS_PATH}/${reportId}/close`, {
        token: adminToken,
        data: {},
      })
      expect(closeRes.status(), 'Close should succeed once the included timer is stopped').toBe(200)
      const closeBody = (await readJsonSafe<{ status?: string; lockedEntryCount?: number }>(closeRes)) ?? {}
      expect(closeBody.status).toBe('closed')
      expect(closeBody.lockedEntryCount).toBe(2)
      reportClosed = true

      const stoppedAfterClose = await readEntry(request, adminToken, staffMemberId, runningEntryId!, today)
      const finishedAfterClose = await readEntry(request, adminToken, staffMemberId, finishedEntryId!, today)
      expect(stoppedAfterClose?.locked_report_id).toBe(reportId)
      expect(finishedAfterClose?.locked_report_id).toBe(reportId)

      const stopReplacementRes = await apiRequest(
        request,
        'POST',
        `${ENTRIES_PATH}/${encodeURIComponent(replacementEntryId!)}/timer-stop`,
        { token: employeeToken },
      )
      expect(stopReplacementRes.status(), 'Replacement timer on project A should stop cleanly').toBe(200)
    } finally {
      if (replacementEntryId) {
        await apiRequest(
          request,
          'POST',
          `${ENTRIES_PATH}/${encodeURIComponent(replacementEntryId)}/timer-stop`,
          { token: employeeToken },
        ).catch(() => {})
      }
      if (runningEntryId) {
        await apiRequest(
          request,
          'POST',
          `${ENTRIES_PATH}/${encodeURIComponent(runningEntryId)}/timer-stop`,
          { token: employeeToken },
        ).catch(() => {})
      }
      if (reportId && reportClosed) {
        await apiRequest(request, 'POST', `${REPORTS_PATH}/${reportId}/unlock`, {
          token: adminToken,
          data: { reason: 'TC-TT-038 cleanup' },
        }).catch(() => {})
      }
      if (reportId) {
        await deleteStaffEntityIfExists(request, adminToken, REPORTS_PATH, reportId)
      }
      for (const entryId of [replacementEntryId, runningEntryId, finishedEntryId]) {
        if (entryId) await deleteStaffEntityIfExists(request, adminToken, ENTRIES_PATH, entryId)
      }
      await deleteStaffEntityIfExists(request, adminToken, '/api/staff/timesheets/time-projects', projectAId)
      await deleteStaffEntityIfExists(request, adminToken, '/api/staff/timesheets/time-projects', projectBId)
      await customer.cleanup()
    }
  })
})
