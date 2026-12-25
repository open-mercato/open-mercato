import { createCipheriv, createHash, pbkdf2Sync, randomBytes, randomUUID } from 'node:crypto'
import { PostgreSqlPlatform } from '@mikro-orm/postgresql'
import { Pool, type PoolClient } from 'pg'
import { decryptWithAesGcm, encryptWithAesGcm } from '@open-mercato/shared/lib/encryption/aes'
import { registerEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import { EncryptionMap } from '../data/entities'
import { ENCRYPTED_CREDENTIALS_BLOB_KEY } from '../../integrations/lib/credentials-envelope'

const databaseUrl = process.env.OM_ENCRYPTION_MAINTENANCE_TEST_DATABASE_URL
const describePostgres = process.env.OM_PG_INTEGRATION === '1' && databaseUrl ? describe : describe.skip
const tenantId = 'rotation-test-tenant'
const otherTenantId = 'rotation-test-other-tenant'
const organizationId = 'rotation-test-org'
const otherOrganizationId = 'rotation-test-other-org'
const oldRoot = 'rotation-test-old-root'
const mockKey = Buffer.alloc(32, 23).toString('base64')
let mockManager: unknown
let mockCurrentDekAvailable = true
const mockCreatedDekTenants: string[] = []

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({ resolve: () => mockManager }),
}))
jest.mock('@open-mercato/shared/lib/encryption/kms', () => ({
  createKmsService: () => ({
    isHealthy: () => true,
    getTenantDek: async (requestedTenantId: string) =>
      mockCurrentDekAvailable ? { tenantId: requestedTenantId, key: mockKey, fetchedAt: 0 } : null,
    createTenantDek: async (requestedTenantId: string) => {
      mockCreatedDekTenants.push(requestedTenantId)
      mockCurrentDekAvailable = true
      return { tenantId: requestedTenantId, key: mockKey, fetchedAt: 0 }
    },
  }),
}))
jest.mock('@open-mercato/shared/lib/encryption/toggles', () => ({
  isTenantDataEncryptionEnabled: () => true,
  isEncryptionDebugEnabled: () => false,
}))
jest.mock('../lib/install-from-ce', () => ({
  installCustomEntitiesFromModules: jest.fn(),
  getAggregatedCustomEntityConfigs: () => [],
}))

registerEntityIds({
  audit_logs: { access_log: 'audit_logs:access_log' },
  integrations: { integration_credentials: 'integrations:integration_credentials' },
})

