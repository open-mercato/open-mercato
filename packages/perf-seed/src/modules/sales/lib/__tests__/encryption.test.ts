import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { createRowEncryptor } from '../encryption'
import { TEST_SCOPE } from './fixtures'

const ORIGINAL_ENCRYPTION = process.env.TENANT_DATA_ENCRYPTION

afterEach(() => {
  if (ORIGINAL_ENCRYPTION === undefined) delete process.env.TENANT_DATA_ENCRYPTION
  else process.env.TENANT_DATA_ENCRYPTION = ORIGINAL_ENCRYPTION
})

describe('sales perfSeed encryption', () => {
  it('passes rows through unchanged when tenant data encryption is disabled', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'false'
    const encryptor = createRowEncryptor({ service: null, scope: TEST_SCOPE })
    const rows = [
      {
        id: 'a',
        tenant_id: TEST_SCOPE.tenantId,
        organization_id: TEST_SCOPE.organizationId,
        comments: 'plain comment',
        customer_snapshot: '{"displayName":"Acme"}',
      },
    ]
    await expect(encryptor.encryptRows('sales:sales_order', 'sales_orders', rows)).resolves.toBe(rows)
  })

  it('fails closed when encryption is enabled but service is unavailable', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'true'
    const encryptor = createRowEncryptor({ service: null, scope: TEST_SCOPE })
    await expect(
      encryptor.encryptRows('sales:sales_order', 'sales_orders', [
        { id: 'a', tenant_id: TEST_SCOPE.tenantId, organization_id: TEST_SCOPE.organizationId, comments: 'secret' },
      ]),
    ).rejects.toThrow(/TenantDataEncryptionService is unavailable/)
  })

  it('fast-path skips entities without encrypted fields', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'true'
    const encryptEntityPayload = jest.fn()
    const getEncryptedFieldNames = jest.fn().mockResolvedValue([])
    const service = { encryptEntityPayload, getEncryptedFieldNames } as unknown as TenantDataEncryptionService
    const encryptor = createRowEncryptor({ service, scope: TEST_SCOPE })
    const rows = [
      { id: 'line-1', tenant_id: TEST_SCOPE.tenantId, organization_id: TEST_SCOPE.organizationId, name: 'Sensor' },
    ]
    const result = await encryptor.encryptRows('sales:sales_order_line', 'sales_order_lines', rows)
    expect(result).toBe(rows)
    expect(encryptEntityPayload).not.toHaveBeenCalled()
  })

  it('JSON-encodes encrypted jsonb columns while preserving unencrypted jsonb columns and encrypted text columns', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'true'
    const service = {
      getEncryptedFieldNames: jest.fn().mockResolvedValue(['customer_snapshot', 'comments']),
      encryptEntityPayload: jest.fn().mockImplementation(async (_entityId, payload) => ({
        ...payload,
        customer_snapshot: 'iv1:cipher1:tag1:v1',
        comments: 'iv2:cipher2:tag2:v1',
      })),
    } as unknown as TenantDataEncryptionService

    const encryptor = createRowEncryptor({
      service,
      scope: TEST_SCOPE,
      tableColumns: new Map([
        ['sales_orders', new Set(['id', 'tenant_id', 'organization_id', 'customer_snapshot', 'tax_info', 'comments'])],
      ]),
      jsonbColumns: new Map([['sales_orders', new Set(['customer_snapshot', 'tax_info'])]]),
    })

    const [encrypted] = await encryptor.encryptRows('sales:sales_order', 'sales_orders', [
      {
        id: 'ord-1',
        tenant_id: TEST_SCOPE.tenantId,
        organization_id: TEST_SCOPE.organizationId,
        customer_snapshot: '{"displayName":"Northwind"}',
        tax_info: '{"rate":23}',
        comments: 'plain comment',
      },
    ])

    // Encrypted JSONB column MUST be valid JSON text (quoted string) for PostgreSQL jsonb
    expect(encrypted.customer_snapshot).toBe('"iv1:cipher1:tag1:v1"')
    expect(JSON.parse(String(encrypted.customer_snapshot))).toBe('iv1:cipher1:tag1:v1')
    // Unencrypted JSONB column MUST NOT be double-stringified
    expect(encrypted.tax_info).toBe('{"rate":23}')
    // Encrypted TEXT column MUST stay a raw ciphertext string
    expect(encrypted.comments).toBe('iv2:cipher2:tag2:v1')
  })

  it('refuses rows when encryption service leaves a mapped field unsealed', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'true'
    const service = {
      getEncryptedFieldNames: jest.fn().mockResolvedValue(['body']),
      encryptEntityPayload: jest.fn().mockImplementation(async (_entityId, payload) => ({ ...payload })),
    } as unknown as TenantDataEncryptionService

    const encryptor = createRowEncryptor({ service, scope: TEST_SCOPE })
    await expect(
      encryptor.encryptRows('sales:sales_note', 'sales_notes', [
        { id: 'note-1', tenant_id: TEST_SCOPE.tenantId, organization_id: TEST_SCOPE.organizationId, body: 'plaintext' },
      ]),
    ).rejects.toThrow(/did not seal sales_notes\.body/)
  })
})
