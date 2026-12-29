import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { expectId, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createStaffTeamMemberFixture, deleteStaffEntityIfExists } from '@open-mercato/core/helpers/integration/staffFixtures'

const LEAVE_PATH = '/api/staff/leave-requests'
const MEMBERS_PATH = '/api/staff/team-members'

test('a manager can use personal leave independently of the official leave list', async ({ page, request }) => {
  const suffix = randomUUID()
  const email = `qa-leave-${suffix}@example.com`
  const password = `Qa-${suffix}!`
  const adminToken = await getAuthToken(request, 'admin')
  const { tenantId, organizationId } = getTokenScope(adminToken)

  await withCredentialIsolatedRequest(async (provisionRequest) => {
    const superadminToken = await getAuthToken(provisionRequest, 'superadmin')
    let roleId: string | null = null
    let userId: string | null = null
    const memberIds: string[] = []
    const leaveIds: string[] = []

    try {
      roleId = await createRoleFixture(provisionRequest, superadminToken, { tenantId, name: `qa-leave-${suffix}` })
      await setRoleAclFeatures(provisionRequest, superadminToken, {
        roleId,
        features: ['staff.leave_requests.manage', 'staff.my_leave_requests.view'],
        organizations: [organizationId],
      })
      userId = await createUserFixture(provisionRequest, superadminToken, {
        email,
        password,
        organizationId,
        roles: [roleId],
      })

      const owner = await apiRequest(request, 'POST', MEMBERS_PATH, {
        token: adminToken,
        data: { displayName: `Leave manager ${suffix}`, userId },
      })
      expect(owner.status()).toBe(201)
      const ownerId = expectId((await readJsonSafe<{ id?: string }>(owner))?.id, 'manager staff member')
      memberIds.push(ownerId)
      const colleagueId = await createStaffTeamMemberFixture(request, adminToken, { displayName: `Colleague ${suffix}` })
      memberIds.push(colleagueId)

      for (const memberId of memberIds) {
        const leave = await apiRequest(request, 'POST', LEAVE_PATH, {
          token: adminToken,
          data: { memberId, startDate: '2028-03-14', endDate: '2028-03-15', timezone: 'UTC', unavailabilityReasonValue: 'Personal leave' },
        })
        expect(leave.status()).toBe(201)
        leaveIds.push(expectId((await readJsonSafe<{ id?: string }>(leave))?.id, 'leave request'))
      }

      await withCredentialIsolatedRequest(async (managerRequest) => {
        const token = await getAuthToken(managerRequest, email, password)
        const query = new URLSearchParams({ ids: leaveIds.join(',') })
        const official = await apiRequest(managerRequest, 'GET', `${LEAVE_PATH}?${query}`, { token })
        expect(official.status()).toBe(200)
        const officialRows = (await readJsonSafe<{ items: { id: string }[] }>(official))?.items ?? []
        expect(officialRows.map((row) => row.id).sort()).toEqual([...leaveIds].sort())

        query.set('mine', 'true')
        const personal = await apiRequest(managerRequest, 'GET', `${LEAVE_PATH}?${query}`, { token })
        expect(personal.status()).toBe(200)
        const personalRows = (await readJsonSafe<{ items: { id: string }[] }>(personal))?.items ?? []
        expect(personalRows.map((row) => row.id)).toEqual([leaveIds[0]])
        const colleagueDetail = await apiRequest(managerRequest, 'GET', `${LEAVE_PATH}?mine=true&ids=${leaveIds[1]}`, { token })
        expect(colleagueDetail.status()).toBe(200)
        expect((await readJsonSafe<{ items: unknown[] }>(colleagueDetail))?.items).toEqual([])
        const colleagueUpdate = await apiRequest(managerRequest, 'PUT', `${LEAVE_PATH}?mine=true`, {
          token, data: { id: leaveIds[1], note: 'Must not change a colleague through personal leave' },
        })
        expect(colleagueUpdate.status()).toBe(403)
        const colleagueRemoval = await apiRequest(managerRequest, 'DELETE', `${LEAVE_PATH}?mine=true&id=${leaveIds[1]}`, { token })
        expect(colleagueRemoval.status()).toBe(403)


        await setAuthSessionCookies(page, token, { locale: 'en' })
        const listRead = page.waitForResponse((response) =>
          new URL(response.url()).pathname === LEAVE_PATH && response.request().method() === 'GET',
        )
        await page.goto('/backend/staff/my-leave-requests')
        await expect(page.getByRole('heading', { name: 'My leave requests' })).toBeVisible()
        const listResponse = await listRead
        expect(listResponse.ok()).toBe(true)
        expect(new URL(listResponse.url()).searchParams.get('mine')).toBe('true')

        const failPersonalList = async (route: import('@playwright/test').Route) => {
          await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'Unavailable' }) })
        }
        await page.route('**/api/staff/leave-requests?*', failPersonalList)
        await page.getByRole('button', { name: 'Refresh', exact: true }).click()
        await expect(page.getByRole('alert').filter({ hasText: 'Failed to load leave requests.' })).toHaveText('Failed to load leave requests.')
        await expect(page.getByText('Create your team member profile to submit leave requests')).toBeHidden()
        await page.unroute('**/api/staff/leave-requests?*', failPersonalList)
        await page.getByRole('button', { name: 'Refresh', exact: true }).click()
        await expect(page.getByRole('alert').filter({ hasText: 'Failed to load leave requests.' })).toBeHidden()
        await expect(page.getByRole('row').filter({ hasText: '2028' }).first()).toBeVisible()

        const detailRead = page.waitForResponse((response) => {
          const url = new URL(response.url())
          return url.pathname === LEAVE_PATH && url.searchParams.get('ids') === leaveIds[0]
        })
        await page.goto(`/backend/staff/my-leave-requests/${leaveIds[0]}`)
        const detailResponse = await detailRead
        expect(detailResponse.ok()).toBe(true)
        expect(new URL(detailResponse.url()).searchParams.get('mine')).toBe('true')

        await expect(page.locator('[data-crud-field-id="note"] textarea')).toBeVisible()
        await expect(page.getByText('Failed to load reasons', { exact: true })).toBeHidden()
        await expect(page.locator('[data-crud-field-id="unavailabilityReasonEntryId"]')).toContainText('Personal leave')
        await expect(page.locator('[data-crud-field-id="unavailabilityReasonEntryId"] button')).toHaveCount(0)

        const update = await apiRequest(managerRequest, 'PUT', `${LEAVE_PATH}?mine=true`, {
          token,
          data: { id: leaveIds[0], note: 'Updated my own leave request' },
        })
        expect(update.status()).toBe(200)

        const removal = await apiRequest(managerRequest, 'DELETE', `${LEAVE_PATH}?mine=true&id=${leaveIds[0]}`, { token })
        expect(removal.status()).toBe(200)
      })
    } finally {
      for (const id of leaveIds) await deleteStaffEntityIfExists(request, adminToken, LEAVE_PATH, id)
      for (const id of memberIds) await deleteStaffEntityIfExists(request, adminToken, MEMBERS_PATH, id)
      await deleteUserIfExists(provisionRequest, superadminToken, userId)
      await deleteRoleIfExists(provisionRequest, superadminToken, roleId)
    }
  })
})
