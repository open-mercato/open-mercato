import { expect, test } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  assignEmployeeToProjectFixture,
  deleteStaffEntityIfExists,
} from '@open-mercato/core/helpers/integration/timesheetFixtures'
import { createTestTimeProject, type TestTimeProjectFixture } from './fixtures'

export const integrationMeta = {
  dependsOnModules: ['customers'],
}

/**
 * TC-STAFF-059: a stored override rate survives a description-only edit in a decimal-comma locale.
 */

const ENTRIES_PATH = '/api/staff/timesheets/time-entries'
const TASKS_PATH = '/api/staff/timesheets/tasks'
const SELF_MEMBER_PATH = '/api/staff/team-members/self'
const TEAM_MEMBERS_PATH = '/api/staff/team-members'

const OVERRIDE_RATE = '98.765432109876543212'
const OVERRIDE_RATE_PL = '98,765432109876543212'

type SelfMemberBody = { member?: { id?: string } | null }
type EntryRow = Record<string, unknown>

test('TC-STAFF-059: editing only the description in Polish keeps the exact override rate', async ({ page, request }) => {
  test.setTimeout(120_000)
  const stamp = Date.now()
  const token = await getAuthToken(request, 'admin')
  const editedDescription = `QA 059 edited ${stamp}`
  let project: TestTimeProjectFixture | null = null
  let taskId: string | null = null
  let entryId: string | null = null
  let createdMemberId: string | null = null

  const readMemberId = async (): Promise<string | null> => {
    const response = await apiRequest(request, 'GET', SELF_MEMBER_PATH, { token })
    expect(response.ok(), `GET ${SELF_MEMBER_PATH}: ${response.status()}`).toBeTruthy()
    return (await readJsonSafe<SelfMemberBody>(response))?.member?.id ?? null
  }
  const readEntry = async (): Promise<EntryRow | undefined> => {
    const response = await apiRequest(request, 'GET', `${ENTRIES_PATH}?ids=${entryId}&pageSize=1`, { token })
    expect(response.ok(), `GET ${ENTRIES_PATH}: ${response.status()}`).toBeTruthy()
    return (await readJsonSafe<{ items?: EntryRow[] }>(response))?.items?.[0]
  }

  try {
    let staffMemberId = await readMemberId()
    if (!staffMemberId) {
      const response = await apiRequest(request, 'POST', SELF_MEMBER_PATH, {
        token,
        data: { displayName: `QA 059 Member ${stamp}` },
      })
      expect(response.ok(), `POST ${SELF_MEMBER_PATH}: ${response.status()}`).toBeTruthy()
      staffMemberId = await readMemberId()
      createdMemberId = staffMemberId
    }
    expect(staffMemberId).toBeTruthy()

    project = await createTestTimeProject(request, token, { name: `QA 059 ${stamp}`, code: `QA059-${stamp}` })
    await assignEmployeeToProjectFixture(request, token, project.id, staffMemberId as string)
    const taskResponse = await apiRequest(request, 'POST', TASKS_PATH, {
      token,
      data: { timeProjectId: project.id, title: `QA 059 task ${stamp}` },
    })
    expect(taskResponse.ok(), `POST ${TASKS_PATH}: ${taskResponse.status()}`).toBeTruthy()
    taskId = (await readJsonSafe<{ id?: string }>(taskResponse))?.id ?? null

    const entryResponse = await apiRequest(request, 'POST', ENTRIES_PATH, {
      token,
      data: {
        staffMemberId,
        timeProjectId: project.id,
        taskId,
        date: new Date().toISOString().slice(0, 10),
        durationMinutes: 45,
        source: 'manual',
        isBillable: true,
        rateOverrideAmount: OVERRIDE_RATE,
        description: `QA 059 original ${stamp}`,
      },
    })
    expect(entryResponse.status(), `POST ${ENTRIES_PATH}`).toBe(201)
    entryId = (await readJsonSafe<{ id?: string }>(entryResponse))?.id ?? null
    expect(entryId).toBeTruthy()

    await login(page, 'admin')
    await page.context().addCookies([{ name: 'locale', value: 'pl', url: new URL(page.url()).origin }])
    await page.goto(`/backend/staff/time-tracking/entries?ids=${entryId}`)
    await page.getByRole('row').filter({ hasText: `QA 059 original ${stamp}` }).first().click()

    const dialog = page.getByTestId('entry-dialog')
    await expect(dialog.getByTestId('entry-dialog-rate')).toHaveValue(OVERRIDE_RATE_PL, { timeout: 30_000 })
    await dialog.getByTestId('entry-dialog-description').fill(editedDescription)
    await dialog.getByTestId('entry-dialog-save').click()
    await expect(dialog).toBeHidden({ timeout: 30_000 })

    const saved = await readEntry()
    expect(saved?.description ?? saved?.notes).toBe(editedDescription)
    expect(String(saved?.rate_override_amount ?? saved?.rateOverrideAmount)).toBe(OVERRIDE_RATE)
  } finally {
    if (entryId) await deleteStaffEntityIfExists(request, token, ENTRIES_PATH, entryId)
    if (taskId) await deleteStaffEntityIfExists(request, token, TASKS_PATH, taskId)
    if (project) await project.cleanup()
    if (createdMemberId) await deleteStaffEntityIfExists(request, token, TEAM_MEMBERS_PATH, createdMemberId)
  }
})
