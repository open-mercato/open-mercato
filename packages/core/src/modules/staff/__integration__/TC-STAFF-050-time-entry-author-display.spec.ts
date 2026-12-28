import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import {
  assignEmployeeToProjectFixture,
  createTimeProjectFixture,
  deleteStaffEntityIfExists,
  stopRunningTimers,
} from '@open-mercato/core/helpers/integration/timesheetFixtures'
import { createTestCustomer, type TestCustomerFixture } from './fixtures'

export const integrationMeta = {
  dependsOnModules: ['customers'],
}

/**
 * TC-STAFF-050 (#9080):
 * - Manager opening another staff member's time entry sees that member as the author
 *   (both in GET /api/staff/timesheets/time-entries `staffMemberName` and in
 *   TimeEntryDialog `[data-testid="entry-dialog-creator"]`), never the viewer.
 * - Editing a taskless timer entry saves cleanly without requiring a task.
 */

type SelfMemberResponse = {
  member?: {
    id?: string
    displayName?: string
  } | null
}

async function getSelfMember(
  request: APIRequestContext,
  token: string,
): Promise<{ id: string; displayName: string }> {
  const response = await apiRequest(request, 'GET', '/api/staff/team-members/self', { token })
  expect(response.ok(), `GET /api/staff/team-members/self should succeed: ${response.status()}`).toBeTruthy()
  const body = (await response.json()) as SelfMemberResponse
  const id = body.member?.id ?? ''
  const displayName = body.member?.displayName?.trim() ?? ''
  expect(id.length > 0, 'Caller must have a staff member id').toBeTruthy()
  expect(displayName.length > 0, 'Caller must have a staff member displayName').toBeTruthy()
  return { id, displayName }
}

test.describe('TC-STAFF-050: time entry author display and taskless timer edit', () => {
  test('shows the employee author to a manager and saves a taskless timer entry edit', async ({ page, request }) => {
    test.setTimeout(120_000)

    const stamp = Date.now()
    const note = `QA9080 timer entry ${stamp}`
    const adminToken = await getAuthToken(request, 'admin')
    const employeeToken = await getAuthToken(request, 'employee')
    const adminMember = await getSelfMember(request, adminToken)
    const employeeMember = await getSelfMember(request, employeeToken)
    test.skip(
      adminMember.id === employeeMember.id || adminMember.displayName === employeeMember.displayName,
      'Admin and employee fixtures must have distinct staff member identities and names.',
    )

    let customer: TestCustomerFixture | null = null
    let projectId: string | null = null
    let entryId: string | null = null

    try {
      await stopRunningTimers(request, employeeToken, employeeMember.id)
      customer = await createTestCustomer(request, adminToken)
      projectId = await createTimeProjectFixture(request, adminToken, {
        customerId: customer.id,
        name: `QA9080 project ${stamp}`,
      })
      await assignEmployeeToProjectFixture(request, adminToken, projectId, employeeMember.id)

      const startRes = await apiRequest(request, 'POST', '/api/staff/timesheets/time-entries/start-timer', {
        token: employeeToken,
        data: {
          staffMemberId: employeeMember.id,
          timeProjectId: projectId,
          date: new Date().toISOString().slice(0, 10),
          notes: note,
        },
      })
      expect(startRes.ok(), `start-timer should succeed: ${startRes.status()}`).toBeTruthy()
      entryId = ((await startRes.json()) as { id?: string }).id ?? null
      expect(entryId, 'start-timer returned an entry id').toBeTruthy()

      const stopRes = await apiRequest(
        request,
        'POST',
        `/api/staff/timesheets/time-entries/${encodeURIComponent(entryId as string)}/timer-stop`,
        { token: employeeToken, data: {} },
      )
      expect(stopRes.ok(), `stop-timer should succeed: ${stopRes.status()}`).toBeTruthy()

      const listRes = await apiRequest(
        request,
        'GET',
        `/api/staff/timesheets/time-entries?ids=${encodeURIComponent(entryId as string)}&pageSize=1`,
        { token: adminToken },
      )
      expect(listRes.ok(), `GET time-entries should succeed: ${listRes.status()}`).toBeTruthy()
      const listBody = (await listRes.json()) as { items?: Array<{ id?: string; staffMemberName?: string | null; task_id?: string | null }> }
      const item = listBody.items?.find((row) => row.id === entryId)
      expect(item, 'entry is returned to manager').toBeTruthy()
      expect(item?.task_id ?? null, 'timer entry has no task').toBeNull()
      expect(item?.staffMemberName, 'API returns the employee displayName').toBe(employeeMember.displayName)
      expect(item?.staffMemberName, 'API does not return the manager displayName').not.toBe(adminMember.displayName)

      await login(page, 'admin')
      await page.goto(`/backend/staff/time-tracking/entries?ids=${encodeURIComponent(entryId as string)}`)
      const row = page.locator('tbody tr').getByText(note).first()
      await expect(row).toBeVisible({ timeout: 20_000 })
      await row.click()

      const creator = page.getByTestId('entry-dialog-creator')
      await expect(creator).toBeVisible({ timeout: 15_000 })
      await expect(creator).toContainText(employeeMember.displayName)
      await expect(creator).not.toContainText(adminMember.displayName)

      const duration = page.locator('#entry-dialog-duration')
      await duration.fill('45m')
      const saveResponsePromise = page.waitForResponse(
        (response) =>
          response.url().includes('/api/staff/timesheets/time-entries') && response.request().method() === 'PUT',
      )
      await page.getByTestId('entry-dialog-save').click()
      const saveResponse = await saveResponsePromise
      expect(saveResponse.ok(), `editing taskless timer entry should succeed: ${saveResponse.status()}`).toBeTruthy()
      const putBody = saveResponse.request().postDataJSON() as { durationMinutes?: number; timeProjectId?: string } | null
      expect(putBody?.durationMinutes, 'PUT request saves the edited duration').toBe(45)

      const updatedRes = await apiRequest(
        request,
        'GET',
        `/api/staff/timesheets/time-entries?ids=${encodeURIComponent(entryId as string)}&pageSize=1`,
        { token: adminToken },
      )
      expect(updatedRes.ok(), `re-reading updated time entry should succeed: ${updatedRes.status()}`).toBeTruthy()
      const updatedBody = (await updatedRes.json()) as {
        items?: Array<{ id?: string; duration_minutes?: number | null; staffMemberName?: string | null }>
      }
      const updatedItem = updatedBody.items?.find((row) => row.id === entryId)
      expect(updatedItem?.duration_minutes, 'persisted duration updated to 45m').toBe(45)
      expect(updatedItem?.staffMemberName, 'author remains the employee after manager edit').toBe(
        employeeMember.displayName,
      )
    } finally {
      if (entryId) {
        await apiRequest(request, 'DELETE', `/api/staff/timesheets/time-entries?id=${encodeURIComponent(entryId)}`, {
          token: adminToken,
        }).catch(() => {})
      }
      if (projectId) {
        await deleteStaffEntityIfExists(request, adminToken, '/api/staff/timesheets/time-projects', projectId)
      }
      await customer?.cleanup()
    }
  })
})
