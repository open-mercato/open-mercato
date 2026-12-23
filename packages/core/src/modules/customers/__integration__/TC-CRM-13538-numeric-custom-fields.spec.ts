import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { readDetail } from './helpers/crudFormPersistence'

export const integrationMeta = { dependsOnModules: ['customers', 'entities'] }

/**
 * TC-CRM-13538: integer/float custom fields on a person are validated by their kind
 * through the customers CRUD boundary (data engine → shared validator) even without an
 * explicit validation rule, and an explicit `null` clears the stored value on reread.
 */

const PEOPLE_PATH = '/api/customers/people'
const DEFINITIONS_PATH = '/api/entities/definitions'
const PERSON_ENTITY_ID = 'customers:customer_person_profile'

const NUMERIC_CASES = [
  { kind: 'integer', valid: 7, invalid: [22.2, 'asd'], message: 'entities.customFields.validation.integer' },
  { kind: 'float', valid: 2.5, invalid: ['asd'], message: 'entities.customFields.validation.float' },
] as const

for (const numericCase of NUMERIC_CASES) {
  test(`TC-CRM-13538 person ${numericCase.kind} custom field rejects invalid writes and clears with null`, async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
    const key = `qa_${numericCase.kind}_${suffix}`
    const personIds: string[] = []
    let definitionCreated = false
    const readValue = async (id: string) => {
      const detail = await readDetail<{ customFields?: Record<string, unknown> }>(request, token, PEOPLE_PATH, id)
      return detail?.customFields?.[key] ?? null
    }
    try {
      const definition = await apiRequest(request, 'POST', DEFINITIONS_PATH, {
        token,
        data: { entityId: PERSON_ENTITY_ID, key, kind: numericCase.kind, configJson: { label: key, formEditable: true } },
      })
      expect(definition.status(), 'create numeric custom field').toBe(200)
      definitionCreated = true

      const basePerson = { firstName: 'Numeric', lastName: `QA ${suffix}`, displayName: `Numeric QA ${suffix}` }
      for (const invalidValue of numericCase.invalid) {
        const rejected = await apiRequest(request, 'POST', PEOPLE_PATH, {
          token,
          data: { ...basePerson, [`cf_${key}`]: invalidValue },
        })
        const rejectedBody = await readJsonSafe<{ id?: string; fields?: Record<string, string> }>(rejected)
        if (rejectedBody?.id) personIds.push(rejectedBody.id)
        expect(rejected.status(), `create with ${JSON.stringify(invalidValue)} must be rejected`).toBe(400)
        expect(rejectedBody?.fields?.[`cf_${key}`]).toBe(numericCase.message)
      }

      const created = await apiRequest(request, 'POST', PEOPLE_PATH, {
        token,
        data: { ...basePerson, [`cf_${key}`]: numericCase.valid },
      })
      expect(created.status(), 'create with a valid value').toBe(201)
      const personId = expectId((await readJsonSafe<{ id?: string }>(created))?.id, 'created person id')
      personIds.push(personId)
      expect(Number(await readValue(personId))).toBe(numericCase.valid)

      for (const invalidValue of numericCase.invalid) {
        const rejected = await apiRequest(request, 'PUT', PEOPLE_PATH, {
          token,
          data: { id: personId, [`cf_${key}`]: invalidValue },
        })
        expect(rejected.status(), `update with ${JSON.stringify(invalidValue)} must be rejected`).toBe(400)
        expect((await readJsonSafe<{ fields?: Record<string, string> }>(rejected))?.fields?.[`cf_${key}`]).toBe(numericCase.message)
      }
      expect(Number(await readValue(personId))).toBe(numericCase.valid)

      const cleared = await apiRequest(request, 'PUT', PEOPLE_PATH, { token, data: { id: personId, [`cf_${key}`]: null } })
      expect(cleared.status(), 'explicit null clear').toBe(200)
      expect(await readValue(personId)).toBeNull()
    } finally {
      for (const id of personIds) {
        await apiRequest(request, 'DELETE', `${PEOPLE_PATH}?id=${encodeURIComponent(id)}`, { token }).catch(() => undefined)
      }
      if (definitionCreated) {
        await apiRequest(request, 'DELETE', DEFINITIONS_PATH, { token, data: { entityId: PERSON_ENTITY_ID, key } }).catch(() => undefined)
      }
    }
  })
}
