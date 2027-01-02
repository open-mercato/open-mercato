import { Client } from 'pg'
import { createCipheriv, randomBytes, randomUUID } from 'node:crypto'
import { MikroORM, type EntityManager } from '@mikro-orm/postgresql'
import { mkdtemp, rm, mkdir, writeFile, appendFile, readdir, readFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDerivedKeyKmsService } from '@open-mercato/shared/lib/encryption/kms'
import { readMaintenanceBatches, writeMaintenanceRow, verifyMaintenanceBatch } from '@open-mercato/core/modules/entities/lib/rotation-maintenance'
import type { RotationKeyProviders } from '@open-mercato/shared/lib/encryption/rotationProtection'
import { rotateUnmappedStores } from '@open-mercato/core/modules/entities/lib/rotate-unmapped-stores'
import { rotateCustomEntityDocuments } from '@open-mercato/core/modules/entities/lib/rotate-custom-entity-documents'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { createConfiguredRotationProtection } from '../runtime'
import { generateX25519Identity, identityToRecipient } from '../../engine/crypto'
import { encryptWithAesGcm, decryptWithAesGcm, generateDek } from '@open-mercato/shared/lib/encryption/aes'
import { EncryptionMap } from '@open-mercato/core/modules/entities/data/entities'
import { ENCRYPTED_CREDENTIALS_BLOB_KEY } from '@open-mercato/shared/lib/encryption/integrationCredentialsEnvelope'
import * as moduleRegistry from '@open-mercato/shared/modules/registry'
import { registerEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import type { ModuleEncryptionMap } from '@open-mercato/shared/modules/encryption'
import { canonicalRotationTimestamp, createPostgresRotationDataset, UnmappedRotationEntityError } from '../postgres-dataset'
import { prepareRotationVerification, verifyRotationData } from '../verifier'
import { RotationArtifactStore } from '../store'
import { createPostgresTarget, restoreBackup, verifyBackup, identitiesFromFile } from '../../engine'

const native = process.env.OM_ROTATION_TEST_DATABASE_URL ? describe : describe.skip
const tenantId = '11111111-1111-4111-8111-111111111111'
const sourceSecret = 'isolated-old-root-rotation-9334'
const targetSecret = 'isolated-new-root-rotation-9334'
let source: string
let target: string
const encryption = randomBytes(32).toString('base64')

native('native PostgreSQL persisted verification', () => {
  let client: Client
  let database: string
  let directory: string
  let base: URL
  beforeEach(async () => {
    source = (await createDerivedKeyKmsService(sourceSecret).getTenantDek(tenantId))!.key
    target = (await createDerivedKeyKmsService(targetSecret).getTenantDek(tenantId))!.key
    base = new URL(process.env.OM_ROTATION_TEST_DATABASE_URL!)
    const administrator = new Client({ connectionString: base.toString() })
    await administrator.connect()
    database = `rotation_${randomUUID().replaceAll('-', '')}`
    await administrator.query(`CREATE DATABASE "${database}" CONNECTION LIMIT 0`)
    await administrator.end()
    base.pathname = `/${database}`
    client = new Client({ connectionString: base.toString(), statement_timeout: 900000, lock_timeout: 30000 }); await client.connect()
    await client.query(`CREATE TABLE fixture_records(id uuid PRIMARY KEY,tenant_id uuid NOT NULL,organization_id uuid,secret text,exact numeric,other jsonb,deleted_at timestamptz);
      CREATE TABLE encryption_maps(id uuid PRIMARY KEY,entity_id text,tenant_id uuid,organization_id uuid,fields_json jsonb,is_active boolean,deleted_at timestamptz);
      CREATE TABLE custom_field_defs(id uuid PRIMARY KEY,entity_id text,tenant_id uuid,organization_id uuid,key text,kind text DEFAULT 'text',config_json jsonb,is_active boolean DEFAULT true,updated_at timestamptz DEFAULT now(),deleted_at timestamptz);`)
    for (let index = 0; index < 19; index++) {
      await client.query('INSERT INTO fixture_records VALUES($1,$2,NULL,$3,$4,$5,$6)', [randomUUID(), tenantId, encryptWithAesGcm(`private-${index}`, source).value, '9007199254740993.1234', JSON.stringify({ unicode: '日本語', nested: [null, true] }), index === 18 ? new Date() : null])
    }
    await client.query('INSERT INTO encryption_maps VALUES($1,$2,$3,NULL,$4,true,NULL)', [randomUUID(), 'test:record', tenantId, JSON.stringify([{ field: 'secret' }])])
    directory = await mkdtemp(join(tmpdir(), 'native-rotation-'))
    registerEntityIds({
      fixture: { FixtureRecord: 'test:record' },
      onboarding: { onboarding_request: 'onboarding:onboarding_request' },
      integrations: { integration_credentials: 'integrations:integration_credentials' },
      customer_accounts: { customer_user_session: 'customer_accounts:customer_user_session' },
      auth: { consent_subject: 'auth:consent_subject' },
      audit_logs: { access_log: 'audit_logs:access_log' },
    })
  })
  afterEach(async () => {
    await client?.end()
    const administrator = new Client({ connectionString: process.env.OM_ROTATION_TEST_DATABASE_URL! }); await administrator.connect()
    await administrator.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`)
    await administrator.end()
    await rm(directory, { recursive: true, force: true })
  })
  test.each([1, 2])('installed ORM cancels an in-flight statement and releases its connection within fifteen seconds with pool maximum %i', async poolMaximum => {
    const orm = await MikroORM.init({ clientUrl: base.toString(), entities: [], discovery: { warnWhenNoEntities: false }, pool: { min: 0, max: poolMaximum } })
    const controller = new AbortController(); const started = Date.now()
    const timer = setTimeout(() => controller.abort(), 250)
    try {
      await expect(orm.em.fork().execute('SELECT pg_sleep(30)', [], { signal: controller.signal, inflightQueryAbortStrategy: 'cancel query' })).rejects.toThrow()
      expect(Date.now() - started).toBeLessThan(15000)
      await expect(orm.em.fork().execute('SELECT 1 AS ready')).resolves.toEqual([{ ready: 1 }])
    } finally { clearTimeout(timer); await orm.close(true) }
  }, 20000)
  async function inputContext(connection = client) {
    const maps = (await client.query('SELECT * FROM encryption_maps')).rows.map((row) => ({ id: row.id, entityId: row.entity_id, tenantId: row.tenant_id, organizationId: row.organization_id, fieldsJson: row.fields_json, isActive: row.is_active, deletedAt: row.deleted_at }))
    const entityManager = {
      execute: async (query: string, parameters: unknown[]) => {
        let parameter = 0
        return (await connection.query(query.replace(/\?/g, () => `$${++parameter}`), parameters)).rows
      },
      find: async (entity: { name: string }) => entity.name === 'EncryptionMap' ? maps : (await connection.query('SELECT id,entity_id AS "entityId",tenant_id AS "tenantId",organization_id AS "organizationId",key,kind,config_json AS "configJson",is_active AS "isActive",updated_at AS "updatedAt",deleted_at AS "deletedAt" FROM custom_field_defs ORDER BY id')).rows,
      getMetadata: () => ({ getAll: () => [
        { className: 'FixtureRecord', tableName: 'fixture_records', schema: 'public', primaryKeys: ['id'], properties: { id: { name: 'id', fieldNames: ['id'] }, secret: { name: 'secret', fieldNames: ['secret'] } } },
        { className: 'IntegrationCredentials', tableName: 'integration_credentials', schema: 'public', primaryKeys: ['id'], properties: { id: { name: 'id', fieldNames: ['id'] }, credentials: { name: 'credentials', fieldNames: ['credentials'] } } },
        { className: 'OnboardingRequest', tableName: 'onboarding_requests', schema: 'public', primaryKeys: ['id'], properties: { id: { name: 'id', fieldNames: ['id'] }, firstName: { name: 'firstName', fieldNames: ['first_name'] } } },
        { className: 'ConsentSubject', tableName: 'consent_subjects', schema: 'public', primaryKeys: ['id'], properties: { id: { name: 'id', fieldNames: ['id'] }, tenantId: { name: 'tenantId', fieldNames: ['tenant_id'] }, subjectSalt: { name: 'subjectSalt', fieldNames: ['subject_salt'] } } },
        { className: 'CustomerUserSession', tableName: 'customer_user_sessions', schema: 'public', primaryKeys: ['id'], properties: { id: { name: 'id', fieldNames: ['id'] }, ipAddress: { name: 'ipAddress', fieldNames: ['ip_address'] }, userAgent: { name: 'userAgent', fieldNames: ['user_agent'] } } },
        { className: 'AccessLog', tableName: 'access_logs', schema: 'public', primaryKeys: ['id'], properties: { id: { name: 'id', fieldNames: ['id'] }, resourceId: { name: 'resourceId', fieldNames: ['resource_id'] }, contextJson: { name: 'contextJson', fieldNames: ['context_json'] } } },
      ] }),
      getConnection: () => ({ close: async () => { await connection.end() }, execute: async (query: string, parameters: unknown[]) => {
        let parameter = 0
        return (await connection.query(query.replace(/\?/g, () => `$${++parameter}`), parameters)).rows
      } }),
    } as unknown as EntityManager
    return { tenantId, organizationId: null, dryRun: false, entityManager, previousKey: sourceSecret }
  }
  async function dataset(connection = client, declaredMaps?: readonly ModuleEncryptionMap[]) {
    return createPostgresRotationDataset({
      context: { ...await inputContext(connection), declaredMaps },
      providers: {
        previousKms: { isHealthy: () => true, getTenantDek: async () => ({ tenantId, key: source, fetchedAt: 0 }), createTenantDek: async () => null },
        kms: { isHealthy: () => true, getTenantDek: async () => ({ tenantId, key: target, fetchedAt: 0 }), createTenantDek: async () => null },
      }, backupDigest: 'a'.repeat(64), provider: 'test-pinned',
    })
  }
  const store = () => new RotationArtifactStore(join(directory, 'baseline'), {
    seal: async (bytes) => Buffer.from(encryptWithAesGcm(Buffer.from(bytes).toString('base64'), encryption).raw),
    open: async (bytes) => Buffer.from(decryptWithAesGcm(Buffer.from(bytes).toString(), encryption)!, 'base64'),
  })

  test('independently verifies organization-less audit ciphertext with active same-tenant organization maps', async () => {
    await client.query(`DELETE FROM fixture_records;
      CREATE TABLE access_logs(id uuid PRIMARY KEY, tenant_id uuid, organization_id uuid, resource_id text, context_json jsonb);`)
    const id = randomUUID()
    const organization = randomUUID()
    const context = '{"exact":9007199254740993}'
    const resource = 'synthetic audit resource'
    const sealed = (key: string) => [encryptWithAesGcm(resource, key).raw, JSON.stringify(encryptWithAesGcm(context, key).raw)]
    await client.query('INSERT INTO encryption_maps VALUES($1,$2,$3,$4,$5,true,NULL)', [
      randomUUID(), 'audit_logs:access_log', tenantId, organization, JSON.stringify([{ field: 'resource_id' }, { field: 'contextJson' }]),
    ])
    await client.query('INSERT INTO access_logs VALUES($1,$2,NULL,$3,$4),($5,$2,NULL,$6,$7)', [
      id, tenantId, ...sealed(source), randomUUID(), 'legacy plaintext', '{"legacy":true}',
    ])
    const reader = await dataset()
    const artifacts = store()
    const prepared = await prepareRotationVerification(reader, artifacts)
    await expect(verifyRotationData(prepared, reader, artifacts)).rejects.toThrow()
    await client.query('UPDATE access_logs SET resource_id=$2,context_json=$3 WHERE id=$1', [id, ...sealed(target)])
    await expect(verifyRotationData(prepared, reader, artifacts)).resolves.toMatchObject({ status: 'passed', comparedRows: '2' })
    await client.query('UPDATE access_logs SET resource_id=$2,context_json=$3 WHERE id=$1', [id, resource, context])
    await expect(verifyRotationData(prepared, reader, artifacts)).rejects.toThrow('ROTATION_DATA_MISMATCH')
  })
  test('verifies a field that a locked entity declares and its stored map lacks', async () => {
    await client.query(`DELETE FROM fixture_records;
      CREATE TABLE access_logs(id uuid PRIMARY KEY, tenant_id uuid, organization_id uuid, resource_id text, context_json jsonb);`)
    await client.query('INSERT INTO encryption_maps VALUES($1,$2,$3,NULL,$4,true,NULL)', [
      randomUUID(), 'audit_logs:access_log', tenantId, JSON.stringify([{ field: 'resource_id' }]),
    ])
    const resource = (key: string) => encryptWithAesGcm('synthetic audit resource', key).raw
    const context = (key: string) => JSON.stringify(encryptWithAesGcm('{"declared":true}', key).raw)
    await client.query('INSERT INTO access_logs VALUES($1,$2,NULL,$3,$4)', [randomUUID(), tenantId, resource(source), context(source)])
    const reader = await dataset(client, [
      { entityId: 'audit_logs:access_log', fields: [{ field: 'resource_id' }, { field: 'context_json' }] },
    ])
    const artifacts = store()
    const prepared = await prepareRotationVerification(reader, artifacts)

    await client.query('UPDATE access_logs SET resource_id=$1', [resource(target)])
    await expect(verifyRotationData(prepared, reader, artifacts)).rejects.toThrow()
    await client.query('UPDATE access_logs SET context_json=$1', [context(target)])
    await expect(verifyRotationData(prepared, reader, artifacts)).resolves.toMatchObject({ status: 'passed', comparedRows: '1' })
  })
  test('rotates standalone values with scoped writes and verifies the target key independently', async () => {
    await client.query(`
      CREATE TABLE custom_field_values(id uuid PRIMARY KEY, tenant_id uuid, organization_id uuid, value_text text, value_multiline text);
      CREATE TABLE api_keys(id uuid PRIMARY KEY, tenant_id uuid, organization_id uuid, session_secret_encrypted text);
      CREATE TABLE module_configs(id uuid PRIMARY KEY, tenant_id uuid, organization_id uuid, module_id text, name text, value_json json);
    `)
    const otherTenant = randomUUID()
    const envelope = encryptWithAesGcm('fixture value', source).raw
    await client.query('INSERT INTO custom_field_values VALUES ($1,$2,NULL,$3,$3), ($4,$5,NULL,$3,NULL)', [randomUUID(), tenantId, envelope, randomUUID(), otherTenant])
    await client.query('INSERT INTO api_keys VALUES ($1,$2,NULL,$3)', [randomUUID(), tenantId, envelope])
    await client.query('INSERT INTO module_configs VALUES ($1,$2,NULL,$3,$4,$5)', [
      randomUUID(), tenantId, 'agent_orchestrator', 'web_search',
      `{"adapterOptions":{"example":{"credential":${JSON.stringify(envelope)},"precision":9007199254740993}}}`,
    ])
    const unrelated = JSON.stringify({ fixture: 'x'.repeat(1024 * 1024 + 128) })
    const unrelatedIds = [randomUUID(), randomUUID()]
    await client.query('INSERT INTO module_configs VALUES ($1,$2,NULL,$3,$4,$5),($6,$2,NULL,$7,$8,$5)', [
      unrelatedIds[0], tenantId, 'unrelated_module', 'web_search', unrelated,
      unrelatedIds[1], 'agent_orchestrator', 'unrelated_setting',
    ])
    const context = await inputContext()
    const options = {
      scope: { tenantId, organizationId: null },
      connection: context.entityManager.getConnection(),
      previousKey: async () => source,
      targetKey: async () => target,
      beforeBatch: async () => {},
    }
    const reader = await dataset()
    const artifacts = store()
    const verification = await prepareRotationVerification(reader, artifacts)
    await expect(rotateUnmappedStores({ ...options, dryRun: true })).resolves.toBe(3)
    const preview = await client.query('SELECT value_text FROM custom_field_values WHERE tenant_id = $1', [tenantId])
    expect(preview.rows[0].value_text).toBe(envelope)
    await rotate()
    await expect(rotateUnmappedStores({ ...options, dryRun: false })).resolves.toBe(3)
    await expect(rotateUnmappedStores({ ...options, dryRun: false })).resolves.toBe(0)
    await expect(verifyRotationData(verification, reader, artifacts)).resolves.toMatchObject({ status: 'passed', comparedRows: '22' })
    const unrelatedAfter = await client.query('SELECT value_json::text AS value FROM module_configs WHERE id = ANY($1::uuid[])', [unrelatedIds])
    expect(unrelatedAfter.rows).toHaveLength(2)
    expect(unrelatedAfter.rows.every(row => row.value === unrelated)).toBe(true)
    const unaffected = await client.query('SELECT value_text FROM custom_field_values WHERE tenant_id = $1', [otherTenant])
    expect(unaffected.rows[0].value_text).toBe(envelope)
    await client.query('UPDATE api_keys SET session_secret_encrypted=$1 WHERE tenant_id=$2', [envelope, tenantId])
    const targetOnly = await dataset()
    await expect((async () => { for await (const _row of targetOnly.targetRows()) {} })()).rejects.toThrow('ROTATION_DATA_MISMATCH')
  })

  test('verifies a tenant table without an organization column under the target key', async () => {
    await client.query('CREATE TABLE consent_subjects(id uuid PRIMARY KEY, user_id uuid, tenant_id uuid, subject_salt text)')
    const [organizationA, organizationB] = [randomUUID(), randomUUID()]
    for (const organizationId of [organizationA, organizationB]) {
      await client.query('INSERT INTO encryption_maps VALUES($1,$2,$3,$4,$5,true,NULL)', [randomUUID(), 'auth:consent_subject', tenantId, organizationId, JSON.stringify([{ field: 'subject_salt' }])])
    }
    await client.query('INSERT INTO consent_subjects VALUES ($1,$2,$3,$4)', [randomUUID(), randomUUID(), tenantId, encryptWithAesGcm('synthetic salt', source).raw])
    await client.query('INSERT INTO fixture_records VALUES($1,$2,$3,$4,$5,$6,NULL)', [randomUUID(), tenantId, organizationA, encryptWithAesGcm('org-scoped', source).value, '1.0', JSON.stringify({ org: true })])
    const orgReader = await createPostgresRotationDataset({
      context: { ...await inputContext(), organizationId: organizationA },
      providers: {
        previousKms: { isHealthy: () => true, getTenantDek: async () => ({ tenantId, key: source, fetchedAt: 0 }), createTenantDek: async () => null },
        kms: { isHealthy: () => true, getTenantDek: async () => ({ tenantId, key: target, fetchedAt: 0 }), createTenantDek: async () => null },
      },
      backupDigest: 'a'.repeat(64),
      provider: 'test-pinned',
    })
    const orgArtifacts = new RotationArtifactStore(join(directory, 'org-baseline'), {
      seal: async (bytes) => Buffer.from(encryptWithAesGcm(Buffer.from(bytes).toString('base64'), encryption).raw),
      open: async (bytes) => {
        const opened = decryptWithAesGcm(bytes.toString('utf8'), encryption)
        if (opened === null) throw new Error('tampered')
        return Buffer.from(opened, 'base64')
      },
    })
    const orgPrepared = await prepareRotationVerification(orgReader, orgArtifacts)
    await client.query('UPDATE fixture_records SET secret=$1 WHERE organization_id=$2', [encryptWithAesGcm('org-scoped', target).value, organizationA])
    await expect(verifyRotationData(orgPrepared, orgReader, orgArtifacts)).resolves.toMatchObject({ status: 'passed', comparedRows: '1' })
    await client.query('UPDATE fixture_records SET secret=$1 WHERE organization_id=$2', [encryptWithAesGcm('org-scoped', source).value, organizationA])

    const reader = await dataset()
    const artifacts = store()
    const prepared = await prepareRotationVerification(reader, artifacts)
    await rotate()
    await expect(verifyRotationData(prepared, reader, artifacts)).rejects.toThrow('ROTATION_DATA_MISMATCH')
    await client.query('UPDATE consent_subjects SET subject_salt=$1', [encryptWithAesGcm('synthetic salt', target).raw])
    await expect(verifyRotationData(prepared, reader, artifacts)).resolves.toMatchObject({ status: 'passed', comparedRows: '21' })
    await client.query('UPDATE consent_subjects SET subject_salt=$1', [encryptWithAesGcm('tampered salt', target).raw])
    await expect(verifyRotationData(prepared, reader, artifacts)).rejects.toThrow('ROTATION_DATA_MISMATCH')
  })

  test('includes tenantless system records in unscoped protected rotation and requires the target system key', async () => {
    await client.query('CREATE TABLE onboarding_requests(id uuid PRIMARY KEY, tenant_id uuid, organization_id uuid, first_name text)')
    const systemId = 'system:onboarding:onboarding_request'
    const systemSource = generateDek()
    const systemTarget = generateDek()
    const old = encryptWithAesGcm('system fixture', systemSource).raw
    await client.query('INSERT INTO onboarding_requests VALUES ($1,NULL,NULL,$2)', [randomUUID(), old])
    const reader = await createPostgresRotationDataset({
      context: {
        ...await inputContext(),
        tenantId: null,
        systemRotationMaps: [{ entityId: 'onboarding:onboarding_request', keyScope: 'system', fields: [{ field: 'first_name' }] }],
      },
      providers: {
        previousKms: { isHealthy: () => true, getTenantDek: async id => ({ tenantId: id, key: id === systemId ? systemSource : source, fetchedAt: 0 }), createTenantDek: async () => null },
        kms: { isHealthy: () => true, getTenantDek: async id => ({ tenantId: id, key: id === systemId ? systemTarget : target, fetchedAt: 0 }), createTenantDek: async () => null },
      },
      backupDigest: 'a'.repeat(64),
      provider: 'test-pinned',
    })
    const artifacts = store()
    const prepared = await prepareRotationVerification(reader, artifacts)
    await rotate()
    await expect(verifyRotationData(prepared, reader, artifacts)).rejects.toThrow('ROTATION_DATA_MISMATCH')
    await client.query('UPDATE onboarding_requests SET first_name=$1', [encryptWithAesGcm('system fixture', systemTarget).raw])
    await expect(verifyRotationData(prepared, reader, artifacts)).resolves.toMatchObject({ status: 'passed', comparedRows: '20' })
  })

  test('excludes stock non-ORM coverage and requires the target key for the inner credential blob', async () => {
    await client.query('CREATE TABLE integration_credentials(id uuid PRIMARY KEY, tenant_id uuid, organization_id uuid, credentials json)')
    await client.query('CREATE TABLE customer_user_sessions(id uuid PRIMARY KEY, ip_address text, user_agent text)')
    for (const [entityId, fields, deletedAt] of [
      ['integrations:integration_credentials', ['credentials'], null],
      ['vector:vector_search', ['payload', 'links'], new Date()],
      ['customer_accounts:customer_user_session', ['ip_address', 'user_agent'], null],
    ] as const) {
      await client.query('INSERT INTO encryption_maps VALUES($1,$2,$3,NULL,$4,true,$5)', [
        randomUUID(), entityId, tenantId, JSON.stringify(fields.map(field => ({ field }))), deletedAt,
      ])
    }

    const plaintext = '{"synthetic":9007199254740993}'
    const wrapper = (innerKey: string) => JSON.stringify({
      [ENCRYPTED_CREDENTIALS_BLOB_KEY]: encryptWithAesGcm(plaintext, innerKey).value,
    })
    const oldWrapper = wrapper(source)
    await client.query('INSERT INTO integration_credentials VALUES ($1,$2,NULL,$3),($4,$2,NULL,$5)', [
      randomUUID(), tenantId, oldWrapper, randomUUID(), JSON.stringify(encryptWithAesGcm(oldWrapper, target).value),
    ])
    const data = await dataset()
    const artifacts = store()
    const prepared = await prepareRotationVerification(data, artifacts)
    await rotate()
    await client.query('UPDATE integration_credentials SET credentials=$1', [
      JSON.stringify(encryptWithAesGcm(oldWrapper, target).value),
    ])
    await expect(verifyRotationData(prepared, data, artifacts)).rejects.toThrow('ROTATION_DATA_MISMATCH')

    await client.query('UPDATE integration_credentials SET credentials=$1', [
      JSON.stringify(encryptWithAesGcm(wrapper(target), target).value),
    ])
    await expect(verifyRotationData(prepared, data, artifacts)).resolves.toMatchObject({ status: 'passed', comparedRows: '21' })
  })
  test('refuses lossy float output before the protected mutation callback', async () => {
    await client.query('SET extra_float_digits=0')
    const collision = (await client.query("SELECT (1.000000000000001::float8)::text AS first,(1.000000000000002::float8)::text AS second, float8send(1.000000000000001::float8) <> float8send(1.000000000000002::float8) AS distinct_bits")).rows[0]
    expect(collision).toMatchObject({ first: '1', second: '1', distinct_bits: true })
    const operation = jest.fn()
    await expect(dataset().then(async data => { await prepareRotationVerification(data, store()); await operation() })).rejects.toThrow('ROTATION_OUTPUT_FORMAT_UNSUPPORTED')
    expect(operation).not.toHaveBeenCalled()
  })
  test('refuses non-ISO timestamps with a demonstrated repeated timezone abbreviation', async () => {
    await client.query("SET DateStyle='Postgres, MDY'; SET TimeZone='Europe/Moscow'")
    const collision = (await client.query("SELECT ('2014-10-25 21:30+00'::timestamptz)::text AS first,('2014-10-25 22:30+00'::timestamptz)::text AS second,timestamptz_send('2014-10-25 21:30+00'::timestamptz) <> timestamptz_send('2014-10-25 22:30+00'::timestamptz) AS distinct_bits")).rows[0]
    expect(collision.first).toBe(collision.second)
    expect(collision.distinct_bits).toBe(true)
    await expect(dataset()).rejects.toThrow('ROTATION_OUTPUT_FORMAT_UNSUPPORTED')
  })
  test('precise built-in float and float-array projection detects formerly colliding values', async () => {
    await client.query('SET extra_float_digits=1; ALTER TABLE fixture_records ADD COLUMN precise float8 DEFAULT 1.000000000000001, ADD COLUMN floats float8[] DEFAULT ARRAY[1.000000000000001::float8,NULL]')
    const data = await dataset(); const artifacts = store(); const prepared = await prepareRotationVerification(data, artifacts)
    await rotate()
    await expect(verifyRotationData(prepared, data, artifacts)).resolves.toMatchObject({ status: 'passed', comparedRows: '19' })
    await client.query('UPDATE fixture_records SET precise=1.000000000000002,floats=ARRAY[1.000000000000002::float8,NULL] WHERE id=(SELECT id FROM fixture_records ORDER BY id DESC LIMIT 1)')
    await expect(verifyRotationData(prepared, data, artifacts)).rejects.toThrow('ROTATION_DATA_MISMATCH')
  })
  test.each([
    ['TimeZone', 'Europe/Moscow'], ['IntervalStyle', 'iso_8601'], ['bytea_output', 'escape'], ['array_nulls', 'off'], ['extra_float_digits', '2'], ['DateStyle', 'ISO, DMY'],
  ])('binds the %s text-output configuration before any direct reader', async (setting, value) => {
    const data = await dataset()
    await client.query('SELECT set_config($1,$2,false)', [setting, value])
    await expect(data.rows('before')[Symbol.asyncIterator]().next()).rejects.toThrow('ROTATION_BINDING_CHANGED')
  })
  test.each([
    ['CREATE DOMAIN custom_codec AS text', 'custom_codec'],
    ["CREATE TYPE custom_codec AS ENUM ('safe','other')", 'custom_codec'],
    ["CREATE TYPE custom_codec AS ENUM ('safe','other')", 'custom_codec[]'],
  ])('refuses unproved user type output functions before baseline reads: %s', async (definition, type) => {
    await client.query(definition)
    await client.query(`ALTER TABLE fixture_records ADD COLUMN unsupported ${type}`)
    const operation = jest.fn()
    await expect(dataset().then(async data => { await prepareRotationVerification(data, store()); await operation() })).rejects.toThrow('ROTATION_TYPE_UNSUPPORTED')
    expect(operation).not.toHaveBeenCalled()
  })
  async function rotate() {
    for (const row of (await client.query('SELECT id,secret FROM fixture_records ORDER BY id')).rows) {
      await client.query('UPDATE fixture_records SET secret=$1 WHERE id=$2', [encryptWithAesGcm(decryptWithAesGcm(row.secret, source)!, target).value, row.id])
    }
  }
  async function runtimeEnvironment(): Promise<NodeJS.ProcessEnv> {
    const bin = join(directory, 'bin'); await mkdir(bin, { mode: 0o700 })
    const serviceFile = join(directory, 'service.conf'); const containerFile = join(directory, 'container.conf'); const passwordFile = join(directory, 'password')
    const service = (port: string) => `[source]\nhost=127.0.0.1\nport=${port}\ndbname=${database}\nuser=postgres\nsslmode=disable\n`
    await writeFile(serviceFile, service(base.port), { mode: 0o600 }); await writeFile(containerFile, service('5432'), { mode: 0o600 })
    await writeFile(passwordFile, `*:*:*:postgres:${base.password}\n`, { mode: 0o600 })
    const docker = execFileSync('which', ['docker'], { encoding: 'utf8' }).trim()
    const container = process.env.OM_ROTATION_TEST_CONTAINER ?? 'om-pg-9334-fixture'
    if (!/^[A-Za-z0-9_.-]+$/.test(container)) throw new Error('Invalid isolated container')
    execFileSync(docker, ['exec', container, 'mkdir', '-p', directory])
    execFileSync(docker, ['cp', containerFile, `${container}:${containerFile}`])
    execFileSync(docker, ['cp', passwordFile, `${container}:${passwordFile}`])
    for (const name of ['pg_dump', 'pg_restore', 'psql']) await writeFile(join(bin, name), `#!/bin/sh\nexec '${docker}' exec -i -e PGSERVICEFILE='${containerFile}' -e PGPASSFILE='${passwordFile}' '${container}' ${name} "$@"\n`, { mode: 0o700 })
    await writeFile(join(bin, 'pg_restore'), `#!/bin/sh\nif [ "$1" = "--list" ]; then\n  exec '${docker}' exec -i '${container}' pg_restore --list < "$2"\nfi\nfor file in "$@"; do\n  if [ -f "$file" ]; then\n    '${docker}' exec '${container}' mkdir -p "$(/usr/bin/dirname "$file")"\n    '${docker}' cp "$file" '${container}':"$file"\n  fi\ndone\nexec '${docker}' exec -i -e PGSERVICEFILE='${containerFile}' -e PGPASSFILE='${passwordFile}' '${container}' pg_restore "$@"\n`, { mode: 0o700 })
    const identity = await generateX25519Identity(); const recipient = await identityToRecipient(identity)
    const recipientsFile = join(directory, 'recipients'); const identitiesFile = join(directory, 'identities')
    await writeFile(recipientsFile, recipient+'\n', { mode: 0o600 }); await writeFile(identitiesFile, identity+'\n', { mode: 0o600 })
    return {
      OM_ENABLE_ENTERPRISE_MODULES: 'true', OM_ENABLE_ENTERPRISE_MODULES_BACKUPS: 'true', OM_ENTERPRISE_COMMERCIAL_RIGHTS_ATTESTED: 'true',
      OM_ROTATION_KMS_PROVIDER: 'derived', TENANT_DATA_ENCRYPTION_KEY: targetSecret,
      OM_ROTATION_RECIPIENTS_FILE: recipientsFile, OM_ROTATION_IDENTITIES_FILE: identitiesFile,
      OM_ROTATION_ARTIFACT_ROOT: join(directory, 'rotation-artifacts'), OM_ROTATION_TRUST_ROOT: join(directory, 'rotation-trust'),
      OM_ROTATION_BACKUP_OUTPUT: join(directory, 'backups'), OM_ROTATION_BACKUP_WORKSPACE: join(directory, 'workspace'),
      OM_ROTATION_BACKUP_SOURCE_SERVICE: 'source', OM_BACKUP_BINARIES_DIR: bin, PGSERVICEFILE: serviceFile, PGPASSFILE: passwordFile,
    }
  }
  test('identifies a soft-deleted map with missing entity metadata before rotation', async () => {
    const mapId = randomUUID()
    await client.query(
      'INSERT INTO encryption_maps VALUES($1,$2,$3,NULL,$4,false,now())',
      [mapId, 'test:unavailable', tenantId, JSON.stringify([{ field: 'secret' }])],
    )
    const environment = await runtimeEnvironment()
    const protection = createConfiguredRotationProtection({ ...environment, OM_ROTATION_PROGRESS: 'none' })
    const operation = jest.fn(async () => {})
    const stderr = jest.spyOn(process.stderr, 'write').mockImplementation(() => true)
    try {
      const result = protection.protect(await inputContext(), operation)
      await expect(result).rejects.toBeInstanceOf(UnmappedRotationEntityError)
      await expect(result).rejects.toMatchObject({ mapId, message: '[internal] ROTATION_COVERAGE_UNSUPPORTED' })
      expect(operation).not.toHaveBeenCalled()
      expect(stderr.mock.calls.map(([chunk]) => String(chunk)).join('')).toContain(mapId)
    } finally {
      stderr.mockRestore()
    }
  }, 60000)

  test('production protection performs real encrypted backup, pinned rotation and final persisted verification', async () => {
    const environment = await runtimeEnvironment()
    const protection = createConfiguredRotationProtection(environment)
    await protection.protect(await inputContext(), async (providers) => {
      expect(await providers?.kms.getTenantDek(tenantId)).toMatchObject({ key: target })
      await rotate()
    })
    const trust = await readdir(environment.OM_ROTATION_TRUST_ROOT!)
    const report = JSON.parse(await readFile(join(environment.OM_ROTATION_TRUST_ROOT!, trust.find((name) => name.endsWith('.report.json'))!), 'utf8'))
    expect(report).toMatchObject({ status: 'passed', comparedRows: '19' })
    expect(trust).not.toContain('rotation.lock')
  }, 60000)
  async function customFixture(plaintext = false) {
    await client.query('CREATE TABLE custom_entities_storage(id uuid PRIMARY KEY,entity_type text,tenant_id uuid,organization_id uuid,doc jsonb,updated_at timestamptz NOT NULL)')
    const id = randomUUID()
    await client.query('INSERT INTO custom_entities_storage VALUES($1,$2,$3,NULL,$4,$5)', [id, 'test:dynamic', tenantId, JSON.stringify({ secret: plaintext ? 'legacy-plaintext' : encryptWithAesGcm('dynamic-secret', source).value, untouched: { nested: [null, '日本語'] } }), '2026-01-02 03:04:05.123456+00'])
    await client.query('INSERT INTO custom_field_defs(id,entity_id,tenant_id,key,config_json) VALUES($1,$2,$3,$4,$5)', [randomUUID(), 'test:dynamic', tenantId, 'secret', JSON.stringify({ encrypted: true })])
  }
  test('baseline prefers the source key, while target-only reference never calls source or intent providers', async () => {
    await customFixture(false)
    const previous = jest.fn(async () => ({ tenantId, key: source, fetchedAt: 0 }))
    const next = jest.fn(async () => ({ tenantId, key: target, fetchedAt: 0 }))
    const load = jest.fn(async () => { throw new Error('mandatory protected intent') })
    const prefetch = jest.fn(async () => {})
    const data = await createPostgresRotationDataset({ context: await inputContext(), backupDigest: 'a'.repeat(64), provider: 'pinned', intents: { load, prefetch },
      providers: {
        previousKms: { isHealthy: () => true, getTenantDek: previous, createTenantDek: async () => null },
        kms: { isHealthy: () => true, getTenantDek: next, createTenantDek: async () => null },
      },
    })
    let rows = 0
    for await (const _row of data.rows('before')) rows++
    expect(rows).toBe(20); expect(previous).toHaveBeenCalledTimes(20); expect(next).not.toHaveBeenCalled()
    await rotate()
    await client.query("UPDATE custom_entities_storage SET doc=jsonb_set(doc,'{secret}',to_jsonb($1::text))", [encryptWithAesGcm('dynamic-secret', target).value])
    previous.mockClear(); next.mockClear()
    rows = 0
    for await (const _row of data.targetRows()) rows++
    expect(rows).toBe(20); expect(previous).not.toHaveBeenCalled(); expect(next).toHaveBeenCalledTimes(20)
    expect(load).not.toHaveBeenCalled(); expect(prefetch).not.toHaveBeenCalled()
    previous.mockClear(); next.mockClear(); rows = 0
    for await (const _row of data.rows('before')) rows++
    expect(rows).toBe(20); expect(previous).toHaveBeenCalledTimes(20); expect(next).toHaveBeenCalledTimes(20)
    await expect((async () => { for await (const _row of data.rows('after')) { /* Full protected path. */ } })()).rejects.toThrow('mandatory protected intent')
    expect(load).toHaveBeenCalledTimes(1); expect(prefetch).toHaveBeenCalled()
    await client.query('UPDATE fixture_records SET secret=$1 WHERE id=(SELECT id FROM fixture_records ORDER BY id LIMIT 1)', [encryptWithAesGcm('private-previous-key', source).value])
    previous.mockClear()
    await expect((async () => { for await (const _row of data.targetRows()) { /* No source-key fallback. */ } })()).rejects.toThrow('ROTATION_DATA_MISMATCH')
    expect(previous).not.toHaveBeenCalled()
  })
  test('custom rotation bounds its PK frontier before definition filtering and advances empty eligible pages', async () => {
    await customFixture(false)
    await client.query('DELETE FROM custom_entities_storage')
    for (let index = 1; index <= 9; index++) await client.query(
      'INSERT INTO custom_entities_storage VALUES($1,$2,$3,NULL,$4,now())',
      [`00000000-0000-4000-8000-${String(index).padStart(12, '0')}`, index === 9 ? 'test:dynamic' : 'test:no-definition', tenantId,
        JSON.stringify({ secret: encryptWithAesGcm('dynamic-secret', source).value })],
    )
    const context = await inputContext(); const connection = context.entityManager.getConnection()
    const queries: Array<{ sql: string; parameters: unknown[] }> = []
    context.entityManager.getConnection = () => ({ execute: async (sql: string, parameters: unknown[]) => {
      queries.push({ sql, parameters }); return connection.execute(sql, parameters)
    } }) as ReturnType<EntityManager['getConnection']>
    const checkpoints: Array<{cursor: string[];readRows:number;writtenRows:number}> = []
    const updated = await rotateCustomEntityDocuments(context.entityManager, {
      tenantId, organizationId: null, dryRun: false, oldKms: createDerivedKeyKmsService(sourceSecret),
      encryptionService: new TenantDataEncryptionService(context.entityManager, { kms: createDerivedKeyKmsService(targetSecret) }),
      checkpointBatch: async checkpoint => { checkpoints.push(checkpoint) },
    })
    expect(updated).toBe(1)
    expect(checkpoints[0]).toMatchObject({ cursor: ['00000000-0000-4000-8000-000000000008'], readRows: 8, writtenRows: 0 })
    const rows = (await client.query('SELECT id,doc FROM custom_entities_storage ORDER BY id')).rows
    expect(decryptWithAesGcm(rows[0].doc.secret, source)).toBe('dynamic-secret')
    expect(decryptWithAesGcm(rows[8].doc.secret, target)).toBe('dynamic-secret')
    const query = queries.find(entry => entry.sql.startsWith('select id'))!
    let parameter = 0
    const plan = (await client.query('EXPLAIN (ANALYZE,FORMAT JSON) '+query.sql.replace(/\?/g, () => `$${++parameter}`), query.parameters)).rows[0]['QUERY PLAN'][0].Plan
    type Plan = { 'Subplan Name'?: string; Plans?: Plan[]; [key: string]: unknown }
    const descendants = (node: Plan): Plan[] => [node, ...(node.Plans ?? []).flatMap(descendants)]
    const frontier = descendants(plan).find(node => node['Subplan Name'] === 'CTE frontier')!
    expect(frontier['Node Type']).toBe('Limit')
    expect(frontier['Actual Rows']).toBe(8)
  })
  test.each(['late pg_catalog', 'temporary schema'])('catalog %s shadowing refuses before any fence proof is trusted', async kind => {
    if (kind === 'late pg_catalog') await client.query('CREATE SCHEMA rotation_catalog_shadow; CREATE VIEW rotation_catalog_shadow.pg_roles AS SELECT * FROM pg_catalog.pg_roles; SET search_path=rotation_catalog_shadow,pg_catalog,public')
    else await client.query('CREATE TEMP TABLE pg_roles (rolsuper boolean)')
    const context = await inputContext(); const original = context.entityManager.getConnection()
    const queries: string[] = []
    context.entityManager.getConnection = () => ({ execute: async (sql: string, parameters: unknown[]) => {
      queries.push(sql); return original.execute(sql, parameters)
    } }) as ReturnType<EntityManager['getConnection']>
    await expect(createPostgresRotationDataset({ context, providers: { previousKms: createDerivedKeyKmsService(sourceSecret), kms: createDerivedKeyKmsService(targetSecret) }, provider: 'explicit', backupDigest: 'a'.repeat(64) })).rejects.toThrow('ROTATION_CATALOG_RESOLUTION_UNSUPPORTED')
    expect(queries).toHaveLength(1)
    expect(queries[0]).toContain('pg_catalog.current_schemas(true)')
    expect(queries[0]).not.toContain('FROM pg_roles')
  })
  test('search-path shadow control/storage relations refuse before backup or mutation', async () => {
    await customFixture(false)
    await client.query('CREATE SCHEMA rotation_shadow; CREATE TABLE rotation_shadow.custom_entities_storage (LIKE public.custom_entities_storage INCLUDING ALL); CREATE TABLE rotation_shadow.custom_field_defs (LIKE public.custom_field_defs INCLUDING ALL); INSERT INTO rotation_shadow.custom_entities_storage SELECT * FROM public.custom_entities_storage; INSERT INTO rotation_shadow.custom_field_defs SELECT * FROM public.custom_field_defs')
    await client.query("UPDATE public.custom_entities_storage SET doc=jsonb_set(doc,'{secret}',to_jsonb($1::text))", [encryptWithAesGcm('dynamic-secret', target).value])
    await client.query('SET search_path=rotation_shadow,public')
    const environment = await runtimeEnvironment(); const context = await inputContext()
    const operation = jest.fn(async (providers) => {
      await rotate()
      await rotateCustomEntityDocuments(context.entityManager, { tenantId, organizationId: null, dryRun: false, oldKms: providers.previousKms, encryptionService: new TenantDataEncryptionService(context.entityManager, { kms: providers.kms }), timestampForBatchWrite: providers.timestampForBatchWrite, resumeCursor: providers.resumeCursor, checkpointBatch: providers.checkpointBatch })
    })
    await expect(createConfiguredRotationProtection(environment).protect(context, operation)).rejects.toThrow('ROTATION_RELATION_RESOLUTION_UNSUPPORTED')
    expect(operation).not.toHaveBeenCalled()
    const shadow = (await client.query("SELECT doc->>'secret' AS secret FROM rotation_shadow.custom_entities_storage")).rows[0].secret
    expect(decryptWithAesGcm(shadow, source)).toBe('dynamic-secret')
  }, 60000)
  test('production protection covers custom JSON and exact authenticated timestamp batches through the real Core helper', async () => {
    await customFixture()
    const environment = await runtimeEnvironment(); const context = await inputContext()
    await createConfiguredRotationProtection(environment).protect(context, async (providers) => {
      if (!providers) throw new Error('Expected pinned protection')
      await rotate()
      await rotateCustomEntityDocuments(context.entityManager, { tenantId, organizationId: null, dryRun: false, oldKms: providers.previousKms, encryptionService: new TenantDataEncryptionService(context.entityManager, { kms: providers.kms }), batchSize: providers.batchSize, timestampForBatchWrite: providers.timestampForBatchWrite, timestampForWrite: providers.timestampForWrite, resumeCursor: providers.resumeCursor, checkpointBatch: providers.checkpointBatch })
    })
    const row = (await client.query('SELECT doc,updated_at::text FROM custom_entities_storage')).rows[0]
    expect(decryptWithAesGcm(row.doc.secret, target)).toBe('dynamic-secret')
    expect(row.doc.untouched).toEqual({ nested: [null, '日本語'] })
  }, 60000)
  test('failed persisted verification retains a recoverable encrypted preimage and the prior-DEK canary', async () => {
    const environment = await runtimeEnvironment()
    const sourceRow = (await client.query('SELECT id,secret FROM fixture_records ORDER BY id LIMIT 1')).rows[0]
    const expected = decryptWithAesGcm(sourceRow.secret, source)
    await expect(createConfiguredRotationProtection(environment).protect(await inputContext(), async () => {
      await rotate()
      await client.query('UPDATE fixture_records SET secret=$1 WHERE id=$2', [encryptWithAesGcm('wrong-but-valid', target).value, sourceRow.id])
    })).rejects.toThrow('ROTATION_DATA_MISMATCH')
    const reports = await readdir(environment.OM_ROTATION_TRUST_ROOT!)
    const failure = JSON.parse(await readFile(join(environment.OM_ROTATION_TRUST_ROOT!, reports.find(name => name.includes('.failure.'))!), 'utf8'))
    expect(failure).toMatchObject({ status: 'failed', errorCode: 'ROTATION_DATA_MISMATCH' })
    expect(reports.some(name => name.endsWith('.report.json'))).toBe(false)
    const targetDatabase = `rotation_drill_${randomUUID().replaceAll('-', '')}`
    await client.query(`CREATE DATABASE "${targetDatabase}" TEMPLATE template0`)
    try {
      const service = (port: string) => `\n[target]\nhost=127.0.0.1\nport=${port}\ndbname=${targetDatabase}\nuser=postgres\nsslmode=disable\n`
      await appendFile(environment.PGSERVICEFILE!, service(base.port))
      const containerFile = join(directory, 'container.conf'); await appendFile(containerFile, service('5432'))
      execFileSync('docker', ['cp', containerFile, `${process.env.OM_ROTATION_TEST_CONTAINER ?? 'om-pg-9334-fixture'}:${containerFile}`])
      const identities = await identitiesFromFile(environment.OM_ROTATION_IDENTITIES_FILE!)
      const workspace = join(directory, 'restore-workspace'); await mkdir(workspace, { mode: 0o700 })
      const common = { artifact: failure.recoveryArtifact, trustedManifestSha256: failure.recoveryDigest, identities, binariesDir: environment.OM_BACKUP_BINARIES_DIR!, workspace }
      const verified = await verifyBackup(common)
      const restoreTarget = createPostgresTarget({ binariesDir: environment.OM_BACKUP_BINARIES_DIR!, serviceFile: environment.PGSERVICEFILE!, passwordFile: environment.PGPASSFILE!, targetService: 'target' })
      const confirmation = await restoreTarget.challenge({ backupId: verified.manifest.backupId, manifestSha256: failure.recoveryDigest, sourceIdentity: verified.index.identity })
      const restored = await restoreBackup({ ...common, target: restoreTarget, confirmation, afterDataVerified: async () => {
        const url = new URL(base); url.pathname = `/${targetDatabase}`
        const recovered = new Client({ connectionString: url.toString() }); await recovered.connect()
        try {
          const row = (await recovered.query('SELECT secret FROM fixture_records WHERE id=$1', [sourceRow.id])).rows[0]
          expect(decryptWithAesGcm(row.secret, source)).toBe(expected)
          expect(decryptWithAesGcm(row.secret, target)).toBeNull()
        } finally { await recovered.end() }
        return { keyRecovery: { status: 'passed', testedCanaries: 1 }, checks: [{ type: 'prior-dek-canary', status: 'passed' }] }
      } })
      expect(restored).toMatchObject({ status: 'completed', quarantined: true, promotionReady: false })
    } finally { await client.query(`DROP DATABASE "${targetDatabase}" WITH (FORCE)`) }
  }, 90000)
  test('detects precision loss in a valid re-encrypted JSON numeric value', async () => {
    const id = (await client.query('SELECT id FROM fixture_records ORDER BY id LIMIT 1')).rows[0].id
    await client.query('UPDATE fixture_records SET secret=$1 WHERE id=$2', [encryptWithAesGcm('{"n":1.0000000000000000001}', source).value, id])
    const data = await dataset(); const artifacts = store(); const prepared = await prepareRotationVerification(data, artifacts)
    await rotate()
    await client.query('UPDATE fixture_records SET secret=$1 WHERE id=$2', [encryptWithAesGcm('{"n":1}', target).value, id])
    await expect(verifyRotationData(prepared, data, artifacts)).rejects.toThrow('DATA_MISMATCH')
  })
  test('protected custom rotation preserves untouched high precision JSON numbers', async () => {
    await customFixture(false)
    await client.query(`UPDATE custom_entities_storage SET doc=jsonb_set(doc,'{untouched,exact}','1.0000000000000000001'::jsonb)`)
    const environment = await runtimeEnvironment(); const context = await inputContext()
    await createConfiguredRotationProtection(environment).protect(context, async providers => {
      await rotate()
      await rotateCustomEntityDocuments(context.entityManager, { tenantId, organizationId: null, dryRun: false, oldKms: providers!.previousKms, encryptionService: new TenantDataEncryptionService(context.entityManager, { kms: providers!.kms }), batchSize: providers!.batchSize, timestampForBatchWrite: providers!.timestampForBatchWrite, resumeCursor: providers!.resumeCursor, checkpointBatch: providers!.checkpointBatch })
    })
    expect((await client.query("SELECT (doc->'untouched'->'exact')::text AS exact FROM custom_entities_storage")).rows[0].exact).toBe('1.0000000000000000001')
  }, 60000)
  test.each(['float', 'json'])('preserves exact encrypted custom %s payloads without domain conversion', async kind => {
    await customFixture(false)
    const payload = kind === 'float' ? '1.0000000000000000001' : '{"n":1.0000000000000000001}'
    await client.query('UPDATE custom_field_defs SET kind=$1', [kind])
    await client.query("UPDATE custom_entities_storage SET doc=jsonb_set(doc,'{secret}',to_jsonb($1::text))", [encryptWithAesGcm(payload, source).value])
    const environment = await runtimeEnvironment(); const context = await inputContext()
    await createConfiguredRotationProtection(environment).protect(context, async providers => {
      await rotate()
      await rotateCustomEntityDocuments(context.entityManager, { tenantId, organizationId: null, dryRun: false, oldKms: providers!.previousKms, encryptionService: new TenantDataEncryptionService(context.entityManager, { kms: providers!.kms }), batchSize: providers!.batchSize, timestampForBatchWrite: providers!.timestampForBatchWrite, resumeCursor: providers!.resumeCursor, checkpointBatch: providers!.checkpointBatch })
    })
    const ciphertext = (await client.query("SELECT doc->>'secret' AS secret FROM custom_entities_storage")).rows[0].secret
    expect(decryptWithAesGcm(ciphertext, target)).toBe(payload)
  }, 60000)
  test('includes prototype-named custom document properties in the logical checksum', async () => {
    await customFixture(false)
    await client.query(`UPDATE custom_entities_storage SET doc=doc || '{"__proto__":"before"}'::jsonb`)
    const data = await dataset(); const artifacts = store(); const prepared = await prepareRotationVerification(data, artifacts)
    await rotate()
    await client.query(`UPDATE custom_entities_storage SET doc=jsonb_set(jsonb_set(doc,'{secret}',to_jsonb($1::text)),'{__proto__}','"after"'::jsonb)`, [encryptWithAesGcm('dynamic-secret', target).value])
    await expect(verifyRotationData(prepared, data, artifacts)).rejects.toThrow('DATA_MISMATCH')
  })
  test('an explicit empty CLI exclusion list is authoritative over an unrelated API registry', async () => {
    const defaults = jest.spyOn(moduleRegistry, 'getDefaultEncryptionMaps').mockReturnValue([{ entityId: 'test:record', keyScope: 'system', fields: [{ field: 'secret' }] }])
    try {
      const context = { ...await inputContext(), systemScopedEntityIds: [] }
      const data = await createPostgresRotationDataset({ context, providers: { previousKms: createDerivedKeyKmsService(sourceSecret), kms: createDerivedKeyKmsService(targetSecret) }, backupDigest: 'a'.repeat(64), provider: 'explicit' })
      const artifacts = store(); await prepareRotationVerification(data, artifacts)
      expect(JSON.parse((await artifacts.read('header')).toString()).rows).toBe(19)
      expect(defaults).not.toHaveBeenCalled()
    } finally { defaults.mockRestore() }
  })
  test('preserves empty and NULL mapped values across rotation and verifies the empty target envelope', async () => {
    const ids = (await client.query('SELECT id FROM fixture_records ORDER BY id LIMIT 2')).rows.map(row => row.id)
    await client.query('UPDATE fixture_records SET secret=$1 WHERE id=$2', [encryptWithAesGcm('', source).value, ids[0]])
    await client.query('UPDATE fixture_records SET secret=NULL WHERE id=$1', [ids[1]])
    const data = await dataset(); const artifacts = store(); const prepared = await prepareRotationVerification(data, artifacts)
    for (const row of (await client.query('SELECT id,secret FROM fixture_records')).rows) if (row.secret !== null) await client.query('UPDATE fixture_records SET secret=$1 WHERE id=$2', [encryptWithAesGcm(decryptWithAesGcm(row.secret, source)!, target).value, row.id])
    await expect(verifyRotationData(prepared, data, artifacts)).resolves.toMatchObject({ status: 'passed', comparedRows: '19' })
    expect(decryptWithAesGcm((await client.query('SELECT secret FROM fixture_records WHERE id=$1', [ids[0]])).rows[0].secret, target)).toBe('')
    expect((await client.query('SELECT secret FROM fixture_records WHERE id=$1', [ids[1]])).rows[0].secret).toBeNull()
  })
  test('non-UTF8 client encoding refuses before protected mutation', async () => {
    const environment = await runtimeEnvironment(); const context = await inputContext()
    await client.query("SET client_encoding='LATIN1'")
    const mutate = jest.fn()
    await expect(createConfiguredRotationProtection(environment).protect(context, mutate)).rejects.toThrow('ROTATION_ENCODING_UNSUPPORTED')
    expect(mutate).not.toHaveBeenCalled()
  })
  test('projected lookup growth beyond the wire cap refuses before fetching baseline contents', async () => {
    const names = Array.from({ length: 70 }, (_, index) => `lookup_${index}`)
    await client.query(`ALTER TABLE fixture_records ADD COLUMN padding text, ${names.map(name => `ADD COLUMN ${name} text`).join(', ')}`)
    await client.query('UPDATE fixture_records SET padding=repeat(\'p\',1046576) WHERE id=(SELECT id FROM fixture_records LIMIT 1)')
    // The current row itself fits; only the future lookup transition overflows.
    await expect(dataset()).resolves.toBeDefined()
    await client.query('UPDATE encryption_maps SET fields_json=$1', [JSON.stringify(names.map(hashField => ({ field: 'secret', hashField })))])
    const context = await inputContext()
    context.entityManager.getMetadata = (() => ({ getAll: () => [{ className: 'FixtureRecord', tableName: 'fixture_records', schema: 'public', primaryKeys: ['id'], properties: {
      id: { name: 'id', fieldNames: ['id'] }, secret: { name: 'secret', fieldNames: ['secret'] }, ...Object.fromEntries(names.map(name => [name, { name, fieldNames: [name] }])),
    } }] })) as unknown as EntityManager['getMetadata']
    const mutate = jest.fn()
    await expect(createPostgresRotationDataset({ context, providers: { previousKms: createDerivedKeyKmsService(sourceSecret), kms: createDerivedKeyKmsService(targetSecret) }, provider: 'explicit', backupDigest: 'a'.repeat(64) }).then(mutate)).rejects.toThrow('ROTATION_COVERAGE_UNSUPPORTED')
    expect(mutate).not.toHaveBeenCalled()
  })
  test('plaintext in a custom field requiring encryption refuses before mutation', async () => {
    await customFixture(true)
    const data = await dataset(); const operation = jest.fn()
    await expect(prepareRotationVerification(data, store()).then(operation)).rejects.toThrow('ROTATION_CUSTOM_PLAINTEXT_UNSUPPORTED')
    expect(operation).not.toHaveBeenCalled()
  })
  test.each(['inactive', 'deleted'])('historical %s encrypted custom definitions reject plaintext before mutation', async history => {
    await customFixture(true)
    await client.query(history === 'inactive' ? 'UPDATE custom_field_defs SET is_active=false' : 'UPDATE custom_field_defs SET deleted_at=now()')
    const data = await dataset(); const operation = jest.fn()
    await expect(prepareRotationVerification(data, store()).then(operation)).rejects.toThrow('ROTATION_CUSTOM_PLAINTEXT_UNSUPPORTED')
    expect(operation).not.toHaveBeenCalled()
  })
  test('compares committed data across three batches including high precision, JSON, NULL and soft deletes', async () => {
    const data = await dataset(); const artifacts = store()
    const prepared = await prepareRotationVerification(data, artifacts)
    await rotate()
    await expect(verifyRotationData(prepared, data, artifacts)).resolves.toMatchObject({ status: 'passed', comparedRows: '19' })
  })
  test('rejects a valid target ciphertext containing the wrong plaintext in final primary-key row', async () => {
    const data = await dataset(); const artifacts = store(); const prepared = await prepareRotationVerification(data, artifacts)
    await rotate()
    await client.query('UPDATE fixture_records SET secret=$1 WHERE id=(SELECT id FROM fixture_records ORDER BY id DESC LIMIT 1)', [encryptWithAesGcm('wrong', target).value])
    await expect(verifyRotationData(prepared, data, artifacts)).rejects.toThrow('ROTATION_DATA_MISMATCH')
  })
  test('native bigint composite-safe pagination covers every row and rejects corruption in formerly skipped id5', async () => {
    await client.query('ALTER TABLE fixture_records DROP CONSTRAINT fixture_records_pkey; ALTER TABLE fixture_records DROP COLUMN id; ALTER TABLE fixture_records ADD COLUMN id bigserial PRIMARY KEY')
    await client.query("INSERT INTO fixture_records(tenant_id,secret,exact,other) SELECT $1,$2,1,'{}'::jsonb FROM generate_series(1,1182)", [tenantId, encryptWithAesGcm('pagination-extra', source).value])
    const data = await dataset(); const artifacts = store(); const prepared = await prepareRotationVerification(data, artifacts)
    const header = JSON.parse((await artifacts.read('header')).toString())
    expect(header.rows).toBe(1201)
    await rotate()
    await client.query('UPDATE fixture_records SET secret=$1 WHERE id=5', [encryptWithAesGcm('wrong-at-five', target).value])
    await expect(verifyRotationData(prepared, data, artifacts)).rejects.toThrow('ROTATION_DATA_MISMATCH')
  })
  test('an encryption or lookup rule targeting identity/scope keys refuses before any mutation', async () => {
    await client.query('UPDATE encryption_maps SET fields_json=$1::jsonb', [JSON.stringify([{ field: 'secret', hashField: 'id' }])])
    const operation = jest.fn()
    await expect(dataset().then(operation)).rejects.toThrow('ROTATION_COVERAGE_UNSUPPORTED')
    expect(operation).not.toHaveBeenCalled()
    expect(decryptWithAesGcm((await client.query('SELECT secret FROM fixture_records LIMIT 1')).rows[0].secret, source)).not.toBeNull()
  })
  test('rejects ciphertext left under the previous key', async () => {
    const data = await dataset(); const artifacts = store(); const prepared = await prepareRotationVerification(data, artifacts)
    await expect(verifyRotationData(prepared, data, artifacts)).rejects.toThrow('ROTATION_DATA_MISMATCH')
  })
  test('global fallback without a matching tenant executor refuses before mutation rather than certifying only custom storage', async () => {
    await client.query('UPDATE encryption_maps SET tenant_id=NULL')
    const data = await dataset(); const operation = jest.fn()
    await expect(prepareRotationVerification(data, store()).then(operation)).rejects.toThrow('ROTATION_GLOBAL_FALLBACK_UNSUPPORTED')
    expect(operation).not.toHaveBeenCalled()
  })
  test('global fallback sharing an executable tenant field remains covered', async () => {
    await client.query('INSERT INTO encryption_maps SELECT $1,entity_id,NULL,NULL,fields_json,true,NULL FROM encryption_maps LIMIT 1', [randomUUID()])
    const data = await dataset(); const artifacts = store(); const prepared = await prepareRotationVerification(data, artifacts)
    await rotate()
    await expect(verifyRotationData(prepared, data, artifacts)).resolves.toMatchObject({ comparedRows: '19' })
  })
  test('refreshes a cached map before deriving encrypted-field coverage', async () => {
    await client.query('ALTER TABLE encryption_maps ADD COLUMN created_at timestamptz DEFAULT now(), ADD COLUMN updated_at timestamptz DEFAULT now(); ALTER TABLE fixture_records ADD COLUMN second_secret text')
    await client.query('UPDATE fixture_records SET second_secret=$1', [encryptWithAesGcm('second-private', source).value])
    const orm = await MikroORM.init({ clientUrl: base.toString(), entities: [EncryptionMap], pool: { min: 0, max: 2 } })
    const em = orm.em.fork()
    try {
      const cached = await em.findOneOrFail(EncryptionMap, { entityId: 'test:record' })
      expect(cached.fieldsJson).toEqual([{ field: 'secret' }])
      await client.query('UPDATE encryption_maps SET fields_json=$1', [JSON.stringify([{ field: 'secret' }, { field: 'secondSecret' }])])
      await orm.close(true) // retain identity-map objects while releasing the discovery-only session
      const context = await inputContext()
      context.entityManager.find = (async (...args: Parameters<typeof em.find>) => { const result = await em.find(...args); await orm.close(true); return result }) as typeof context.entityManager.find
      context.entityManager.getMetadata = (() => ({ getAll: () => [{ className: 'FixtureRecord', tableName: 'fixture_records', schema: 'public', primaryKeys: ['id'], properties: { id: { name: 'id', fieldNames: ['id'] }, secret: { name: 'secret', fieldNames: ['secret'] }, secondSecret: { name: 'secondSecret', fieldNames: ['second_secret'] } } }] })) as unknown as typeof context.entityManager.getMetadata
      const data = await createPostgresRotationDataset({ context, providers: { previousKms: createDerivedKeyKmsService(sourceSecret), kms: createDerivedKeyKmsService(targetSecret) }, backupDigest: 'a'.repeat(64), provider: 'explicit' })
      await orm.close(true) // return the discovery-only pool before enforcing the single maintenance session
      const artifacts = store(); const prepared = await prepareRotationVerification(data, artifacts)
      expect(cached.fieldsJson).toHaveLength(2)
      await rotate() // deliberately leave the newly mapped second field under the source key
      await expect(verifyRotationData(prepared, data, artifacts)).rejects.toThrow('DATA_MISMATCH')
    } finally { await orm.close(true) }
  })
  test('streams a near-limit large encrypted row and rejects an oversized row before mutation', async () => {
    const id = (await client.query('SELECT id FROM fixture_records ORDER BY id LIMIT 1')).rows[0].id
    await client.query('UPDATE fixture_records SET secret=$1 WHERE id=$2', [encryptWithAesGcm('x'.repeat(600 * 1024), source).value, id])
    const data = await dataset(); expect(data.maintenanceBatchRows).toBeLessThanOrEqual(8)
    const artifacts = store(); const prepared = await prepareRotationVerification(data, artifacts)
    await rotate()
    await expect(verifyRotationData(prepared, data, artifacts)).resolves.toMatchObject({ status: 'passed', comparedRows: '19' })
    await client.query('UPDATE fixture_records SET secret=$1 WHERE id=$2', [encryptWithAesGcm('x'.repeat(1024 * 1024), target).value, id])
    const mutate = jest.fn()
    await expect(dataset().then(mutate)).rejects.toThrow('COVERAGE_UNSUPPORTED')
    expect(mutate).not.toHaveBeenCalled()
  })
  test('refuses an oversized policy binding before loading policy payloads or mutating', async () => {
    await client.query(`CREATE POLICY oversized_binding ON fixture_records USING (secret='${'a'.repeat(4 * 1024 * 1024 + 4096)}')`)
    const mutate = jest.fn()
    await expect(dataset().then(mutate)).rejects.toThrow('COVERAGE_UNSUPPORTED')
    expect(mutate).not.toHaveBeenCalled()
  })
  test('refuses inherited rows with unprojected child columns before mutation', async () => {
    await client.query('CREATE TABLE child_records(child_secret text) INHERITS(fixture_records)')
    const mutate = jest.fn()
    await expect(dataset().then(mutate)).rejects.toThrow('RELATION_UNSUPPORTED')
    expect(mutate).not.toHaveBeenCalled()
  })
  test('refuses partitioned mappings with a child-only writer before mutation', async () => {
    const role = `partition_writer_${randomUUID().replaceAll('-', '')}`
    await client.query('DROP TABLE fixture_records; CREATE TABLE fixture_records(id uuid,tenant_id uuid NOT NULL,organization_id uuid,secret text,exact numeric,other jsonb,deleted_at timestamptz,PRIMARY KEY(id)) PARTITION BY HASH(id); CREATE TABLE fixture_partition PARTITION OF fixture_records FOR VALUES WITH (MODULUS 1,REMAINDER 0)')
    await client.query(`CREATE ROLE "${role}" LOGIN; GRANT UPDATE ON fixture_partition TO "${role}"`)
    try { await expect(dataset()).rejects.toThrow('RELATION_UNSUPPORTED') }
    finally { await client.query(`DROP OWNED BY "${role}"; DROP ROLE "${role}"`) }
  })
  test('rejects a schema owner without table privileges before mutation', async () => {
    const role = `schema_owner_${randomUUID().replaceAll('-', '')}`
    await client.query(`CREATE ROLE "${role}" LOGIN; ALTER SCHEMA public OWNER TO "${role}"`)
    try { await expect(dataset()).rejects.toThrow('DDL_PRIVILEGES_PRESENT') }
    finally { await client.query(`ALTER SCHEMA public OWNER TO postgres; DROP ROLE "${role}"`) }
  })
  test('global runtime admission is enforced before inventory or application configuration queries', async () => {
    const environment = await runtimeEnvironment(); const context = { ...await inputContext(), tenantId: null }
    await client.query(`ALTER DATABASE "${database}" CONNECTION LIMIT -1`)
    const execute = jest.spyOn(context.entityManager, 'execute'); const mutate = jest.fn()
    await expect(createConfiguredRotationProtection(environment).protect(context, mutate)).rejects.toThrow('ADMISSION_FENCE_REQUIRED')
    const queries = execute.mock.calls.map(call => String(call[0]))
    expect(queries[0]).toContain('pg_catalog.current_schemas(true)')
    expect(queries[1]).toContain("current_setting('extra_float_digits')")
    expect(queries[2]).toContain('FROM pg_roles')
    expect(queries.some(query => /\b(?:FROM|JOIN)\s+(?:public\.)?(?:encryption_maps|custom_entities_storage|custom_field_defs)\b/i.test(query))).toBe(false)
    expect(mutate).not.toHaveBeenCalled()
  })
  test('refuses an enabled logical-replication subscription before probing or mutating rows', async () => {
    const name = `rotation_subscription_${randomUUID().replaceAll('-', '')}`
    await client.query(`CREATE SUBSCRIPTION "${name}" CONNECTION 'host=127.0.0.1 port=9 dbname=isolated_unreachable user=isolated connect_timeout=1' PUBLICATION isolated_publication WITH (connect=false,enabled=false,create_slot=false,slot_name='${name}')`)
    try { await client.query(`ALTER SUBSCRIPTION "${name}" ENABLE`); await expect(dataset()).rejects.toThrow('LOGICAL_SUBSCRIPTIONS_ACTIVE') }
    finally { await client.query(`ALTER SUBSCRIPTION "${name}" DISABLE; ALTER SUBSCRIPTION "${name}" SET (slot_name=NONE); DROP SUBSCRIPTION "${name}"`) }
  })
  test.each(['view', 'security-definer'])('admission blocks an application user with indirect %s writes', async capability => {
    const role = `view_writer_${randomUUID().replaceAll('-', '')}`; const password = randomBytes(24).toString('hex')
    await client.query(`CREATE ROLE "${role}" LOGIN PASSWORD '${password}'; ALTER DATABASE "${database}" CONNECTION LIMIT -1`)
    if (capability === 'view') await client.query(`CREATE VIEW indirect_writer AS SELECT id,secret FROM fixture_records; GRANT UPDATE(secret),SELECT(id) ON indirect_writer TO "${role}"`)
    else await client.query(`CREATE FUNCTION indirect_writer() RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public AS $body$ UPDATE public.fixture_records SET secret='indirect-write' WHERE id=(SELECT id FROM public.fixture_records LIMIT 1) $body$; GRANT EXECUTE ON FUNCTION indirect_writer() TO "${role}"`)
    try {
      expect((await client.query("SELECT has_table_privilege($1,'fixture_records','UPDATE') AS direct", [role])).rows[0].direct).toBe(false)
      const url = new URL(base); url.username = role; url.password = password
      const application = new Client({ connectionString: url.toString() }); await application.connect()
      try { await application.query(capability === 'view' ? "UPDATE indirect_writer SET secret='indirect-write' WHERE id=(SELECT id FROM indirect_writer LIMIT 1)" : 'SELECT indirect_writer()') } finally { await application.end() }
      await expect(dataset()).rejects.toThrow('ADMISSION_FENCE_REQUIRED')
      await client.query(`ALTER DATABASE "${database}" CONNECTION LIMIT 0`)
      const denied = new Client({ connectionString: url.toString() })
      await expect(denied.connect()).rejects.toThrow('too many connections')
      await denied.end()
    } finally { await client.query(capability === 'view' ? 'DROP VIEW indirect_writer' : 'DROP FUNCTION indirect_writer()'); await client.query(`DROP OWNED BY "${role}"; DROP ROLE "${role}"`) }
  })
  test('an idle ordinary connection established before admission closes prevents plan discovery', async () => {
    const role = `idle_reader_${randomUUID().replaceAll('-', '')}`; const password = randomBytes(24).toString('hex')
    await client.query(`CREATE ROLE "${role}" LOGIN PASSWORD '${password}'; ALTER DATABASE "${database}" CONNECTION LIMIT -1`)
    const url = new URL(base); url.username = role; url.password = password
    const idle = new Client({ connectionString: url.toString() }); await idle.connect()
    try {
      await client.query(`ALTER DATABASE "${database}" CONNECTION LIMIT 0`)
      await expect(dataset()).rejects.toThrow('WRITERS_ACTIVE')
    } finally { await idle.end(); await client.query(`DROP ROLE "${role}"`) }
  })
  test('rejects a column-only independent UPDATE grant before probing or mutating rows', async () => {
    const role = `column_writer_${randomUUID().replaceAll('-', '')}`
    await client.query(`CREATE ROLE "${role}" LOGIN; GRANT UPDATE(secret) ON fixture_records TO "${role}"`)
    const mutate = jest.fn()
    try { await expect(dataset().then(mutate)).rejects.toThrow('WRITER_PRIVILEGES_PRESENT'); expect(mutate).not.toHaveBeenCalled() }
    finally { await client.query(`DROP OWNED BY "${role}"; DROP ROLE "${role}"`) }
  })
  test('rejects a still-authorized independent writer role before mutation', async () => {
    const role = `writer_${randomUUID().replaceAll('-', '')}`
    await client.query(`CREATE ROLE "${role}" LOGIN; GRANT UPDATE ON fixture_records TO "${role}"`)
    try { await expect(dataset()).rejects.toThrow('ROTATION_WRITER_PRIVILEGES_PRESENT') }
    finally { await client.query(`DROP OWNED BY "${role}"; DROP ROLE "${role}"`) }
  })
  test('allows another superuser login role without tripping the writer fence', async () => {
    const superRole = `super_${randomUUID().replaceAll('-', '')}`
    const groupRole = `writer_group_${randomUUID().replaceAll('-', '')}`
    await client.query(`CREATE ROLE "${superRole}" LOGIN SUPERUSER; CREATE ROLE "${groupRole}" NOLOGIN; GRANT UPDATE ON fixture_records TO "${groupRole}"`)
    try {
      const checks = await client.query<{ group_member: boolean; write_all_exists: boolean; write_all_member: boolean }>(`
        SELECT
          pg_has_role($1, $2, 'MEMBER') AS group_member,
          EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pg_write_all_data') AS write_all_exists,
          CASE WHEN EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pg_write_all_data')
            THEN pg_has_role($1, 'pg_write_all_data', 'MEMBER')
            ELSE false
          END AS write_all_member
      `, [superRole, groupRole])
      expect(checks.rows[0]?.group_member).toBe(true)
      if (checks.rows[0]?.write_all_exists) expect(checks.rows[0]?.write_all_member).toBe(true)
      await expect(dataset()).resolves.toBeDefined()
    } finally {
      await client.query(`DROP OWNED BY "${groupRole}"; DROP ROLE "${groupRole}"; DROP OWNED BY "${superRole}"; DROP ROLE "${superRole}"`)
    }
  })
  test('rejects a non-superuser login role inheriting writer privileges via a non-login role', async () => {
    const groupRole = `writer_group_${randomUUID().replaceAll('-', '')}`
    const memberRole = `writer_member_${randomUUID().replaceAll('-', '')}`
    await client.query(`CREATE ROLE "${groupRole}" NOLOGIN; GRANT UPDATE ON fixture_records TO "${groupRole}"; CREATE ROLE "${memberRole}" LOGIN; GRANT "${groupRole}" TO "${memberRole}"`)
    try {
      await expect(dataset()).rejects.toThrow('ROTATION_WRITER_PRIVILEGES_PRESENT')
    } finally {
      await client.query(`DROP OWNED BY "${memberRole}"; DROP ROLE "${memberRole}"; DROP OWNED BY "${groupRole}"; DROP ROLE "${groupRole}"`)
    }
    const writeAll = await client.query("SELECT 1 FROM pg_roles WHERE rolname = 'pg_write_all_data'")
    if (writeAll.rows.length) {
      const allDataMember = `all_data_member_${randomUUID().replaceAll('-', '')}`
      await client.query(`CREATE ROLE "${allDataMember}" LOGIN; GRANT pg_write_all_data TO "${allDataMember}"`)
      try {
        await expect(dataset()).rejects.toThrow('ROTATION_WRITER_PRIVILEGES_PRESENT')
      } finally {
        await client.query(`DROP OWNED BY "${allDataMember}"; DROP ROLE "${allDataMember}"`)
      }
    }
  })
  test('RLS and FORCE RLS hidden rows cannot certify an identical empty subset', async () => {
    const role = `reader_${randomUUID().replaceAll('-', '')}`
    const password = randomBytes(24).toString('hex')
    await client.query(`CREATE ROLE "${role}" LOGIN PASSWORD '${password}'; GRANT SELECT ON ALL TABLES IN SCHEMA public TO "${role}"; ALTER TABLE fixture_records ENABLE ROW LEVEL SECURITY; ALTER TABLE fixture_records FORCE ROW LEVEL SECURITY; CREATE POLICY invisible ON fixture_records USING(false)`)
    const restrictedUrl = new URL(base); restrictedUrl.username = role; restrictedUrl.password = password
    await client.query(`ALTER DATABASE "${database}" CONNECTION LIMIT -1`)
    const restricted = new Client({ connectionString: restrictedUrl.toString() }); await restricted.connect()
    await client.query(`ALTER DATABASE "${database}" CONNECTION LIMIT 0`)
    try {
      await expect(dataset(restricted)).rejects.toThrow('ROTATION_RLS_VISIBILITY_UNPROVEN')
    } finally { await restricted.end(); await client.query(`DROP OWNED BY "${role}"; DROP ROLE "${role}"`) }
  })
  test('every final reader withholds the entire exact page when a trigger expands untouched data', async () => {
    await client.query(`CREATE FUNCTION expand_untouched() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN NEW.other=jsonb_build_object('expanded',repeat('x',2097152)); RETURN NEW; END $$;
      CREATE TRIGGER expand_untouched BEFORE UPDATE OF secret ON fixture_records
      FOR EACH ROW WHEN (OLD.secret IS NOT DISTINCT FROM NEW.secret) EXECUTE FUNCTION expand_untouched()`)
    const queries: string[] = []
    const responses: Array<{ rows: number; bytes: number; nonNull: string[] }> = []
    const traced = new Proxy(client, { get(connection, property) {
      if (property === 'query') return async (sql: string, parameters?: unknown[]) => {
        queries.push(sql); const result = await connection.query(sql, parameters)
        if (sql.includes('guarded_page')) responses.push({ rows: result.rows.length, bytes: Buffer.byteLength(JSON.stringify(result.rows)), nonNull: result.rows.flatMap(row => Object.keys(row).filter(key => row[key] !== null)) })
        return result
      }
      const value = Reflect.get(connection, property, connection)
      return typeof value === 'function' ? value.bind(connection) : value
    } })
    const reader = await dataset(traced)
    await rotate()
    let firstRows = 0
    for await (const _row of reader.rows('after')) firstRows++
    expect(firstRows).toBe(19)
    const id = (await client.query('SELECT id FROM fixture_records ORDER BY id LIMIT 1')).rows[0].id
    await client.query('UPDATE fixture_records SET secret=secret WHERE id=$1', [id])
    queries.length = 0
    responses.length = 0
    let leakedRows = 0
    await expect((async () => { for await (const _row of reader.rows('after')) leakedRows++ })()).rejects.toThrow('ROTATION_COVERAGE_UNSUPPORTED')
    expect(queries.some(sql => sql.includes('octet_length'))).toBe(true)
    expect(leakedRows).toBe(0)
    expect(responses).toHaveLength(1)
    expect(responses[0]!.rows).toBe(1)
    expect(responses[0]!.bytes).toBeLessThan(1024)
    expect(responses[0]!.nonNull).toEqual(['__rotation_guard'])
  })
  test('fused page discriminator and ordinal cannot collide with real stored columns', async () => {
    await client.query(`ALTER TABLE fixture_records
      ADD COLUMN __rotation_guard text DEFAULT 'stored-marker',
      ADD COLUMN __rotation_guard_1 text DEFAULT 'second-marker',
      ADD COLUMN __rotation_ordinal bigint DEFAULT 9007199254740993,
      ADD COLUMN __rotation_row_valid boolean DEFAULT false,
      ADD COLUMN __rotation_row_bytes bigint DEFAULT 9007199254740995`)
    const data = await dataset(); const artifacts = store(); const prepared = await prepareRotationVerification(data, artifacts)
    await rotate()
    await expect(verifyRotationData(prepared, data, artifacts)).resolves.toMatchObject({ status: 'passed', comparedRows: '19' })
    await client.query("UPDATE fixture_records SET __rotation_guard='corrupt' WHERE id=(SELECT id FROM fixture_records ORDER BY id DESC LIMIT 1)")
    await expect(verifyRotationData(prepared, data, artifacts)).rejects.toThrow('ROTATION_DATA_MISMATCH')
  })
  test('progress reuses exact UTF8 payload bytes without leaking hidden metadata into canonical columns', async () => {
    await client.query(`ALTER TABLE fixture_records ADD COLUMN __rotation_row_bytes text DEFAULT '混合🙂',ADD COLUMN __rotation_guard text DEFAULT '名字'`)
    const names: string[] = (await client.query("SELECT attname FROM pg_attribute WHERE attrelid='fixture_records'::regclass AND attnum>0 AND NOT attisdropped ORDER BY attnum")).rows.map(row => row.attname)
    const expression = names.map(name => `coalesce(octet_length("${name.replaceAll('"','""')}"::text)::bigint,0)`).join('+')
    const expected = (await client.query(`SELECT sum(${expression})::text AS bytes FROM fixture_records`)).rows[0].bytes
    const completed: Array<{ bytesDone?: string }> = []
    const data = await createPostgresRotationDataset({ context: await inputContext(), backupDigest: 'a'.repeat(64), provider: 'pinned',
      providers: { previousKms: createDerivedKeyKmsService(sourceSecret), kms: createDerivedKeyKmsService(targetSecret) },
      progress: event => { if (event.type === 'entity.done') completed.push({ bytesDone: event.bytesDone }) },
    })
    let rows = 0
    const ordered = [...names].sort((left,right) => left < right ? -1 : left > right ? 1 : 0)
    for await (const row of data.rows('before')) {
      rows++
      expect(row.columns.map(column => column.name)).toEqual(ordered)
      expect(row.columns.find(column => column.name === '__rotation_row_bytes')?.value).toBe('混合🙂')
      expect(row.columns.find(column => column.name === '__rotation_guard')?.value).toBe('名字')
    }
    expect(rows).toBe(19); expect(completed).toEqual([{ bytesDone: expected }])
  })
  test('fused scanner limits native keys before window ordering and projected payload work', async () => {
    await client.query('ALTER TABLE fixture_records DROP CONSTRAINT fixture_records_pkey; ALTER TABLE fixture_records DROP COLUMN id; ALTER TABLE fixture_records ADD COLUMN id bigserial PRIMARY KEY')
    await client.query("INSERT INTO fixture_records(tenant_id,secret,exact,other) SELECT $1,$2,1,'{}'::jsonb FROM generate_series(1,10000)", [tenantId, encryptWithAesGcm('bounded-frontier', source).value])
    await client.query('ANALYZE fixture_records')
    const captured: Array<{ sql: string; parameters: unknown[] }> = []
    const traced = new Proxy(client, { get(connection, property) {
      if (property === 'query') return (sql: string, parameters: unknown[] = []) => {
        if (sql.includes('guarded_page')) captured.push({ sql, parameters })
        return connection.query(sql, parameters)
      }
      const value = Reflect.get(connection, property, connection)
      return typeof value === 'function' ? value.bind(connection) : value
    } })
    const reader = await dataset(traced)
    for await (const _row of reader.rows('before')) break
    const first = captured[0]!
    const plan = (await client.query('EXPLAIN (ANALYZE,FORMAT JSON) '+first.sql, first.parameters)).rows[0]['QUERY PLAN'][0].Plan
    type Plan = { 'Subplan Name'?: string; Plans?: Plan[]; [key: string]: unknown }
    const descendants = (node: Plan): Plan[] => [node, ...(node.Plans ?? []).flatMap(descendants)]
    const frontier = descendants(plan).find(node => node['Subplan Name'] === 'CTE frontier')!
    const window = descendants(frontier).find(node => node['Node Type'] === 'WindowAgg')!
    const limited = descendants(window).find(node => node['Node Type'] === 'Limit')!
    expect(Number(limited['Actual Rows'])).toBeLessThanOrEqual(500)
    expect(descendants(limited).some(node => node['Node Type'] === 'Index Scan' && node['Index Name'] === 'fixture_records_pkey')).toBe(true)
    const projected = descendants(plan).find(node => node['Subplan Name'] === 'CTE projected')!
    expect(Number(projected['Actual Rows'])).toBe(Number(limited['Actual Rows']))
    expect(descendants(projected).some(node => node['Node Type'] === 'Index Scan' && node['Index Name'] === 'fixture_records_pkey')).toBe(true)
  })
  function authenticatedInvalidUtf8(key: string): string {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', Buffer.from(key, 'base64'), iv)
    const ciphertext = Buffer.concat([cipher.update(Buffer.from([0x80])), cipher.final()])
    return [iv.toString('base64'), ciphertext.toString('base64'), cipher.getAuthTag().toString('base64'), 'v1'].join(':')
  }
  test.each(['mapped', 'custom'] as const)('protected native %s rejects invalid UTF-8 before Core mutation', async kind => {
    if (kind === 'custom') await customFixture(false)
    const bad = authenticatedInvalidUtf8(source)
    const table = kind === 'mapped' ? 'fixture_records' : 'custom_entities_storage'
    const id = (await client.query(`SELECT id::text FROM ${table} ORDER BY id LIMIT 1`)).rows[0].id
    if (kind === 'mapped') await client.query('UPDATE fixture_records SET secret=$1 WHERE id=$2', [bad, id])
    else await client.query('UPDATE custom_entities_storage SET doc=jsonb_set(doc,\'{secret}\',to_jsonb($1::text)) WHERE id=$2', [bad, id])
    const original = (await client.query(`SELECT ${kind === 'mapped' ? 'secret' : 'doc'} AS value FROM ${table} WHERE id=$1`, [id])).rows[0].value
    const environment = await runtimeEnvironment()
    const mutation = jest.fn(async () => { await rotate() })
    await expect(createConfiguredRotationProtection(environment).protect(await inputContext(), mutation)).rejects.toThrow('ROTATION_DATA_MISMATCH')
    expect(mutation).not.toHaveBeenCalled()
    expect((await client.query(`SELECT ${kind === 'mapped' ? 'secret' : 'doc'} AS value FROM ${table} WHERE id=$1`, [id])).rows[0].value).toEqual(original)
    expect((await readdir(environment.OM_ROTATION_TRUST_ROOT!)).some(name => name.endsWith('.report.json'))).toBe(false)
  }, 60000)
  test.each(['mapped', 'custom'] as const)('protected native %s rejects target-authenticated invalid UTF-8 colliding with a genuine replacement character', async kind => {
    if (kind === 'custom') await customFixture(false)
    const table = kind === 'mapped' ? 'fixture_records' : 'custom_entities_storage'
    const id = (await client.query(`SELECT id::text FROM ${table} ORDER BY id LIMIT 1`)).rows[0].id
    const original = encryptWithAesGcm('\ufffd', source).raw
    if (kind === 'mapped') await client.query('UPDATE fixture_records SET secret=$1 WHERE id=$2', [original, id])
    else await client.query('UPDATE custom_entities_storage SET doc=jsonb_set(doc,\'{secret}\',to_jsonb($1::text)) WHERE id=$2', [original, id])
    const environment = await runtimeEnvironment()
    const bad = authenticatedInvalidUtf8(target)
    // Legacy decoding illustrates the false equality; protected verification must refuse it.
    expect(decryptWithAesGcm(bad, target)).toBe('\ufffd')
    await expect(createConfiguredRotationProtection(environment).protect(await inputContext(), async () => {
      await rotate()
      if (kind === 'mapped') await client.query('UPDATE fixture_records SET secret=$1 WHERE id=$2', [bad, id])
      else await client.query('UPDATE custom_entities_storage SET doc=jsonb_set(doc,\'{secret}\',to_jsonb($1::text)) WHERE id=$2', [bad, id])
    })).rejects.toThrow('ROTATION_DATA_MISMATCH')
    const files = await readdir(environment.OM_ROTATION_TRUST_ROOT!)
    expect(files.some(name => name.endsWith('.report.json'))).toBe(false)
    const failed = JSON.parse(await readFile(join(environment.OM_ROTATION_TRUST_ROOT!, files.find(name => name.includes('.failure.'))!), 'utf8'))
    expect(failed).toMatchObject({ status: 'failed', errorCode: 'ROTATION_DATA_MISMATCH' })
  }, 60000)
  async function compositeCodecFixture() {
    await client.query(`DROP TABLE fixture_records;
      CREATE TABLE fixture_records(bucket text NOT NULL, ordinal bigint NOT NULL, tenant_id uuid NOT NULL, organization_id uuid,
        secret text, payload bytea, labels text[], stamp timestamptz, wall timestamp, exact numeric, deleted_at timestamptz,
        PRIMARY KEY(bucket,ordinal))`)
    for (const bucket of ['a', 'z']) for (let index = 0; index < 11; index++) {
      const ordinal = (9007199254740993n + BigInt(index)).toString()
      await client.query('INSERT INTO fixture_records VALUES($1,$2,$3,NULL,$4,$5,$6,$7,$8,$9,$10)', [
        bucket, ordinal, tenantId, encryptWithAesGcm(`codec-${bucket}-${ordinal}`, source).value,
        Buffer.from([0, 255, 34, 92, index]), ['comma,value', 'quote"slash\\', null, '日本語', String(index)],
        '2026-01-02 03:04:05.123456+01', '2026-02-03 04:05:06.654321', '9007199254740993.123456789000000001',
        bucket === 'z' && index === 10 ? '2026-03-04 05:06:07.987654+00' : null,
      ])
    }
    await client.query("ALTER TABLE fixture_records ADD COLUMN padding text NOT NULL DEFAULT repeat('p',204800)")
    await client.query("SET TIME ZONE 'UTC'")
    const context = await inputContext()
    context.entityManager.getMetadata = (() => ({ getAll: () => [{ className: 'FixtureRecord', tableName: 'fixture_records', schema: 'public', primaryKeys: ['bucket', 'ordinal'], properties: {
      bucket: { name: 'bucket', fieldNames: ['bucket'] }, ordinal: { name: 'ordinal', fieldNames: ['ordinal'] }, secret: { name: 'secret', fieldNames: ['secret'] },
    } }] })) as unknown as EntityManager['getMetadata']
    return context
  }
  const codecProjection = `SELECT bucket, ordinal::text, encode(payload,'hex') AS payload, array_to_json(labels)::text AS labels,
    stamp::text, wall::text, exact::text, deleted_at::text FROM fixture_records ORDER BY bucket,ordinal`
  async function rotateCompositeCodec(context: Awaited<ReturnType<typeof inputContext>>, providers: RotationKeyProviders) {
    const previous = await providers.previousKms?.getTenantDek(tenantId)
    const current = await providers.kms.getTenantDek(tenantId)
    if (!previous || !current) throw new Error('Missing pinned fixture key')
    const connection = context.entityManager.getConnection()
    const scope = { tenantId, organizationId: null }
    const batches: number[] = []; const identities: string[][] = []
    for await (const batch of readMaintenanceBatches(connection, '"public"."fixture_records"', ['secret'], ['bucket', 'ordinal'], scope, 8)) {
      batches.push(batch.length)
      const writes = []
      for (const row of batch) {
        identities.push([String(row.bucket), String(row.ordinal)])
        const plaintext = decryptWithAesGcm(String(row.secret), previous.key)
        if (plaintext === null) throw new Error('Missing synthetic source key')
        const updates = { secret: encryptWithAesGcm(plaintext, current.key).value }
        await writeMaintenanceRow(connection, '"public"."fixture_records"', ['bucket', 'ordinal'], row, updates, scope)
        writes.push({ row, updates })
      }
      await verifyMaintenanceBatch(connection, '"public"."fixture_records"', ['bucket', 'ordinal'], writes, scope)
    }
    expect(batches).toEqual([8, 8, 6])
    expect(new Set(identities.map(value => JSON.stringify(value))).size).toBe(22)
    expect(identities).toEqual(['a', 'z'].flatMap(bucket => Array.from({ length: 11 }, (_, index) => [bucket, (9007199254740993n + BigInt(index)).toString()])))
  }
  test('protected native composite PK and bytea/array/microsecond codecs survive real maintenance batches and final scan', async () => {
    const context = await compositeCodecFixture()
    const expected = (await client.query(codecProjection)).rows
    const execute = jest.spyOn(context.entityManager, 'execute')
    const environment = await runtimeEnvironment()
    await createConfiguredRotationProtection(environment).protect(context, async providers => { if (!providers) throw new Error('Expected pinned protection'); await rotateCompositeCodec(context, providers) })
    expect((await client.query(codecProjection)).rows).toEqual(expected)
    const rows = (await client.query('SELECT bucket,ordinal::text,secret FROM fixture_records ORDER BY bucket,ordinal')).rows
    for (const row of rows) {
      expect(decryptWithAesGcm(row.secret, target)).toBe(`codec-${row.bucket}-${row.ordinal}`)
      expect(decryptWithAesGcm(row.secret, source)).toBeNull()
    }
    const names = await readdir(environment.OM_ROTATION_TRUST_ROOT!)
    const report = JSON.parse(await readFile(join(environment.OM_ROTATION_TRUST_ROOT!, names.find(name => name.endsWith('.report.json'))!), 'utf8'))
    expect(report).toMatchObject({ status: 'passed', comparedRows: '22' })
    expect(names).not.toContain('rotation.lock')
    expect(execute.mock.calls.filter(call => String(call[0]).includes('AS verification_rows WHERE')).length).toBeGreaterThanOrEqual(6)
  }, 60000)
  test.each(['bytea', 'array', 'timestamp', 'missing-row', 'unavailable-key'] as const)('protected native composite late %s corruption refuses a success report', async corruption => {
    const context = await compositeCodecFixture()
    const environment = await runtimeEnvironment()
    await expect(createConfiguredRotationProtection(environment).protect(context, async providers => {
      if (!providers) throw new Error('Expected pinned protection')
      await rotateCompositeCodec(context, providers)
      const identity = ['z', '9007199254741003']
      if (corruption === 'bytea') await client.query("UPDATE fixture_records SET payload=decode('00deadff','hex') WHERE bucket=$1 AND ordinal=$2", identity)
      if (corruption === 'array') await client.query('UPDATE fixture_records SET labels=$3 WHERE bucket=$1 AND ordinal=$2', [...identity, ['changed', null]])
      if (corruption === 'timestamp') await client.query("UPDATE fixture_records SET stamp=stamp+interval '1 microsecond' WHERE bucket=$1 AND ordinal=$2", identity)
      if (corruption === 'missing-row') await client.query('DELETE FROM fixture_records WHERE bucket=$1 AND ordinal=$2', identity)
      if (corruption === 'unavailable-key') await client.query('UPDATE fixture_records SET secret=$3 WHERE bucket=$1 AND ordinal=$2', [...identity, encryptWithAesGcm('unavailable-key-value', randomBytes(32).toString('base64')).value])
    })).rejects.toThrow('ROTATION_DATA_MISMATCH')
    const names = await readdir(environment.OM_ROTATION_TRUST_ROOT!)
    expect(names.some(name => name.endsWith('.report.json'))).toBe(false)
    const failure = JSON.parse(await readFile(join(environment.OM_ROTATION_TRUST_ROOT!, names.find(name => name.includes('.failure.'))!), 'utf8'))
    expect(failure).toMatchObject({ status: 'failed', errorCode: 'ROTATION_DATA_MISMATCH' })
  }, 60000)
})

test('timestamp canonicalization preserves microseconds and timezone equivalence', () => {
  expect(canonicalRotationTimestamp('2026-01-02 03:04:05.123456+01')).toBe('2026-01-02T02:04:05.123456Z')
  expect(canonicalRotationTimestamp(new Date('2026-01-02T03:04:05.123Z'))).toBe('2026-01-02T03:04:05.123000Z')
})

describe('assertFence SQL superuser exclusion', () => {
  const runFenceWithMock = async (writerRows: Array<{ rolname: string }>) => {
    registerEntityIds({ fixture: { FixtureRecord: 'test:record' } })
    const ddlQueries: string[] = []
    const writerQueries: string[] = []
    const execute = async (sql: string) => {
      if (sql.includes('pg_catalog.current_schemas(true)')) return [{ first: true, utf8: true }]
      if (sql.includes("current_setting('DateStyle')")) return [{ date_style: 'ISO, MDY', extra_float_digits: '1' }]
      if (sql.includes('SELECT rolsuper AS superuser')) return [{ visible: true, superuser: true }]
      if (sql.includes('datconnlimit::text')) return [{ connection_limit: '0' }]
      if (sql.includes("name='statement_timeout'")) return [{ statement_ms: '900000', lock_ms: '30000' }]
      if (sql.includes('FROM encryption_maps m')) return [{ count: '1', bytes: '100' }]
      if (sql.includes('to_regclass(?)::text AS present')) return [{ present: null }]
      if (sql.includes("has_database_privilege(r.oid,current_database(),'CREATE')")) {
        ddlQueries.push(sql)
        return []
      }
      if (sql.includes('to_regclass(?)::text AS name')) return [{ name: 'public.fixture_records' }]
      if (sql.includes("has_table_privilege(r.oid, ?::regclass")) {
        writerQueries.push(sql)
        return writerRows
      }
      if (sql.includes("relkind='r'")) return [{ supported: false }]
      return []
    }
    const entityManager = {
      execute,
      find: async () => [{ id: 'map-1', entityId: 'test:record', tenantId, organizationId: null, fieldsJson: [{ field: 'secret' }], isActive: true, deletedAt: null }],
      getMetadata: () => ({ getAll: () => [{ className: 'FixtureRecord', tableName: 'fixture_records', schema: 'public', primaryKeys: ['id'], properties: { id: { name: 'id', fieldNames: ['id'] }, secret: { name: 'secret', fieldNames: ['secret'] } } }] }),
      getConnection: () => ({ execute }),
    } as unknown as EntityManager
    const result = await createPostgresRotationDataset({
      context: { entityManager, tenantId, organizationId: null, systemScopedEntityIds: [] },
      providers: { kms: createDerivedKeyKmsService(targetSecret), previousKms: createDerivedKeyKmsService(sourceSecret) },
      backupDigest: 'digest',
      provider: 'test',
    }).catch((error: unknown) => error)
    return { result, ddlQueries, writerQueries }
  }

  test('excludes superuser login roles from the writer-privilege membership subquery just like the DDL fence', async () => {
    const { result, ddlQueries, writerQueries } = await runFenceWithMock([])
    expect(ddlQueries).toHaveLength(1)
    expect(writerQueries).toHaveLength(3)
    const superuserFilter = /EXISTS\s*\(\s*SELECT 1 FROM pg_roles l WHERE l\.rolcanlogin AND NOT l\.rolsuper AND l\.rolname <> current_user AND pg_has_role\(l\.oid,\s*r\.oid,\s*'MEMBER'\)\s*\)/
    expect(ddlQueries[0]).toMatch(superuserFilter)
    for (const writerQuery of writerQueries) expect(writerQuery).toMatch(superuserFilter)
    expect(result).toBeInstanceOf(Error)
    expect((result as Error).message).toContain('ROTATION_RELATION_UNSUPPORTED')
  })

  test('still throws ROTATION_WRITER_PRIVILEGES_PRESENT when the writer fence finds a matching role', async () => {
    const { result, writerQueries } = await runFenceWithMock([{ rolname: 'writer_role' }])
    expect(writerQueries).toHaveLength(1)
    expect(result).toBeInstanceOf(Error)
    expect((result as Error).message).toContain('ROTATION_WRITER_PRIVILEGES_PRESENT')
  })
})
