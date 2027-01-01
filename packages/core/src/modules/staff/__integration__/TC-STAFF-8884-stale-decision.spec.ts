import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createRoleFixture, createUserFixture, deleteRoleIfExists, deleteUserIfExists, setRoleAclFeatures } from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createStaffTeamMemberFixture, deleteStaffEntityIfExists } from '@open-mercato/core/helpers/integration/staffFixtures'
import { loginStaffInBrowser } from './support/fixtures'

export const integrationMeta = { dependsOnModules: ['staff', 'planner'] }

const leaveRequestsPath = '/api/staff/leave-requests'

async function readLeave(id: string) {
  return withClient(async (client) => {
    const result = await client.query<{ value: Record<string, unknown> }>(
      'select to_jsonb(leave_request) as value from staff_leave_requests leave_request where id = $1',
      [id],
    )
    expect(result.rows).toHaveLength(1)
    return result.rows[0].value
  })
}

for (const { action, button, status, statusLabel } of [
  { action: 'accept', button: 'Approve', status: 'approved', statusLabel: 'Approved' },
  { action: 'reject', button: 'Reject', status: 'rejected', statusLabel: 'Rejected' },
]) {
  test(`TC-STAFF-8884: a manager can recover from a stale ${button.toLowerCase()} decision`, async ({ baseURL, browser, page, request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const { organizationId, tenantId } = getTokenScope(adminToken)
    const roleName = `qa_leave_manager_${randomUUID()}`
    const userIds: string[] = []
    let roleId: string | null = null
    let memberId: string | null = null
    let leaveId: string | null = null
    const editorContext = await browser.newContext({ baseURL })

    try {
      roleId = await createRoleFixture(request, superadminToken, { name: roleName, tenantId })
      await setRoleAclFeatures(request, superadminToken, {
        roleId,
        features: ['staff.leave_requests.manage', 'staff.view'],
      })
      const managers: { email: string; password: string }[] = []
      for (const name of ['reviewer', 'editor']) {
        const credentials = { email: `${name}-${randomUUID()}@example.com`, password: `${randomUUID()}Aa1!` }
        const userId = await createUserFixture(request, superadminToken, {
          ...credentials, name, organizationId, roles: [roleName],
        })
        userIds.push(userId)
        managers.push(credentials)
      }
      memberId = await createStaffTeamMemberFixture(request, adminToken, { displayName: roleName })
      const created = await apiRequest(request, 'POST', leaveRequestsPath, {
        token: adminToken,
        data: { memberId, startDate: '2035-01-10', endDate: '2035-01-10', timezone: 'UTC', note: 'Original leave note' },
      })
      leaveId = (await readJsonSafe<{ id: string }>(created))?.id ?? null
      expect(created.status()).toBe(201)
      if (!leaveId) throw new Error('[internal] Expected a leave request ID')

      const detailPath = `/backend/staff/leave-requests/${leaveId}`
      const editor = await editorContext.newPage()
      await Promise.all([loginStaffInBrowser(page, managers[0]), loginStaffInBrowser(editor, managers[1])])
      await Promise.all([
        page.goto(detailPath, { waitUntil: 'domcontentloaded' }),
        editor.goto(detailPath, { waitUntil: 'domcontentloaded' }),
      ])
      const note = page.getByPlaceholder('Optional note', { exact: true })
      const editNote = editor.getByPlaceholder('Optional note', { exact: true })
      const decision = page.getByRole('button', { name: button, exact: true })
      await expect(note).toHaveValue('Original leave note')
      await expect(editNote).toHaveValue('Original leave note')
      const original = await readLeave(leaveId)

      await editNote.fill('Updated by the second manager')
      const [saved] = await Promise.all([
        editor.waitForResponse((response) =>
          new URL(response.url()).pathname === leaveRequestsPath && response.request().method() === 'PUT'),
        editor.getByRole('button', { name: 'Save', exact: true }).first().click(),
      ])
      expect(saved.status()).toBe(200)
      const edited = await readLeave(leaveId)
      expect(edited.status).toBe('pending')
      expect(edited.updated_at).not.toBe(original.updated_at)
      await expect(note).toHaveValue('Original leave note')

      const endpoint = `${leaveRequestsPath}/${action}`
      const submit = () => Promise.all([
        page.waitForResponse((response) =>
          new URL(response.url()).pathname === endpoint && response.request().method() === 'POST'),
        decision.click(),
      ])
      const [stale] = await submit()
      expect(stale.status()).toBe(409)
      expect(await stale.json()).toMatchObject({ code: 'optimistic_lock_conflict' })
      const conflict = page.getByTestId('record-conflict-banner')
      await expect(conflict).toBeVisible()
      await expect(conflict).toContainText('This record was modified by someone else. Refresh and try again.')
      expect(await readLeave(leaveId)).toEqual(edited)

      await conflict.getByRole('button', { name: 'Refresh', exact: true }).click()
      await expect(conflict).toBeHidden()
      await expect(note).toHaveValue('Updated by the second manager')
      const [fresh] = await submit()
      expect(fresh.status()).toBe(200)
      await expect(page.getByText(statusLabel, { exact: true })).toBeVisible()
      await expect(decision).toBeHidden()
      // Decided requests display the saved note as read-only text.
      await expect(note).toBeHidden()
      await expect(page.getByText('Updated by the second manager', { exact: true })).toBeVisible()
      expect((await readLeave(leaveId)).status).toBe(status)
    } finally {
      await editorContext.close()
      if (leaveId) {
        await withClient(async (client) => {
          await client.query('delete from planner_availability_rules where subject_id = $1', [memberId])
          await client.query('delete from staff_leave_requests where id = $1', [leaveId])
        })
      }
      await deleteStaffEntityIfExists(request, adminToken, '/api/staff/team-members', memberId)
      for (const userId of userIds) await deleteUserIfExists(request, superadminToken, userId)
      await deleteRoleIfExists(request, superadminToken, roleId)
    }
  })
}
