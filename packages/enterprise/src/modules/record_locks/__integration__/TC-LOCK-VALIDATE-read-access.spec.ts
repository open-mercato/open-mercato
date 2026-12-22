import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import {
  deleteGeneralEntityIfExists,
  expectId,
  getTokenContext,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { createPersonFixture } from '@open-mercato/core/modules/core/__integration__/helpers/crmFixtures'
import { cleanupPerson } from './helpers/recordLocks'

test('record-lock validation requires permission to read the target record', async ({ request }) => {
  const adminToken = await getAuthToken(request, 'admin')
  const { organizationId } = getTokenContext(adminToken)
  const suffix = randomUUID()
  const email = `qa-record-lock-validate-${suffix}@example.test`
  const password = `Lock!9-${suffix}`
  let roleId: string | null = null
  let userId: string | null = null
  let personId: string | null = null

  try {
    roleId = await createRoleFixture(request, adminToken, { name: email })
    await setRoleAclFeatures(request, adminToken, {
      roleId,
      organizations: [organizationId],
      features: ['record_locks.view'],
    })
    userId = await createUserFixture(request, adminToken, {
      email,
      password,
      organizationId,
      roles: [roleId],
    })
    const restrictedToken = await getAuthToken(request, email, password)
    personId = await createPersonFixture(request, adminToken, {
      firstName: 'QA',
      lastName: 'Record lock validation',
      displayName: `QA Record lock validation ${suffix}`,
    })
    const resource = {
      resourceKind: 'customers.person',
      resourceId: personId,
      baseLogId: randomUUID(),
      mutationPayload: { primaryEmail: '_' },
    }

    const allowed = await apiRequest(request, 'POST', '/api/record_locks/validate', {
      token: adminToken,
      data: { resourceKind: 'customers.person', resourceId: personId },
    })
    expect(allowed.status()).toBe(200)
    expect(await allowed.json()).toMatchObject({ ok: true })

    const denied = await apiRequest(request, 'POST', '/api/record_locks/validate', {
      token: restrictedToken,
      data: resource,
    })
    expect(denied.status()).toBe(404)
    const deniedBody = await denied.json()
    expect(deniedBody).toEqual({
      code: 'record_not_found',
      error: expect.any(String),
    })

    const missing = await apiRequest(request, 'POST', '/api/record_locks/validate', {
      token: restrictedToken,
      data: { ...resource, resourceId: randomUUID() },
    })
    expect(missing.status()).toBe(404)
    expect(await missing.json()).toEqual(deniedBody)
  } finally {
    await cleanupPerson(request, adminToken, personId)
    await deleteUserIfExists(request, adminToken, userId)
    await deleteRoleIfExists(request, adminToken, roleId)
  }
})

test('real targets in two tenants cannot authorize each other through validate API', async ({ request }) => {
  const adminToken = await getAuthToken(request, 'admin')
  const superToken = await getAuthToken(request, 'superadmin')
  const suffix = randomUUID()
  let foreignTenantId: string | null = null
  let foreignOrganizationId: string | null = null
  let foreignRoleId: string | null = null
  let foreignUserId: string | null = null
  let foreignPersonId: string | null = null
  let ownPersonId: string | null = null
  let foreignToken: string | null = null

  try {
    ownPersonId = await createPersonFixture(request, adminToken, {
      firstName: 'QA',
      lastName: 'Own tenant',
      displayName: `QA tenant A ${suffix}`,
    })
    const createdTenant = await apiRequest(request, 'POST', '/api/directory/tenants', {
      token: superToken,
      data: { name: `QA locks tenant B ${suffix}` },
    })
    expect(createdTenant.status()).toBe(201)
    foreignTenantId = expectId((await readJsonSafe<{ id?: string }>(createdTenant))?.id, 'Foreign tenant')
    foreignOrganizationId = await createOrganizationFixture(request, superToken, {
      tenantId: foreignTenantId,
      name: `QA locks org B ${suffix}`,
    })
    foreignRoleId = await createRoleFixture(request, superToken, {
      tenantId: foreignTenantId,
      name: `QA locks role B ${suffix}`,
    })
    await setRoleAclFeatures(request, superToken, {
      roleId: foreignRoleId,
      organizations: [foreignOrganizationId],
      features: ['record_locks.view', 'customers.people.view', 'customers.people.manage'],
    })
    const email = `qa-lock-tenant-${suffix}@example.test`
    const password = `QaTenant!${suffix}`
    foreignUserId = await createUserFixture(request, superToken, {
      email,
      password,
      organizationId: foreignOrganizationId,
      roles: [foreignRoleId],
    })
    foreignToken = await getAuthToken(request, email, password)
    expect(getTokenContext(foreignToken).tenantId).toBe(foreignTenantId)
    foreignPersonId = await createPersonFixture(request, foreignToken, {
      firstName: 'QA',
      lastName: 'Other tenant',
      displayName: `QA tenant B ${suffix}`,
    })

    for (const [token, ownId, foreignId] of [[adminToken, ownPersonId, foreignPersonId], [foreignToken, foreignPersonId, ownPersonId]]) {
      const allowed = await apiRequest(request, 'POST', '/api/record_locks/validate', {
        token,
        data: { resourceKind: 'customers.person', resourceId: ownId },
      })
      expect(allowed.status(), 'validate same tenant').toBe(200)

      const denied = await apiRequest(request, 'POST', '/api/record_locks/validate', {
        token,
        data: {
          resourceKind: 'customers.person',
          resourceId: foreignId,
          baseLogId: randomUUID(),
          mutationPayload: { primaryEmail: '_' },
        },
      })
      const missing = await apiRequest(request, 'POST', '/api/record_locks/validate', {
        token,
        data: { resourceKind: 'customers.person', resourceId: randomUUID() },
      })
      expect(denied.status(), 'validate foreign tenant').toBe(404)
      expect(await readJsonSafe(denied)).toEqual(await readJsonSafe(missing))
    }
  } finally {
    if (foreignToken) await cleanupPerson(request, foreignToken, foreignPersonId)
    await cleanupPerson(request, adminToken, ownPersonId)
    await deleteUserIfExists(request, superToken, foreignUserId)
    await deleteRoleIfExists(request, superToken, foreignRoleId)
    await deleteOrganizationIfExists(request, superToken, foreignOrganizationId)
    await deleteGeneralEntityIfExists(request, superToken, '/api/directory/tenants', foreignTenantId)
  }
})