describePostgres('encryption maintenance compares original PostgreSQL JSON values', () => {
  const schema = 'rotation_' + randomUUID().replaceAll('-', '')
  const table = '"' + schema + '"."access_logs"'
  const platform = new PostgreSqlPlatform()
  const scope = ['--tenant', tenantId, '--org', organizationId]
  let pool: Pool
  let connection: PoolClient
  let afterRowRead: (() => Promise<void>) | undefined

  beforeAll(async () => {
    pool = new Pool({ connectionString: databaseUrl, options: '-c search_path=' + schema + ',public' })
    await pool.query('CREATE SCHEMA "' + schema + '"')
    await pool.query('CREATE TABLE access_logs (id text PRIMARY KEY, tenant_id text, organization_id text, context_json jsonb, legacy_json json)')
    await pool.query('CREATE TABLE encryption_maps (id text PRIMARY KEY, entity_id text, tenant_id text, organization_id text, fields_json jsonb, is_active boolean, deleted_at timestamptz, created_at timestamptz)')
    const fieldsJson = [{ field: 'context_json' }, { field: 'legacy_json' }]
    const map = Object.assign(new EncryptionMap(), { entityId: 'audit_logs:access_log', tenantId, organizationId, fieldsJson })
    await pool.query('INSERT INTO encryption_maps VALUES ($1, $2, $3, $4, $5, true, NULL, now())',
      ['test-map', map.entityId, tenantId, organizationId, JSON.stringify(fieldsJson)])

    connection = await pool.connect()
    const metadata = {
      className: 'AccessLog', name: 'AccessLog', tableName: 'access_logs', schema, primaryKeys: ['id'],
      properties: {
        contextJson: { name: 'contextJson', fieldNames: ['context_json'], columnTypes: ['jsonb'] },
        legacyJson: { name: 'legacyJson', fieldNames: ['legacy_json'], columnTypes: ['json'] },
      },
    }
    const credentialsMetadata = {
      className: 'IntegrationCredentials',
      name: 'IntegrationCredentials',
      tableName: 'integration_credentials',
      schema,
      primaryKeys: ['id'],
      properties: {
        id: { name: 'id', fieldNames: ['id'], columnTypes: ['text'] },
        integrationId: { name: 'integrationId', fieldNames: ['integration_id'], columnTypes: ['text'] },
        tenantId: { name: 'tenantId', fieldNames: ['tenant_id'], columnTypes: ['text'] },
        organizationId: { name: 'organizationId', fieldNames: ['organization_id'], columnTypes: ['text'] },
        credentials: { name: 'credentials', fieldNames: ['credentials'], columnTypes: ['json'] },
      },
    }
    const execute = async (sql: string, parameters: unknown[] = []) => {
      const result = await connection.query(platform.formatQuery(sql, parameters))
      if (afterRowRead && result.rows.length && sql.toLowerCase().startsWith('select') && sql.includes(table)) {
        const callback = afterRowRead
        afterRowRead = undefined
        await callback()
      }
      return result.rows
    }
    mockManager = {
      execute,
      find: async (entity: unknown) => entity === EncryptionMap ? [map] : [],
      getMetadata: () => ({ getAll: () => [metadata] }),
      getConnection: () => ({ execute }),
    }
    ;(mockManager as Record<string, unknown>).credentialsMetadata = credentialsMetadata
  })

  beforeEach(async () => {
    afterRowRead = undefined
    mockCurrentDekAvailable = true
    mockCreatedDekTenants.length = 0
    await pool.query('DELETE FROM access_logs')
  })

  afterAll(async () => {
    connection?.release()
    if (pool) {
      await pool.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE')
      await pool.end()
    }
  })

  const run = async (command: string, flags: string[]) => {
    const commands = (await import('../cli')).default
    await commands.find((candidate) => candidate.command === command)!.run([...scope, ...flags])
  }

  test('rotates JSONB and legacy JSON ciphertext strings and decrypts their values', async () => {
    const oldKey = pbkdf2Sync(createHash('sha256').update(oldRoot).digest(), tenantId, 310_000, 32, 'sha512').toString('base64')
    const jsonbCiphertext = encryptWithAesGcm('{"synthetic":[1,2]}', oldKey).value
    const jsonCiphertext = encryptWithAesGcm('["synthetic"]', oldKey).value
    await pool.query('INSERT INTO access_logs VALUES ($1, $2, $3, $4, $5)',
      ['row-1', tenantId, organizationId, JSON.stringify(jsonbCiphertext), JSON.stringify(jsonCiphertext)])

    await run('rotate-encryption-key', ['--allow-unsafe-old-key', '--old-key', oldRoot])

    const rotated = (await pool.query('SELECT context_json, legacy_json FROM access_logs')).rows[0]
    expect(decryptWithAesGcm(rotated.context_json, mockKey)).toBe('{"synthetic":[1,2]}')
    expect(decryptWithAesGcm(rotated.legacy_json, mockKey)).toBe('["synthetic"]')
    expect(decryptWithAesGcm(rotated.context_json, oldKey)).toBeNull()

    await run('decrypt-database', ['--confirm', tenantId])
    expect((await pool.query('SELECT context_json, legacy_json FROM access_logs')).rows).toEqual([
      { context_json: { synthetic: [1, 2] }, legacy_json: ['synthetic'] },
    ])
  })

  test.each([
    ['object integer', '{"number":9007199254740993}', ['number'], '9007199254740993'],
    ['array integer', '[9007199254740993]', ['0'], '9007199254740993'],
    ['object decimal', '{"number":0.123456789012345678901234567890}', ['number'], '0.123456789012345678901234567890'],
  ])('preserves exact %s through old-key rotation and new-key decryption', async (_description, plaintext, jsonPath, expected) => {
    const oldKey = pbkdf2Sync(createHash('sha256').update(oldRoot).digest(), tenantId, 310_000, 32, 'sha512').toString('base64')
    const ciphertext = encryptWithAesGcm(String(plaintext), oldKey).value
    await pool.query('INSERT INTO access_logs VALUES ($1, $2, $3, $4, $5)',
      ['row-1', tenantId, organizationId, JSON.stringify(ciphertext), JSON.stringify(ciphertext)])

    await run('rotate-encryption-key', ['--allow-unsafe-old-key', '--old-key', oldRoot])

    const rotated = (await pool.query('SELECT context_json, legacy_json FROM access_logs')).rows[0]
    for (const envelope of [rotated.context_json, rotated.legacy_json]) {
      expect(decryptWithAesGcm(envelope, mockKey)).toBe(plaintext)
      expect(decryptWithAesGcm(envelope, oldKey)).toBeNull()
    }

    await run('decrypt-database', ['--confirm', tenantId])

    expect((await pool.query(
      'SELECT context_json #>> $1::text[] AS jsonb_number, legacy_json #>> $1::text[] AS json_number FROM access_logs',
      [jsonPath],
    )).rows).toEqual([{ jsonb_number: expected, json_number: expected }])
  })

  test.each([
    ['object integer', '{"number":9007199254740993}', ['number'], '9007199254740993'],
    ['array integer', '[9007199254740993]', ['0'], '9007199254740993'],
    ['object decimal', '{"number":0.123456789012345678901234567890}', ['number'], '0.123456789012345678901234567890'],
    ['object whitespace', ' { "number": 9007199254740993 } ', ['number'], '9007199254740993'],
  ])('preserves exact %s through initial encryption and decryption', async (_description, plaintext, jsonPath, expected) => {
    await pool.query('INSERT INTO access_logs VALUES ($1, $2, $3, $4, $5)',
      ['row-1', tenantId, organizationId, plaintext, plaintext])
    const original = (await pool.query('SELECT context_json::text AS jsonb_text, legacy_json::text AS json_text FROM access_logs')).rows[0]

    await run('rotate-encryption-key', [])

    const encrypted = (await pool.query('SELECT context_json, legacy_json FROM access_logs')).rows[0]
    expect(decryptWithAesGcm(encrypted.context_json, mockKey)).toBe(original.jsonb_text.trim())
    expect(decryptWithAesGcm(encrypted.legacy_json, mockKey)).toBe(original.json_text.trim())

    await run('decrypt-database', ['--confirm', tenantId])

    expect((await pool.query(
      'SELECT context_json #>> $1::text[] AS jsonb_number, legacy_json #>> $1::text[] AS json_number FROM access_logs',
      [jsonPath],
    )).rows).toEqual([{ jsonb_number: expected, json_number: expected }])
  })

  test.each([
    ['ordinary text', 'hello world', 'hello world'],
    ['JSON boolean text', 'true', 'true'],
    ['JSON null text', 'null', 'null'],
    ['JSON number text', '123', '123'],
    ['legacy quoted empty text', '""', ''],
    ['quoted text', '"hello world"', 'hello world'],
    ['quoted boolean text', '"true"', 'true'],
    ['quoted object text', JSON.stringify('{"synthetic":1}'), '{"synthetic":1}'],
    ['quoted array text', JSON.stringify('[1,2]'), '[1,2]'],
    ['structured object', '{"synthetic":[1,2]}', { synthetic: [1, 2] }],
    ['structured array', '["synthetic"]', ['synthetic']],
  ])('decrypts %s without changing its JSON column type', async (_description, plaintext, expected) => {
    const ciphertext = encryptWithAesGcm(String(plaintext), mockKey).value
    await pool.query('INSERT INTO access_logs VALUES ($1, $2, $3, $4, $5)',
      ['row-1', tenantId, organizationId, JSON.stringify(ciphertext), JSON.stringify(ciphertext)])

    await run('decrypt-database', ['--confirm', tenantId])

    expect((await pool.query('SELECT context_json, legacy_json FROM access_logs')).rows).toEqual([
      { context_json: expected, legacy_json: expected },
    ])
  })

  test('preserves exact numbers in decrypted structured JSON', async () => {
    const plaintext = '{"number": 9007199254740993}'
    const ciphertext = encryptWithAesGcm(plaintext, mockKey).value
    await pool.query('INSERT INTO access_logs VALUES ($1, $2, $3, $4, $5)',
      ['row-1', tenantId, organizationId, JSON.stringify(ciphertext), JSON.stringify(ciphertext)])

    await run('decrypt-database', ['--confirm', tenantId])

    expect((await pool.query("SELECT context_json->>'number' AS jsonb_number, legacy_json->>'number' AS json_number FROM access_logs")).rows).toEqual([
      { jsonb_number: '9007199254740993', json_number: '9007199254740993' },
    ])
  })

  test('rejects a concurrent JSONB number change that JavaScript rounds to the same value', async () => {
    await pool.query('INSERT INTO access_logs VALUES ($1, $2, $3, $4, NULL)',
      ['row-1', tenantId, organizationId, '9007199254740992'])
    afterRowRead = async () => {
      await pool.query('UPDATE access_logs SET context_json = $1 WHERE id = $2', ['9007199254740993', 'row-1'])
    }

    await expect(run('rotate-encryption-key', [])).rejects.toThrow('changed concurrently')
    expect((await pool.query('SELECT context_json::text AS snapshot FROM access_logs')).rows).toEqual([
      { snapshot: '9007199254740993' },
    ])
  })

  describe('integration credential envelope rotation (v0.10.x)', () => {
    const deriveOldKey = (tId = tenantId) =>
      pbkdf2Sync(createHash('sha256').update(oldRoot).digest(), tId, 310_000, 32, 'sha512').toString('base64')
    const sealRow = (innerKey: string, outerKey: string | null, plaintext: string, extraOuter = '') => {
      const inner = encryptWithAesGcm(plaintext, innerKey).raw
      const wrapper = extraOuter
        ? `{"${ENCRYPTED_CREDENTIALS_BLOB_KEY}":${JSON.stringify(inner)},${extraOuter}}`
        : JSON.stringify({ [ENCRYPTED_CREDENTIALS_BLOB_KEY]: inner })
      return outerKey ? JSON.stringify(encryptWithAesGcm(wrapper, outerKey).raw) : wrapper
    }
    const baseFind = async (entity: unknown, where?: Record<string, unknown>) => {
      if (entity !== EncryptionMap) return []
      const rows = (await pool.query('SELECT id, entity_id, tenant_id, organization_id, fields_json, is_active, deleted_at FROM encryption_maps WHERE deleted_at IS NULL')).rows
      return rows
        .filter((row) => {
          if (where?.tenantId && row.tenant_id !== where.tenantId) return false
          if (Array.isArray(where?.$or)) {
            return where.$or.some((clause: Record<string, unknown>) =>
              (clause.organizationId === null && row.organization_id === null)
              || (clause.organizationId !== undefined && row.organization_id === clause.organizationId),
            )
          }
          if (where?.organizationId && row.organization_id !== where.organizationId) return false
          return true
        })
        .map((row) => Object.assign(new EncryptionMap(), {
          id: row.id,
          entityId: row.entity_id,
          tenantId: row.tenant_id,
          organizationId: row.organization_id,
          fieldsJson: row.fields_json,
          isActive: row.is_active,
          deletedAt: row.deleted_at,
        }))
    }
    let originalManager: unknown
    let credentialHook: (() => Promise<void>) | undefined

    beforeAll(async () => {
      await pool.query('CREATE TABLE integration_credentials (id text PRIMARY KEY, integration_id text, tenant_id text, organization_id text, credentials json)')
      originalManager = mockManager
    })

    beforeEach(async () => {
      credentialHook = undefined
      await pool.query('DELETE FROM integration_credentials')
      await pool.query("DELETE FROM encryption_maps WHERE id = 'credential-map'")
      const prev = originalManager as {
        credentialsMetadata: unknown
        getMetadata: () => { getAll: () => unknown[] }
        getConnection: () => { execute: (sql: string, params?: unknown[]) => Promise<unknown> }
      }
      const baseExecute = prev.getConnection().execute
      const wrappedExecute = async (sql: string, params: unknown[] = []) => {
        const rows = await baseExecute(sql, params)
        if (
          credentialHook
          && Array.isArray(rows)
          && rows.length
          && sql.toLowerCase().startsWith('select')
          && sql.includes('integration_credentials')
          && !sql.toLowerCase().includes('select 1 from')
        ) {
          const cb = credentialHook
          credentialHook = undefined
          await cb()
        }
        return rows
      }
      mockManager = {
        execute: wrappedExecute,
        find: baseFind,
        getMetadata: () => ({ getAll: () => [...prev.getMetadata().getAll(), prev.credentialsMetadata] }),
        getConnection: () => ({ execute: wrappedExecute }),
      }
    })

    afterAll(async () => {
      mockManager = originalManager
      await pool.query("DELETE FROM encryption_maps WHERE id = 'credential-map'")
      await pool.query('DROP TABLE IF EXISTS integration_credentials')
    })

    test('refuses missing, deleted, inactive, wrong-field, wrong-tenant, and wrong-org credential maps before writes', async () => {
      const oldKey = deriveOldKey()
      const innerOnly = sealRow(oldKey, null, '{"fixture":9007199254740993}')
      await pool.query('INSERT INTO integration_credentials VALUES ($1, $2, $3, $4, $5)', ['cred-mapless', 'stripe', tenantId, organizationId, innerOnly])
      const flags = ['--allow-unsafe-old-key', '--old-key', oldRoot]
      const readRaw = async () => (await pool.query('SELECT credentials::text AS raw FROM integration_credentials WHERE id = $1', ['cred-mapless'])).rows[0].raw

      for (const coverage of [null, 'deleted', 'inactive', 'other-field', 'other-tenant', 'other-organization'] as const) {
        await pool.query("DELETE FROM encryption_maps WHERE id = 'credential-map'")
        if (coverage) {
          await pool.query('INSERT INTO encryption_maps VALUES ($1, $2, $3, $4, $5, $6, $7, now())', [
            'credential-map',
            'integrations:integration_credentials',
            coverage === 'other-tenant' ? otherTenantId : tenantId,
            coverage === 'other-organization' ? otherOrganizationId : organizationId,
            JSON.stringify(coverage === 'other-field' ? [{ field: 'integration_id' }] : [{ field: 'credentials' }]),
            coverage !== 'inactive',
            coverage === 'deleted' ? new Date() : null,
          ])
        }
        await expect(run('rotate-encryption-key', flags)).rejects.toThrow('lack an active, scoped encryption map')
        expect(await readRaw()).toBe(innerOnly)
      }

      // Tenant-wide active map with --org rotates strictly the requested org.
      await pool.query("DELETE FROM encryption_maps WHERE id = 'credential-map'")
      await pool.query('INSERT INTO encryption_maps VALUES ($1, $2, $3, NULL, $4, true, NULL, now())', [
        'credential-map', 'integrations:integration_credentials', tenantId, JSON.stringify([{ field: 'credentials' }]),
      ])
      await run('rotate-encryption-key', flags)
      const rotated = JSON.parse(await readRaw())
      const wrapper = JSON.parse(decryptWithAesGcm(rotated, mockKey)!)
      expect(decryptWithAesGcm(wrapper[ENCRYPTED_CREDENTIALS_BLOB_KEY], mockKey)).toBe('{"fixture":9007199254740993}')
      expect(decryptWithAesGcm(wrapper[ENCRYPTED_CREDENTIALS_BLOB_KEY], oldKey)).toBeNull()
    })

    test('rotates old-outer, mixed outer/inner, and inner-only rows with exact JSON, isolation, dry-run, and idempotent retry', async () => {
      const oldKey = deriveOldKey()
      const otherTenantOldKey = deriveOldKey(otherTenantId)
      const plaintext = '{"synthetic":9007199254740993,"decimal":0.123456789012345678901234567890}'
      await pool.query('INSERT INTO encryption_maps VALUES ($1, $2, $3, NULL, $4, true, NULL, now())', [
        'credential-map', 'integrations:integration_credentials', tenantId, JSON.stringify([{ field: 'credentials' }]),
      ])

      const flags = ['--allow-unsafe-old-key', '--old-key', oldRoot]
      const snapshot = async () =>
        Object.fromEntries((await pool.query('SELECT id, credentials::text AS raw FROM integration_credentials ORDER BY id')).rows.map((r) => [r.id, r.raw]))

      // Dry-run with no current DEK yet previews old-key-only rows without writing or provisioning a DEK.
      for (const row of [
        ['old-both', 'stripe', tenantId, organizationId, sealRow(oldKey, oldKey, plaintext)],
        ['inner-only-old', 'stripe', tenantId, organizationId, sealRow(oldKey, null, plaintext, '"meta":9007199254740993')],
      ] as const) {
        await pool.query('INSERT INTO integration_credentials VALUES ($1, $2, $3, $4, $5)', [...row])
      }
      const beforeNoDek = await snapshot()
      mockCurrentDekAvailable = false
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})
      try {
        await run('rotate-encryption-key', [...flags, '--dry-run'])
        expect(await snapshot()).toEqual(beforeNoDek)
        expect(mockCreatedDekTenants).toEqual([])
        expect(logSpy.mock.calls.flat().join('\n')).toContain('[dry-run] Encrypted 2 record(s)')
      } finally {
        logSpy.mockRestore()
      }

      // Now add mixed/current-inner and out-of-scope rows and enable the current DEK.
      mockCurrentDekAvailable = true
      for (const row of [
        ['mixed-cur-old', 'stripe', tenantId, organizationId, sealRow(oldKey, mockKey, plaintext)],
        ['mixed-old-cur', 'stripe', tenantId, organizationId, sealRow(mockKey, oldKey, plaintext)],
        ['inner-only-cur', 'stripe', tenantId, organizationId, sealRow(mockKey, null, plaintext)],
        ['other-org', 'stripe', tenantId, otherOrganizationId, sealRow(oldKey, oldKey, plaintext)],
        ['other-tenant', 'stripe', otherTenantId, organizationId, sealRow(otherTenantOldKey, otherTenantOldKey, plaintext)],
      ] as const) {
        await pool.query('INSERT INTO integration_credentials VALUES ($1, $2, $3, $4, $5)', [...row])
      }
      const before = await snapshot()

      // Dry-run with current DEK must not write.
      await run('rotate-encryption-key', [...flags, '--dry-run'])
      expect(await snapshot()).toEqual(before)

      // Real run rotates only tenantId + organizationId rows.
      await run('rotate-encryption-key', flags)
      const after = await snapshot()
      for (const id of ['old-both', 'mixed-cur-old', 'mixed-old-cur', 'inner-only-old', 'inner-only-cur']) {
        const outer = JSON.parse(after[id]!)
        expect(decryptWithAesGcm(outer, oldKey)).toBeNull()
        const outerText = decryptWithAesGcm(outer, mockKey)!
        if (id === 'inner-only-old') expect(outerText).toContain('"meta":9007199254740993')
        const wrapper = JSON.parse(outerText)
        expect(decryptWithAesGcm(wrapper[ENCRYPTED_CREDENTIALS_BLOB_KEY], mockKey)).toBe(plaintext)
        expect(decryptWithAesGcm(wrapper[ENCRYPTED_CREDENTIALS_BLOB_KEY], oldKey)).toBeNull()
      }
      expect(after['other-org']).toBe(before['other-org'])
      expect(after['other-tenant']).toBe(before['other-tenant'])

      // Idempotent retry makes zero further writes.
      await run('rotate-encryption-key', flags)
      expect(await snapshot()).toEqual(after)
    })

    test('retains CAS safeguard on concurrent credential changes', async () => {
      const oldKey = deriveOldKey()
      const original = sealRow(oldKey, null, '{"secret":"before"}', '"meta":9007199254740992')
      const concurrent = sealRow(oldKey, null, '{"secret":"before"}', '"meta":9007199254740993')
      await pool.query('INSERT INTO encryption_maps VALUES ($1, $2, $3, $4, $5, true, NULL, now())', [
        'credential-map', 'integrations:integration_credentials', tenantId, organizationId, JSON.stringify([{ field: 'credentials' }]),
      ])
      await pool.query('INSERT INTO integration_credentials VALUES ($1, $2, $3, $4, $5)', ['cas-row', 'stripe', tenantId, organizationId, original])
      credentialHook = async () => {
        await pool.query('UPDATE integration_credentials SET credentials = $1 WHERE id = $2', [concurrent, 'cas-row'])
      }

      await expect(run('rotate-encryption-key', ['--allow-unsafe-old-key', '--old-key', oldRoot])).rejects.toThrow('changed concurrently')
      const stored = (await pool.query('SELECT credentials::text AS raw FROM integration_credentials WHERE id = $1', ['cas-row'])).rows[0].raw
      expect(stored).toBe(concurrent)
    })

    test('fails without modifying a credential row whose inner blob cannot be opened by old or current key', async () => {
      const oldKey = deriveOldKey()
      const unrelatedKey = Buffer.alloc(32, 99).toString('base64')
      const unreadable = sealRow(unrelatedKey, oldKey, '{"secret":"unreachable"}')
      await pool.query('INSERT INTO encryption_maps VALUES ($1, $2, $3, $4, $5, true, NULL, now())', [
        'credential-map', 'integrations:integration_credentials', tenantId, organizationId, JSON.stringify([{ field: 'credentials' }]),
      ])
      await pool.query('INSERT INTO integration_credentials VALUES ($1, $2, $3, $4, $5)', ['unreadable-row', 'stripe', tenantId, organizationId, unreadable])

      await expect(run('rotate-encryption-key', ['--allow-unsafe-old-key', '--old-key', oldRoot])).rejects.toThrow('could not be rotated')
      const stored = (await pool.query('SELECT credentials::text AS raw FROM integration_credentials WHERE id = $1', ['unreadable-row'])).rows[0].raw
      expect(stored).toBe(unreadable)
    })

    test('fails without modifying a credential row whose outer JSON contains malformed UTF-8 bytes', async () => {
      const oldKey = deriveOldKey()
      const inner = encryptWithAesGcm('{"secret":"preserve-me"}', oldKey).raw
      const malformedOuterBytes = Buffer.concat([
        Buffer.from(`{"${ENCRYPTED_CREDENTIALS_BLOB_KEY}":${JSON.stringify(inner)},"meta":"`),
        Buffer.from([0xff]),
        Buffer.from('"}'),
      ])
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', Buffer.from(oldKey, 'base64'), iv)
      const ct = Buffer.concat([cipher.update(malformedOuterBytes), cipher.final()])
      const malformedOuter = JSON.stringify([
        iv.toString('base64'),
        ct.toString('base64'),
        cipher.getAuthTag().toString('base64'),
        'v1',
      ].join(':'))

      await pool.query('INSERT INTO encryption_maps VALUES ($1, $2, $3, $4, $5, true, NULL, now())', [
        'credential-map', 'integrations:integration_credentials', tenantId, organizationId, JSON.stringify([{ field: 'credentials' }]),
      ])
      await pool.query('INSERT INTO integration_credentials VALUES ($1, $2, $3, $4, $5)', ['malformed-outer-utf8', 'stripe', tenantId, organizationId, malformedOuter])

      await expect(run('rotate-encryption-key', ['--allow-unsafe-old-key', '--old-key', oldRoot])).rejects.toThrow('could not be rotated')
      const stored = (await pool.query('SELECT credentials::text AS raw FROM integration_credentials WHERE id = $1', ['malformed-outer-utf8'])).rows[0].raw
      expect(stored).toBe(malformedOuter)
    })

    test('provisions a missing target DEK during real credential rotation for a tenant without an existing DEK', async () => {
      const freshVaultTenantId = 'rotation-test-fresh-vault-tenant'
      const oldKey = deriveOldKey(freshVaultTenantId)
      const sealed = sealRow(oldKey, oldKey, '{"secret":"fresh-vault"}')
      await pool.query('INSERT INTO encryption_maps VALUES ($1, $2, $3, $4, $5, true, NULL, now())', [
        'credential-map', 'integrations:integration_credentials', freshVaultTenantId, organizationId, JSON.stringify([{ field: 'credentials' }]),
      ])
      await pool.query('INSERT INTO integration_credentials VALUES ($1, $2, $3, $4, $5)', ['fresh-vault-row', 'stripe', freshVaultTenantId, organizationId, sealed])
      mockCurrentDekAvailable = false

      const commands = (await import('../cli')).default
      const rotate = commands.find((candidate) => candidate.command === 'rotate-encryption-key')!
      await rotate.run(['--allow-unsafe-old-key', '--old-key', oldRoot, '--tenant', freshVaultTenantId, '--org', organizationId])

      expect(mockCreatedDekTenants).toEqual([freshVaultTenantId])
      const stored = JSON.parse((await pool.query('SELECT credentials::text AS raw FROM integration_credentials WHERE id = $1', ['fresh-vault-row'])).rows[0].raw)
      const wrapper = JSON.parse(decryptWithAesGcm(stored, mockKey)!)
      expect(decryptWithAesGcm(wrapper[ENCRYPTED_CREDENTIALS_BLOB_KEY], mockKey)).toBe('{"secret":"fresh-vault"}')
      expect(decryptWithAesGcm(wrapper[ENCRYPTED_CREDENTIALS_BLOB_KEY], oldKey)).toBeNull()
    })

    test('preserves v0.10.x tenant rotation exclusion for tenantless system maps alongside credential rotation', async () => {
      const oldKey = deriveOldKey()
      const validCred = sealRow(oldKey, oldKey, '{"synthetic":42}')
      await pool.query('INSERT INTO encryption_maps VALUES ($1, $2, $3, $4, $5, true, NULL, now())', [
        'credential-map', 'integrations:integration_credentials', tenantId, organizationId, JSON.stringify([{ field: 'credentials' }]),
      ])
      await pool.query('INSERT INTO encryption_maps VALUES ($1, $2, NULL, NULL, $3, true, NULL, now())', [
        'system-map', 'onboarding:onboarding_request', JSON.stringify([{ field: 'email' }]),
      ])
      await pool.query('INSERT INTO integration_credentials VALUES ($1, $2, $3, $4, $5)', ['sys-coexist', 'stripe', tenantId, organizationId, validCred])
      const commands = (await import('../cli')).default
      const rotate = commands.find((candidate) => candidate.command === 'rotate-encryption-key')!
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        await rotate.run(['--allow-unsafe-old-key', '--old-key', oldRoot])
        const stored = JSON.parse((await pool.query('SELECT credentials::text AS raw FROM integration_credentials WHERE id = $1', ['sys-coexist'])).rows[0].raw)
        const wrapper = JSON.parse(decryptWithAesGcm(stored, mockKey)!)
        expect(decryptWithAesGcm(wrapper[ENCRYPTED_CREDENTIALS_BLOB_KEY], mockKey)).toBe('{"synthetic":42}')
        expect(warnSpy.mock.calls.flat().join('\n')).toContain('backfill-system-encryption')
      } finally {
        await pool.query("DELETE FROM encryption_maps WHERE id = 'system-map'")
        warnSpy.mockRestore()
      }
    })
  })
})
