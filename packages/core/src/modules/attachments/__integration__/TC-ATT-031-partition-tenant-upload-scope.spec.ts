import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  deleteAttachmentIfExists,
  uploadAttachmentFixture,
} from '@open-mercato/core/helpers/integration/attachmentsFixtures'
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
import { expectId, getTokenContext, readJsonSafe, deleteGeneralEntityIfExists } from '@open-mercato/core/helpers/integration/generalFixtures'

const BASE_URL = process.env.BASE_URL?.trim() || 'http://localhost:3000'

async function postRawUpload(
  request: APIRequestContext,
  token: string,
  input: { entityId: string; recordId: string; fileName: string; partitionCode?: string },
) {
  const multipart: Record<string, string | { name: string; mimeType: string; buffer: Buffer }> = {
    entityId: input.entityId,
    recordId: input.recordId,
    file: {
      name: input.fileName,
      mimeType: 'text/plain',
      buffer: Buffer.from(`content-${input.fileName}`),
    },
  }
  if (input.partitionCode) multipart.partitionCode = input.partitionCode
  return request.fetch(`${BASE_URL}/api/attachments`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    multipart,
  })
}

test('TC-ATT-031: upload allows same-scope/default partitions and denies cross-tenant/cross-org partitionCode overrides', async ({ request }) => {
  const superadminToken = await getAuthToken(request, 'superadmin')
  const { tenantId: tenantAId } = getTokenContext(await getAuthToken(request, 'admin'))
  const suffix = randomUUID().slice(0, 8)
  const cleanups: Array<() => Promise<unknown>> = []

  try {
    const tenantAOrgA = await createOrganizationFixture(request, superadminToken, {
      tenantId: tenantAId,
      name: `QA att scope A1 ${suffix}`,
    })
    cleanups.push(() => deleteOrganizationIfExists(request, superadminToken, tenantAOrgA))

    const tenantAOrgB = await createOrganizationFixture(request, superadminToken, {
      tenantId: tenantAId,
      name: `QA att scope A2 ${suffix}`,
    })
    cleanups.push(() => deleteOrganizationIfExists(request, superadminToken, tenantAOrgB))

    const secondTenantRes = await apiRequest(request, 'POST', '/api/directory/tenants', {
      token: superadminToken,
      data: { name: `QA att scope tenant B ${suffix}` },
    })
    expect(secondTenantRes.status()).toBe(201)
    const tenantBId = expectId((await readJsonSafe<{ id?: string }>(secondTenantRes))?.id, 'QA tenant B id')
    cleanups.push(() => deleteGeneralEntityIfExists(request, superadminToken, '/api/directory/tenants', tenantBId))

    const roleAId = await createRoleFixture(request, superadminToken, {
      tenantId: tenantAId,
      name: `QA att scope role A ${suffix}`,
    })
    cleanups.push(() => deleteRoleIfExists(request, superadminToken, roleAId))
    await setRoleAclFeatures(request, superadminToken, {
      roleId: roleAId,
      features: ['attachments.*'],
      organizations: [tenantAOrgA],
    })

    const emailA = `qa-att-scope-a-${suffix}@example.test`
    const passwordA = `Qa1!${randomUUID()}`
    const userAId = await createUserFixture(request, superadminToken, {
      email: emailA,
      password: passwordA,
      organizationId: tenantAOrgA,
      roles: [roleAId],
    })
    cleanups.push(() => deleteUserIfExists(request, superadminToken, userAId))
    const tokenA = await getAuthToken(request, emailA, passwordA)

    const orgAPartition = { id: randomUUID(), code: `qa_tA_oA_${suffix}`, tenantId: tenantAId, organizationId: tenantAOrgA }
    const tenantASharedPartition = { id: randomUUID(), code: `qa_tA_shared_${suffix}`, tenantId: tenantAId, organizationId: null }
    const orgBPartition = { id: randomUUID(), code: `qa_tA_oB_${suffix}`, tenantId: tenantAId, organizationId: tenantAOrgB }
    const tenantBPartition = { id: randomUUID(), code: `qa_tB_secret_${suffix}`, tenantId: tenantBId, organizationId: null }
    const allPartitions = [orgAPartition, tenantASharedPartition, orgBPartition, tenantBPartition]

    cleanups.push(() => withClient((client) => client.query(
      'delete from attachment_partitions where id = any($1::uuid[])',
      [allPartitions.map((entry) => entry.id)],
    )))
    for (const partition of allPartitions) {
      await withClient((client) => client.query(
        `insert into attachment_partitions
          (id, code, title, storage_driver, config_json, is_public, requires_ocr, tenant_id, organization_id, created_at, updated_at)
         values ($1, $2, $3, 'local', '{}'::jsonb, false, false, $4, $5, now(), now())`,
        [partition.id, partition.code, `QA ${partition.code}`, partition.tenantId, partition.organizationId],
      ))
    }

    const defaultUpload = await uploadAttachmentFixture(request, tokenA, {
      entityId: 'attachments:library',
      recordId: randomUUID(),
      fileName: 'default.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('default-ok'),
    })
    cleanups.push(() => deleteAttachmentIfExists(request, tokenA, defaultUpload.id))
    expect(defaultUpload.partitionCode).toBe('privateAttachments')

    for (const allowed of [orgAPartition, tenantASharedPartition]) {
      const uploaded = await uploadAttachmentFixture(request, tokenA, {
        entityId: 'attachments:library',
        recordId: randomUUID(),
        partitionCode: allowed.code,
        fileName: `${allowed.code}.txt`,
        mimeType: 'text/plain',
        buffer: Buffer.from(`ok-${allowed.code}`),
      })
      cleanups.push(() => deleteAttachmentIfExists(request, tokenA, uploaded.id))
      expect(uploaded.partitionCode).toBe(allowed.code)

      const download = await apiRequest(request, 'GET', `/api/attachments/file/${uploaded.id}`, { token: tokenA })
      expect(download.status()).toBe(200)
      expect(await download.text()).toBe(`ok-${allowed.code}`)
    }

    const foreignRecordId = randomUUID()
    const siblingOrgRecordId = randomUUID()
    const missingRecordId = randomUUID()

    const foreignRes = await postRawUpload(request, tokenA, {
      entityId: 'attachments:library',
      recordId: foreignRecordId,
      fileName: 'foreign.txt',
      partitionCode: tenantBPartition.code,
    })
    const siblingOrgRes = await postRawUpload(request, tokenA, {
      entityId: 'attachments:library',
      recordId: siblingOrgRecordId,
      fileName: 'sibling.txt',
      partitionCode: orgBPartition.code,
    })
    const missingRes = await postRawUpload(request, tokenA, {
      entityId: 'attachments:library',
      recordId: missingRecordId,
      fileName: 'missing.txt',
      partitionCode: `qa_nonexistent_${suffix}`,
    })

    expect(foreignRes.status()).toBe(400)
    expect(siblingOrgRes.status()).toBe(400)
    expect(missingRes.status()).toBe(400)
    const missingBody = await readJsonSafe(missingRes)
    expect(await readJsonSafe(foreignRes)).toEqual(missingBody)
    expect(await readJsonSafe(siblingOrgRes)).toEqual(missingBody)

    const persistedCount = await withClient(async (client) => {
      const result = await client.query<{ count: string }>(
        'select count(*)::text as count from attachments where record_id = any($1::text[])',
        [[foreignRecordId, siblingOrgRecordId, missingRecordId]],
      )
      return Number(result.rows[0]?.count ?? '0')
    })
    expect(persistedCount).toBe(0)
  } finally {
    for (const cleanup of cleanups.reverse()) await cleanup()
  }
})
