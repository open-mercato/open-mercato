/**
 * TC-CRM-8880: CRM roles validation, stale-save error surfacing, and view-only gating
 * Issue: https://github.com/open-mercato/open-mercato/issues/8880
 *
 * Self-contained coverage for all #8880 scenarios:
 * - API POST/PUT reject unknown dictionary roleType and nonexistent userId with 400 (no orphan rows)
 * - Browser UI 409 conflict on Assign role surfaces server reason, closes dialog, and refreshes card
 * - Browser UI 404 on Change assignee surfaces server reason, closes dialog, and refreshes card
 * - Browser UI view-only user (`customers.roles.view` without `customers.roles.manage`) sees
 *   assigned holder identity with zero role-management buttons; API POST/PUT/DELETE return 403
 */
import { test, expect, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login, setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import {
  createCompanyFixture,
  createPersonFixture,
  deleteEntityIfExists,
} from '@open-mercato/core/helpers/integration/crmFixtures'
import { expectId, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { deleteStaffEntityIfExists } from '@open-mercato/core/helpers/integration/staffFixtures'

export const integrationMeta = { dependsOnModules: ['customers', 'staff'] }

const MISSING_USER_ID = '00000000-0000-4000-8000-000000000000'
const ROLE_TYPES_PATH = '/api/customers/dictionaries/person-company-roles'

type RoleListItem = { id: string; roleType: string; userId: string }

async function listRoles(request: APIRequestContext, token: string, entityPath: string): Promise<RoleListItem[]> {
  const res = await apiRequest(request, 'GET', entityPath, { token })
  expect(res.status(), await res.text()).toBe(200)
  return ((await readJsonSafe<{ items?: RoleListItem[] }>(res))?.items) ?? []
}

test.describe('TC-CRM-8880: CRM roles validation, conflicts, and view-only access', () => {
  test('validates roleType/userId, handles 409/404 refresh in UI, and hides buttons from viewers', async ({ page, request, browser }) => {
    test.slow()

    const stamp = Date.now()
    const roleValueA = `qa_8880_a_${stamp}`
    const roleLabelA = `QA 8880 Role A ${stamp}`
    const roleValueB = `qa_8880_b_${stamp}`
    const roleLabelB = `QA 8880 Role B ${stamp}`
    const memberAName = `QA 8880 Member A ${stamp}`
    const memberBName = `QA 8880 Member B ${stamp}`
    const viewerEmail = `qa-8880-viewer-${stamp}@example.com`
    const viewerPassword = 'QaValid1!Pass'
    const viewerRoleName = `qa_8880_viewer_${stamp}`

    let adminToken: string | null = null
    let companyId: string | null = null
    let personId: string | null = null
    let linkedPersonId: string | null = null
    let viewerRoleId: string | null = null
    let viewerUserId: string | null = null
    const roleTypeIds: string[] = []
    const userIds: string[] = []
    const staffMemberIds: string[] = []

    try {
      adminToken = await getAuthToken(request, 'admin')
      const { organizationId, tenantId } = getTokenScope(adminToken)

      for (const [value, label] of [[roleValueA, roleLabelA], [roleValueB, roleLabelB]] as const) {
        const res = await apiRequest(request, 'POST', ROLE_TYPES_PATH, {
          token: adminToken,
          data: { value, label },
        })
        expect(res.status(), await res.text()).toBe(201)
        roleTypeIds.push(expectId((await readJsonSafe<{ id?: string }>(res))?.id, 'role type id'))
      }

      for (const [idx, displayName] of [[0, memberAName], [1, memberBName]] as const) {
        const userId = await createUserFixture(request, adminToken, {
          email: `qa-8880-member-${stamp}-${idx}@example.com`,
          name: displayName,
          password: 'QaValid1!Pass',
          organizationId,
          roles: [],
        })
        userIds.push(userId)
        const staffRes = await apiRequest(request, 'POST', '/api/staff/team-members', {
          token: adminToken,
          data: { displayName, userId, isActive: true },
        })
        expect(staffRes.status(), await staffRes.text()).toBe(201)
        staffMemberIds.push(expectId((await readJsonSafe<{ id?: string }>(staffRes))?.id, 'staff member id'))
      }
      const [memberAUserId, memberBUserId] = userIds

      companyId = await createCompanyFixture(request, adminToken, `QA 8880 Co ${stamp}`)
      personId = await createPersonFixture(request, adminToken, {
        firstName: 'QA',
        lastName: `8880 Person ${stamp}`,
        displayName: `QA 8880 Person ${stamp}`,
      })
      linkedPersonId = await createPersonFixture(request, adminToken, {
        firstName: 'Linked',
        lastName: `8880 ${stamp}`,
        displayName: `Linked 8880 ${stamp}`,
      })
      const linkRes = await apiRequest(request, 'POST', `/api/customers/people/${linkedPersonId}/companies`, {
        token: adminToken,
        data: { companyId, isPrimary: true },
      })
      expect(linkRes.ok(), await linkRes.text()).toBeTruthy()

      const companyRolesPath = `/api/customers/companies/${companyId}/roles`
      const personRolesPath = `/api/customers/people/${personId}/roles`

      // 1. API validation: unknown roleType and nonexistent userId return 400 with no orphan rows.
      const badCompanyRoleType = await apiRequest(request, 'POST', companyRolesPath, {
        token: adminToken,
        data: { roleType: 'not_a_role_xyz', userId: memberAUserId },
      })
      expect(badCompanyRoleType.status(), await badCompanyRoleType.text()).toBe(400)
      expect(await listRoles(request, adminToken, companyRolesPath)).toHaveLength(0)

      const badCompanyUser = await apiRequest(request, 'POST', companyRolesPath, {
        token: adminToken,
        data: { roleType: roleValueA, userId: MISSING_USER_ID },
      })
      expect(badCompanyUser.status(), await badCompanyUser.text()).toBe(400)
      expect(await listRoles(request, adminToken, companyRolesPath)).toHaveLength(0)

      const badPersonRoleType = await apiRequest(request, 'POST', personRolesPath, {
        token: adminToken,
        data: { roleType: 'not_a_role_xyz', userId: memberAUserId },
      })
      expect(badPersonRoleType.status(), await badPersonRoleType.text()).toBe(400)

      const badPersonUser = await apiRequest(request, 'POST', personRolesPath, {
        token: adminToken,
        data: { roleType: roleValueA, userId: MISSING_USER_ID },
      })
      expect(badPersonUser.status(), await badPersonUser.text()).toBe(400)
      expect(await listRoles(request, adminToken, personRolesPath)).toHaveLength(0)

      // 2. UI 409 conflict on Assign role: toast shows server reason, dialog closes, card refreshes.
      await login(page, 'admin')
      await page.goto(`/backend/customers/companies-v2/${companyId}?tab=people`, { waitUntil: 'domcontentloaded' })
      const emptyCardA = page.locator('div', { hasText: roleLabelA }).filter({ has: page.getByRole('button', { name: /^Choose person$/ }) }).last()
      await expect(emptyCardA).toBeVisible({ timeout: 30_000 })

      await emptyCardA.getByRole('button', { name: /^Choose person$/ }).click()
      const assignDialog = page.getByRole('dialog', { name: /^Assign role$/ })
      await expect(assignDialog).toBeVisible()
      await assignDialog.getByPlaceholder(/Search by name, e-mail or team/i).fill(memberBName)
      await assignDialog.getByRole('button', { name: new RegExp(memberBName) }).click()
      await assignDialog.getByRole('button', { name: 'Next' }).click()

      // Simulate Admin A saving first while Admin B sits on Confirm.
      const winnerRes = await apiRequest(request, 'POST', companyRolesPath, {
        token: adminToken,
        data: { roleType: roleValueA, userId: memberAUserId },
      })
      expect(winnerRes.status(), await winnerRes.text()).toBe(201)
      const winnerRoleId = expectId((await readJsonSafe<{ id?: string }>(winnerRes))?.id, 'winner role id')

      // PUT with nonexistent userId must return 400 and leave winner untouched.
      const badPutUser = await apiRequest(request, 'PUT', `${companyRolesPath}?roleId=${winnerRoleId}`, {
        token: adminToken,
        data: { userId: MISSING_USER_ID },
      })
      expect(badPutUser.status(), await badPutUser.text()).toBe(400)
      expect((await listRoles(request, adminToken, companyRolesPath)).find((r) => r.id === winnerRoleId)?.userId).toBe(memberAUserId)

      await assignDialog.getByRole('button', { name: 'Assign role' }).click()
      await expect(page.getByText(/Role type already assigned for this entity/i)).toBeVisible({ timeout: 15_000 })
      await expect(assignDialog).toBeHidden({ timeout: 15_000 })
      const assignedCardA = page.locator('div', { hasText: roleLabelA }).filter({ has: page.getByRole('button', { name: /^Change user$/ }) }).last()
      await expect(assignedCardA.getByText(memberAName, { exact: true })).toBeVisible({ timeout: 15_000 })

      // 3. UI 404 on Change assignee: toast shows server reason, dialog closes, card resets to Not assigned.
      await assignedCardA.getByRole('button', { name: /^Change user$/ }).click()
      const reassignDialog = page.getByRole('dialog', { name: /^Change assignee$/ })
      await expect(reassignDialog).toBeVisible()
      await reassignDialog.getByPlaceholder(/Search by name, e-mail or team/i).fill(memberBName)
      await reassignDialog.getByRole('button', { name: new RegExp(memberBName) }).click()
      await reassignDialog.getByRole('button', { name: 'Next' }).click()

      // Simulate another admin removing the assignment before Save change.
      const deleteWinner = await apiRequest(request, 'DELETE', `${companyRolesPath}?roleId=${winnerRoleId}`, {
        token: adminToken,
      })
      expect(deleteWinner.status(), await deleteWinner.text()).toBe(200)

      await reassignDialog.getByRole('button', { name: 'Save change' }).click()
      await expect(page.getByText(/Role not found/i)).toBeVisible({ timeout: 15_000 })
      await expect(reassignDialog).toBeHidden({ timeout: 15_000 })
      await expect(emptyCardA).toBeVisible({ timeout: 15_000 })

      // Re-assign roleA so the view-only user sees both an assigned card and an empty slot.
      const reassignForViewer = await apiRequest(request, 'POST', companyRolesPath, {
        token: adminToken,
        data: { roleType: roleValueA, userId: memberAUserId },
      })
      expect(reassignForViewer.status(), await reassignForViewer.text()).toBe(201)
      const viewerCheckRoleId = expectId((await readJsonSafe<{ id?: string }>(reassignForViewer))?.id, 'viewer check role id')

      // 4. View-only user sees holder identity, zero role-mutation buttons, and API returns 403.
      viewerRoleId = await createRoleFixture(request, adminToken, { name: viewerRoleName, tenantId })
      await setRoleAclFeatures(request, adminToken, {
        roleId: viewerRoleId,
        features: ['customers.companies.view', 'customers.people.view', 'customers.roles.view'],
        organizations: [organizationId],
      })
      viewerUserId = await createUserFixture(request, adminToken, {
        email: viewerEmail,
        name: `QA 8880 Viewer ${stamp}`,
        password: viewerPassword,
        organizationId,
        roles: [viewerRoleName],
      })
      const viewerToken = await getAuthToken(request, viewerEmail, viewerPassword)

      const viewerPost = await apiRequest(request, 'POST', companyRolesPath, {
        token: viewerToken,
        data: { roleType: roleValueB, userId: memberBUserId },
      })
      expect(viewerPost.status()).toBe(403)
      const viewerPut = await apiRequest(request, 'PUT', `${companyRolesPath}?roleId=${viewerCheckRoleId}`, {
        token: viewerToken,
        data: { userId: memberBUserId },
      })
      expect(viewerPut.status()).toBe(403)
      const viewerDelete = await apiRequest(request, 'DELETE', `${companyRolesPath}?roleId=${viewerCheckRoleId}`, {
        token: viewerToken,
      })
      expect(viewerDelete.status()).toBe(403)

      const viewerContext = await browser.newContext()
      try {
        const viewerPage = await viewerContext.newPage()
        await setAuthSessionCookies(viewerPage, viewerToken, { locale: 'en' })
        await viewerPage.goto(`/backend/customers/companies-v2/${companyId}?tab=people`, { waitUntil: 'domcontentloaded' })
        await expect(viewerPage.getByText(roleLabelA)).toBeVisible({ timeout: 30_000 })
        await expect(viewerPage.getByText(memberAName)).toBeVisible({ timeout: 15_000 })
        await expect(viewerPage.getByRole('button', { name: /^(Add role|Assign role|Choose person|Change user|Remove role)$/i })).toHaveCount(0)
      } finally {
        await viewerContext.close()
      }
    } finally {
      if (adminToken && companyId) {
        const items = await listRoles(request, adminToken, `/api/customers/companies/${companyId}/roles`).catch(() => [])
        for (const item of items) {
          await apiRequest(request, 'DELETE', `/api/customers/companies/${companyId}/roles?roleId=${item.id}`, { token: adminToken }).catch(() => {})
        }
      }
      if (adminToken && personId) {
        const items = await listRoles(request, adminToken, `/api/customers/people/${personId}/roles`).catch(() => [])
        for (const item of items) {
          await apiRequest(request, 'DELETE', `/api/customers/people/${personId}/roles?roleId=${item.id}`, { token: adminToken }).catch(() => {})
        }
      }
      await deleteUserIfExists(request, adminToken, viewerUserId)
      await deleteRoleIfExists(request, adminToken, viewerRoleId)
      await deleteEntityIfExists(request, adminToken, '/api/customers/people', linkedPersonId)
      await deleteEntityIfExists(request, adminToken, '/api/customers/people', personId)
      await deleteEntityIfExists(request, adminToken, '/api/customers/companies', companyId)
      for (const staffMemberId of staffMemberIds) {
        await deleteStaffEntityIfExists(request, adminToken, '/api/staff/team-members', staffMemberId)
      }
      for (const userId of userIds) await deleteUserIfExists(request, adminToken, userId)
      for (const roleTypeId of roleTypeIds) {
        await apiRequest(request, 'DELETE', `${ROLE_TYPES_PATH}/${encodeURIComponent(roleTypeId)}`, { token: adminToken ?? '' }).catch(() => {})
      }
    }
  })
})
