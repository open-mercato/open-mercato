import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { createRoleFixture, setRoleAclFeatures } from '@open-mercato/core/helpers/integration/authFixtures'
import { createCompanyFixture } from '@open-mercato/core/helpers/integration/crmFixtures'
import { deleteGeneralEntityIfExists, expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createTimeProjectFixture } from '@open-mercato/core/helpers/integration/timesheetFixtures'

export const integrationMeta = { dependsOnModules: ['staff', 'auth', 'api_keys', 'customers'] }

const timesheets = '/api/staff/timesheets'

test('TC-STAFF-11590: a scoped API key can create and read tasks without acquiring personal staff access', async ({ request }) => {
  const adminToken = await getAuthToken(request, 'admin')
  const superadminToken = await withCredentialIsolatedRequest((isolated) => getAuthToken(isolated, 'superadmin'))
  const { tenantId, organizationId } = getTokenContext(adminToken)
  const label = `QA timesheets key ${randomUUID()}`
  let roleId: string | null = null
  let keyId: string | null = null
  let companyId: string | null = null
  let projectId: string | null = null
  let taskId: string | null = null

  try {
    roleId = await createRoleFixture(request, superadminToken, { name: label, tenantId })
    await setRoleAclFeatures(request, superadminToken, {
      roleId,
      features: ['staff.timesheets.*'],
      organizations: [organizationId],
    })
    companyId = await createCompanyFixture(request, adminToken, label)
    projectId = await createTimeProjectFixture(request, adminToken, { customerId: companyId, name: label })
    const keyResponse = await apiRequest(request, 'POST', '/api/api_keys/keys', {
      token: adminToken,
      data: { name: label, roles: [roleId], organizationId },
    })
    expect(keyResponse.status()).toBe(201)
    const key = await readJsonSafe<{ id?: string; secret?: string }>(keyResponse)
    keyId = expectId(key?.id, 'API key id')
    const secret = expectId(key?.secret, 'API key was issued')

    await withCredentialIsolatedRequest(async (isolated) => {
      const headers = { 'x-api-key': secret }
      const projectResponse = await isolated.get(`${timesheets}/time-projects?ids=${projectId}`, { headers })
      expect(projectResponse.status()).toBe(200)
      expect(await readJsonSafe(projectResponse)).toMatchObject({ items: [expect.objectContaining({ id: projectId })] })

      const createTask = await isolated.post(`${timesheets}/tasks`, {
        headers,
        data: { timeProjectId: projectId, title: label },
      })
      expect(createTask.status()).toBe(201)
      taskId = expectId((await readJsonSafe<{ id?: string }>(createTask))?.id, 'task id')

      const taskResponse = await isolated.get(`${timesheets}/tasks?ids=${taskId}`, { headers })
      expect(taskResponse.status()).toBe(200)
      expect(await readJsonSafe(taskResponse)).toMatchObject({ items: [expect.objectContaining({
        id: taskId, title: label, assignee_staff_member_id: null,
      })] })

      const kpis = await isolated.get(`${timesheets}/projects/kpis`, { headers })
      expect(kpis.status()).toBe(200)
      expect(await readJsonSafe(kpis)).toMatchObject({ role: 'pm' })

      const personalProjects = await isolated.get(`${timesheets}/my-projects`, { headers })
      expect(personalProjects.status()).toBe(403)
    })
  } finally {
    await deleteGeneralEntityIfExists(request, adminToken, `${timesheets}/tasks`, taskId)
    await deleteGeneralEntityIfExists(request, adminToken, `${timesheets}/time-projects`, projectId)
    await deleteGeneralEntityIfExists(request, adminToken, '/api/customers/companies', companyId)
    await deleteGeneralEntityIfExists(request, adminToken, '/api/api_keys/keys', keyId)
    await deleteGeneralEntityIfExists(request, superadminToken, '/api/auth/roles', roleId)
  }
})
