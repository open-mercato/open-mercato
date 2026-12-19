import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  ENTITY_TYPE,
  csvFilePart,
  previewUpload,
  readJson,
  startImport,
  uniqueSuffix,
  uploadMultipart,
} from './helpers/syncExcel'

/**
 * TC-SX-010: Duplicate CSV headers resolve by column position across upload, preview, and import validation.
 */
test.describe('TC-SX-010: sync_excel duplicate CSV headers', () => {
  test('preserves positional sample values across upload/preview and rejects ambiguous legacy mappings before writing', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const suffix = uniqueSuffix()
    const csv = [
      'Id,Lead Name,Email,Email',
      `sx-dup-${suffix},Ada Lovelace,first-${suffix}@example.test,second-${suffix}@example.test`,
    ].join('\n')

    const uploadResponse = await uploadMultipart(request, token, {
      entityType: ENTITY_TYPE,
      file: csvFilePart({ name: `dup-${suffix}.csv`, content: csv }),
    })
    expect(uploadResponse.status()).toBe(200)
    const uploadBody = await readJson(uploadResponse)
    const uploadId = String(uploadBody.uploadId ?? '')
    expect(uploadId).toBeTruthy()
    expect(uploadBody.headers).toEqual(['Id', 'Lead Name', 'Email', 'Email'])
    expect(uploadBody.sampleRowValues).toEqual([
      [`sx-dup-${suffix}`, 'Ada Lovelace', `first-${suffix}@example.test`, `second-${suffix}@example.test`],
    ])
    expect(uploadBody.sampleRows).toEqual([{ Id: `sx-dup-${suffix}`, 'Lead Name': 'Ada Lovelace' }])

    const previewResponse = await previewUpload(request, token, { uploadId, entityType: ENTITY_TYPE })
    expect(previewResponse.status()).toBe(200)
    const previewBody = await readJson(previewResponse)
    expect(previewBody.sampleRowValues).toEqual([
      [`sx-dup-${suffix}`, 'Ada Lovelace', `first-${suffix}@example.test`, `second-${suffix}@example.test`],
    ])

    const ambiguousImportResponse = await startImport(request, token, {
      uploadId,
      entityType: ENTITY_TYPE,
      mapping: {
        entityType: ENTITY_TYPE,
        matchStrategy: 'email',
        matchField: 'person.primaryEmail',
        fields: [
          { externalField: 'Lead Name', localField: 'person.displayName', mappingKind: 'core' },
          { externalField: 'Email', localField: 'person.primaryEmail', mappingKind: 'core', dedupeRole: 'secondary' },
        ],
        unmappedColumns: ['Id'],
      },
    })
    expect(ambiguousImportResponse.status()).toBe(422)
    const errorBody = await readJson(ambiguousImportResponse)
    expect(String(errorBody.error ?? '')).toContain('columns 3, 4')
  })
})
