import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { uploadAttachmentFixture } from '@open-mercato/core/helpers/integration/attachmentsFixtures'
import { apiRequestWithSelectedOrg } from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { cleanupRun, createDictionary, createExportOrganization, createRun, createScopedUser, deleteDictionary, readArchiveRows, readRunArchive, removeFixtures } from './helpers/dataExit'

export const integrationMeta = { dependsOnModules: ['dictionaries', 'attachments'] }

test('TC-DATAEXIT-001: exports only records and attachment bytes in the selected organization', async ({ request }) => {
  expect(process.env.DATABASE_URL?.trim(), 'The integration runner must provide its database').toBeTruthy()
  const token = await getAuthToken(request, 'superadmin')
  const cleanup: Array<() => Promise<unknown>> = []
  const createFixture = async () => {
    const organization = await createExportOrganization(request, token)
    cleanup.unshift(organization.remove)
    const dictionary = await createDictionary(request, token, organization.id)
    cleanup.unshift(() => deleteDictionary(request, token, organization.id, dictionary))
    const partitionId = randomUUID()
    const partitionCode = `qa_exit_${partitionId.replaceAll('-', '')}`
    await withClient((client) => client.query(
      `insert into attachment_partitions
         (id, code, title, storage_driver, config_json, is_public, requires_ocr, tenant_id, organization_id, created_at, updated_at)
       values ($1, $2, 'QA Data Exit', 'local', '{}'::jsonb, false, false, $3, $4, now(), now())`,
      [partitionId, partitionCode, organization.tenantId, organization.id],
    ))
    cleanup.unshift(() => withClient((client) => client.query('delete from attachment_partitions where id = $1', [partitionId])))
    const bytes = Buffer.from(randomUUID())
    const attachment = await uploadAttachmentFixture(request, token, {
      selectedOrgId: organization.id,
      entityId: 'attachments:library',
      partitionCode,
      recordId: randomUUID(),
      fileName: 'qa-export.txt',
      mimeType: 'text/plain',
      buffer: bytes,
    })
    cleanup.unshift(async () => {
      const removed = await apiRequestWithSelectedOrg(request, 'DELETE', `/api/attachments?id=${attachment.id}`, {
        token,
        selectedOrgId: organization.id,
      })
      expect(removed.ok()).toBeTruthy()
    })
    expect(attachment.partitionCode).toBe(partitionCode)
    return { organization, dictionary, attachment, bytes }
  }

  try {
    const own = await createFixture()
    const foreign = await createFixture()
    const created = await createRun(request, token, {
      organizationId: own.organization.id,
      mode: 'encrypted',
      includeFiles: true,
      moduleIds: ['dictionaries', 'attachments'],
    })
    const runId = created.body?.runId
    if (runId) cleanup.unshift(() => cleanupRun(request, token, runId))
    expect(created.status).toBe(202)
    if (!runId) throw new Error('[internal] Expected a data exit run ID')

    const entries = await readRunArchive(request, token, runId)
    const foreignToken = await createScopedUser(request, token, foreign.organization, ['data_exit.view', 'data_exit.download'], cleanup)
    const deniedDownload = await apiRequest(request, 'GET', `/api/data_exit/runs/${runId}/parts/1`, { token: foreignToken })
    expect(deniedDownload.status()).toBe(404)

    expect(entries.get(`files/${own.attachment.id}`)).toEqual(own.bytes)
    expect(entries.has(`files/${foreign.attachment.id}`)).toBe(false)
    expect([...entries.values()].some((bytes) => bytes.includes(foreign.bytes))).toBe(false)
    const rows = readArchiveRows(entries, 'dictionaries').map((row) => row.id)
    expect(rows).toContain(own.dictionary)
    expect(rows).not.toContain(foreign.dictionary)
  } finally {
    await removeFixtures(cleanup)
  }
})
