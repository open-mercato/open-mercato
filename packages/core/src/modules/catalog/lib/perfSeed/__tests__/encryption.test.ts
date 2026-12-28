import type { EntityManager } from '@mikro-orm/postgresql'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { createRowEncryptor } from '../encryption'
import { buildProductBundle, ENCRYPTION_ENTITY_BY_TABLE } from '../generator'
import { buildTestContext, TEST_ORG_ID, TEST_TENANT_ID } from './fixtures'

function reverse(value: string): string {
  return Array.from(value).reverse().join('')
}

function createMockService(encryptedFields: string[] = ['title', 'description']) {
  const encryptEntityPayload = jest.fn(async (_entityId: string, payload: Record<string, unknown>) => {
    const output: Record<string, unknown> = { ...payload }
    for (const field of encryptedFields) {
      const value = output[field]
      if (typeof value === 'string') output[field] = `enc:${reverse(value)}`
    }
    if (encryptedFields.length) output.titleHash = `hash:${String(payload.title ?? '')}`
    return output
  })
  const getEncryptedFieldNames = jest.fn(async () => encryptedFields)
  const service = {
    isEnabled: () => true,
    encryptEntityPayload,
    getEncryptedFieldNames,
  } as unknown as TenantDataEncryptionService
  return { service, encryptEntityPayload, getEncryptedFieldNames }
}

const emMarker = { marker: 'em' } as unknown as EntityManager

