import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { deleteGeneralEntityIfExists, expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

test('TC-ATT-032: partition management enforces organization scope across GET/POST/PUT/DELETE', async ({ request }) => {
  const superadminToken = await getAuthToken(request, 'superadmin')
  const { tenantId: tenantAId } = getTokenContext(await getAuthToken(request, 'admin'))
  const suffix = randomUUID().slice(0, 8)
  const cleanups: Array<() => Promise<unknown>> = []

  try {
    const tenantAOrgA = await createOrganizationFixture(request, superadminToken, {
      tenantId: tenantAId,
      name: `QA part org A1 ${suffix}`,
    })
    cleanups.push(() => deleteOrganizationIfExists(request, superadminToken, tenantAOrgA))

    const tenantAOrgB = await createOrganizationFixture(request, superadminToken, {
      tenantId: tenantAId,
      name: `QA part org A2 ${suffix}`,
    })
    cleanups.push(() => deleteOrganizationIfExists(request, superadminToken, tenantAOrgB))

    const secondTenantRes = await apiRequest(request, 'POST', '/api/directory/tenants', {
      token: superadminToken,
      data: { name: `QA part org tenant B ${suffix}` },
    })
    expect(secondTenantRes.status()).toBe(201)
    const tenantBId = expectId((await readJsonSafe<{ id?: string }>(secondTenantRes))?.id, 'QA tenant B id')
    cleanups.push(() => deleteGeneralEntityIfExists(request, superadminToken, '/api/directory/tenants', tenantBId))

    const roleAId = await createRoleFixture(request, superadminToken, {
      tenantId: tenantAId,
      name: `QA part org role A ${suffix}`,
    })
    cleanups.push(() => deleteRoleIfExists(request, superadminToken, roleAId))
    await setRoleAclFeatures(request, superadminToken, {
      roleId: roleAId,
      features: ['attachments.manage'],
      organizations: [tenantAOrgA],
    })

    const emailA = `qa-part-org-a-${suffix}@example.test`
    const passwordA = `Qa1!${randomUUID()}`
    const userAId = await createUserFixture(request, superadminToken, {
      email: emailA,
      password: passwordA,
      organizationId: tenantAOrgA,
      roles: [roleAId],
    })
    cleanups.push(() => deleteUserIfExists(request, superadminToken, userAId))
    const tokenA = await getAuthToken(request, emailA, passwordA)

    const orgAPartition = { id: randomUUID(), code: `qa_pm_tA_oA_${suffix}`, title: 'Org A Partition', tenantId: tenantAId, organizationId: tenantAOrgA }
    const orgBPartition = { id: randomUUID(), code: `qa_pm_tA_oB_${suffix}`, title: 'Org B Partition', tenantId: tenantAId, organizationId: tenantAOrgB }
    const tenantAWidePartition = { id: randomUUID(), code: `qa_pm_tA_wide_${suffix}`, title: 'Tenant A Wide', tenantId: tenantAId, organizationId: null }
    const tenantBPartition = { id: randomUUID(), code: `qa_pm_tB_${suffix}`, title: 'Tenant B Partition', tenantId: tenantBId, organizationId: null }
    const malformedPartialPartition = { id: randomUUID(), code: `qa_pm_partial_${suffix}`, title: 'Malformed Partial', tenantId: null, organizationId: tenantAOrgB }
    const seededPartitions = [
      orgAPartition,
      orgBPartition,
      tenantAWidePartition,
      tenantBPartition,
      malformedPartialPartition,
    ]

    cleanups.push(() => withClient((client) => client.query(
      'delete from attachment_partitions where id = any($1::uuid[])',
      [seededPartitions.map((entry) => entry.id)],
    )))
    for (const partition of seededPartitions) {
      await withClient((client) => client.query(
        `insert into attachment_partitions
          (id, code, title, storage_driver, config_json, is_public, requires_ocr, tenant_id, organization_id, created_at, updated_at)
         values ($1, $2, $3, 'local', '{}'::jsonb, false, false, $4, $5, now(), now())`,
        [partition.id, partition.code, partition.title, partition.tenantId, partition.organizationId],
      ))
    }

    // GET lists only platform defaults, tenant-wide rows, and caller's org rows.
    const listRes = await apiRequest(request, 'GET', '/api/attachments/partitions', { token: tokenA })
    expect(listRes.status()).toBe(200)
    const listBody = await readJsonSafe<{ items?: Array<{ id: string; code: string }> }>(listRes)
    const listedIds = (listBody?.items ?? []).map((item) => item.id)
    expect(listedIds).toContain(orgAPartition.id)
    expect(listedIds).toContain(tenantAWidePartition.id)
    expect(listedIds).not.toContain(orgBPartition.id)
    expect(listedIds).not.toContain(tenantBPartition.id)
    expect(listedIds).not.toContain(malformedPartialPartition.id)

    // Probe lock state with same-org update so locked demo/onboarding envs remain asserted.
    const sameOrgPutRes = await apiRequest(request, 'PUT', '/api/attachments/partitions', {
      token: tokenA,
      data: {
        id: orgAPartition.id,
        code: orgAPartition.code,
        title: 'Org A Updated',
        isPublic: false,
      },
    })
    const locked = sameOrgPutRes.status() === 403
    if (locked) {
      const lockBody = await readJsonSafe<{ error?: string }>(sameOrgPutRes)
      expect(lockBody?.error).toContain('managed by the environment')
      const deniedPutRes = await apiRequest(request, 'PUT', '/api/attachments/partitions', {
        token: tokenA,
        data: { id: orgBPartition.id, code: orgBPartition.code, title: 'Blocked' },
      })
      expect(deniedPutRes.status()).toBe(403)
      const deniedDeleteRes = await apiRequest(
        request,
        'DELETE',
        `/api/attachments/partitions?id=${encodeURIComponent(orgBPartition.id)}`,
        { token: tokenA },
      )
      expect(deniedDeleteRes.status()).toBe(403)
      return
    }

    expect(sameOrgPutRes.status()).toBe(200)

    // Same-org POST succeeds and stamps the caller's tenant and organization.
    const createdCode = `qa_pm_created_${suffix}`
    const createRes = await apiRequest(request, 'POST', '/api/attachments/partitions', {
      token: tokenA,
      data: {
        code: createdCode,
        title: 'Org A Created Partition',
        storageDriver: 'local',
        isPublic: false,
      },
    })
    expect(createRes.status()).toBe(201)
    const createBody = await readJsonSafe<{ item?: { id?: string } }>(createRes)
    const createdId = expectId(createBody?.item?.id, 'created partition id')
    cleanups.push(() => withClient((client) => client.query(
      'delete from attachment_partitions where id = $1::uuid',
      [createdId],
    )))
    const createdRow = await withClient((client) => client.query<{ tenant_id: string | null; organization_id: string | null }>(
      'select tenant_id, organization_id from attachment_partitions where id = $1::uuid',
      [createdId],
    ))
    expect(createdRow.rows[0]?.tenant_id).toBe(tenantAId)
    expect(createdRow.rows[0]?.organization_id).toBe(tenantAOrgA)

    // Foreign-org, tenant-wide, foreign-tenant, and malformed partial-null mutations return 404.
    for (const forbidden of [orgBPartition, tenantAWidePartition, tenantBPartition, malformedPartialPartition]) {
      const putRes = await apiRequest(request, 'PUT', '/api/attachments/partitions', {
        token: tokenA,
        data: {
          id: forbidden.id,
          code: forbidden.code,
          title: 'Unauthorized Override',
          isPublic: true,
        },
      })
      expect(putRes.status()).toBe(404)

      const delRes = await apiRequest(
        request,
        'DELETE',
        `/api/attachments/partitions?id=${encodeURIComponent(forbidden.id)}`,
        { token: tokenA },
      )
      expect(delRes.status()).toBe(404)
    }

    // Confirm protected rows remain unmodified and present in PostgreSQL.
    const dbCheck = await withClient((client) => client.query<{ id: string; title: string; is_public: boolean }>(
      'select id, title, is_public from attachment_partitions where id = any($1::uuid[])',
      [[orgBPartition.id, tenantAWidePartition.id, tenantBPartition.id, malformedPartialPartition.id]],
    ))
    expect(dbCheck.rows).toHaveLength(4)
    for (const expected of [orgBPartition, tenantAWidePartition, tenantBPartition, malformedPartialPartition]) {
      const actual = dbCheck.rows.find((row) => row.id === expected.id)
      expect(actual?.title).toBe(expected.title)
      expect(actual?.is_public).toBe(false)
    }

    // Same-org delete succeeds for non-default partition.
    const sameOrgDelRes = await apiRequest(
      request,
      'DELETE',
      `/api/attachments/partitions?id=${encodeURIComponent(orgAPartition.id)}`,
      { token: tokenA },
    )
    expect(sameOrgDelRes.status()).toBe(200)
  } finally {
    for (const cleanup of cleanups.reverse()) await cleanup()
  }
})
