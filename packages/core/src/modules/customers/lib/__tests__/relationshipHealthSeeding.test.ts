import { asValue, createContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import { DefaultDataEngine } from '@open-mercato/shared/lib/data/engine'
import { hashForLookup } from '@open-mercato/shared/lib/encryption/aes'
import { encryptCustomFieldValue } from '@open-mercato/shared/lib/encryption/customFieldValues'
import { CustomFieldDef } from '@open-mercato/core/modules/entities/data/entities'
import * as indexDocument from '@open-mercato/core/modules/query_index/lib/document'
import { CUSTOMER_EXAMPLES, seedCustomerExamples, seedCustomerStressTest } from '../../cli'
import { CustomerCompanyProfile, CustomerEntity } from '../../data/entities'
import { COMPANY_ENTITY_ID, CUSTOMER_ENTITY_ID } from '../customFieldRouting'

jest.mock('../../commands/shared', () => ({ ensureDictionaryEntry: jest.fn() }))
jest.mock('@open-mercato/core/modules/entities/lib/field-definitions', () => ({ ensureCustomFieldDefinitions: jest.fn() }))
jest.mock('@open-mercato/core/modules/entities/lib/install-from-ce', () => ({ installCustomEntitiesFromModules: jest.fn() }))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findWithDecryption: async () => [] }))
jest.mock('@open-mercato/shared/lib/encryption/customFieldValues', () => ({
  encryptCustomFieldValue: jest.fn(async (value: unknown) => `cf-sealed:${String(value)}`),
  resolveTenantEncryptionService: jest.fn(() => ({ service: 'tenant' })),
}))

const scope = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  organizationId: '22222222-2222-4222-8222-222222222222',
}
const manager = {
  findOne: async () => null,
  count: async () => 0,
  persist: jest.fn(),
  flush: jest.fn(),
}

afterEach(() => jest.restoreAllMocks())

it('writes the example company health and its hash from the same token sent to custom fields', async () => {
  const profiles: CustomerCompanyProfile[] = []
  const em = {
    ...manager,
    create(model: new () => object, input: object) {
      const record = Object.assign(new model(), input)
      if (record instanceof CustomerCompanyProfile) {
        record.id = crypto.randomUUID()
        profiles.push(record)
      }
      return record
    },
  } as unknown as EntityManager
  const write = jest.spyOn(DefaultDataEngine.prototype, 'setCustomFields').mockResolvedValue(undefined)
  await seedCustomerExamples(em, createContainer(), scope)
  expect(profiles).toHaveLength(CUSTOMER_EXAMPLES.length)
  for (const profile of profiles) {
    const token = CUSTOMER_EXAMPLES.find((company) => company.displayName === profile.entity.displayName)?.custom?.relationship_health
    expect(typeof token).toBe('string')
    expect(profile.entity).toMatchObject({ relationshipHealth: token, relationshipHealthHash: hashForLookup(String(token)) })
    expect(write).toHaveBeenCalledWith(expect.objectContaining({
      ...scope, entityId: COMPANY_ENTITY_ID, recordId: profile.id, values: expect.objectContaining({ relationship_health: token }),
    }))
  }
})

it('encrypts the bulk company columns and seals the legacy field mirror and its index entry with the same token', async () => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined)
  jest.spyOn(console, 'log').mockImplementation(() => undefined)
  const rows = new Map<string, Record<string, unknown>[]>()
  const query = {
    select: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    execute: async () => [{ column_name: 'organization_id_coalesced' }],
  }
  const database = {
    selectFrom: () => query,
    transaction: () => ({ execute: (work: (transaction: object) => Promise<void>) => work(database) }),
    insertInto: (table: string) => ({
      values(batch: Record<string, unknown>[]) {
        rows.set(table, [...batch])
        return { onConflict: jest.fn().mockReturnThis(), execute: async () => undefined }
      },
    }),
  }
  const definitions = [
    { key: 'relationship_health', configJson: { encrypted: true }, tenantId: scope.tenantId, organizationId: null, updatedAt: new Date(0) },
    { key: 'renewal_quarter', configJson: {}, tenantId: scope.tenantId, organizationId: null, updatedAt: new Date(0) },
  ]
  const find = jest.fn(async (entity: unknown) => (entity === CustomFieldDef ? definitions : []))
  const em = { ...manager, find, create: jest.fn(), getKysely: () => database } as unknown as EntityManager
  const encryptEntityPayload = jest.fn(async () => ({ relationship_health: 'sealed', relationship_health_hash: 'keyed' }))
  const container = createContainer().register({ tenantEncryptionService: asValue({ encryptEntityPayload }) })
  const buildDocument = jest.spyOn(indexDocument, 'buildIndexDocument')
  await seedCustomerStressTest(em, container, scope, { count: 1 })
  const company = rows.get('customer_entities')?.find((row) => row.kind === 'company')
  const fieldRows = rows.get('custom_field_values') ?? []
  const mirror = fieldRows.find((row) => row.field_key === 'relationship_health')
  const token = String(mirror?.value_text).replace('cf-sealed:', '')
  expect(company).toMatchObject({ relationship_health: 'sealed', relationship_health_hash: 'keyed' })
  expect(mirror).toMatchObject({ entity_id: COMPANY_ENTITY_ID, record_id: rows.get('customer_companies')?.[0].id, value_text: `cf-sealed:${token}` })
  expect(fieldRows.find((row) => row.field_key === 'renewal_quarter')?.value_text).not.toMatch(/^cf-sealed:/)
  expect(encryptCustomFieldValue).toHaveBeenCalledWith(token, scope.tenantId, { service: 'tenant' }, expect.any(Map), {
    entityId: COMPANY_ENTITY_ID, fieldKey: 'relationship_health',
  })
  expect(encryptEntityPayload).toHaveBeenCalledWith(CUSTOMER_ENTITY_ID, {
    id: company?.id,
    relationship_health: token,
    relationship_health_hash: hashForLookup(token),
  }, scope.tenantId, scope.organizationId, { recordId: company?.id })
  const profileFields = buildDocument.mock.calls.flatMap(([, customFields]) => customFields)
    .filter((field) => field.key === 'relationship_health')
  expect(profileFields).toEqual([expect.objectContaining({ value: `cf-sealed:${token}` })])
})