describe('catalog perf seed encryption wiring', () => {
  const prevEnc = process.env.TENANT_DATA_ENCRYPTION

  afterEach(() => {
    if (prevEnc === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = prevEnc
  })

  it('encrypts rows when encryption is enabled and reports dropped columns absent from table schema', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'true'
    const { service, encryptEntityPayload } = createMockService(['title', 'description'])
    const row = buildProductBundle(buildTestContext(), 0).rows.catalog_products[0]
    const columns = new Set(Object.keys(row))
    const encryptor = createRowEncryptor({
      service,
      em: emMarker,
      scope: { tenantId: TEST_TENANT_ID, organizationId: TEST_ORG_ID },
      tableColumns: new Map([['catalog_products', columns]]),
    })
    const [stored] = await encryptor.encryptRows(ENCRYPTION_ENTITY_BY_TABLE.catalog_products, 'catalog_products', [row])
    expect(encryptEntityPayload).toHaveBeenCalledWith(
      'catalog:catalog_product',
      expect.objectContaining({ id: row.id }),
      TEST_TENANT_ID,
      TEST_ORG_ID,
      { em: emMarker },
    )
    expect(String(stored.title).startsWith('enc:')).toBe(true)
    expect(stored).not.toHaveProperty('title_hash')
    expect(encryptor.droppedColumns()).toEqual(['catalog_products.title_hash'])
  })

  it('skips per-row encryption when entity has no encrypted fields configured', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'true'
    const { service, encryptEntityPayload, getEncryptedFieldNames } = createMockService([])
    const row = buildProductBundle(buildTestContext(), 0).rows.catalog_products[0]
    const encryptor = createRowEncryptor({
      service,
      em: emMarker,
      scope: { tenantId: TEST_TENANT_ID, organizationId: TEST_ORG_ID },
    })
    const [stored] = await encryptor.encryptRows(ENCRYPTION_ENTITY_BY_TABLE.catalog_products, 'catalog_products', [row])
    expect(stored).toBe(row)
    expect(getEncryptedFieldNames).toHaveBeenCalledTimes(1)
    expect(encryptEntityPayload).not.toHaveBeenCalled()
  })

  it('leaves rows untouched when encryption is disabled by env', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'false'
    const { service, encryptEntityPayload } = createMockService(['title'])
    const row = buildProductBundle(buildTestContext(), 0).rows.catalog_products[0]
    const encryptor = createRowEncryptor({
      service,
      em: emMarker,
      scope: { tenantId: TEST_TENANT_ID, organizationId: TEST_ORG_ID },
    })
    const [stored] = await encryptor.encryptRows(ENCRYPTION_ENTITY_BY_TABLE.catalog_products, 'catalog_products', [row])
    expect(stored).toBe(row)
    expect(encryptEntityPayload).not.toHaveBeenCalled()
  })

  it('fails closed when encryption is enabled by env and service is missing or KMS rejects', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'true'
    const row = buildProductBundle(buildTestContext(), 0).rows.catalog_products[0]
    await expect(
      createRowEncryptor({
        service: null,
        em: emMarker,
        scope: { tenantId: TEST_TENANT_ID, organizationId: TEST_ORG_ID },
      }).encryptRows(ENCRYPTION_ENTITY_BY_TABLE.catalog_products, 'catalog_products', [row]),
    ).rejects.toThrow(/TenantDataEncryptionService is unavailable/)

    const unhealthyService = {
      isEnabled: () => false,
      encryptEntityPayload: jest.fn(async () => {
        throw new Error('KMS unavailable (reject)')
      }),
    } as unknown as TenantDataEncryptionService
    await expect(
      createRowEncryptor({
        service: unhealthyService,
        em: emMarker,
        scope: { tenantId: TEST_TENANT_ID, organizationId: TEST_ORG_ID },
      }).encryptRows(ENCRYPTION_ENTITY_BY_TABLE.catalog_products, 'catalog_products', [row]),
    ).rejects.toThrow('KMS unavailable (reject)')
  })

  it('JSON-encodes encrypted catalog jsonb columns via fallback metadata and rejects unsealed plaintext', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'true'
    const ctx = buildTestContext()
    const row = buildProductBundle(ctx, 0).rows.catalog_products[0]
    const rowWithDimensions = {
      ...row,
      dimensions: JSON.stringify({ width: 20, height: 10, depth: 15, unit: 'cm' }),
      metadata: JSON.stringify({ note: 'plain-meta' }),
    }
    const service = {
      isEnabled: () => true,
      getEncryptedFieldNames: jest.fn(async () => ['dimensions', 'title']),
      encryptEntityPayload: jest.fn(async (_entityId: string, payload: Record<string, unknown>) => ({
        ...payload,
        dimensions: 'iv1:cipher1:tag1:v1',
        title: 'iv2:cipher2:tag2:v1',
      })),
    } as unknown as TenantDataEncryptionService

    const encryptor = createRowEncryptor({
      service,
      em: emMarker,
      scope: { tenantId: TEST_TENANT_ID, organizationId: TEST_ORG_ID },
    })
    const [stored] = await encryptor.encryptRows(
      ENCRYPTION_ENTITY_BY_TABLE.catalog_products,
      'catalog_products',
      [rowWithDimensions],
    )
    expect(stored.dimensions).toBe('"iv1:cipher1:tag1:v1"')
    expect(JSON.parse(String(stored.dimensions))).toBe('iv1:cipher1:tag1:v1')
    expect(stored.metadata).toBe(rowWithDimensions.metadata)
    expect(stored.title).toBe('iv2:cipher2:tag2:v1')

    const noopService = {
      isEnabled: () => true,
      getEncryptedFieldNames: jest.fn(async () => ['title']),
      encryptEntityPayload: jest.fn(async (_entityId: string, payload: Record<string, unknown>) => ({ ...payload })),
    } as unknown as TenantDataEncryptionService
    await expect(
      createRowEncryptor({
        service: noopService,
        em: emMarker,
        scope: { tenantId: TEST_TENANT_ID, organizationId: TEST_ORG_ID },
      }).encryptRows(ENCRYPTION_ENTITY_BY_TABLE.catalog_products, 'catalog_products', [rowWithDimensions]),
    ).rejects.toThrow(/did not seal catalog_products\.title/)
  })
})
