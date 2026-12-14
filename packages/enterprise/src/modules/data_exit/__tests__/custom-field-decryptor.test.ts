import type { EntityManager } from '@mikro-orm/postgresql'
import { asValue, createContainer } from 'awilix'
import { encryptWithAesGcm, TenantDataEncryptionError, TenantDataEncryptionErrorCode } from '@open-mercato/shared/lib/encryption/aes'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createRowDecryptor } from '../lib/runtime'
import { resolveScopeRules, type TableDescriptor } from '../lib/scope'
import { readTableBatch } from '../lib/tableJsonExporter'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findWithDecryption: jest.fn() }))

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const key = Buffer.alloc(32, 1).toString('base64')
const sealed = encryptWithAesGcm('42', key).value
const encryptedField = {
  id: 'value-id', entity_id: 'customers:person', field_key: 'code',
  tenant_id: tenantId, organization_id: organizationId, value_text: sealed,
}
const encryptedDocument = {
  id: 'document-id', entity_type: 'entities:custom_item', tenant_id: tenantId,
  organization_id: organizationId, doc: { 'cf:code': [sealed, 'legacy'], title: 'Public' },
}

class TestCustomFieldDefinition {}

function batch(
  mode: 'plain' | 'encrypted',
  tableName: string,
  entityId: string,
  row: Record<string, unknown>,
  getDek = jest.fn(async (): Promise<{ key: string } | null> => ({ key })),
  definitionRegistered = true,
) {
  const service = {
    getDek,
    isEnabled: () => true,
    decryptEntityPayload: jest.fn(async (_entityId: string, value: Record<string, unknown>) => value),
  }
  const container = createContainer().register('tenantEncryptionService', asValue(service))
  const table: TableDescriptor = {
    entityId,
    moduleId: 'entities',
    tableName,
    columns: Object.keys(row),
    primaryKey: ['id'],
    relations: [],
  }
  const [{ rule }] = resolveScopeRules([table])
  if (!rule) throw new Error('[internal] No scope rule')
  const em = {
    getMetadata: () => ({
      getByClassName: () => definitionRegistered
        ? { tableName: 'custom_field_defs', class: TestCustomFieldDefinition }
        : undefined,
    }),
  } as unknown as EntityManager
  return readTableBatch({
    mode,
    exec: async () => [row],
    scope: { tenantId, organizationId: null },
    after: null,
    limit: 10,
    plan: { table, rule, exportedColumns: table.columns, omittedColumns: [], includeTenantSharedRows: false },
    decrypt: createRowDecryptor(container, em),
  })
}

const fixtures = [
  { tableName: 'custom_field_values', entityId: 'entities:custom_field_value', row: encryptedField,
    expected: { ...encryptedField, value_text: '42' }, definitionEntity: encryptedField.entity_id },
  { tableName: 'custom_entities_storage', entityId: 'entities:custom_entity_storage', row: encryptedDocument,
    expected: { ...encryptedDocument, doc: { 'cf:code': ['42', 'legacy'], title: 'Public' } }, definitionEntity: encryptedDocument.entity_type },
]

beforeEach(() => {
  jest.mocked(findWithDecryption).mockReset()
  jest.mocked(findWithDecryption).mockResolvedValue([
    { key: 'code', kind: 'integer', tenantId, isActive: true },
    { key: 'code', kind: 'text', tenantId, organizationId, isActive: true },
  ])
})

it.each(fixtures)('decrypts $tableName using definitions visible from the stored row scope', async ({ tableName, entityId, row, expected, definitionEntity }) => {
  await expect(batch('plain', tableName, entityId, row)).resolves.toMatchObject({ rows: [expected] })
  expect(findWithDecryption).toHaveBeenCalledWith(
    expect.anything(),
    TestCustomFieldDefinition,
    {
      entityId: definitionEntity,
      $and: [
        { $or: [{ organizationId }, { organizationId: null }] },
        { $or: [{ tenantId }, { tenantId: null }] },
      ],
    },
    expect.anything(),
    { tenantId, organizationId },
  )
})

it.each(fixtures)('keeps $tableName byte values in encrypted mode without consulting keys or definitions', async ({ tableName, entityId, row }) => {
  const getDek = jest.fn()
  await expect(batch('encrypted', tableName, entityId, row, getDek)).resolves.toMatchObject({ rows: [row] })
  expect(getDek).not.toHaveBeenCalled()
  expect(findWithDecryption).not.toHaveBeenCalled()
})

it.each(fixtures)('fails closed on $tableName when the tenant key is unavailable', async ({ tableName, entityId, row }) => {
  await expect(batch('plain', tableName, entityId, row, jest.fn(async () => null)))
    .rejects.toMatchObject({ code: 'encryption_key_unavailable' })
})

it('maps a rejected key retrieval to the stable export error', async () => {
  const getDek = jest.fn(async () => {
    throw new TenantDataEncryptionError(TenantDataEncryptionErrorCode.KMS_UNAVAILABLE, '[internal] Key unavailable')
  })
  await expect(batch('plain', 'custom_field_values', 'entities:custom_field_value', encryptedField, getDek))
    .rejects.toMatchObject({ code: 'encryption_key_unavailable' })
})

it('rejects ciphertext nested under unknown document fields', async () => {
  const row = { ...encryptedDocument, doc: { other: [{ nested: sealed }] } }
  await expect(batch('plain', 'custom_entities_storage', 'entities:custom_entity_storage', row))
    .rejects.toMatchObject({ code: 'encryption_key_unavailable' })
})

it.each(fixtures)('fails closed on $tableName when the entities metadata is absent', async ({ tableName, entityId, row }) => {
  const getDek = jest.fn()
  await expect(batch('plain', tableName, entityId, row, getDek, false))
    .rejects.toMatchObject({ code: 'encryption_key_unavailable' })
  expect(findWithDecryption).not.toHaveBeenCalled()
  expect(getDek).not.toHaveBeenCalled()
})
