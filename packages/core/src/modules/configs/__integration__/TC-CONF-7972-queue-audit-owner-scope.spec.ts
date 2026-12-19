import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  apiRequestWithSelectedOrg,
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { deleteGeneralEntityIfExists, expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createMinimalRoleUser } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import { QUEUE_STATUS_TEST_QUEUE, cleanupTestJobs, openTestQueue, uniqueMarker } from './helpers/queueStatusFixtures'

export const integrationMeta = { dependsOnModules: ['audit_logs', 'customers'] }

type AuditItem = {
  id: string
  resourceId: string
  tenantId: string | null
  organizationId: string | null
  actorUserId: string | null
  context: Record<string, unknown> | null
}

test('only each data owner sees its job identifiers after a cross-tenant inspection (#7972)', async ({ request }) => {
  const superadminToken = await getAuthToken(request, 'superadmin')
  const auditFeatures = ['audit_logs.view_self', 'audit_logs.view_tenant']
  const viewer = await createMinimalRoleUser(request, { label: 'queue-audit-local', features: auditFeatures })
  const queue = openTestQueue()
  const type = uniqueMarker('cross-tenant-inspection')
  const auditIds = new Set<string>()
  let ownerTenant: string | null = null
  let ownerOrg: string | null = null
  let ownerRole: string | null = null
  let ownerUser: string | null = null

  try {
    const tenantResponse = await apiRequest(request, 'POST', '/api/directory/tenants', { token: superadminToken, data: { name: type } })
    expect(tenantResponse.status()).toBe(201)
    ownerTenant = expectId((await readJsonSafe<{ id?: string }>(tenantResponse))?.id, 'owner tenant id')
    ownerOrg = await createOrganizationFixture(request, superadminToken, { name: type, tenantId: ownerTenant })
    ownerRole = await createRoleFixture(request, superadminToken, { name: type, tenantId: ownerTenant })
    await setRoleAclFeatures(request, superadminToken, { roleId: ownerRole, features: auditFeatures, organizations: [ownerOrg] })
    const email = `${type}@example.test`
    const password = `Qa!${type}`
    ownerUser = await createUserFixture(request, superadminToken, { email, password, organizationId: ownerOrg, roles: [ownerRole] })
    const ownerToken = await getAuthToken(request, email, password)

    const localScope = { tenantId: viewer.tenantId, organizationId: viewer.homeOrgId }
    const ownerScope = { tenantId: ownerTenant, organizationId: ownerOrg }
    const note = uniqueMarker('synthetic-payload')
    const localId = await queue.enqueue({ ...localScope, jobType: type, note }, { delayMs: 600_000 })
    const ownerId = await queue.enqueue({ ...ownerScope, jobType: type, note }, { delayMs: 600_000 })
    const queuePath = `/api/configs/queues-status/jobs?queue=${QUEUE_STATUS_TEST_QUEUE}&type=${encodeURIComponent(type)}&limit=2`
    const inspected = await apiRequest(request, 'GET', queuePath, {
      token: superadminToken,
      headers: { Cookie: `om_selected_tenant=${viewer.tenantId}; om_selected_org=${viewer.homeOrgId}` },
    })
    expect(inspected.status()).toBe(200)
    const body = await readJsonSafe<{ crossTenant: boolean; jobs: Array<{ id: string }> }>(inspected)
    expect(body?.crossTenant).toBe(true)
    expect(body?.jobs.map((job) => job.id).sort()).toEqual([localId, ownerId].sort())

    const readAudit = async (token: string, selectedOrgId: string) => {
      const response = await apiRequestWithSelectedOrg(request, 'GET',
        '/api/audit_logs/audit-logs/access?resourceKind=queue.job&accessType=configs.queues_status.inspect_payloads&actorScope=all',
        { token, selectedOrgId },
      )
      expect(response.status()).toBe(200)
      const body = await readJsonSafe<{ items: AuditItem[]; canViewTenant: boolean }>(response)
      expect(body?.canViewTenant).toBe(true)
      return (body?.items ?? []).filter((row) => row.resourceId === QUEUE_STATUS_TEST_QUEUE)
    }
    const localRows = await readAudit(viewer.token, viewer.homeOrgId)
    const ownerRows = await readAudit(ownerToken, ownerOrg)
    const localAudit = localRows.find((row) => row.context?.type === type)
    const ownerAudit = ownerRows.find((row) => JSON.stringify(row.context).includes(ownerId))
    if (localAudit) auditIds.add(localAudit.id)
    if (ownerAudit) auditIds.add(ownerAudit.id)

    expect(localAudit).toMatchObject({ ...localScope, context: { returnedJobs: [{ id: localId, ...localScope }] } })
    expect(JSON.stringify(localRows)).not.toContain(ownerId)
    expect(ownerAudit).toMatchObject({ ...ownerScope, actorUserId: null })
    expect(ownerAudit?.context).toEqual({ returnedJobs: [{ id: ownerId, ...ownerScope }] })
    expect(JSON.stringify(ownerRows)).not.toContain(localId)
    expect(JSON.stringify([...localRows, ...ownerRows])).not.toContain(note)
  } finally {
    try {
      await cleanupTestJobs(queue, ownerTenant ? [viewer.tenantId, ownerTenant] : [viewer.tenantId], [type])
      if (auditIds.size > 0) {
        await withClient((client) => client.query('delete from access_logs where id = any($1::uuid[])', [[...auditIds]]))
      }
    } finally {
      await viewer.cleanup()
      await deleteUserIfExists(request, superadminToken, ownerUser)
      await deleteRoleIfExists(request, superadminToken, ownerRole)
      await deleteOrganizationIfExists(request, superadminToken, ownerOrg)
      await deleteGeneralEntityIfExists(request, superadminToken, '/api/directory/tenants', ownerTenant)
    }
  }
})
