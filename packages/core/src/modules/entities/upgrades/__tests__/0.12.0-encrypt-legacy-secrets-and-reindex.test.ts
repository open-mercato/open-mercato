/** @jest-environment node */

import {
  buildEncryptionAad,
  decryptWithAesGcm,
  encryptWithAesGcm,
  generateDek,
  isEncryptedPayloadShape,
} from '@open-mercato/shared/lib/encryption/aes'
import { registerModules } from '@open-mercato/shared/lib/modules/registry'
import encryptLegacySecretsAndReindex from '../0.12.0-encrypt-legacy-secrets-and-reindex'

jest.mock('../../lib/encryption-maps', () => ({
  ensureEncryptionMapFields: jest.fn(async () => [{ entityId: 'inbox_ops:inbox_settings', tenantId: 't-1', organizationId: null }]),
  invalidateEncryptionMapScopes: jest.fn(async () => undefined),
}))

import { ensureEncryptionMapFields, invalidateEncryptionMapScopes } from '../../lib/encryption-maps'

describe('0.12.0-encrypt-legacy-secrets-and-reindex upgrade action', () => {
  const originalEnv = process.env.TENANT_DATA_ENCRYPTION

  beforeEach(() => {
    jest.clearAllMocks()
    process.env.TENANT_DATA_ENCRYPTION = 'true'
  })

  afterAll(() => {
    if (originalEnv === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = originalEnv
  })

  it('fails closed when encryption is disabled or KMS/DEK is unavailable', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'false'
    await expect(
      encryptLegacySecretsAndReindex.run({
        em: {} as never,
        container: { hasRegistration: () => false, resolve: () => undefined } as never,
        tenantId: 't-1',
        organizationId: null,
        version: '0.12.0',
        logger: { info: () => {}, warn: () => {}, error: () => {} },
      } as never),
    ).rejects.toThrow(/TENANT_DATA_ENCRYPTION is disabled/i)

    process.env.TENANT_DATA_ENCRYPTION = 'true'
    await expect(
      encryptLegacySecretsAndReindex.run({
        em: {} as never,
        container: {
          hasRegistration: () => true,
          resolve: () => ({ isEnabled: () => true, getWriteDek: async () => null }),
        } as never,
        tenantId: 't-1',
        organizationId: null,
        version: '0.12.0',
        logger: { info: () => {}, warn: () => {}, error: () => {} },
      } as never),
    ).rejects.toThrow(/without an active write DEK/i)
  })

  it('merges declared maps non-destructively, repairs nested double-encrypted rows, and retries CAS conflicts', async () => {
    const dekKey = generateDek()
    const tenantId = '11111111-1111-4111-8111-111111111111'
    const orgId = '22222222-2222-4222-8222-222222222222'
    const rowPlainId = '33333333-3333-4333-8333-333333333331'
    const rowNestedId = '33333333-3333-4333-8333-333333333332'

    const aad = buildEncryptionAad({ keyId: tenantId, entityId: 'inbox_ops:inbox_settings', field: 'webhook_secret' })
    const inner = encryptWithAesGcm('nested-secret-value', dekKey).raw
    const doubleEncrypted = encryptWithAesGcm(inner, dekKey).raw

    const rowsById = new Map<string, { id: string; tenant_id: string; organization_id: string; webhook_secret: string; updated_at: string }>([
      [rowPlainId, { id: rowPlainId, tenant_id: tenantId, organization_id: orgId, webhook_secret: 'plain-secret-1', updated_at: '2026-01-01T00:00:00Z' }],
      [rowNestedId, { id: rowNestedId, tenant_id: tenantId, organization_id: orgId, webhook_secret: doubleEncrypted, updated_at: '2026-01-01T00:00:00Z' }],
    ])

    let simulatedConflictDone = false
    const execute = jest.fn(async (sql: string, params: unknown[] = []) => {
      if (sql.includes('information_schema.tables')) {
        return [{ exists: params[0] === 'inbox_settings' }]
      }
      if (sql.includes('information_schema.columns')) {
        return [
          { column_name: 'id', data_type: 'uuid' },
          { column_name: 'tenant_id', data_type: 'uuid' },
          { column_name: 'organization_id', data_type: 'uuid' },
          { column_name: 'webhook_secret', data_type: 'text' },
          { column_name: 'updated_at', data_type: 'timestamp with time zone' },
        ]
      }
      if (sql.startsWith('select ') && sql.includes('from "inbox_settings"') && sql.includes('order by id asc')) {
        return Array.from(rowsById.values())
      }
      if (sql.startsWith('select ') && sql.includes('where id = ? and tenant_id = ?')) {
        const hit = rowsById.get(String(params[0]))
        return hit ? [hit] : []
      }
      if (sql.startsWith('update "inbox_settings"')) {
        const [nextSecret, id, , expectedSecret, expectedUpdatedAt] = params as [string, string, string, string, string]
        const current = rowsById.get(id)
        if (!current) return []
        // Simulate a concurrent writer updating rowPlainId on the first attempt.
        if (id === rowPlainId && !simulatedConflictDone) {
          simulatedConflictDone = true
          current.webhook_secret = 'concurrent-writer-plaintext'
          current.updated_at = '2026-01-01T00:05:00Z'
          return []
        }
        if (current.webhook_secret !== expectedSecret || current.updated_at !== expectedUpdatedAt) {
          return []
        }
        current.webhook_secret = nextSecret
        current.updated_at = '2026-01-01T00:10:00Z'
        return [{ id }]
      }
      return []
    })

    const fakeEncryptionService = {
      isEnabled: () => true,
      getWriteDek: async () => ({ tenantId, key: dekKey, fetchedAt: Date.now() }),
      getReadDeks: async () => [{ tenantId, key: dekKey, fetchedAt: Date.now() }],
      encryptEntityPayload: async (entityId: string, payload: Record<string, unknown>, tid: string) => {
        const out = { ...payload }
        if (typeof out.webhook_secret === 'string' && !isEncryptedPayloadShape(out.webhook_secret)) {
          const fieldAad = buildEncryptionAad({ keyId: tid, entityId, field: 'webhook_secret' })
          out.webhook_secret = encryptWithAesGcm(out.webhook_secret, dekKey, { aad: fieldAad }).raw
        }
        return out
      },
      invalidateMap: jest.fn(async () => undefined),
    }

    registerModules([
      {
        id: 'inbox_ops',
        defaultEncryptionMaps: [{ entityId: 'inbox_ops:inbox_settings', fields: [{ field: 'webhook_secret' }] }],
      } as never,
    ])

    await encryptLegacySecretsAndReindex.run({
      em: { getConnection: () => ({ execute }) } as never,
      container: {
        hasRegistration: (key: string) => key === 'tenantEncryptionService',
        resolve: (key: string) => (key === 'tenantEncryptionService' ? fakeEncryptionService : undefined),
      } as never,
      tenantId,
      organizationId: null,
      version: '0.12.0',
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    } as never)

    // Verified non-destructive merge helper was used rather than destructive overwrite.
    expect(ensureEncryptionMapFields).toHaveBeenCalledWith(expect.anything(), {
      entityId: 'inbox_ops:inbox_settings',
      tenantId,
      organizationId: null,
      fields: [{ field: 'webhook_secret', hashField: null }],
    })
    expect(invalidateEncryptionMapScopes).toHaveBeenCalled()

    // Concurrent writer's value was preserved and encrypted (not overwritten by stale value).
    const plainAfter = rowsById.get(rowPlainId)!.webhook_secret
    expect(isEncryptedPayloadShape(plainAfter)).toBe(true)
    expect(decryptWithAesGcm(plainAfter, dekKey, { aad })).toBe('concurrent-writer-plaintext')

    // Nested double-encrypted row was unwrapped and re-sealed once cleanly.
    const nestedAfter = rowsById.get(rowNestedId)!.webhook_secret
    expect(isEncryptedPayloadShape(nestedAfter)).toBe(true)
    const decryptedOnce = decryptWithAesGcm(nestedAfter, dekKey, { aad })
    expect(decryptedOnce).toBe('nested-secret-value')
    expect(isEncryptedPayloadShape(decryptedOnce)).toBe(false)
  })

  it('backfills plaintext delivery URLs while preserving encrypted JSONB payloads in compare-and-swap updates', async () => {
    const dekKey = generateDek()
    const tenantId = '11111111-1111-4111-8111-111111111113'
    const orgId = '22222222-2222-4222-8222-222222222223'
    const rowId = '33333333-3333-4333-8333-333333333333'
    const plaintextUrl = 'https://example.test/webhook'
    const payload = encryptWithAesGcm(JSON.stringify({ event: 'order.created' }), dekKey).raw
    const row = {
      id: rowId,
      tenant_id: tenantId,
      organization_id: orgId,
      target_url: plaintextUrl,
      payload,
      updated_at: '2026-01-01T00:00:00Z',
    }
    const execute = jest.fn(async (sql: string, params: unknown[] = []) => {
      if (sql.includes('information_schema.tables')) {
        return [{ exists: params[0] === 'webhook_deliveries' }]
      }
      if (sql.includes('information_schema.columns')) {
        return [
          { column_name: 'id', data_type: 'uuid' },
          { column_name: 'tenant_id', data_type: 'uuid' },
          { column_name: 'organization_id', data_type: 'uuid' },
          { column_name: 'target_url', data_type: 'text' },
          { column_name: 'payload', data_type: 'jsonb' },
          { column_name: 'updated_at', data_type: 'timestamp with time zone' },
        ]
      }
      if (sql.startsWith('select ') && sql.includes('from "webhook_deliveries"')) {
        return [row]
      }
      if (sql.startsWith('update "webhook_deliveries"')) {
        const [nextUrl, nextPayload, id, scopedTenantId, expectedUrl, expectedPayload, expectedUpdatedAt] = params
        expect(sql).toContain('"payload" is not distinct from ?::jsonb')
        expect(JSON.parse(String(expectedPayload))).toBe(payload)
        expect(id).toBe(rowId)
        expect(scopedTenantId).toBe(tenantId)
        expect(expectedUrl).toBe(plaintextUrl)
        expect(expectedUpdatedAt).toBe(row.updated_at)
        row.target_url = String(nextUrl)
        row.payload = JSON.parse(String(nextPayload)) as string
        return [{ id: rowId }]
      }
      return []
    })
    const encryptionService = {
      getWriteDek: async () => ({ tenantId, key: dekKey, fetchedAt: Date.now() }),
      getReadDeks: async () => [{ tenantId, key: dekKey, fetchedAt: Date.now() }],
      encryptEntityPayload: async (entityId: string, values: Record<string, unknown>, scopedTenantId: string) => ({
        ...values,
        target_url: encryptWithAesGcm(String(values.target_url), dekKey, {
          aad: buildEncryptionAad({ keyId: scopedTenantId, entityId, field: 'target_url' }),
        }).raw,
      }),
    }
    registerModules([])

    await encryptLegacySecretsAndReindex.run({
      em: { getConnection: () => ({ execute }) } as never,
      container: {
        hasRegistration: (key: string) => key === 'tenantEncryptionService',
        resolve: (key: string) => (key === 'tenantEncryptionService' ? encryptionService : undefined),
      } as never,
      tenantId,
      organizationId: null,
      version: '0.12.0',
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    } as never)

    const aad = buildEncryptionAad({ keyId: tenantId, entityId: 'webhooks:webhook_delivery_entity', field: 'target_url' })
    expect(decryptWithAesGcm(row.target_url, dekKey, { aad })).toBe(plaintextUrl)
    expect(row.payload).toBe(payload)
    expect(decryptWithAesGcm(row.payload, dekKey)).toBe(JSON.stringify({ event: 'order.created' }))
  })

  it('scrubs default and OM_SEARCH_FIELD_BLOCKLIST secret keys from entity_indexes without hardcoded SQL filters', async () => {
    const dekKey = generateDek()
    const tenantId = '11111111-1111-4111-8111-111111111112'
    const previousBlocklist = process.env.OM_SEARCH_FIELD_BLOCKLIST
    process.env.OM_SEARCH_FIELD_BLOCKLIST = 'custom_secret_token'

    const indexDocs = new Map<string, { id: string; entity_id: string; entity_type: string; doc: Record<string, unknown> }>([
      [
        'idx-1',
        {
          id: 'idx-1',
          entity_id: 'rec-1',
          entity_type: 'customers:customer_entity',
          doc: {
            display_name: 'Acme Corp',
            api_key: 'sk_live_should_be_scrubbed',
            custom_secret_token: 'custom_secret_should_be_scrubbed',
            search_text: 'Acme Corp sk_live_should_be_scrubbed custom_secret_should_be_scrubbed',
          },
        },
      ],
      [
        'idx-2',
        {
          id: 'idx-2',
          entity_id: 'rec-2',
          entity_type: 'customers:customer_entity',
          doc: {
            display_name: 'Clean Row',
            search_text: 'Clean Row',
          },
        },
      ],
    ])
    const updatedIds: string[] = []

    const execute = jest.fn(async (sql: string, params: unknown[] = []) => {
      if (sql.includes('information_schema.tables')) {
        return [{ exists: params[0] === 'entity_indexes' }]
      }
      if (sql.includes('information_schema.columns')) {
        return [
          { column_name: 'id', data_type: 'text' },
          { column_name: 'entity_id', data_type: 'text' },
          { column_name: 'entity_type', data_type: 'text' },
          { column_name: 'doc', data_type: 'jsonb' },
        ]
      }
      if (sql.startsWith('select id, entity_id, entity_type') && sql.includes('from entity_indexes')) {
        return Array.from(indexDocs.values())
      }
      if (sql.startsWith('update entity_indexes set doc = ?::jsonb')) {
        const [docJson, id] = params as [string, string]
        updatedIds.push(id)
        const existing = indexDocs.get(id)
        if (existing) existing.doc = JSON.parse(docJson)
        return []
      }
      return []
    })

    const fakeEncryptionService = {
      isEnabled: () => true,
      getWriteDek: async () => ({ tenantId, key: dekKey, fetchedAt: Date.now() }),
      getReadDeks: async () => [{ tenantId, key: dekKey, fetchedAt: Date.now() }],
      encryptEntityPayload: async (_entityId: string, payload: Record<string, unknown>) => payload,
      invalidateMap: jest.fn(async () => undefined),
    }

    registerModules([])
    try {
      await encryptLegacySecretsAndReindex.run({
        em: { getConnection: () => ({ execute }) } as never,
        container: {
          hasRegistration: (key: string) => key === 'tenantEncryptionService',
          resolve: (key: string) => (key === 'tenantEncryptionService' ? fakeEncryptionService : undefined),
        } as never,
        tenantId,
        organizationId: null,
        version: '0.12.0',
        logger: { info: () => {}, warn: () => {}, error: () => {} },
      } as never)
    } finally {
      if (previousBlocklist === undefined) delete process.env.OM_SEARCH_FIELD_BLOCKLIST
      else process.env.OM_SEARCH_FIELD_BLOCKLIST = previousBlocklist
    }

    expect(updatedIds).toEqual(['idx-1'])
    expect(indexDocs.get('idx-1')!.doc).toEqual({
      display_name: 'Acme Corp',
      search_text: 'Acme Corp',
    })
  })
})
