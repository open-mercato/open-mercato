import { expect, test } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createCompanyFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { expectId, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

const STAFF_ROLE_TYPES_PATH = '/api/customers/dictionaries/customer-role-types'
const CONTACT_ROLES_PATH = '/api/customers/dictionaries/person-company-roles'

/**
 * TC-CRM-14773: staff "Roles" on a company use the staff role types, not the contact roles.
 */
test.describe('TC-CRM-14773: Staff role types', () => {
  test('offers and accepts staff role types, and refuses a contact role', async ({ page, request }) => {
    test.slow()

    const stamp = Date.now()
    const staffRole = { value: `qa_staff_${stamp}`, label: `QA Staff Role ${stamp}` }
    const contactRole = { value: `qa_contact_${stamp}`, label: `QA Contact Role ${stamp}` }
    const token = await getAuthToken(request, 'admin')
    const { userId } = getTokenScope(token)
    let companyId: string | null = null
    let staffRoleTypeId: string | null = null
    let contactRoleId: string | null = null
    let assignmentId: string | null = null

    try {
      const staffRes = await apiRequest(request, 'POST', STAFF_ROLE_TYPES_PATH, { token, data: staffRole })
      expect(staffRes.status(), await staffRes.text()).toBe(201)
      staffRoleTypeId = expectId((await readJsonSafe<{ id?: string }>(staffRes))?.id, 'staff role type id')
      const contactRes = await apiRequest(request, 'POST', CONTACT_ROLES_PATH, { token, data: contactRole })
      expect(contactRes.status(), await contactRes.text()).toBe(201)
      contactRoleId = expectId((await readJsonSafe<{ id?: string }>(contactRes))?.id, 'contact role id')
      companyId = await createCompanyFixture(request, token, `QA 14773 Co ${stamp}`)
      const rolesPath = `/api/customers/companies/${encodeURIComponent(companyId)}/roles`

      await login(page, 'admin')
      await page.goto(`/backend/customers/companies-v2/${companyId}`, { waitUntil: 'domcontentloaded' })
      await page.getByRole('tab', { name: /people/i }).click()
      await expect(page.locator(`[data-role-card="${staffRole.value}"]`)).toContainText(staffRole.label)
      await expect(page.locator(`[data-role-card="${contactRole.value}"]`)).toHaveCount(0)

      const refused = await apiRequest(request, 'POST', rolesPath, { token, data: { roleType: contactRole.value, userId } })
      expect(refused.status(), await refused.text()).toBe(400)
      const accepted = await apiRequest(request, 'POST', rolesPath, { token, data: { roleType: staffRole.value, userId } })
      expect(accepted.status(), await accepted.text()).toBe(201)
      assignmentId = expectId((await readJsonSafe<{ id?: string }>(accepted))?.id, 'role assignment id')

      const deleteInUse = await apiRequest(request, 'DELETE', `${STAFF_ROLE_TYPES_PATH}/${staffRoleTypeId}`, { token })
      expect(deleteInUse.status(), await deleteInUse.text()).toBe(409)
      expect(await readJsonSafe(deleteInUse)).toMatchObject({ code: 'role_type_in_use', ownerAssignments: 1 })
    } finally {
      if (companyId && assignmentId) {
        await apiRequest(request, 'DELETE', `/api/customers/companies/${companyId}/roles?roleId=${assignmentId}`, { token }).catch(() => undefined)
      }
      await deleteEntityIfExists(request, token, '/api/customers/companies', companyId)
      if (staffRoleTypeId) await apiRequest(request, 'DELETE', `${STAFF_ROLE_TYPES_PATH}/${staffRoleTypeId}`, { token }).catch(() => undefined)
      if (contactRoleId) await apiRequest(request, 'DELETE', `${CONTACT_ROLES_PATH}/${contactRoleId}`, { token }).catch(() => undefined)
    }
  })
})
