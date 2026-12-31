import { createHash, pbkdf2Sync, randomUUID } from 'node:crypto'
import { PostgreSqlPlatform } from '@mikro-orm/postgresql'
import { Pool, type PoolClient } from 'pg'
import { decryptWithAesGcm, encryptWithAesGcm } from '@open-mercato/shared/lib/encryption/aes'
import { registerEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import { EncryptionMap } from '../data/entities'
import type { ModuleEncryptionMap } from '@open-mercato/shared/modules/encryption'
import { ENCRYPTED_CREDENTIALS_BLOB_KEY } from '@open-mercato/shared/lib/encryption/integrationCredentialsEnvelope'

const databaseUrl = process.env.OM_ENCRYPTION_MAINTENANCE_TEST_DATABASE_URL
const describePostgres = process.env.OM_PG_INTEGRATION === '1' && databaseUrl ? describe : describe.skip
const tenantId = randomUUID()
const organizationId = randomUUID()
const oldRoot = 'rotation-test-old-root'
const mockKey = Buffer.alloc(32, 23).toString('base64')
let mockManager: unknown
let mockDeclaredMaps: ModuleEncryptionMap[] = []

jest.mock('@open-mercato/shared/modules/registry', () => ({
  ...jest.requireActual('@open-mercato/shared/modules/registry'),
  getCliModules: () => mockDeclaredMaps.length ? [{ defaultEncryptionMaps: mockDeclaredMaps }] : [],
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({ resolve: (name: string) => name === 'em' ? mockManager : undefined }),
}))
jest.mock('@open-mercato/shared/lib/encryption/kms', () => ({
  resolveReadDeks: jest.requireActual('@open-mercato/shared/lib/encryption/kms').resolveReadDeks,
  resolveWriteDek: jest.requireActual('@open-mercato/shared/lib/encryption/kms').resolveWriteDek,
  createKmsService: () => ({
    isHealthy: () => true,
    getTenantDek: async () => ({ tenantId, key: mockKey, fetchedAt: 0 }),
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
  auth: { consent_subject: 'auth:consent_subject' },
  integrations: { integration_credentials: 'integrations:integration_credentials' },
  onboarding: { onboarding_request: 'onboarding:onboarding_request' },
  sales: { sales_order: 'sales:sales_order', sales_quote: 'sales:sales_quote' },
  customer_accounts: { customer_user_session: 'customer_accounts:customer_user_session' },
})

describePostgres('encryption maintenance compares original PostgreSQL JSON values', () => {
  const schema = 'rotation_' + randomUUID().replaceAll('-', '')
  const table = '"' + schema + '"."access_logs"'
  const platform = new PostgreSqlPlatform()
  const scope = ['--tenant', tenantId, '--org', organizationId]
  let pool: Pool
  let connection: PoolClient
  let stockMaps: EncryptionMap[]
  let afterRowRead: (() => Promise<void>) | undefined

  beforeAll(async () => {
    pool = new Pool({ connectionString: databaseUrl, options: '-c search_path=' + schema + ',public' })
    await pool.query('CREATE SCHEMA "' + schema + '"')
    await pool.query('CREATE TABLE access_logs (id text PRIMARY KEY, tenant_id uuid, organization_id uuid, context_json jsonb, legacy_json json)')
    await pool.query('CREATE TABLE encryption_maps (id text PRIMARY KEY, entity_id text, tenant_id uuid, organization_id uuid, fields_json jsonb, is_active boolean, deleted_at timestamptz, created_at timestamptz)')
    const fieldsJson = [{ field: 'context_json' }, { field: 'legacy_json' }]
    const map = Object.assign(new EncryptionMap(), { entityId: 'audit_logs:access_log', tenantId, organizationId, fieldsJson })
    await pool.query('INSERT INTO encryption_maps VALUES ($1, $2, $3, $4, $5, true, NULL, now())',
      ['test-map', map.entityId, tenantId, organizationId, JSON.stringify(fieldsJson)])

    connection = await pool.connect()
    const metadata = {
      className: 'AccessLog', name: 'AccessLog', tableName: 'access_logs', schema, primaryKeys: ['id'],
      properties: {
        tenantId: { name: 'tenantId', fieldNames: ['tenant_id'] },
        organizationId: { name: 'organizationId', fieldNames: ['organization_id'] },
        contextJson: { name: 'contextJson', fieldNames: ['context_json'], columnTypes: ['jsonb'] },
        legacyJson: { name: 'legacyJson', fieldNames: ['legacy_json'], columnTypes: ['json'] },
        resourceId: { name: 'resourceId', fieldNames: ['resource_id'], columnTypes: ['text'] },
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
    const credentialsMeta = {
      ...metadata, className: 'IntegrationCredentials', name: 'IntegrationCredentials', tableName: 'integration_credentials',
      properties: {
        credentials: { name: 'credentials', fieldNames: ['credentials'], columnTypes: ['json'] },
        tenantId: { name: 'tenantId', fieldNames: ['tenant_id'] },
        organizationId: { name: 'organizationId', fieldNames: ['organization_id'] },
      },
    }
    const salesMeta = {
      ...metadata,
      properties: { comments: { name: 'comments', fieldNames: ['comments'], columnTypes: ['text'] } },
    }
    const sessionMeta = {
      ...metadata, className: 'CustomerUserSession', name: 'CustomerUserSession', tableName: 'customer_user_sessions',
      properties: {
        tenantId: { name: 'tenantId', fieldNames: ['tenant_id'] },
        organizationId: { name: 'organizationId', fieldNames: ['organization_id'] },
        ipAddress: { name: 'ipAddress', fieldNames: ['ip_address'], columnTypes: ['text'] },
        userAgent: { name: 'userAgent', fieldNames: ['user_agent'], columnTypes: ['text'] },
      },
    }
    mockManager = {
      execute,
      find: async (entity: unknown) => entity === EncryptionMap ? [map, ...stockMaps] : [],
      getMetadata: () => ({ getAll: () => [
        ...(mockDeclaredMaps.length ? [
          { ...metadata, className: 'OnboardingRequest', name: 'OnboardingRequest', tableName: 'onboarding_requests', properties: {
            firstName: { name: 'firstName', fieldNames: ['first_name'], columnTypes: ['text'] },
          } },
          { ...metadata, className: 'SalesOrder', name: 'SalesOrder', tableName: 'mapless_sales_orders', properties: {
            comments: { name: 'comments', fieldNames: ['comments'], columnTypes: ['text'] },
            tenantId: { name: 'tenantId', fieldNames: ['tenant_id'] },
            organizationId: { name: 'organizationId', fieldNames: ['organization_id'] },
          } },
        ] : []),
        metadata, credentialsMeta, sessionMeta,
        {
          ...metadata, className: 'ConsentSubject', name: 'ConsentSubject', tableName: 'consent_subjects',
          properties: {
            subjectSalt: { name: 'subjectSalt', fieldNames: ['subject_salt'], columnTypes: ['text'] },
            tenantId: { name: 'tenantId', fieldNames: ['tenant_id'] },
          },
        },
        ...(!mockDeclaredMaps.length ? [{ ...salesMeta, className: 'SalesOrder', name: 'SalesOrder', tableName: 'sales_orders' }] : []),
        { ...salesMeta, className: 'SalesQuote', name: 'SalesQuote', tableName: 'sales_quotes' },
      ] }),
      getConnection: () => ({ execute }),
    }
  })

  beforeEach(async () => {
    afterRowRead = undefined
    stockMaps = []
    mockDeclaredMaps = []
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

  test('previews and rotates organization-less audit rows covered by an active map for their tenant', async () => {
    mockDeclaredMaps = [{ entityId: 'audit_logs:access_log', fields: [{ field: 'context_json' }] }]
    const previousKey = pbkdf2Sync(createHash('sha256').update(oldRoot).digest(), tenantId, 310_000, 32, 'sha512').toString('base64')
    const plaintext = '{"fixture":"audit context","exact":9007199254740993}'
    const original = encryptWithAesGcm(plaintext, previousKey).raw
    await pool.query('INSERT INTO access_logs VALUES ($1,$2,NULL,$3,NULL),($4,$2,NULL,$5,NULL)', [
      'aggregate', tenantId, JSON.stringify(original), 'plaintext', plaintext,
    ])
    const commands = (await import('../cli')).default
    const rotate = commands.find((candidate) => candidate.command === 'rotate-encryption-key')!
    const previous = process.env.TENANT_DATA_ENCRYPTION_OLD_KEY
    process.env.TENANT_DATA_ENCRYPTION_OLD_KEY = oldRoot
    const log = jest.spyOn(console, 'log').mockImplementation(() => {})
    const read = async () => (await pool.query('SELECT id, context_json FROM access_logs ORDER BY id')).rows
    const before = await read()
    try {
      await rotate.run(['--tenant', tenantId, '--org', organizationId, '--dry-run'])
      expect(log).not.toHaveBeenCalledWith(expect.stringContaining('org=null'))
      for (const [rowTenant, rowOrganization] of [[randomUUID(), null], [tenantId, randomUUID()]] as const) {
        await pool.query('INSERT INTO access_logs VALUES ($1,$2,$3,$4,NULL)', ['uncovered', rowTenant, rowOrganization, JSON.stringify(original)])
        const uncovered = await read()
        await expect(rotate.run(['--dry-run'])).rejects.toThrow('lack a tenant encryption map')
        expect(await read()).toEqual(uncovered)
        await pool.query('DELETE FROM access_logs WHERE id = $1', ['uncovered'])
      }
      await pool.query('UPDATE encryption_maps SET is_active = false WHERE id = $1', ['test-map'])
      try {
        await expect(rotate.run(['--tenant', tenantId, '--dry-run'])).rejects.toThrow('lack a tenant encryption map')
        expect(await read()).toEqual(before)
      } finally {
        await pool.query('UPDATE encryption_maps SET is_active = true WHERE id = $1', ['test-map'])
      }
      for (const flags of [[], ['--tenant', tenantId]]) {
        await rotate.run([...flags, '--dry-run'])
        expect(log).toHaveBeenCalledWith(expect.stringContaining('Encrypted 1 record(s) for audit_logs:access_log org=null'))
        expect(await read()).toEqual(before)
        log.mockClear()
      }
      await rotate.run(['--tenant', tenantId, '--acknowledge-unprotected-key-rotation'])
      const after = await read()
      expect(decryptWithAesGcm(after[0].context_json, mockKey)).toBe(plaintext)
      expect(after[1]).toEqual(before[1])
    } finally {
      if (previous === undefined) delete process.env.TENANT_DATA_ENCRYPTION_OLD_KEY
      else process.env.TENANT_DATA_ENCRYPTION_OLD_KEY = previous
      log.mockRestore()
    }
  })

  test('counts and writes a mixed tenant/organization null-scope audit row only once', async () => {
    mockDeclaredMaps = [{ entityId: 'audit_logs:access_log', fields: [{ field: 'context_json' }, { field: 'resource_id' }] }]
    const fieldsJson = [{ field: 'resource_id' }]
    stockMaps.push(Object.assign(new EncryptionMap(), {
      id: 'tenant-audit-map', entityId: 'audit_logs:access_log', tenantId, organizationId: null, fieldsJson,
    }))
    const previousKey = pbkdf2Sync(createHash('sha256').update(oldRoot).digest(), tenantId, 310_000, 32, 'sha512').toString('base64')
    const contextPlaintext = '{"fixture":"mixed audit context"}'
    const resourcePlaintext = 'mixed-audit-resource'
    const contextCiphertext = encryptWithAesGcm(contextPlaintext, previousKey).raw
    const resourceCiphertext = encryptWithAesGcm(resourcePlaintext, previousKey).raw
    const previous = process.env.TENANT_DATA_ENCRYPTION_OLD_KEY
    const log = jest.spyOn(console, 'log').mockImplementation(() => {})
    process.env.TENANT_DATA_ENCRYPTION_OLD_KEY = oldRoot

    try {
      await pool.query('ALTER TABLE access_logs ADD COLUMN resource_id text')
      await pool.query('CREATE TABLE rotation_write_counts(id text)')
      await pool.query(`CREATE FUNCTION count_rotation_write() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN INSERT INTO rotation_write_counts VALUES (NEW.id); RETURN NEW; END $$`)
      await pool.query('CREATE TRIGGER count_rotation_write AFTER UPDATE ON access_logs FOR EACH ROW EXECUTE FUNCTION count_rotation_write()')
      await pool.query('INSERT INTO encryption_maps VALUES ($1,$2,$3,NULL,$4,true,NULL,now())',
        ['tenant-audit-map', 'audit_logs:access_log', tenantId, JSON.stringify(fieldsJson)])
      await pool.query('INSERT INTO access_logs(id,tenant_id,organization_id,context_json,resource_id) VALUES ($1,$2,NULL,$3,$4)',
        ['mixed', tenantId, JSON.stringify(contextCiphertext), resourceCiphertext])
      const read = async () => (await pool.query<{ context_json: string; resource_id: string }>(
        'SELECT context_json,resource_id FROM access_logs WHERE id=$1', ['mixed'],
      )).rows[0]
      const writes = async () => Number((await pool.query<{ count: string }>('SELECT count(*) AS count FROM rotation_write_counts')).rows[0].count)
      const before = await read()
      const rotate = (await import('../cli')).default.find(candidate => candidate.command === 'rotate-encryption-key')!

      await rotate.run(['--tenant', tenantId, '--dry-run'])
      expect(log).toHaveBeenCalledWith('Encrypted 1 record(s) across mapped entities.')
      expect(await read()).toEqual(before)
      expect(await writes()).toBe(0)
      log.mockClear()

      await rotate.run(['--tenant', tenantId, '--acknowledge-unprotected-key-rotation'])
      expect(log).toHaveBeenCalledWith('Encrypted 1 record(s) across mapped entities.')
      expect(await writes()).toBe(1)
      const after = await read()
      expect(decryptWithAesGcm(after.context_json, mockKey)).toBe(contextPlaintext)
      expect(decryptWithAesGcm(after.resource_id, mockKey)).toBe(resourcePlaintext)
    } finally {
      if (previous === undefined) delete process.env.TENANT_DATA_ENCRYPTION_OLD_KEY
      else process.env.TENANT_DATA_ENCRYPTION_OLD_KEY = previous
      log.mockRestore()
      await pool.query('DROP TRIGGER IF EXISTS count_rotation_write ON access_logs')
      await pool.query('DROP FUNCTION IF EXISTS count_rotation_write()')
      await pool.query('DROP TABLE IF EXISTS rotation_write_counts')
      await pool.query('ALTER TABLE access_logs DROP COLUMN IF EXISTS resource_id')
      await pool.query('DELETE FROM encryption_maps WHERE id=$1', ['tenant-audit-map'])
    }
  })

  test('rotates system records only for an unscoped run and refuses mapless tenant ciphertext before writing', async () => {
    mockDeclaredMaps = [
      { entityId: 'onboarding:onboarding_request', keyScope: 'system', fields: [{ field: 'first_name' }] },
      { entityId: 'sales:sales_order', fields: [{ field: 'comments' }] },
    ]
    await pool.query(`
      CREATE TABLE onboarding_requests(id text PRIMARY KEY, tenant_id uuid, organization_id uuid, first_name text);
      CREATE TABLE mapless_sales_orders(id text PRIMARY KEY, tenant_id uuid, organization_id uuid, comments text);
    `)
    const keyId = 'system:onboarding:onboarding_request'
    const systemPrevious = pbkdf2Sync(createHash('sha256').update(oldRoot).digest(), keyId, 310_000, 32, 'sha512').toString('base64')
    const original = encryptWithAesGcm('fixture system value', systemPrevious).raw
    await pool.query('INSERT INTO onboarding_requests VALUES ($1,NULL,NULL,$2)', ['onboarding', original])
    const tenantPrevious = pbkdf2Sync(createHash('sha256').update(oldRoot).digest(), tenantId, 310_000, 32, 'sha512').toString('base64')
    const sale = encryptWithAesGcm('fixture sale', tenantPrevious).raw
    await pool.query('INSERT INTO mapless_sales_orders VALUES ($1,$2,NULL,$3)', ['sales', tenantId, sale])
    const command = (await import('../cli')).default.find(candidate => candidate.command === 'rotate-encryption-key')!
    const flags = ['--acknowledge-unprotected-key-rotation', '--allow-unsafe-old-key', '--old-key', oldRoot]
    await expect(command.run(flags)).rejects.toThrow('lack a tenant encryption map')
    const readSystem = async () => (await pool.query('SELECT first_name FROM onboarding_requests')).rows[0].first_name
    expect(await readSystem()).toBe(original)
    const fieldsJson = [{ field: 'comments' }]
    stockMaps.push(Object.assign(new EncryptionMap(), { id: 'restored-map', entityId: 'sales:sales_order', tenantId, organizationId: null, fieldsJson }))
    await pool.query('INSERT INTO encryption_maps VALUES ($1,$2,$3,NULL,$4,true,NULL,now())', ['restored-map', 'sales:sales_order', tenantId, JSON.stringify(fieldsJson)])
    await command.run([...flags, '--tenant', randomUUID()])
    expect(await readSystem()).toBe(original)
    await command.run(flags)
    expect(await readSystem()).toBe(original)
    await command.run([...flags, '--include-system'])
    expect(decryptWithAesGcm(await readSystem(), mockKey)).toBe('fixture system value')
    const restored = await pool.query('SELECT comments FROM mapless_sales_orders')
    expect(decryptWithAesGcm(restored.rows[0].comments, mockKey)).toBe('fixture sale')
    await pool.query("DELETE FROM encryption_maps WHERE id = 'restored-map'")
  })

  test('rotates a tenant table without an organization column once per tenant and only in tenant-wide runs', async () => {
    mockDeclaredMaps = [{ entityId: 'auth:consent_subject', fields: [{ field: 'subject_salt' }] }]
    const otherOrganizationId = randomUUID()
    const otherTenantId = randomUUID()
    const fieldsJson = [{ field: 'subject_salt' }]
    for (const [id, mapOrganizationId] of [['consent-map-a', organizationId], ['consent-map-b', otherOrganizationId]]) {
      stockMaps.push(Object.assign(new EncryptionMap(), { id, entityId: 'auth:consent_subject', tenantId, organizationId: mapOrganizationId, fieldsJson }))
      await pool.query('INSERT INTO encryption_maps VALUES ($1,$2,$3,$4,$5,true,NULL,now())', [id, 'auth:consent_subject', tenantId, mapOrganizationId, JSON.stringify(fieldsJson)])
    }
    await pool.query('CREATE TABLE consent_subjects(id text PRIMARY KEY, user_id text, tenant_id uuid, subject_salt text)')
    const previousKey = pbkdf2Sync(createHash('sha256').update(oldRoot).digest(), tenantId, 310_000, 32, 'sha512').toString('base64')
    const otherPrevious = pbkdf2Sync(createHash('sha256').update(oldRoot).digest(), otherTenantId, 310_000, 32, 'sha512').toString('base64')
    const salt = encryptWithAesGcm('synthetic-salt', previousKey).raw
    const otherSalt = encryptWithAesGcm('other-salt', otherPrevious).raw
    await pool.query('INSERT INTO consent_subjects VALUES ($1,$2,$3,$4),($5,$6,$7,$8)', ['subject', 'user', tenantId, salt, 'other', 'user', otherTenantId, otherSalt])
    const readSalts = async () => (await pool.query('SELECT id, subject_salt FROM consent_subjects ORDER BY id')).rows
    const command = (await import('../cli')).default.find(candidate => candidate.command === 'rotate-encryption-key')!
    const flags = ['--acknowledge-unprotected-key-rotation', '--allow-unsafe-old-key', '--old-key', oldRoot, '--tenant', tenantId]
    const initial = await readSalts()
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined)
    try {
      await pool.query("UPDATE encryption_maps SET is_active = false WHERE entity_id = 'auth:consent_subject'")
      try {
        await expect(command.run([...flags, '--dry-run'])).rejects.toThrow('lack a tenant encryption map')
        expect(await readSalts()).toEqual(initial)
      } finally {
        await pool.query("UPDATE encryption_maps SET is_active = true WHERE entity_id = 'auth:consent_subject'")
      }
      await command.run([...flags, '--dry-run'])
      expect(await readSalts()).toEqual(initial)
      const previews = log.mock.calls.flat().filter(line => String(line).includes('auth:consent_subject'))
      expect(previews).toEqual(['[dry-run] Encrypted 1 record(s) for auth:consent_subject org=null'])
      await command.run([...flags, '--org', organizationId])
      expect(await readSalts()).toEqual(initial)
      await command.run(flags)
      const [other, subject] = await readSalts()
      expect(decryptWithAesGcm(subject.subject_salt, mockKey)).toBe('synthetic-salt')
      expect(decryptWithAesGcm(subject.subject_salt, previousKey)).toBeNull()
      expect(other.subject_salt).toBe(otherSalt)
    } finally {
      log.mockRestore()
      await pool.query("DELETE FROM encryption_maps WHERE entity_id = 'auth:consent_subject'")
      await pool.query('DROP TABLE consent_subjects')
    }
  })

  test('refuses inner-only credentials without active scoped map coverage before writing', async () => {
    mockDeclaredMaps = [{ entityId: 'integrations:integration_credentials', fields: [{ field: 'credentials' }] }]
    await pool.query('CREATE TABLE integration_credentials(id text PRIMARY KEY, tenant_id uuid, organization_id uuid, credentials json)')
    const previousKey = pbkdf2Sync(createHash('sha256').update(oldRoot).digest(), tenantId, 310_000, 32, 'sha512').toString('base64')
    const original = { [ENCRYPTED_CREDENTIALS_BLOB_KEY]: encryptWithAesGcm('{"fixture":true}', previousKey).raw }
    await pool.query('INSERT INTO integration_credentials VALUES ($1,$2,$3,$4)', ['mapless-inner', tenantId, organizationId, JSON.stringify(original)])
    const flags = ['--acknowledge-unprotected-key-rotation', '--allow-unsafe-old-key', '--old-key', oldRoot]
    const fieldsJson = [{ field: 'credentials' }]
    const readCredential = async () => (await pool.query('SELECT credentials FROM integration_credentials')).rows[0].credentials
    try {
      for (const coverage of [null, 'deleted', 'inactive', 'other-field', 'other-tenant', 'other-organization']) {
        await pool.query('DELETE FROM encryption_maps WHERE id = $1', ['credential-map'])
        if (coverage) {
          await pool.query('INSERT INTO encryption_maps VALUES ($1,$2,$3,$4,$5,$6,$7,now())', [
            'credential-map', 'integrations:integration_credentials', coverage === 'other-tenant' ? randomUUID() : tenantId,
            coverage === 'other-organization' ? randomUUID() : organizationId,
            JSON.stringify(coverage === 'other-field' ? [{ field: 'unrelated' }] : fieldsJson),
            coverage !== 'inactive', coverage === 'deleted' ? new Date() : null,
          ])
        }
        await expect(run('rotate-encryption-key', flags)).rejects.toThrow('lack a tenant encryption map')
        expect(await readCredential()).toEqual(original)
      }
      await pool.query('UPDATE encryption_maps SET tenant_id=$1, organization_id=NULL, fields_json=$2, is_active=true, deleted_at=NULL WHERE id=$3', [tenantId, JSON.stringify(fieldsJson), 'credential-map'])
      stockMaps.push(Object.assign(new EncryptionMap(), { id: 'credential-map', entityId: 'integrations:integration_credentials', tenantId, organizationId: null, fieldsJson }))
      await run('rotate-encryption-key', flags)
      const wrapper = JSON.parse(decryptWithAesGcm(await readCredential(), mockKey)!)
      expect(decryptWithAesGcm(wrapper[ENCRYPTED_CREDENTIALS_BLOB_KEY], mockKey)).toBe('{"fixture":true}')
      expect(decryptWithAesGcm(wrapper[ENCRYPTED_CREDENTIALS_BLOB_KEY], previousKey)).toBeNull()
    } finally {
      await pool.query('DELETE FROM encryption_maps WHERE id = $1', ['credential-map'])
      await pool.query('DROP TABLE integration_credentials')
    }
  })

  test('repairs persisted stock maps and rotates every supported credential envelope layout', async () => {
    for (const [entityId, fields] of [
      ['sales:sales_order', ['comments', 'catalog_snapshot', 'promotion_snapshot']],
      ['sales:sales_quote', ['comments', 'catalog_snapshot', 'promotion_snapshot', 'internal_notes']],
      ['customer_accounts:customer_user_session', ['ip_address', 'user_agent']],
      ['vector:vector_search', ['payload', 'links']],
      ['integrations:integration_credentials', ['credentials']],
    ] as const) {
      stockMaps.push(Object.assign(new EncryptionMap(), {
        id: entityId, entityId, tenantId, organizationId, fieldsJson: fields.map(field => ({ field })),
      }))
      await pool.query('INSERT INTO encryption_maps VALUES ($1, $1, $2, $3, $4, true, NULL, now())', [
        entityId, tenantId, organizationId, JSON.stringify(fields.map(field => ({ field }))),
      ])
    }
    await pool.query(`
      CREATE TABLE sales_orders(id text PRIMARY KEY, tenant_id text, organization_id text, comments text);
      CREATE TABLE sales_quotes (LIKE sales_orders INCLUDING ALL);
      CREATE TABLE customer_user_sessions(id text PRIMARY KEY, tenant_id text, organization_id text, ip_address text, user_agent text);
      CREATE TABLE integration_credentials(id text PRIMARY KEY, tenant_id text, organization_id text, credentials json);
    `)
    const previousKey = pbkdf2Sync(createHash('sha256').update(oldRoot).digest(), tenantId, 310_000, 32, 'sha512').toString('base64')
    const plaintext = '{"synthetic":9007199254740993}'
    const inner = encryptWithAesGcm(plaintext, previousKey).value
    const wrapper = JSON.stringify({ [ENCRYPTED_CREDENTIALS_BLOB_KEY]: inner })
    const oldOuter = encryptWithAesGcm(wrapper, previousKey).value
    const newOuter = encryptWithAesGcm(wrapper, mockKey).value
    const readRows = async () => (await pool.query('SELECT id, credentials FROM integration_credentials ORDER BY id')).rows
    for (const [id, rowTenantId, credentials] of [
      ['both-old', tenantId, JSON.stringify(oldOuter)],
      ['inner-old', tenantId, JSON.stringify(newOuter)],
      ['inner-only', tenantId, wrapper],
      ['other-tenant', 'different-tenant', JSON.stringify(oldOuter)],
    ]) {
      await pool.query('INSERT INTO integration_credentials VALUES ($1, $2, $3, $4)', [id, rowTenantId, organizationId, credentials])
    }
    const oldComment = encryptWithAesGcm('sales comment', previousKey).value
    await pool.query('INSERT INTO sales_orders VALUES ($1, $2, $3, $4)', ['order', tenantId, organizationId, oldComment])
    const oldSessionIp = encryptWithAesGcm('203.0.113.42', previousKey).value
    const oldSessionUa = encryptWithAesGcm('PortalTestBrowser/1.0', previousKey).value
    await pool.query('INSERT INTO customer_user_sessions VALUES ($1, $2, $3, $4, $5)', ['session-1', tenantId, organizationId, oldSessionIp, oldSessionUa])

    const flags = ['--acknowledge-unprotected-key-rotation', '--allow-unsafe-old-key', '--old-key', oldRoot]
    const initial = await readRows()
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined)
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      await run('rotate-encryption-key', [...flags, '--dry-run'])
      expect(await readRows()).toEqual(initial)
      expect(log).toHaveBeenCalledWith(expect.stringContaining('[dry-run] Encrypted 3 record(s) for integrations:integration_credentials'))
      expect(warn.mock.calls.flat().join(' ')).toContain('query_index reindex')
      await run('rotate-encryption-key', flags)

      const after = await readRows()
      for (const { id, credentials } of after) {
        if (id === 'other-tenant') {
          expect(credentials).toBe(oldOuter)
          continue
        }
        const outer = decryptWithAesGcm(credentials, mockKey)
        const targetEnvelope = JSON.parse(outer!)[ENCRYPTED_CREDENTIALS_BLOB_KEY]
        expect(decryptWithAesGcm(targetEnvelope, mockKey)).toBe(plaintext)
        expect(decryptWithAesGcm(targetEnvelope, previousKey)).toBeNull()
      }
      const sales = (await pool.query('SELECT comments FROM sales_orders')).rows[0]
      expect(decryptWithAesGcm(sales.comments, mockKey)).toBe('sales comment')
      const rotatedSession = (await pool.query('SELECT ip_address, user_agent FROM customer_user_sessions WHERE id = $1', ['session-1'])).rows[0]
      expect(decryptWithAesGcm(rotatedSession.ip_address, mockKey)).toBe('203.0.113.42')
      expect(decryptWithAesGcm(rotatedSession.ip_address, previousKey)).toBeNull()
      expect(decryptWithAesGcm(rotatedSession.user_agent, mockKey)).toBe('PortalTestBrowser/1.0')
      expect(decryptWithAesGcm(rotatedSession.user_agent, previousKey)).toBeNull()
      await run('rotate-encryption-key', flags)
      expect(await readRows()).toEqual(after)
    } finally {
      log.mockRestore()
      warn.mockRestore()
      await pool.query('DELETE FROM encryption_maps WHERE id <> $1', ['test-map'])
    }
  })

  test('rotates JSONB and legacy JSON ciphertext strings and decrypts their values', async () => {
    const oldKey = pbkdf2Sync(createHash('sha256').update(oldRoot).digest(), tenantId, 310_000, 32, 'sha512').toString('base64')
    const jsonbCiphertext = encryptWithAesGcm('{"synthetic":[1,2]}', oldKey).value
    const jsonCiphertext = encryptWithAesGcm('["synthetic"]', oldKey).value
    await pool.query('INSERT INTO access_logs VALUES ($1, $2, $3, $4, $5)',
      ['row-1', tenantId, organizationId, JSON.stringify(jsonbCiphertext), JSON.stringify(jsonCiphertext)])

    await run('rotate-encryption-key', ['--acknowledge-unprotected-key-rotation', '--allow-unsafe-old-key', '--old-key', oldRoot])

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

    await run('rotate-encryption-key', ['--acknowledge-unprotected-key-rotation', '--allow-unsafe-old-key', '--old-key', oldRoot])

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

    await run('rotate-encryption-key', ['--acknowledge-unprotected-key-rotation'])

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

    await expect(run('rotate-encryption-key', ['--acknowledge-unprotected-key-rotation'])).rejects.toThrow('changed concurrently')
    expect((await pool.query('SELECT context_json::text AS snapshot FROM access_logs')).rows).toEqual([
      { snapshot: '9007199254740993' },
    ])
  })
})
