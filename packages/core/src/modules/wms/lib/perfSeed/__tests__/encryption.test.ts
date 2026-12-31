import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { createWmsRowEncryptor } from '../encryption'

const SCOPE = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  organizationId: '22222222-2222-4222-8222-222222222222',
}

describe('wms perfSeed encryption', () => {
  const prevEnv = process.env.TENANT_DATA_ENCRYPTION

  beforeEach(() => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
  })

  afterEach(() => {
    if (prevEnv === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = prevEnv
  })

  it('JSON-encodes encrypted jsonb columns using the static WMS fallback map and seals text fields', async () => {
    const fakeService = {
      getEncryptedFieldNames: jest.fn(async (entityId: string) => {
        if (entityId === 'wms:inventory_reservation') return ['metadata']
        if (entityId === 'wms:warehouse') return ['name']
        return []
      }),
      encryptEntityPayload: jest.fn(async (_entityId: string, payload: Record<string, unknown>) => {
        const next = { ...payload }
        if ('metadata' in next) next.metadata = 'enc:v1:iv:tag:ciphertext-meta'
        if ('name' in next) next.name = 'enc:v1:iv:tag:ciphertext-name'
        return next
      }),
    } as unknown as TenantDataEncryptionService

    const encryptor = createWmsRowEncryptor({
      service: fakeService,
      scope: SCOPE,
      schema: null, // forces fallbackJsonbColumns
    })

    const resRows = await encryptor.encryptTableRows('wms_inventory_reservations', [
      {
        id: 'res-1',
        tenant_id: SCOPE.tenantId,
        organization_id: SCOPE.organizationId,
        metadata: JSON.stringify({ allocationState: 'reserved', allocatedBuckets: [] }),
      },
    ])
    // jsonb ciphertext must be JSON-stringified so Postgres accepts it as a JSONB string scalar
    expect(resRows[0].metadata).toBe(JSON.stringify('enc:v1:iv:tag:ciphertext-meta'))

    const whRows = await encryptor.encryptTableRows('wms_warehouses', [
      {
        id: 'wh-1',
        tenant_id: SCOPE.tenantId,
        organization_id: SCOPE.organizationId,
        name: 'Warsaw Hub 01',
      },
    ])
    expect(whRows[0].name).toBe('enc:v1:iv:tag:ciphertext-name')
  })

  it('fails closed when a mapped field is returned unsealed (plaintext)', async () => {
    const brokenService = {
      getEncryptedFieldNames: jest.fn(async () => ['name']),
      encryptEntityPayload: jest.fn(async (_entityId: string, payload: Record<string, unknown>) => ({
        ...payload,
      })),
    } as unknown as TenantDataEncryptionService

    const encryptor = createWmsRowEncryptor({
      service: brokenService,
      scope: SCOPE,
    })

    await expect(
      encryptor.encryptTableRows('wms_warehouses', [
        {
          id: 'wh-1',
          tenant_id: SCOPE.tenantId,
          organization_id: SCOPE.organizationId,
          name: 'Plaintext Hub',
        },
      ]),
    ).rejects.toThrow(/did not seal wms_warehouses\.name/i)
  })
})
