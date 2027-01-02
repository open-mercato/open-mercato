/**
 * TC-ATT-042: Objects of attachments are available through the attachments API only.
 *
 * The raw storage routes refuse to read, sign or delete them, whatever the letter case of
 * the key, and leave them out of listings. Other objects stay available.
 */
import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import { readAttachmentRowInDb } from '@open-mercato/core/helpers/integration/attachmentAccessFixtures'
import { uploadAttachmentFixture } from '@open-mercato/core/helpers/integration/attachmentsFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createMultiOrgAdmin, type ScopedActor } from '@open-mercato/core/helpers/integration/scopedActorFixtures'

const objectsPath = '/api/storage-providers/local/objects'

function changeCase(key: string): string {
  return key
    .split('/')
    .map((segment) => (/^(org|tenant)_/.test(segment) ? segment : segment.toUpperCase()))
    .join('/')
}

test('TC-ATT-042: raw storage routes refuse and omit the objects of attachments', async ({ request }) => {
  const namespace = `qa042${randomUUID().slice(0, 8)}`
  const cleanups: Array<() => Promise<unknown>> = []
  try {
    const actor = await createMultiOrgAdmin(request, {
      label: 'att-042', features: ['storage_providers.manage', 'attachments.view', 'attachments.manage'],
    })
    cleanups.push(actor.cleanup)
    const auth = { token: actor.token, headers: actor.selectedOrgHeaders }

    const content = `attachment ${namespace}`
    const attachment = await uploadAttachmentFixture(request, actor.token, {
      entityId: 'attachments:library', recordId: randomUUID(), selectedOrgId: actor.otherOrgId!,
      fileName: 'Attached.txt', mimeType: 'text/plain', buffer: Buffer.from(content),
    })
    cleanups.push(() => apiRequest(request, 'DELETE', `/api/attachments?id=${attachment.id}`, auth))
    const row = await readAttachmentRowInDb(attachment.id)
    expect(row?.organization_id).toBe(actor.otherOrgId)

    const recorded = await storeObject(request, actor, namespace, 'Recorded.txt')
    cleanups.push(() => apiRequest(request, 'DELETE', objectsPath, { ...auth, data: { key: recorded } }))
    const other = await storeObject(request, actor, namespace, 'Other.txt')
    cleanups.push(() => apiRequest(request, 'DELETE', objectsPath, { ...auth, data: { key: other } }))
    expect((await listObjects(request, auth, namespace)).sort()).toEqual([recorded, other].sort())

    const recordedAttachmentId = randomUUID()
    const releaseRecorded = () => withClient((client) => client.query('delete from attachments where id = $1', [recordedAttachmentId]))
    cleanups.push(releaseRecorded)
    await withClient((client) => client.query(
      `insert into attachments (id, entity_id, record_id, tenant_id, organization_id, partition_code, file_name, mime_type,
         file_size, storage_driver, storage_path, storage_metadata, url, created_at)
       select $2, entity_id, record_id, tenant_id, organization_id, partition_code, file_name, mime_type,
         file_size, storage_driver, $3, storage_metadata, url, now()
       from attachments where id = $1`,
      [attachment.id, recordedAttachmentId, recorded],
    ))

    const attachmentKeys = [row!.storage_path, `${row!.partition_code}/${row!.storage_path}`, recorded]
    for (const key of attachmentKeys.flatMap((attachmentKey) => [attachmentKey, changeCase(attachmentKey)])) {
      const answers = {
        download: await apiRequest(request, 'GET', `${objectsPath}/download?key=${encodeURIComponent(key)}`, auth),
        sign: await apiRequest(request, 'POST', `${objectsPath}/signed-url`, { ...auth, data: { operation: 'download', key } }),
        delete: await apiRequest(request, 'DELETE', objectsPath, { ...auth, data: { key } }),
      }
      for (const [operation, response] of Object.entries(answers)) {
        expect(response.status(), `${operation} ${key}`).toBe(403)
        expect(await readJsonSafe(response), `${operation} ${key}`).toMatchObject({ code: 'STORAGE_ACCESS_DENIED' })
      }
    }
    expect(await listObjects(request, auth, namespace)).toEqual([other])
    expect((await apiRequest(request, 'GET', `${objectsPath}/download?key=${encodeURIComponent(other)}`, auth)).status()).toBe(200)

    const file = await apiRequest(request, 'GET', `/api/attachments/file/${attachment.id}?download=1`, auth)
    expect(file.status()).toBe(200)
    expect(await file.text()).toBe(content)

    await releaseRecorded()
    expect((await listObjects(request, auth, namespace)).sort()).toEqual([recorded, other].sort())
  } finally {
    for (const cleanup of cleanups.reverse()) await cleanup().catch(() => undefined)
  }
})

async function storeObject(request: APIRequestContext, actor: ScopedActor, namespace: string, name: string): Promise<string> {
  const response = await request.post(objectsPath, {
    headers: { Authorization: `Bearer ${actor.token}`, ...actor.selectedOrgHeaders },
    multipart: { namespace, visibility: 'private', file: { name, mimeType: 'text/plain', buffer: Buffer.from(name) } },
  })
  expect(response.status(), `upload ${name}`).toBe(201)
  return expectId((await readJsonSafe<{ key?: string }>(response))?.key, `${name} should have a key`)
}

async function listObjects(
  request: APIRequestContext,
  auth: { token: string; headers: Record<string, string> },
  namespace: string,
): Promise<string[]> {
  const response = await apiRequest(request, 'GET', `${objectsPath}?namespace=${namespace}`, auth)
  expect(response.status(), 'list').toBe(200)
  return ((await readJsonSafe<{ files?: Array<{ key: string }> }>(response))?.files ?? []).map((file) => file.key)
}
