import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createOrganizationFixture, deleteOrganizationIfExists } from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

test('TC-ATT-12644: reserved partition codes cannot be claimed, exposed or deleted', async ({ request }) => {
  const token = await getAuthToken(request, 'superadmin')
  const { tenantId } = getTokenContext(token)
  const id = randomUUID()
  const path = '/api/attachments/partitions'
  const title = `QA reserved partition ${id}`
  const organizationId = await createOrganizationFixture(request, token, { tenantId, name: title })
  const cleanupIds: string[] = [id]
  try {
    for (const code of ['data_exit', 'formLogos']) {
      const response = await apiRequest(request, 'POST', path, { token, data: { code, title } })
      test.skip(response.status() === 403, 'Partition writes are disabled by the environment')
      if (response.status() === 201) {
        const created = await readJsonSafe<{ item: { id: string } }>(response)
        if (created?.item.id) cleanupIds.push(created.item.id)
      }
      expect(response.status()).toBe(409)
    }
    await withClient((client) => client.query(
      `insert into attachment_partitions
         (id, code, title, storage_driver, is_public, requires_ocr, tenant_id, organization_id, created_at, updated_at)
       values ($1, 'data_exit', $2, 'local', false, false, $3, $4, now(), now())`,
      [id, title, tenantId, organizationId],
    ))
    const publish = await apiRequest(request, 'PUT', path, {
      token, data: { id, code: 'data_exit', title, isPublic: true },
    })
    expect(publish.status()).toBe(400)
    expect((await apiRequest(request, 'DELETE', `${path}?id=${id}`, { token })).status()).toBe(400)
    const result = await withClient((client) => client.query(
      'select is_public from attachment_partitions where id = $1 and tenant_id = $2 and organization_id = $3',
      [id, tenantId, organizationId],
    ))
    expect(result.rows).toEqual([{ is_public: false }])
  } finally {
    await withClient((client) => client.query('delete from attachment_partitions where id = any($1::uuid[])', [cleanupIds]))
    await deleteOrganizationIfExists(request, token, organizationId)
  }
})
