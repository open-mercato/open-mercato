import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { decryptWithAesGcm, isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import { createEncryptionMapsExecutor } from '@open-mercato/shared/lib/encryption/__tests__/fixtures/encryptionMapsTable'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import snapshot from '../../../migrations/.snapshot-open-mercato.json'
import { defaultEncryptionMaps } from '../../../encryption'

const entityId = 'customers:customer_contact_point'
const fields = [{ field: 'value' }, { field: 'normalized_value' }, { field: 'delivery_source' }]
const tenantId = randomUUID()
const organizationId = randomUUID()
const key = Buffer.alloc(32, 9).toString('base64')
const originalEnv = process.env

beforeEach(() => {
  process.env = { ...originalEnv, TENANT_DATA_ENCRYPTION: 'true' }
})

afterEach(() => {
  process.env = originalEnv
})

it('declares exactly the contact value, its canonical form and delivery provenance as encrypted columns', () => {
  expect(defaultEncryptionMaps.filter((map) => map.entityId === entityId)).toEqual([{ entityId, fields }])
  const table = snapshot.tables.find(({ name }) => name === 'customer_contact_points')
  for (const { field } of fields) expect(table?.columns).toHaveProperty(field)
})

it('seals the mapped columns and leaves identity, type and health fields readable', async () => {
  const execute = createEncryptionMapsExecutor(() => [{
    entity_id: entityId, tenant_id: tenantId, organization_id: organizationId, fields_json: fields,
  }])
  const service = new TenantDataEncryptionService({ execute } as unknown as EntityManager, {
    defaultEncryptionMaps,
    kms: {
      isHealthy: () => true,
      getTenantDek: async () => ({ tenantId, key, fetchedAt: Date.now() }),
      createTenantDek: async () => null,
    },
  })
  const plaintext = {
    id: randomUUID(), kind: 'email', type: 'work', value: 'Ada@Example.org', normalized_value: 'ada@example.org',
    delivery_status: 'bounced', delivery_source: 'smtp provider', is_primary: true,
  }
  const sealed = await service.encryptEntityPayload(entityId, plaintext, tenantId, organizationId)
  for (const { field } of fields) {
    expect(isEncryptedPayloadShape(sealed[field])).toBe(true)
    expect(decryptWithAesGcm(String(sealed[field]), key)).toBe(plaintext[field as keyof typeof plaintext])
  }
  expect(sealed).toMatchObject({ id: plaintext.id, kind: 'email', type: 'work', delivery_status: 'bounced', is_primary: true })
  await expect(service.decryptEntityPayload(entityId, sealed, tenantId, organizationId)).resolves.toMatchObject(plaintext)
})
