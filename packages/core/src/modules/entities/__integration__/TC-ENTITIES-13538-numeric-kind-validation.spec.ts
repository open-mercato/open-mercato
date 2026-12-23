import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createCustomEntity,
  deleteCustomEntityIfExists,
  deleteRecordIfExists,
  listRecords,
  saveFieldDefinitions,
  uniqueEntityId,
} from './helpers/entitiesApi'

export const integrationMeta = { dependsOnModules: ['entities'] }

/**
 * TC-ENTITIES-13538: integer/float custom fields are validated by their kind at the
 * `/api/entities/records` boundary even when the definition carries no explicit
 * validation rule, and an explicit `null` clears a stored numeric value.
 *
 * Before #13538 `22.2` was silently truncated and `asd` silently dropped on an
 * integer field, and a cleared numeric input never reached the server.
 */

const NUMERIC_CASES = [
  {
    kind: 'integer',
    valid: 7,
    invalid: [22.2, 'asd', '1.5'],
    message: 'entities.customFields.validation.integer',
  },
  {
    kind: 'float',
    valid: 2.5,
    invalid: ['asd', 'not-a-number'],
    message: 'entities.customFields.validation.float',
  },
] as const

async function readRecordValue(
  request: APIRequestContext,
  token: string,
  entityId: string,
  recordId: string,
  key: string,
): Promise<unknown> {
  const response = await listRecords(request, token, entityId, `&id=${encodeURIComponent(recordId)}`)
  expect(response.status(), 'by-id GET 200').toBe(200)
  const body = (await response.json()) as { items?: Array<Record<string, unknown>> }
  const item = body.items?.find((candidate) => candidate.id === recordId)
  expect(item, `record ${recordId} must be readable`).toBeTruthy()
  return item?.[key] ?? item?.[`cf_${key}`] ?? null
}

for (const numericCase of NUMERIC_CASES) {
  test(`TC-ENTITIES-13538 ${numericCase.kind} field rejects invalid writes and clears with null`, async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const entityId = uniqueEntityId(`numeric_${numericCase.kind}`)
    const key = `qa_${numericCase.kind}`
    const recordIds: string[] = []
    try {
      expect((await createCustomEntity(request, token, { entityId, label: `QA 13538 ${numericCase.kind}` })).status()).toBe(200)
      const fields = await saveFieldDefinitions(request, token, entityId, [
        { key, kind: numericCase.kind, configJson: { label: key, formEditable: true } },
      ])
      expect(fields.status()).toBe(200)

      const writeRecord = (method: 'POST' | 'PUT', recordId: string, value: unknown) =>
        apiRequest(request, method, '/api/entities/records', { token, data: { entityId, recordId, values: { [key]: value } } })

      for (const invalidValue of numericCase.invalid) {
        const recordId = randomUUID()
        recordIds.push(recordId)
        const rejected = await writeRecord('POST', recordId, invalidValue)
        expect(rejected.status(), `create with ${JSON.stringify(invalidValue)} must be rejected`).toBe(400)
        expect(await rejected.json()).toMatchObject({ fields: { [`cf_${key}`]: numericCase.message } })
      }

      const recordId = randomUUID()
      recordIds.push(recordId)
      expect((await writeRecord('POST', recordId, numericCase.valid)).status()).toBe(200)
      expect(Number(await readRecordValue(request, token, entityId, recordId, key))).toBe(numericCase.valid)

      for (const invalidValue of numericCase.invalid) {
        const rejected = await writeRecord('PUT', recordId, invalidValue)
        expect(rejected.status(), `update with ${JSON.stringify(invalidValue)} must be rejected`).toBe(400)
        expect(await rejected.json()).toMatchObject({ fields: { [`cf_${key}`]: numericCase.message } })
      }
      expect(Number(await readRecordValue(request, token, entityId, recordId, key))).toBe(numericCase.valid)

      expect((await writeRecord('PUT', recordId, null)).status()).toBe(200)
      expect(await readRecordValue(request, token, entityId, recordId, key)).toBeNull()

      const list = await listRecords(request, token, entityId)
      expect(list.status()).toBe(200)
      const listed = (await list.json()) as { items?: Array<{ id?: string }> }
      expect((listed.items ?? []).map((item) => item.id)).toEqual([recordId])
    } finally {
      for (const recordId of recordIds) {
        await deleteRecordIfExists(request, token, entityId, recordId)
      }
      await apiRequest(request, 'DELETE', '/api/entities/definitions', { token, data: { entityId, key } }).catch(() => undefined)
      await deleteCustomEntityIfExists(request, token, entityId)
    }
  })
}
