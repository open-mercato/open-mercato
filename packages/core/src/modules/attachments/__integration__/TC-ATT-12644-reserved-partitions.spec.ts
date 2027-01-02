import { randomUUID } from 'node:crypto'
import { ReflectMetadataProvider } from '@mikro-orm/decorators/legacy'
import { MikroORM } from '@mikro-orm/postgresql'
import { importFromAppRuntime } from '@open-mercato/core/helpers/integration/appRuntime'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createOrganizationFixture, deleteOrganizationIfExists } from '@open-mercato/core/helpers/integration/authFixtures'
import { resolveIntegrationDatabaseUrl, withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

test('TC-ATT-12644: reserved partition codes cannot be claimed or exposed, and unused organization rows can be removed', async ({ request }) => {
  const token = await getAuthToken(request, 'superadmin')
  const { tenantId } = getTokenContext(token)
  const id = randomUUID()
  const path = '/api/attachments/partitions'
  const title = `QA reserved partition ${id}`
  const organizationId = await createOrganizationFixture(request, token, { tenantId, name: title })
  const cleanupIds: string[] = [id]
  const locked = process.env.SELF_SERVICE_ONBOARDING_ENABLED === 'true'
  try {
    for (const code of ['data_exit', 'formLogos', 'uploads', 'storage']) {
      const response = await apiRequest(request, 'POST', path, { token, data: { code, title } })
      if (response.status() === 201) {
        const created = await readJsonSafe<{ item: { id: string } }>(response)
        if (created?.item.id) cleanupIds.push(created.item.id)
      }
      expect(response.status()).toBe(locked ? 403 : 409)
    }
    await withClient((client) => client.query(
      `insert into attachment_partitions
         (id, code, title, storage_driver, is_public, requires_ocr, tenant_id, organization_id, created_at, updated_at)
       values ($1, 'data_exit', $2, 'local', false, false, $3, $4, now(), now())`,
      [id, title, tenantId, organizationId],
    ))
    const { AttachmentPartition } = await importFromAppRuntime<typeof import('../data/entities')>('@open-mercato/core/modules/attachments/data/entities')
    const { resolveAttachmentPartition } = await importFromAppRuntime<typeof import('../lib/partitionScope')>('@open-mercato/core/modules/attachments/lib/partitionScope')
    const orm = await MikroORM.init({
      clientUrl: resolveIntegrationDatabaseUrl(),
      entities: [AttachmentPartition],
      metadataProvider: ReflectMetadataProvider,
    })
    try {
      const manager = orm.em.fork()
      await manager.begin()
      try {
        if (!await resolveAttachmentPartition(manager, 'data_exit', undefined)) {
          await manager.execute(
            "insert into attachment_partitions (id, code, title, storage_driver, is_public, requires_ocr, created_at, updated_at) values (?, 'data_exit', ?, 'local', false, false, now(), now())",
            [randomUUID(), title],
          )
        }
        expect(await resolveAttachmentPartition(manager, 'data_exit', { tenantId, organizationId })).toMatchObject({ id })
        expect(await resolveAttachmentPartition(manager, 'data_exit', undefined)).toMatchObject({
          tenantId: null, organizationId: null, isPublic: false,
        })
      } finally {
        await manager.rollback()
      }
    } finally {
      await orm.close(true)
    }
    const publish = await apiRequest(request, 'PUT', path, {
      token, data: { id, code: 'data_exit', title, isPublic: true },
    })
    expect(publish.status()).toBe(locked ? 403 : 400)
    const result = await withClient((client) => client.query(
      'select is_public from attachment_partitions where id = $1 and tenant_id = $2 and organization_id = $3',
      [id, tenantId, organizationId],
    ))
    expect(result.rows).toEqual([{ is_public: false }])
    expect((await apiRequest(request, 'DELETE', `${path}?id=${id}`, { token })).status()).toBe(locked ? 403 : 200)
    const remaining = await withClient((client) => client.query(
      'select id from attachment_partitions where id = $1',
      [id],
    ))
    expect(remaining.rows).toHaveLength(locked ? 1 : 0)

    // Verify POST /api/attachments rejects uploads to reserved system partitions (data_exit and formLogos)
    // both via explicit partitionCode override and via a custom field configJson.partitionCode.
    const uploadHeaders = { Authorization: `Bearer ${token}`, Cookie: `om_selected_org=${organizationId}` }
    const recordId = `qa-reserved-record-${id}`
    const customFieldKey = `qa_reserved_logo_${id.replaceAll('-', '').slice(0, 12)}`
    const customFieldId = randomUUID()
    await withClient((client) => client.query(
      `insert into custom_field_defs
         (id, entity_id, key, kind, config_json, is_active, tenant_id, organization_id, created_at, updated_at)
       values ($1, 'attachments:library', $2, 'attachment', '{"partitionCode":"formLogos"}'::json, true, $3, $4, now(), now())`,
      [customFieldId, customFieldKey, tenantId, organizationId],
    ))
    try {
      for (const code of ['data_exit', 'formLogos']) {
        const overrideUpload = await request.post('/api/attachments', {
          headers: uploadHeaders,
          multipart: {
            entityId: 'attachments:library',
            recordId,
            partitionCode: code,
            file: { name: 'probe.txt', mimeType: 'text/plain', buffer: Buffer.from('probe') },
          },
        })
        expect(overrideUpload.status()).toBe(400)
        const overrideBody = await readJsonSafe<{ error?: string }>(overrideUpload)
        expect(overrideBody?.error).toContain('reserved for system use')
      }
      const fieldUpload = await request.post('/api/attachments', {
        headers: uploadHeaders,
        multipart: {
          entityId: 'attachments:library',
          recordId,
          fieldKey: customFieldKey,
          file: { name: 'probe.txt', mimeType: 'text/plain', buffer: Buffer.from('probe') },
        },
      })
      expect(fieldUpload.status()).toBe(400)
      const fieldBody = await readJsonSafe<{ error?: string }>(fieldUpload)
      expect(fieldBody?.error).toContain('reserved for system use')
    } finally {
      await withClient((client) => client.query('delete from custom_field_defs where id = $1', [customFieldId]))
    }
  } finally {
    await withClient((client) => client.query('delete from attachment_partitions where id = any($1::uuid[])', [cleanupIds]))
    await deleteOrganizationIfExists(request, token, organizationId)
  }
})
