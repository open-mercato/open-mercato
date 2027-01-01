import { DefaultDataEngine, type DataEngine } from '@open-mercato/shared/lib/data/engine'
import { describe, it, expect, jest, beforeAll, beforeEach, afterAll, afterEach } from '@jest/globals'
import type { MikroORM as CoreMikroORM } from '@mikro-orm/core'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, unlinkSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join, resolve as resolvePath } from 'node:path'
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import type { StartedTestContainer } from 'testcontainers'
import { MikroORM, PostgreSqlDriver, type EntityManager } from '@mikro-orm/postgresql'
import { Migrator } from '@mikro-orm/migrations'
import { Migration20261218103000_audit_logs_recovery } from '../../migrations/Migration20261218103000_audit_logs_recovery'
import { ActionLogService } from '../actionLogService'
import { createCommandRecoveryPrivacyHandler } from '../../lib/commandRecoveryPrivacy'
import { createSafeRecoveryContracts } from '@open-mercato/shared/lib/commands/safe-recovery-contracts'
import { bindSafeRecoveryHook } from '@open-mercato/shared/lib/commands/safe-recovery-intent'
import { asValue, createContainer, InjectionMode } from 'awilix'
import { ActionLog, CommandRecoveryNamespace, CommandRecoveryOperation } from '../../data/entities'
import { AuditCommandOperationLedger } from '../commandOperationLedger'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { registerEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import { registerModules } from '@open-mercato/shared/lib/modules/registry'
import { CommandBus } from '@open-mercato/shared/lib/commands/command-bus'
import { registerCommand, commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { registerCommandInterceptors } from '@open-mercato/shared/lib/commands/command-interceptor-store'
import { canonicalizeSafeIntent } from '@open-mercato/shared/lib/commands/safe-recovery-contract'
import { createCommandRecoveryPurposeKeys } from '@open-mercato/shared/lib/commands/safe-recovery-keys'
import type { SafeRecoveryContract, SafeRecoveryInvocation } from '@open-mercato/shared/lib/commands/safe-recovery'
import type { RecoveryBinding } from '@open-mercato/shared/lib/commands/safe-recovery-ledger'
import { z } from 'zod'
import defaultEncryptionMaps from '../../encryption'

const recoveryPgConfigSchema = z.object({
  host: z.string().min(1),
  port: z.number().int().positive(),
  dbName: z.string().min(1),
  user: z.string().min(1),
  password: z.string().min(1),
  key: z.string().min(1),
})
type RecoveryPgConfig = z.infer<typeof recoveryPgConfigSchema>

const runPostgres = (process.env.OM_PG_INTEGRATION === '1' || Boolean(process.env.OM_RECOVERY_TEST_CONFIG)) && !process.env.OM_RECOVERY_RESTART_PROBE ? describe : describe.skip
const runRestartProbe = Boolean(process.env.OM_RECOVERY_TEST_CONFIG) && Boolean(process.env.OM_RECOVERY_RESTART_PROBE) ? describe : describe.skip


runRestartProbe('fresh-process legacy admission probe', () => {
  it('refuses protected tenantless execution after retirement', async () => {
    const config = recoveryPgConfigSchema.parse(JSON.parse(readFileSync(process.env.OM_RECOVERY_TEST_CONFIG!, 'utf8')))
    const probe = z.object({ commandId: z.string().min(1), tenantId: z.string().uuid(), organizationId: z.string().uuid(), namespaceId: z.string().uuid() }).parse(JSON.parse(process.env.OM_RECOVERY_RESTART_PROBE!))
    const orm = await MikroORM.init({ driver: PostgreSqlDriver, host: config.host, port: config.port, user: config.user, password: config.password, dbName: config.dbName, entities: [ActionLog, CommandRecoveryNamespace, CommandRecoveryOperation], pool: { min: 0, max: 2 } })
    try {
      registerEntityIds({ audit_logs: { action_log: 'audit_logs:action_log', command_recovery_operation: 'audit_logs:command_recovery_operation', command_recovery_namespace: 'audit_logs:command_recovery_namespace' } })
      registerModules([])
      const em = orm.em.fork()
      const kms = { isHealthy: () => true, async getTenantDek(id: string) { return { tenantId: id, key: config.key, fetchedAt: Date.now() } }, async createTenantDek() { return null } }
      const encryption = new TenantDataEncryptionService(em, { kms, isolatedKeyCache: true, defaultEncryptionMaps })
      const ledger = new AuditCommandOperationLedger(em, encryption)
      const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
      container.register({ em: asValue(em), tenantEncryptionService: asValue(encryption), commandOperationLedger: asValue(ledger), commandRecoveryContracts: asValue(createSafeRecoveryContracts([])), actionLogService: asValue({ async log() { return null } }) })
      container.register('dataEngine', asValue(new DefaultDataEngine(em, container)))
      const metadata = em.getMetadata(CommandRecoveryNamespace)
      const table = [metadata.schema ?? 'public', metadata.tableName].map((identifier) => em.getPlatform().quoteIdentifier(identifier)).join('.')
      expect(await em.execute(`select state from ${table} where id = ? and tenant_id = ? and organization_id = ?`, [probe.namespaceId, probe.tenantId, probe.organizationId])).toEqual([{ state: 'retired' }])
      let handled = 0
      registerCommand({ id: probe.commandId, execute() { handled += 1; return { handled } } })
      const ctx = { container, auth: null, tenantId: undefined, organizationScope: null, selectedOrganizationId: null, organizationIds: null }
      await expect(new CommandBus().execute(probe.commandId, { input: { tenantId: probe.tenantId, organizationId: probe.organizationId }, ctx })).rejects.toMatchObject({ reason: 'unsupported_scope', mutationStarted: false })
      expect(handled).toBe(0)
    } finally { commandRegistry.clear(); await orm.close(true) }
  })
})

runPostgres('recovery authority on an owned disposable PostgreSQL instance', () => {
  let postgres: StartedTestContainer | undefined
  let ownedTempDir: string | undefined
  let configPath = ''
  let activeConfig: RecoveryPgConfig
  const jestConfigPath = process.env.OM_RECOVERY_JEST_CONFIG ?? resolvePath(__dirname, '../../../../../jest.config.cjs')
  let first: CoreMikroORM<PostgreSqlDriver, EntityManager>
  let second: CoreMikroORM<PostgreSqlDriver, EntityManager>
  const tenantId = randomUUID()
  const organizationId = randomUUID()
  const commandId = 'test.safe.recovery'
  const actorId = randomUUID()
  const scope = { tenantId, organizationId }
  let writes = 0
  let emissions = 0
  let logFault = false
  let emitFault = false
  let revoked = false
  let atomic = false
  let replayAtomic = false
  let replayMode: 'execute' | 'undo' | 'redo' = 'execute'
  let replaySourceLogId: string | null = null
  let sourceAuthorizations = 0
  let handlerFault = false
  let twoStages = false
  let strongReceipt = false
  let publisherGateOrdinal: number | null = null
  let stageProofs = new Map<number, string>()
  let detachedPublisherWork: { start(): void; wait: Promise<void> } | undefined
  let historicalKeyMissing = false
  let rejectDispatchValidation = false
  let validationCalls = 0
  let handlerGate: { entered(): void; wait: Promise<void> } | undefined
  let publisherGate: { entered(): void; wait: Promise<void> } | undefined
  const bodySchema = z.object({ value: z.string() }).strict()
  const contract: SafeRecoveryContract = {
    id: 'test.safe', version: '1', normalizerVersion: '1', intentManifestVersion: '1', resultCodec: 'json/1', commandId, get mode() { return replayMode }, realm: 'fixture',
    isReady() { return true },
    async authorizeCurrent(invocation) {
      if (revoked) throw new Error('[internal] Test grant revoked')
      return { ...scope, realm: 'fixture', commandId, mode: replayMode, sourceLogId: replaySourceLogId,
        principal: { kind: 'user', subjectId: invocation.ctx.auth!.sub, credentialId: null, actorId: null, onBehalfOfId: null, delegationSource: null },
        contractId: this.id, contractVersion: this.version, normalizerVersion: this.normalizerVersion, intentManifestVersion: this.intentManifestVersion, resultCodec: this.resultCodec }
    },
    normalize(invocation) { return { body: bodySchema.parse(invocation.input) } },
    prepareInput(invocation) { return bodySchema.parse(invocation.input) },
    async authorizeMutation() {},
    validateResult(result) { if (replayMode === 'undo') return z.null().parse(result); return z.object({ value: z.string() }).strict().parse(result) },
    materialize({ invocation, pendingEffects }) { if (!pendingEffects.length) throw new Error('[internal] Missing captured fixture effect'); return pendingEffects.flatMap((pending, entry) => Array.from({ length: twoStages ? 2 : 1 }, (_value, offset) => ({ id: randomUUID(), entry, ordinal: entry * (twoStages ? 2 : 1) + offset, kind: offset === 0 ? 'domain_event' as const : 'query_index' as const, moduleId: 'test', codec: 'fixture/1', payload: { event: 'changed', id: pending.identifiers.id }, state: (offset === 0 ? invocation.ctx.bulkImport?.skipEvents : invocation.ctx.bulkImport?.skipReindex) ? 'suppressed' as const : 'not_started' as const, proofId: null }))) },
    validateStage(stage) { validationCalls += 1; if (rejectDispatchValidation && validationCalls > 1) throw new Error('[internal] Fixture codec temporarily unavailable'); if (stage.codec !== 'fixture/1') throw new Error('[internal] Unsupported fixture codec') },
    async publishStage(stage, ctx) { if (publisherGate && (publisherGateOrdinal === null || publisherGateOrdinal === stage.ordinal)) { publisherGate.entered(); await publisherGate.wait }; if (stage.ordinal === 0 && detachedPublisherWork) { const work = detachedPublisherWork; work.start(); void work.wait }; emissions += 1; if (stage.kind === 'query_index') { const payload = z.object({ event: z.literal('changed'), id: z.string().uuid() }).parse(stage.payload); await ctx.container.resolve<EntityManager>('em').execute('insert into recovery_fixture_projection (id, revisions) values (?, 1) on conflict (id) do update set revisions = recovery_fixture_projection.revisions + 1', [payload.id]) }; if (emitFault && (!twoStages || stage.ordinal === 1)) throw new Error('[internal] Opaque fixture publisher failure'); const proofId = stageProofs.get(stage.ordinal) ?? (strongReceipt ? randomUUID() : null); if (proofId) return { kind: 'quiescent', proofId } },
  }
  const privateConfig = (): RecoveryPgConfig => activeConfig
  const host = (orm: CoreMikroORM<PostgreSqlDriver, EntityManager>) => {
    const config = privateConfig()
    const kms = {
      isHealthy: () => true,
      async getTenantDek(id: string) { return { tenantId: id, key: config.key, fetchedAt: Date.now() } },
      async createTenantDek() { return null },
      commandRecoveryPurposeKeys: {
        async currentForIssuance() { return { keyId: 'fixture-key-1', algorithm: 'HMAC-SHA256' as const, canonicalizerVersion: '1' as const } },
        async compute(_scope: unknown, keyId: string, domain: string, bytes: string) { if (historicalKeyMissing || keyId !== 'fixture-key-1') throw new Error('[internal] Missing historical fixture key'); return createHmac('sha256', config.key).update(canonicalizeSafeIntent({ keyId, domain, bytes })).digest('hex') },
        async compare() { return false },
        async canRetainReferences() { return true },
      },
    }
    const em = orm.em.fork()
    const encryption = new TenantDataEncryptionService(em, { kms, isolatedKeyCache: true, defaultEncryptionMaps })
    const ledger = new AuditCommandOperationLedger(em, encryption)
    const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
    container.register({ em: asValue(em), tenantEncryptionService: asValue(encryption), commandOperationLedger: asValue(ledger), commandRecoveryPurposeKeys: asValue(createCommandRecoveryPurposeKeys(kms)), commandRecoveryContracts: asValue({ current: () => contract, historical: () => contract }), actionLogService: asValue({ async log() { if (logFault) throw new Error('[internal] Fixture audit fault'); return null } }) })
    container.register('dataEngine', asValue(new DefaultDataEngine(em, container)))
    const invocation: SafeRecoveryInvocation = { commandId, mode: replayMode, realm: 'fixture', sourceLogId: replaySourceLogId, input: { value: 'original' }, ctx: { container, auth: { sub: actorId, tenantId, orgId: organizationId }, organizationScope: null, selectedOrganizationId: organizationId, organizationIds: [organizationId] } }
    return { ledger, invocation }
  }
  const withRestrictedRegistry = async (failure: 'rls' | 'permission' | 'table', verify: (orm: CoreMikroORM<PostgreSqlDriver, EntityManager>, registryAdmin: CoreMikroORM<PostgreSqlDriver, EntityManager>) => Promise<void>) => {
    const config = privateConfig()
    if (!['127.0.0.1', 'localhost', '::1'].includes(config.host)) throw new Error('[internal] Restricted role fixture requires a disposable loopback database')
    const roleName = `recovery_subject_${randomUUID().replaceAll('-', '')}`
    const schemaName = roleName
    const metadata = first.em.getMetadata(CommandRecoveryNamespace)
    const quote = (identifier: string) => first.em.getPlatform().quoteIdentifier(identifier)
    const originalTable = `${quote(metadata.schema ?? 'public')}.${quote(metadata.tableName)}`
    const table = `${quote(schemaName)}.${quote(metadata.tableName)}`
    const maps = `${quote(schemaName)}.encryption_maps`
    const policyName = `recovery_hidden_${randomUUID().replaceAll('-', '')}`
    let restricted: CoreMikroORM<PostgreSqlDriver, EntityManager> | undefined
    let registryAdmin: CoreMikroORM<PostgreSqlDriver, EntityManager> | undefined
    let createdRole = false, createdSchema = false
    try {
      await first.em.execute(`create schema ${quote(schemaName)}`)
      createdSchema = true
      await first.em.execute(`create table ${table} (like ${originalTable} including all)`)
      await first.em.execute(`insert into ${table} select * from ${originalTable}`)
      await first.em.execute(`create table ${maps} (like public.encryption_maps including all)`)
      await first.em.execute(`insert into ${maps} select * from public.encryption_maps`)
      await first.em.execute(`create role ${quote(roleName)} nologin nosuperuser nobypassrls`)
      createdRole = true
      await first.em.execute(`grant usage on schema ${quote(schemaName)} to ${quote(roleName)}`)
      await first.em.execute(`grant select on table ${table}, ${maps} to ${quote(roleName)}`)
      if (failure === 'rls') {
        await first.em.execute(`alter table ${table} enable row level security`)
        await first.em.execute(`alter table ${table} force row level security`)
        await first.em.execute(`create policy ${quote(policyName)} on ${table} for select to ${quote(roleName)} using (false)`)
      }
      if (failure === 'permission') await first.em.execute(`revoke select on table ${table} from ${quote(roleName)}`)
      if (failure === 'table') await first.em.execute(`alter table ${table} rename to ${quote('recovery_hidden_registry')}`)
      const options = { driver: PostgreSqlDriver, host: config.host, port: config.port, user: config.user, password: config.password, dbName: config.dbName, schema: schemaName, entities: [ActionLog, CommandRecoveryNamespace, CommandRecoveryOperation], pool: { min: 1, max: 1 } }
      registryAdmin = await MikroORM.init(options)
      restricted = await MikroORM.init(options)
      expect(registryAdmin.em.getMetadata(CommandRecoveryNamespace).schema ?? registryAdmin.config.get('schema') ?? 'public').toBe(schemaName)
      expect(restricted.em.getMetadata(CommandRecoveryNamespace).schema ?? restricted.config.get('schema') ?? 'public').toBe(schemaName)
      await restricted.em.execute(`set session authorization ${quote(roleName)}`)
      const assertSubject = async () => {
        expect(await restricted!.em.execute('select current_user as name, rolsuper, rolbypassrls from pg_roles where rolname = current_user')).toEqual([{ name: roleName, rolsuper: false, rolbypassrls: false }])
      }
      await assertSubject()
      if (failure === 'rls') {
        expect(await restricted.em.execute(`select protected_writers from ${table}`)).toEqual([])
        expect(await first.em.execute(`select pg_get_userbyid(relowner) = ? as subject_owns_table from pg_class where oid = ?::regclass`, [roleName, `${schemaName}.${metadata.tableName}`])).toEqual([{ subject_owns_table: false }])
      }
      await verify(restricted, registryAdmin)
      await assertSubject()
    } finally {
      await restricted?.close(true)
      await registryAdmin?.close(true)
      if (createdSchema) await first.em.execute(`drop schema ${quote(schemaName)} cascade`)
      if (createdRole) {
        await first.em.execute(`drop owned by ${quote(roleName)}`)
        await first.em.execute(`drop role ${quote(roleName)}`)
      }
    }
  }
  const withRetirementProfile = async (hideOperations: boolean, verify: (subject: CoreMikroORM<PostgreSqlDriver, EntityManager>, admin: CoreMikroORM<PostgreSqlDriver, EntityManager>, tables: { namespace: string; operations: string }) => Promise<void>) => {
    const config = privateConfig()
    if (!['127.0.0.1', 'localhost', '::1'].includes(config.host)) throw new Error('[internal] Retirement fixture requires a disposable loopback database')
    const roleName = `recovery_retirement_${randomUUID().replaceAll('-', '')}`
    const schemaName = roleName
    const quote = (identifier: string) => first.em.getPlatform().quoteIdentifier(identifier)
    const tables = [first.em.getMetadata(CommandRecoveryNamespace).tableName, first.em.getMetadata(CommandRecoveryOperation).tableName, 'encryption_maps']
    let subject: CoreMikroORM<PostgreSqlDriver, EntityManager> | undefined
    let admin: CoreMikroORM<PostgreSqlDriver, EntityManager> | undefined
    let createdSchema = false, createdRole = false
    try {
      await first.em.execute(`create schema ${quote(schemaName)}`)
      createdSchema = true
      for (const table of tables) {
        await first.em.execute(`create table ${quote(schemaName)}.${quote(table)} (like public.${quote(table)} including all)`)
        await first.em.execute(`insert into ${quote(schemaName)}.${quote(table)} select * from public.${quote(table)}`)
      }
      await first.em.execute(`create role ${quote(roleName)} nologin nosuperuser nobypassrls`)
      createdRole = true
      await first.em.execute(`grant usage on schema ${quote(schemaName)} to ${quote(roleName)}`)
      await first.em.execute(`grant select, update on table ${quote(schemaName)}.${quote(tables[0])}, ${quote(schemaName)}.${quote(tables[1])} to ${quote(roleName)}`)
      await first.em.execute(`grant select on table ${quote(schemaName)}.encryption_maps to ${quote(roleName)}`)
      if (hideOperations) {
        const operations = `${quote(schemaName)}.${quote(tables[1])}`
        await first.em.execute(`alter table ${operations} enable row level security`)
        await first.em.execute(`alter table ${operations} force row level security`)
        await first.em.execute(`create policy ${quote('hidden_operations')} on ${operations} for select to ${quote(roleName)} using (false)`)
      }
      const options = { driver: PostgreSqlDriver, host: config.host, port: config.port, user: config.user, password: config.password, dbName: config.dbName, schema: schemaName, entities: [ActionLog, CommandRecoveryNamespace, CommandRecoveryOperation], pool: { min: 1, max: 1 } }
      admin = await MikroORM.init(options)
      subject = await MikroORM.init(options)
      await subject.em.execute(`set session authorization ${quote(roleName)}`)
      const checkSubject = async () => {
        expect(await subject!.em.execute('select current_user as name, session_user as session, rolsuper, rolbypassrls from pg_roles where rolname = current_user')).toEqual([{ name: roleName, session: roleName, rolsuper: false, rolbypassrls: false }])
        expect(await subject!.em.execute("select current_setting('row_security') as setting")).toEqual([{ setting: 'on' }])
      }
      await checkSubject()
      expect(subject.em.getMetadata(CommandRecoveryOperation).schema ?? subject.config.get('schema')).toBe(schemaName)
      expect(await first.em.execute('select pg_get_userbyid(relowner) = ? as owns_table from pg_class where oid = ?::regclass', [roleName, `${schemaName}.${tables[1]}`])).toEqual([{ owns_table: false }])
      await verify(subject, admin, { namespace: `${quote(schemaName)}.${quote(tables[0])}`, operations: `${quote(schemaName)}.${quote(tables[1])}` })
      await checkSubject()
    } finally {
      await subject?.close(true)
      await admin?.close(true)
      if (createdSchema) await first.em.execute(`drop schema ${quote(schemaName)} cascade`)
      if (createdRole) { await first.em.execute(`drop owned by ${quote(roleName)}`); await first.em.execute(`drop role ${quote(roleName)}`) }
    }
  }
  beforeAll(async () => {
    if (process.env.OM_RECOVERY_TEST_CONFIG) {
      configPath = process.env.OM_RECOVERY_TEST_CONFIG
      activeConfig = recoveryPgConfigSchema.parse(JSON.parse(readFileSync(configPath, 'utf8')))
    } else {
      const { GenericContainer, Wait } = await import('testcontainers')
      const dbName = `om_recovery_${randomUUID().replaceAll('-', '').slice(0, 12)}`
      postgres = await new GenericContainer('postgres:16-alpine')
        .withEnvironment({ POSTGRES_DB: dbName, POSTGRES_USER: 'recovery_test', POSTGRES_PASSWORD: 'recovery_test' })
        .withExposedPorts(5432)
        .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
        .start()
      activeConfig = {
        host: postgres.getHost(),
        port: postgres.getMappedPort(5432),
        dbName,
        user: 'recovery_test',
        password: 'recovery_test',
        key: randomBytes(32).toString('base64'),
      }
      ownedTempDir = mkdtempSync(join(tmpdir(), 'om-recovery-pg-'))
      configPath = join(ownedTempDir, 'config.json')
      writeFileSync(configPath, JSON.stringify(activeConfig), { mode: 0o600 })
    }
    const config = privateConfig()
    const connection = { driver: PostgreSqlDriver, host: config.host, port: config.port, user: config.user, password: config.password, dbName: config.dbName, pool: { min: 0, max: 2 } }
    const baseline = await MikroORM.init({ ...connection, entities: [ActionLog] })
    try { await baseline.schema.create() } finally { await baseline.close(true) }
    const options = { ...connection, entities: [ActionLog, CommandRecoveryNamespace, CommandRecoveryOperation], extensions: [Migrator], migrations: { migrationsList: [Migration20261218103000_audit_logs_recovery], tableName: 'recovery_test_migrations', snapshot: false } }
    first = await MikroORM.init(options)
    second = await MikroORM.init(options)
    await first.migrator.up()
    await first.em.getConnection().execute('create table recovery_fixture_writes (id uuid primary key default gen_random_uuid(), value text not null)')
    await first.em.execute('create table recovery_fixture_projection (id uuid primary key, revisions integer not null)')
    await first.em.getConnection().execute('create table encryption_maps (id uuid primary key default gen_random_uuid(), entity_id text, tenant_id uuid, organization_id uuid, fields_json jsonb, is_active boolean default true, deleted_at timestamptz, created_at timestamptz default now())')
    await first.em.getConnection().execute("insert into encryption_maps (entity_id, fields_json) values (?, ?)", ['audit_logs:command_recovery_operation', JSON.stringify(defaultEncryptionMaps.find((entry) => entry.entityId === 'audit_logs:command_recovery_operation')!.fields)])
    registerEntityIds({ audit_logs: { action_log: 'audit_logs:action_log', command_recovery_operation: 'audit_logs:command_recovery_operation', command_recovery_namespace: 'audit_logs:command_recovery_namespace' } })
    registerModules([])
  }, 120_000)
  beforeEach(async () => {
    writes = 0; emissions = 0; logFault = false; emitFault = false; revoked = false; atomic = false; replayAtomic = false; replayMode = 'execute'; replaySourceLogId = null; sourceAuthorizations = 0; handlerFault = false; twoStages = false; strongReceipt = false; publisherGateOrdinal = null; stageProofs = new Map(); detachedPublisherWork = undefined; historicalKeyMissing = false; rejectDispatchValidation = false; validationCalls = 0; handlerGate = undefined; publisherGate = undefined
    await first.em.fork().nativeDelete(ActionLog, {})
    await first.em.fork().nativeDelete(CommandRecoveryOperation, {})
    await first.em.fork().nativeDelete(CommandRecoveryNamespace, {})
    await first.em.fork().insert(CommandRecoveryNamespace, { ...scope, scopeKey: `${tenantId}:${organizationId}`, realm: 'fixture', state: 'active', generation: 1, protectedWriters: [{ commandId, mode: 'execute' }], payloadRetentionHours: 1, admissionCapacity: 32, createdAt: new Date(), updatedAt: new Date() })
    await first.em.getConnection().execute('truncate recovery_fixture_writes')
    await first.em.execute('truncate recovery_fixture_projection')
    registerCommand({ id: commandId, get atomicWrite() { return atomic }, get atomicReplay() { return replayAtomic }, replayAuthorization: { custom: true }, async authorizeReplay({ ctx }) { sourceAuthorizations += 1; expect(ctx.transactionalEm?.isInTransaction()).toBe(true); expect(ctx.container.resolve('em')).toBe(ctx.transactionalEm) }, async undo({ ctx }) { const deleted = await ctx.transactionalEm!.execute<{ id: string }[]>('delete from recovery_fixture_writes where value = ? returning id', ['original']); ctx.container.resolve<DataEngine>('dataEngine').markOrmEntityChange({ action: 'deleted', entity: { id: deleted[0].id }, identifiers: { id: deleted[0].id, tenantId, organizationId } }); if (handlerFault) throw new Error('[internal] Fixture undo failure') }, async execute(input: unknown, ctx) { const result = bodySchema.parse(input); const inserted = await (ctx.transactionalEm ?? ctx.container.resolve<EntityManager>('em')).execute<{ id: string }[]>('insert into recovery_fixture_writes (value) values (?) returning id', [result.value]); const engine = ctx.container.resolve<DataEngine>('dataEngine'); engine.markOrmEntityChange({ action: 'created', entity: { id: inserted[0].id, ...result }, identifiers: { id: inserted[0].id, tenantId, organizationId } }); await engine.flushOrmEntityChanges(); writes += 1; if (handlerGate) { handlerGate.entered(); await handlerGate.wait }; if (handlerFault) throw new Error('[internal] Fixture handler failed after its insert'); return result }, buildLog() { return { actionLabel: 'fixture' } } })
  })
  afterEach(() => { commandRegistry.clear(); registerCommandInterceptors([]) })
  afterAll(async () => {
    try {
      await second?.close(true)
      await first?.close(true)
    } finally {
      await postgres?.stop()
      if (ownedTempDir) rmSync(ownedTempDir, { recursive: true, force: true })
    }
  })

  it('exercises Migration20261218103000_audit_logs_recovery up/down/up while preserving pre-existing action_logs rows', async () => {
    const config = privateConfig()
    const boundaryDb = `om_recovery_mig_${randomUUID().replaceAll('-', '').slice(0, 12)}`
    const quote = (identifier: string) => first.em.getPlatform().quoteIdentifier(identifier)
    await first.em.getConnection().execute(`create database ${quote(boundaryDb)}`)
    let baselineOrm: CoreMikroORM<PostgreSqlDriver, EntityManager> | undefined
    let migrationOrm: CoreMikroORM<PostgreSqlDriver, EntityManager> | undefined
    try {
      const conn = { driver: PostgreSqlDriver, host: config.host, port: config.port, user: config.user, password: config.password, dbName: boundaryDb, pool: { min: 0, max: 2 } }
      baselineOrm = await MikroORM.init({ ...conn, entities: [ActionLog] })
      await baselineOrm.schema.create()
      const preservedId = randomUUID()
      await baselineOrm.em.fork().insert(ActionLog, {
        id: preservedId,
        tenantId,
        organizationId,
        actorUserId: actorId,
        commandId: 'preexisting.command',
        actionLabel: 'Pre-existing audit record',
        executionState: 'done',
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      await baselineOrm.close(true)
      baselineOrm = undefined

      migrationOrm = await MikroORM.init({
        ...conn,
        entities: [ActionLog, CommandRecoveryNamespace, CommandRecoveryOperation],
        extensions: [Migrator],
        migrations: { migrationsList: [Migration20261218103000_audit_logs_recovery], tableName: 'recovery_boundary_migrations', snapshot: false },
      })

      const tablePresence = async () => migrationOrm!.em.execute<Array<{ namespaces: string | null; operations: string | null }>>(
        `select to_regclass('public.audit_log_recovery_namespaces')::text as namespaces, to_regclass('public.audit_log_recovery_operations')::text as operations`,
      )
      const preservedAudit = async () => migrationOrm!.em.execute<Array<{ id: string; command_id: string; action_label: string }>>(
        `select id, command_id, action_label from public.action_logs where id = ?`,
        [preservedId],
      )

      expect(await tablePresence()).toEqual([{ namespaces: null, operations: null }])

      // First up: creates both recovery tables without altering pre-existing audit data.
      await migrationOrm.migrator.up()
      expect(await tablePresence()).toEqual([{
        namespaces: 'audit_log_recovery_namespaces',
        operations: 'audit_log_recovery_operations',
      }])
      expect(await preservedAudit()).toEqual([{ id: preservedId, command_id: 'preexisting.command', action_label: 'Pre-existing audit record' }])
      const insertedNamespaceId = randomUUID()
      await migrationOrm.em.fork().insert(CommandRecoveryNamespace, {
        id: insertedNamespaceId,
        tenantId,
        organizationId,
        scopeKey: `${tenantId}:${organizationId}`,
        realm: 'boundary-check',
        state: 'active',
        generation: 1,
        protectedWriters: [],
        payloadRetentionHours: 1,
        admissionCapacity: 8,
        createdAt: new Date(),
        updatedAt: new Date(),
      })

      // Down: drops both recovery tables cleanly and preserves pre-existing action_logs data.
      await migrationOrm.migrator.down()
      expect(await tablePresence()).toEqual([{ namespaces: null, operations: null }])
      expect(await preservedAudit()).toEqual([{ id: preservedId, command_id: 'preexisting.command', action_label: 'Pre-existing audit record' }])

      // Second up: cleanly recreates both tables and unique constraints while preserving action_logs.
      await migrationOrm.migrator.up()
      expect(await tablePresence()).toEqual([{
        namespaces: 'audit_log_recovery_namespaces',
        operations: 'audit_log_recovery_operations',
      }])
      expect(await preservedAudit()).toEqual([{ id: preservedId, command_id: 'preexisting.command', action_label: 'Pre-existing audit record' }])
      await migrationOrm.em.fork().insert(CommandRecoveryNamespace, {
        tenantId,
        organizationId,
        scopeKey: `${tenantId}:${organizationId}`,
        realm: 'boundary-check',
        state: 'active',
        generation: 1,
        protectedWriters: [],
        payloadRetentionHours: 1,
        admissionCapacity: 8,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
    } finally {
      await baselineOrm?.close(true)
      await migrationOrm?.close(true)
      await first.em.getConnection().execute(`drop database if exists ${quote(boundaryDb)}`)
    }
  }, 60_000)

  it('grants one winner across independent ORM clients and refuses the protected legacy path', async () => {
    const left = host(first), right = host(second), bus = new CommandBus()
    const identity = await bus.issueSafeOperation(left.invocation)
    const outcomes = await Promise.all([bus.executeSafeOperation(identity, left.invocation), bus.executeSafeOperation(identity, right.invocation)])
    expect(writes).toBe(1)
    expect(await first.em.getConnection().execute('select count(*)::int as count from recovery_fixture_writes')).toEqual([{ count: 1 }])
    expect(outcomes.some((outcome) => outcome.kind === 'completed')).toBe(true)
    await expect(bus.execute(commandId, { input: { value: 'again' }, ctx: left.invocation.ctx })).rejects.toMatchObject({ reason: 'migration_required' })
    expect(writes).toBe(1)
  })

  it('keeps post-domain audit failure fenced after loss of every process-local recovery store', async () => {
    const left = host(first), bus = new CommandBus()
    const identity = await bus.issueSafeOperation(left.invocation)
    logFault = true
    expect((await bus.executeSafeOperation(identity, left.invocation)).kind).toBe('unknown')
    const restarted = host(second)
    logFault = false
    expect((await new CommandBus().executeSafeOperation(identity, restarted.invocation)).kind).toBe('unknown')
    expect(writes).toBe(1)
  })

  it('never retries an opaque publisher failure after a durable dispatch grant', async () => {
    const left = host(first), bus = new CommandBus()
    const identity = await bus.issueSafeOperation(left.invocation)
    emitFault = true
    expect(await bus.executeSafeOperation(identity, left.invocation)).toMatchObject({ kind: 'unknown', phase: 'delivery' })
    emitFault = false
    expect(await new CommandBus().reconcileSafeOperation(identity, host(second).invocation)).toMatchObject({ kind: 'unknown', phase: 'delivery' })
    expect(emissions).toBe(1)
    expect(writes).toBe(1)
  })

  it('binds original non-body intent and applies current read authorization before completed result disclosure', async () => {
    const left = host(first), bus = new CommandBus()
    left.invocation.ctx.request = new Request('http://localhost/fixture', { headers: { 'x-om-ext-optimistic-lock-expected-updated-at': '2026-12-18T00:00:00.000Z' } })
    const identity = await bus.issueSafeOperation(left.invocation)
    expect((await bus.executeSafeOperation(identity, left.invocation)).kind).toBe('completed')
    expect((await bus.executeSafeOperation(identity, left.invocation)).kind).toBe('completed')
    left.invocation.ctx.request = new Request('http://localhost/fixture', { headers: { 'x-om-ext-optimistic-lock-expected-updated-at': '2026-12-18T00:00:01.000Z' } })
    await expect(bus.inspectSafeOperation(identity, left.invocation)).rejects.toMatchObject({ reason: 'identity_mismatch' })
    revoked = true
    await expect(bus.inspectSafeOperation(identity, left.invocation)).rejects.toThrow('Test grant revoked')
    expect(writes).toBe(1)
  })

  it('requires proof plus opaque revision for a new attempt after acknowledged owned rollback', async () => {
    atomic = true; handlerFault = true
    const left = host(first), bus = new CommandBus()
    const identity = await bus.issueSafeOperation(left.invocation)
    const outcome = await bus.executeSafeOperation(identity, left.invocation)
    expect(outcome.kind).toBe('rolled_back')
    expect(await first.em.execute('select count(*)::int as count from recovery_fixture_writes')).toEqual([{ count: 0 }])
    expect((await bus.executeSafeOperation(identity, left.invocation)).kind).toBe('rolled_back')
    if (outcome.kind !== 'rolled_back') throw new Error('[internal] Missing fixture rollback proof')
    await expect(bus.retrySafeOperation(identity, left.invocation, outcome.proofId, 'stale-revision')).rejects.toMatchObject({ reason: 'proof_invalid' })
    handlerFault = false
    expect(await bus.retrySafeOperation(identity, left.invocation, outcome.proofId, outcome.expectedRevision)).toMatchObject({ kind: 'completed', attempt: 2 })
    expect(await first.em.execute('select count(*)::int as count from recovery_fixture_writes')).toEqual([{ count: 1 }])
    expect((await left.ledger.read(scope, identity)).evidence.attemptHistory).toEqual([{ attempt: 1, proofId: outcome.proofId, revision: outcome.expectedRevision }])
  })

  it('retains the first local receipt when a later publisher throws', async () => {
    twoStages = true; emitFault = true
    const left = host(first), bus = new CommandBus()
    const identity = await bus.issueSafeOperation(left.invocation)
    expect(await bus.executeSafeOperation(identity, left.invocation)).toMatchObject({ kind: 'unknown', phase: 'delivery' })
    const operation = await left.ledger.read(scope, identity)
    expect(operation.evidence.stages.map((stage) => stage.state)).toEqual(['publisher_returned', 'unknown'])
    emitFault = false
    await bus.reconcileSafeOperation(identity, host(second).invocation)
    expect(emissions).toBe(2)
    expect(await first.em.execute('select revisions from recovery_fixture_projection')).toEqual([{ revisions: 1 }])
  })

  it('does not erase local-return effects without quiescence proof and fences completed retired identities', async () => {
    const left = host(first), bus = new CommandBus()
    const identity = await bus.issueSafeOperation(left.invocation)
    expect((await bus.executeSafeOperation(identity, left.invocation)).kind).toBe('completed')
    await left.ledger.beginRetirement(scope, identity.namespaceId)
    expect(await left.ledger.finishRetirement(scope, identity.namespaceId)).toBe(false)
  })

  it('returns retired refusal before historical key lookup only after proven quiescence', async () => {
    strongReceipt = true
    const left = host(first), bus = new CommandBus()
    const identity = await bus.issueSafeOperation(left.invocation)
    await bus.executeSafeOperation(identity, left.invocation)
    await left.ledger.beginRetirement(scope, identity.namespaceId)
    expect(await left.ledger.finishRetirement(scope, identity.namespaceId)).toBe(true)
    historicalKeyMissing = true
    await expect(bus.inspectSafeOperation(identity, left.invocation)).rejects.toMatchObject({ reason: 'namespace_retired', status: 410 })
  })

  it('refuses foreign actor/scope and missing historical key before disclosing completed state', async () => {
    const left = host(first), bus = new CommandBus()
    const identity = await bus.issueSafeOperation(left.invocation)
    await bus.executeSafeOperation(identity, left.invocation)
    const foreign = { ...left.invocation, ctx: { ...left.invocation.ctx, selectedOrganizationId: randomUUID() } }
    await expect(bus.inspectSafeOperation(identity, foreign)).rejects.toMatchObject({ reason: 'unsupported_scope' })
    const actor = { ...left.invocation, ctx: { ...left.invocation.ctx, auth: { ...left.invocation.ctx.auth!, sub: 'other-user' } } }
    await expect(bus.inspectSafeOperation(identity, actor)).rejects.toMatchObject({ reason: 'identity_mismatch' })
    historicalKeyMissing = true
    await expect(bus.inspectSafeOperation(identity, left.invocation)).rejects.toMatchObject({ reason: 'historical_key_missing', status: 503 })
  })

  it('retries only proven pre-invocation rejection and never publishes before the grant', async () => {
    rejectDispatchValidation = true
    const left = host(first), bus = new CommandBus()
    const identity = await bus.issueSafeOperation(left.invocation)
    expect(await bus.executeSafeOperation(identity, left.invocation)).toMatchObject({ kind: 'unverifiable', commit: 'proven' })
    expect(emissions).toBe(0)
    expect((await left.ledger.read(scope, identity)).evidence.stages[0]).toMatchObject({ state: 'not_dispatched' })
    rejectDispatchValidation = false
    expect((await bus.reconcileSafeOperation(identity, host(second).invocation)).kind).toBe('completed')
    expect(emissions).toBe(1)
    expect(writes).toBe(1)
  })

  it('serializes R1 behind the actual owned domain transaction', async () => {
    atomic = true
    let release!: () => void
    let entered!: () => void
    const started = new Promise<void>((resolve) => { entered = resolve })
    handlerGate = { entered, wait: new Promise<void>((resolve) => { release = resolve }) }
    const left = host(first), bus = new CommandBus()
    const identity = await bus.issueSafeOperation(left.invocation)
    const execution = bus.executeSafeOperation(identity, left.invocation)
    await started
    const retirement = host(second).ledger.beginRetirement(scope, identity.namespaceId)
    try {
      let observed = false
      for (let attempt = 0; attempt < 50; attempt += 1) {
        const rows = await first.em.execute<{ waiting: boolean }[]>("select exists(select 1 from pg_stat_activity where datname=current_database() and wait_event_type='Lock' and query like '%audit_log_recovery_namespaces%') as waiting")
        if (rows[0].waiting) { observed = true; break }
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      expect(observed).toBe(true)
    } finally { release(); await execution; await retirement }
    expect(await first.em.execute('select count(*)::int as count from recovery_fixture_writes')).toEqual([{ count: 1 }])
    expect(await left.ledger.finishRetirement(scope, identity.namespaceId)).toBe(true)
  })

  it('keeps R2 blocked for a pre-R1 publisher and fences its late checkpoint', async () => {
    let release!: () => void
    let entered!: () => void
    const started = new Promise<void>((resolve) => { entered = resolve })
    publisherGate = { entered, wait: new Promise<void>((resolve) => { release = resolve }) }
    const left = host(first), bus = new CommandBus()
    const identity = await bus.issueSafeOperation(left.invocation)
    const execution = bus.executeSafeOperation(identity, left.invocation)
    await started
    try {
      await host(second).ledger.beginRetirement(scope, identity.namespaceId)
      expect(await left.ledger.finishRetirement(scope, identity.namespaceId)).toBe(false)
    } finally { release() }
    expect(await execution).toMatchObject({ kind: 'unknown', phase: 'delivery' })
    expect(await left.ledger.finishRetirement(scope, identity.namespaceId)).toBe(false)
    expect(emissions).toBe(1)
  })

  it('preserves arbitrary legacy r1-like IDs outside the protected writer set', async () => {
    const left = host(first), bus = new CommandBus()
    let legacyWrites = 0
    registerCommand({ id: 'test.unmigrated', execute() { legacyWrites += 1; return { value: 'legacy' } } })
    const operationId = `r1.${randomUUID()}`
    await bus.execute('test.unmigrated', { input: {}, ctx: left.invocation.ctx, operationId })
    await bus.execute('test.unmigrated', { input: {}, ctx: left.invocation.ctx, operationId })
    expect(legacyWrites).toBe(1)
  })

  it.each([false, true])('keeps a durable no-retry fence after an actual process exits after a domain write (atomic=%s)', async (ownedAtomic) => {
    atomic = ownedAtomic
    const left = host(first), bus = new CommandBus()
    const identity = await bus.issueSafeOperation(left.invocation)
    const scenario = join(dirname(configPath), 'child-case.json')
    writeFileSync(scenario, JSON.stringify({ ...scope, actorId, identity, atomic: ownedAtomic }), { mode: 0o600 })
    let childPid: number | undefined
    let timedOut = false
    let childOutput = ''
    try {
      const code = await new Promise<number | null>((resolve, reject) => {
        const child = spawn(process.execPath, [process.argv[1], '--config', jestConfigPath, '--runInBand', '--watch=false', '--runTestsByPath', join(__dirname, 'fixtures/command-recovery-crash-worker.test.ts')], { env: { ...process.env, OM_RECOVERY_TEST_CONFIG: configPath, OM_RECOVERY_CHILD_CASE: scenario }, stdio: ['ignore', 'pipe', 'pipe'] })
        childPid = child.pid
        const capture = (chunk: Buffer) => { childOutput = (childOutput + chunk.toString()).slice(-16000) }
        child.stdout?.on('data', capture)
        child.stderr?.on('data', capture)
        const timeout = setTimeout(() => { timedOut = true; child.kill('SIGKILL') }, 45000)
        child.once('error', (error) => { clearTimeout(timeout); reject(error) })
        child.once('close', (exitCode) => { clearTimeout(timeout); resolve(exitCode) })
      })
      expect(timedOut).toBe(false)
      expect({ code, ...(code === 79 ? {} : { childOutput }) }).toEqual({ code: 79 })
      expect(childPid).toBeDefined()
    } finally { unlinkSync(scenario) }
    expect(await new CommandBus().executeSafeOperation(identity, host(second).invocation)).toMatchObject({ kind: 'unknown', phase: 'domain' })
    const rows = await first.em.execute<{ count: number }[]>('select count(*)::int as count from recovery_fixture_writes')
    expect(rows[0].count).toBe(ownedAtomic ? 0 : 1)
    expect(writes).toBe(0)
  }, 60000)

  it.each(['undo', 'redo'] as const)('shares actual %s source claims, domain writes and durable recovery proof in one owned transaction', async (mode) => {
    replayMode = mode; replayAtomic = true
    const left = host(first), bus = new CommandBus()
    const root = left.invocation.ctx.container.resolve<EntityManager>('em')
    const history = new ActionLogService(root, left.invocation.ctx.container.resolve<TenantDataEncryptionService>('tenantEncryptionService'))
    left.invocation.ctx.container.register('actionLogService', asValue(history))
    const source = await history.log({ tenantId, organizationId, actorUserId: actorId, commandId, actionLabel: 'fixture', resourceKind: 'test.fixture', resourceId: randomUUID(), undoToken: 'fixture-only-undo-token', commandPayload: { value: 'original' } })
    if (!source) throw new Error('[internal] Fixture source log was not persisted')
    replaySourceLogId = source.id
    left.invocation.sourceLogId = source.id
    if (mode === 'redo') await root.nativeUpdate(ActionLog, { id: source.id }, { executionState: 'undone' })
    else await root.execute('insert into recovery_fixture_writes (value) values (?)', ['original'])
    await root.nativeUpdate(CommandRecoveryNamespace, { ...scope, realm: 'fixture' }, { protectedWriters: [{ commandId, mode }] })
    const identity = await bus.issueSafeOperation(left.invocation)
    handlerFault = true
    const rolledBack = await bus.executeSafeOperation(identity, left.invocation)
    expect(rolledBack.kind).toBe('rolled_back')
    expect(await root.execute('select execution_state from action_logs where id = ?', [source.id])).toEqual([{ execution_state: mode === 'redo' ? 'undone' : 'done' }])
    if (rolledBack.kind !== 'rolled_back') throw new Error('[internal] Missing replay rollback proof')
    handlerFault = false
    expect((await bus.retrySafeOperation(identity, left.invocation, rolledBack.proofId, rolledBack.expectedRevision)).kind).toBe('completed')
    expect(await root.execute('select execution_state from action_logs where id = ?', [source.id])).toEqual([{ execution_state: mode === 'redo' ? 'redone' : 'undone' }])
    expect((await bus.executeSafeOperation(identity, left.invocation)).kind).toBe('completed')
    expect(sourceAuthorizations).toBe(2)
    expect(await root.execute('select count(*)::int as count from recovery_fixture_writes')).toEqual([{ count: mode === 'redo' ? 1 : 0 }])
  })

  it('uses the actual owned EM for a bound mutation guard and does not repeat it on completed lookup', async () => {
    atomic = true
    const left = host(first), bus = new CommandBus()
    let guards = 0
    left.invocation.ctx.beforeTransactionalWrite = bindSafeRecoveryHook(async (em: EntityManager, input?: unknown) => {
      guards += 1
      expect(em.isInTransaction()).toBe(true)
      expect(bodySchema.parse(input).value).toBe('original')
    }, { id: 'fixture.guard', version: '1', parameters: { expected: 'original' } })
    const identity = await bus.issueSafeOperation(left.invocation)
    expect((await bus.executeSafeOperation(identity, left.invocation)).kind).toBe('completed')
    expect((await bus.executeSafeOperation(identity, left.invocation)).kind).toBe('completed')
    expect(guards).toBe(1)
  })

  it('preserves actual commit proof after the commit acknowledgement is lost', async () => {
    atomic = true
    const left = host(first), bus = new CommandBus()
    const identity = await bus.issueSafeOperation(left.invocation)
    const domainRoot = first.em.fork()
    const transaction = domainRoot.fork()
    const commit = transaction.commit.bind(transaction)
    const commitFailure = jest.spyOn(transaction, 'commit').mockImplementation(async () => { await commit(); throw new Error('[internal] Fixture lost commit acknowledgement') })
    const fork = jest.spyOn(domainRoot, 'fork').mockReturnValue(transaction)
    left.invocation.ctx.container.register('em', asValue(domainRoot))
    try { expect(await bus.executeSafeOperation(identity, left.invocation)).toMatchObject({ kind: 'unknown', phase: 'domain' }) } finally { fork.mockRestore(); commitFailure.mockRestore() }
    expect(await first.em.execute('select count(*)::int as count from recovery_fixture_writes')).toEqual([{ count: 1 }])
    expect((await bus.executeSafeOperation(identity, host(second).invocation)).kind).toBe('committed_tail')
    expect((await bus.reconcileSafeOperation(identity, host(second).invocation)).kind).toBe('completed')
    expect(writes).toBe(1)
  })

  it('keeps missing new-admission policy from hiding existing results and expires results without reopening execution', async () => {
    const left = host(first), bus = new CommandBus()
    const identity = await bus.issueSafeOperation(left.invocation)
    expect((await bus.executeSafeOperation(identity, left.invocation)).kind).toBe('completed')
    await first.em.fork().nativeUpdate(CommandRecoveryNamespace, { ...scope, realm: 'fixture' }, { payloadRetentionHours: null, admissionCapacity: null })
    expect((await bus.inspectSafeOperation(identity, left.invocation)).kind).toBe('completed')
    await expect(bus.issueSafeOperation(left.invocation)).rejects.toMatchObject({ reason: 'retention_unconfigured' })
    await first.em.fork().nativeUpdate(CommandRecoveryOperation, { ...scope, namespaceId: identity.namespaceId, operationId: identity.operationId }, { payloadExpiresAt: new Date(0) })
    expect(await bus.inspectSafeOperation(identity, left.invocation)).toMatchObject({ kind: 'result_expired' })
    expect(await bus.executeSafeOperation(identity, left.invocation)).toMatchObject({ kind: 'result_expired' })
    expect(writes).toBe(1)
    expect((await left.ledger.read(scope, identity)).evidence.result).toEqual({ value: 'original' })
  })

  it('reports a privacy blocker for unresolved encrypted evidence without erasing or claiming quiescence', async () => {
    const left = host(first), bus = new CommandBus()
    const identity = await bus.issueSafeOperation(left.invocation)
    const privacy = createCommandRecoveryPrivacyHandler(first.em.fork())
    const result = await privacy.postErase({ scope, mode: 'hard_delete', subjects: [], touchedRefs: [], deletedRefs: [], anonymizedRefs: [], filesToDelete: [] }, { dryRun: false, mode: 'hard_delete' })
    expect(result.blockers).toEqual([expect.objectContaining({ table: 'audit_log_recovery_operations', canFallbackAnonymize: false })])
    expect((await left.ledger.read(scope, identity)).state).toBe('issued_unattempted')
  })

  it('records only a bounded quiescence proof after R1 and never recreates erased payload from a late callback', async () => {
    strongReceipt = true
    let release!: () => void
    let entered!: () => void
    const started = new Promise<void>((resolve) => { entered = resolve })
    publisherGate = { entered, wait: new Promise<void>((resolve) => { release = resolve }) }
    const left = host(first), bus = new CommandBus()
    const identity = await bus.issueSafeOperation(left.invocation)
    const execution = bus.executeSafeOperation(identity, left.invocation)
    await started
    const granted = await left.ledger.read(scope, identity)
    try {
      await host(second).ledger.beginRetirement(scope, identity.namespaceId)
      expect(await left.ledger.finishRetirement(scope, identity.namespaceId)).toBe(false)
    } finally { release() }
    expect(await execution).toMatchObject({ kind: 'unknown', phase: 'delivery' })
    expect(await left.ledger.finishRetirement(scope, identity.namespaceId)).toBe(true)
    await expect(left.ledger.recordRetiringQuiescence(scope, granted, randomUUID())).rejects.toThrow('no retiring dispatch authority')
    expect(await first.em.execute('select evidence_json from audit_log_recovery_operations where operation_id = ?', [identity.operationId])).toEqual([{ evidence_json: null }])
    await expect(bus.inspectSafeOperation(identity, left.invocation)).rejects.toMatchObject({ reason: 'namespace_retired' })
  })

  it('captures real engine marks before durable transfer and preserves immutable suppression decisions', async () => {
    const left = host(first), bus = new CommandBus()
    left.invocation.ctx.bulkImport = { skipEvents: true }
    const identity = await bus.issueSafeOperation(left.invocation)
    expect((await bus.executeSafeOperation(identity, left.invocation)).kind).toBe('completed')
    expect((await left.ledger.read(scope, identity)).evidence.stages[0].state).toBe('suppressed')
    expect(emissions).toBe(0)
    expect(left.invocation.ctx.container.resolve<DataEngine>('dataEngine').snapshotPendingOrmEntityChanges?.()).toEqual([])
    left.invocation.ctx.bulkImport = { skipEvents: false }
    await expect(bus.reconcileSafeOperation(identity, left.invocation)).rejects.toMatchObject({ reason: 'identity_mismatch' })
    expect(emissions).toBe(0)
  })

  it('reports active only while this process actually tracks the acquired owner', async () => {
    let release!: () => void
    let entered!: () => void
    const started = new Promise<void>((resolve) => { entered = resolve })
    handlerGate = { entered, wait: new Promise<void>((resolve) => { release = resolve }) }
    const left = host(first), bus = new CommandBus()
    const identity = await bus.issueSafeOperation(left.invocation)
    const execution = bus.executeSafeOperation(identity, left.invocation)
    await started
    try { expect(await bus.executeSafeOperation(identity, host(second).invocation)).toMatchObject({ kind: 'active', attempt: 1 }) } finally { release(); await execution }
    expect((await bus.inspectSafeOperation(identity, left.invocation)).kind).toBe('completed')
    expect(writes).toBe(1)
  })

  it('never invokes a handler after losing the actual committed reservation acknowledgement', async () => {
    const left = host(first), bus = new CommandBus()
    const identity = await bus.issueSafeOperation(left.invocation)
    const acquire = left.ledger.acquire.bind(left.ledger)
    const fault = jest.spyOn(left.ledger, 'acquire').mockImplementation(async (...args) => { await acquire(...args); throw new Error('[internal] Fixture lost reservation acknowledgement') })
    try { expect(await bus.executeSafeOperation(identity, left.invocation)).toMatchObject({ kind: 'unknown', phase: 'domain' }) } finally { fault.mockRestore() }
    expect(await bus.executeSafeOperation(identity, host(second).invocation)).toMatchObject({ kind: 'unknown', phase: 'domain' })
    expect(writes).toBe(0)
    expect((await left.ledger.read(scope, identity)).state).toBe('reserved')
  })

  it('does not publish after losing a reconciliation claim acknowledgement', async () => {
    rejectDispatchValidation = true
    const left = host(first), bus = new CommandBus()
    const identity = await bus.issueSafeOperation(left.invocation)
    await bus.executeSafeOperation(identity, left.invocation)
    rejectDispatchValidation = false
    const claim = left.ledger.claimReconciliation.bind(left.ledger)
    const fault = jest.spyOn(left.ledger, 'claimReconciliation').mockImplementation(async (...args) => { await claim(...args); throw new Error('[internal] Fixture lost reconciliation acknowledgement') })
    try { expect(await bus.reconcileSafeOperation(identity, left.invocation)).toMatchObject({ kind: 'unverifiable', commit: 'proven' }) } finally { fault.mockRestore() }
    await bus.reconcileSafeOperation(identity, host(second).invocation)
    expect(emissions).toBe(0)
    expect(writes).toBe(1)
  })

  it('serializes competing reconcilers after proven pre-invocation rejection', async () => {
    rejectDispatchValidation = true
    const left = host(first), bus = new CommandBus()
    const identity = await bus.issueSafeOperation(left.invocation)
    await bus.executeSafeOperation(identity, left.invocation)
    rejectDispatchValidation = false
    const results = await Promise.all([bus.reconcileSafeOperation(identity, left.invocation), new CommandBus().reconcileSafeOperation(identity, host(second).invocation)])
    expect(results.some((result) => result.kind === 'completed')).toBe(true)
    expect(emissions).toBe(1)
    expect(writes).toBe(1)
  })

  it('maps a ledger outage before authority to a sanitized unavailable refusal and leaves issuance unattempted', async () => {
    const left = host(first), bus = new CommandBus()
    const identity = await bus.issueSafeOperation(left.invocation)
    const fault = jest.spyOn(left.ledger, 'readMetadata').mockRejectedValue(new Error('[internal] Fixture ledger unavailable'))
    try { await expect(bus.executeSafeOperation(identity, left.invocation)).rejects.toMatchObject({ reason: 'ledger_unavailable', status: 503, mutationStarted: false }) } finally { fault.mockRestore() }
    expect((await left.ledger.read(scope, identity)).state).toBe('issued_unattempted')
    expect(writes).toBe(0)
  })

  it('fences acquired owners at R1 and refuses R2 while ownership is unresolved', async () => {
    const left = host(first), bus = new CommandBus()
    const identity = await bus.issueSafeOperation(left.invocation)
    const issued = await left.ledger.read(scope, identity)
    const acquired = await left.ledger.acquire(scope, identity, issued.revision)
    await host(second).ledger.beginRetirement(scope, identity.namespaceId)
    await expect(left.ledger.transition(scope, acquired.operation, 'executing', acquired.operation.evidence)).rejects.toMatchObject({ reason: 'namespace_retiring' })
    expect(await left.ledger.finishRetirement(scope, identity.namespaceId)).toBe(false)
    await expect(left.ledger.acquire(scope, identity, acquired.operation.revision)).rejects.toMatchObject({ reason: 'namespace_retiring' })
  })

  it('keeps null-organization namespaces separate from concrete organization scopes in actual SQL', async () => {
    const left = host(first)
    const nullScope = { tenantId, organizationId: null }
    await first.em.fork().insert(CommandRecoveryNamespace, { ...nullScope, scopeKey: `${tenantId}:-`, realm: 'fixture', state: 'active', generation: 1, protectedWriters: [{ commandId, mode: 'execute' }], payloadRetentionHours: 1, admissionCapacity: 32, createdAt: new Date(), updatedAt: new Date() })
    const binding = { ...await contract.authorizeCurrent(left.invocation), ...nullScope }
    const issued = await left.ledger.issue(binding, 'fixture-key-1', async () => 'a'.repeat(64), { binding, intent: { value: 'null-org' }, stages: [], attemptHistory: [] })
    expect((await host(second).ledger.read(nullScope, issued.identity)).evidence.intent).toEqual({ value: 'null-org' })
    await expect(left.ledger.read(scope, issued.identity)).rejects.toMatchObject({ reason: 'unsupported_host' })
    await expect(left.ledger.assertLegacyWriteAllowed(nullScope, commandId, 'execute')).rejects.toMatchObject({ reason: 'migration_required' })
    expect(await first.em.fork().count(CommandRecoveryOperation, { ...nullScope, namespaceId: issued.identity.namespaceId })).toBe(1)
    expect(await first.em.fork().count(CommandRecoveryOperation, scope)).toBe(0)
  })

  it('refuses safe ambient and section admission before issuing authority or invoking the existing handler', async () => {
    const left = host(first), bus = new CommandBus()
    await expect(bus.issueSafeOperation({ ...left.invocation, ctx: { ...left.invocation.ctx, transactionalEm: first.em.fork() } })).rejects.toMatchObject({ reason: 'unsupported_ambient', mutationStarted: false })
    await expect(bus.issueSafeOperation({ ...left.invocation, ctx: { ...left.invocation.ctx, crudFormSectionTargetVersionRequired: true } })).rejects.toMatchObject({ reason: 'unsupported_contract', mutationStarted: false })
    expect(await first.em.fork().count(CommandRecoveryOperation, scope)).toBe(0)
    expect(writes).toBe(0)
  })

  it('blocks new issuance at capacity without hiding or preventing the existing admitted attempt', async () => {
    const left = host(first), bus = new CommandBus()
    const identity = await bus.issueSafeOperation(left.invocation)
    await first.em.fork().nativeUpdate(CommandRecoveryNamespace, { ...scope, realm: 'fixture' }, { admissionCapacity: 1 })
    await expect(bus.issueSafeOperation(left.invocation)).rejects.toMatchObject({ reason: 'capacity_exhausted' })
    expect((await bus.executeSafeOperation(identity, left.invocation)).kind).toBe('completed')
    expect((await bus.inspectSafeOperation(identity, host(second).invocation)).kind).toBe('completed')
    expect(writes).toBe(1)
  })

  it('uses the recorded contract for completed reads but refuses fresh execution under a changed execution tuple', async () => {
    const left = host(first), bus = new CommandBus()
    const completed = await bus.issueSafeOperation(left.invocation)
    const unattempted = await bus.issueSafeOperation(left.invocation)
    expect((await bus.executeSafeOperation(completed, left.invocation)).kind).toBe('completed')
    const next = { ...contract, version: '2', normalizerVersion: '2', intentManifestVersion: '2', resultCodec: 'json/2' }
    left.invocation.ctx.container.register('commandRecoveryContracts', asValue(createSafeRecoveryContracts([{ contract, current: false }, { contract: next, current: true }])))
    expect((await bus.inspectSafeOperation(completed, left.invocation)).kind).toBe('completed')
    await expect(bus.executeSafeOperation(unattempted, left.invocation)).rejects.toMatchObject({ reason: 'protocol_unready', mutationStarted: false })
    expect((await left.ledger.read(scope, unattempted)).attempt).toBe(0)
    expect(writes).toBe(1)
  })

  it.each([false, true])('requires every invoked stage proof before erasure when a later stage returns strongly after R1 (earlierStrong=%s)', async (earlierStrong) => {
    twoStages = true
    publisherGateOrdinal = 1
    const secondProof = `fixture-receipt:stage-B:${randomUUID()}`
    stageProofs.set(1, secondProof)
    if (earlierStrong) stageProofs.set(0, `fixture-receipt:stage-A:${randomUUID()}`)
    let releaseSecond!: () => void
    let releaseBackground!: () => void
    let enteredSecond!: () => void
    let backgroundStarted = false
    const secondStarted = new Promise<void>((resolve) => { enteredSecond = resolve })
    const background = new Promise<void>((resolve) => { releaseBackground = resolve })
    if (!earlierStrong) detachedPublisherWork = { start() { backgroundStarted = true }, wait: background }
    publisherGate = { entered: enteredSecond, wait: new Promise<void>((resolve) => { releaseSecond = resolve }) }
    const left = host(first), bus = new CommandBus()
    const identity = await bus.issueSafeOperation(left.invocation)
    const execution = bus.executeSafeOperation(identity, left.invocation)
    try {
      await secondStarted
      expect((await left.ledger.read(scope, identity)).evidence.stages[0]).toMatchObject({ state: 'publisher_returned', proofId: stageProofs.get(0) ?? null })
      await host(second).ledger.beginRetirement(scope, identity.namespaceId)
      expect(await left.ledger.finishRetirement(scope, identity.namespaceId)).toBe(false)
      releaseSecond()
      expect(await execution).toMatchObject({ kind: 'unknown', phase: 'delivery' })
      const late = await left.ledger.read(scope, identity)
      const stored = await first.em.execute<{ quiescence_proof_id: string; evidence_json: unknown }[]>('select quiescence_proof_id, evidence_json from audit_log_recovery_operations where operation_id = ?', [identity.operationId])
      expect(await left.ledger.finishRetirement(scope, identity.namespaceId)).toBe(earlierStrong)
      expect(late).toMatchObject({ state: 'outcome_unknown', owner: null, dispatchStageId: late.evidence.stages[1].id, quiescenceProofId: secondProof })
      expect(stored[0].quiescence_proof_id).not.toContain(secondProof)
      expect(stored[0].evidence_json).not.toBeNull()
      if (!earlierStrong) {
        expect(backgroundStarted).toBe(true)
        releaseBackground()
        await background
        expect(await left.ledger.finishRetirement(scope, identity.namespaceId)).toBe(false)
      }
    } finally { releaseSecond(); releaseBackground(); await background; await execution }
  })

  it.each(['issuance', 'execution'])('refuses an actual underlying ambient EM transaction before %s with no context markers', async (phase) => {
    const left = host(first), bus = new CommandBus()
    const identity = phase === 'execution' ? await bus.issueSafeOperation(left.invocation) : null
    const em = left.invocation.ctx.container.resolve<EntityManager>('em')
    await em.begin()
    try {
      expect(left.invocation.ctx.transactionalEm).toBeUndefined()
      expect(left.invocation.ctx.transactionLifetime).toBeUndefined()
      const attempt = identity ? bus.executeSafeOperation(identity, left.invocation) : bus.issueSafeOperation(left.invocation)
      await expect(attempt).rejects.toMatchObject({ reason: 'unsupported_ambient', mutationStarted: false })
      expect(writes).toBe(0)
      expect(emissions).toBe(0)
      expect(await second.em.fork().count(CommandRecoveryOperation, scope)).toBe(identity ? 1 : 0)
      if (identity) expect(await host(second).ledger.read(scope, identity)).toMatchObject({ state: 'issued_unattempted', attempt: 0, owner: null })
    } finally { await em.rollback() }
  })

  it('keeps current-authorized intent-bound completed and unknown inspection available during retirement without new authority', async () => {
    const left = host(first), bus = new CommandBus()
    const completed = await bus.issueSafeOperation(left.invocation)
    await bus.executeSafeOperation(completed, left.invocation)
    const unknown = await bus.issueSafeOperation(left.invocation)
    emitFault = true
    await bus.executeSafeOperation(unknown, left.invocation)
    emitFault = false
    const unattempted = await bus.issueSafeOperation(left.invocation)
    rejectDispatchValidation = true
    validationCalls = 0
    const tail = await bus.issueSafeOperation(left.invocation)
    expect(await bus.executeSafeOperation(tail, left.invocation)).toMatchObject({ kind: 'unverifiable', commit: 'proven' })
    rejectDispatchValidation = false
    await left.ledger.beginRetirement(scope, completed.namespaceId)
    expect(await bus.inspectSafeOperation(completed, left.invocation)).toMatchObject({ kind: 'completed', result: { value: 'original' } })
    expect(await bus.inspectSafeOperation(unknown, left.invocation)).toMatchObject({ kind: 'unknown', phase: 'delivery' })
    const foreign = { ...left.invocation, ctx: { ...left.invocation.ctx, auth: { ...left.invocation.ctx.auth!, sub: 'other-user' } } }
    await expect(bus.inspectSafeOperation(completed, foreign)).rejects.toMatchObject({ reason: 'identity_mismatch' })
    await expect(bus.inspectSafeOperation(unknown, { ...left.invocation, input: { value: 'changed' } })).rejects.toMatchObject({ reason: 'identity_mismatch' })
    const beforeWrites = writes, beforeEmissions = emissions
    await expect(bus.executeSafeOperation(unattempted, left.invocation)).rejects.toMatchObject({ reason: 'namespace_retiring' })
    await expect(bus.reconcileSafeOperation(tail, left.invocation)).rejects.toMatchObject({ reason: 'namespace_retiring' })
    expect(await left.ledger.read(scope, unattempted)).toMatchObject({ state: 'issued_unattempted', attempt: 0 })
    expect(writes).toBe(beforeWrites)
    expect(emissions).toBe(beforeEmissions)
  })

  it('refuses a protected legacy writer with missing trusted tenant context before preparation even when input has a target tenant', async () => {
    const left = host(first), bus = new CommandBus()
    let prepared = 0, handled = 0
    const protectedCommand = 'test.protected.missing-context'
    await first.em.fork().nativeUpdate(CommandRecoveryNamespace, { ...scope, realm: 'fixture' }, { protectedWriters: [{ commandId: protectedCommand, mode: 'execute' }] })
    registerCommand({ id: protectedCommand, async prepare() { prepared += 1; return {} }, async execute() { handled += 1; return { prepared, handled } } })
    const ctx = { ...left.invocation.ctx, auth: null, tenantId: undefined, organizationScope: null, selectedOrganizationId: null, organizationIds: null }
    await expect(bus.execute(protectedCommand, { input: { tenantId, organizationId, value: 'original' }, ctx })).rejects.toMatchObject({ reason: 'unsupported_scope', mutationStarted: false, status: 409 })
    expect(prepared).toBe(0)
    expect(handled).toBe(0)
    expect(writes).toBe(0)
    expect(await first.em.fork().count(CommandRecoveryOperation, scope)).toBe(0)
  })

  it('preserves unmigrated scoped writers and tenantless legacy hosts without the ledger', async () => {
    const left = host(first), bus = new CommandBus()
    let handled = 0
    registerCommand({ id: 'test.unmigrated.scoped', execute() { handled += 1; return { value: 'legacy' } } })
    await bus.execute('test.unmigrated.scoped', { input: {}, ctx: left.invocation.ctx })
    const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
    const ctx = { ...left.invocation.ctx, container, auth: null, tenantId: undefined, organizationScope: null, selectedOrganizationId: null, organizationIds: null }
    await bus.execute('test.unmigrated.scoped', { input: {}, ctx })
    expect(handled).toBe(2)
  })

  it('preserves tenantless unprotected commands on a ledger host and keeps protection mode-specific', async () => {
    const left = host(first), bus = new CommandBus()
    let handled = 0
    registerCommand({ id: 'test.unprotected.tenantless', execute() { handled += 1; return { value: 'legacy' } } })
    const ctx = { ...left.invocation.ctx, auth: null, tenantId: undefined, organizationScope: null, selectedOrganizationId: null, organizationIds: null }
    await bus.execute('test.unprotected.tenantless', { input: {}, ctx })
    expect(handled).toBe(1)
    await expect(left.ledger.assertLegacyWriteAllowed(scope, commandId, 'undo')).resolves.toBeUndefined()
    await expect(left.ledger.assertLegacyWriteAllowed(scope, commandId, 'execute')).rejects.toMatchObject({ reason: 'migration_required' })
  })

  it.each(['initializing', 'active', 'retiring', 'retired'] as const)('keeps missing-scope protection in %s with an empty safe-contract registry', async (state) => {
    const left = host(first), bus = new CommandBus()
    const protectedCommand = `test.f3.lifecycle.${state}`
    let prepared = 0, handled = 0, intercepted = 0
    registerCommandInterceptors([{ moduleId: 'test', interceptors: [{ id: 'test.f3.before', targetCommand: protectedCommand, async beforeExecute() { intercepted += 1; return { ok: true } } }] }])
    await first.em.fork().nativeUpdate(CommandRecoveryNamespace, { ...scope, realm: 'fixture' }, { state, protectedWriters: [{ commandId: protectedCommand, mode: 'execute' }] })
    left.invocation.ctx.container.register('commandRecoveryContracts', asValue(createSafeRecoveryContracts([])))
    registerCommand({ id: protectedCommand, async prepare() { prepared += 1; return {} }, execute() { handled += 1; return { prepared, handled } } })
    const ctx = { ...left.invocation.ctx, auth: null, tenantId: undefined, organizationScope: null, selectedOrganizationId: null, organizationIds: null }
    await expect(bus.execute(protectedCommand, { input: { tenantId, organizationId }, ctx })).rejects.toMatchObject({ reason: 'unsupported_scope', mutationStarted: false, status: 409 })
    expect({ prepared, handled, intercepted, emissions, writes }).toEqual({ prepared: 0, handled: 0, intercepted: 0, emissions: 0, writes: 0 })
  })

  it('keeps protected command and mode pairs inseparable during scoped legacy admission', async () => {
    const left = host(first)
    await first.em.fork().nativeUpdate(CommandRecoveryNamespace, { ...scope, realm: 'fixture' }, { protectedWriters: [{ commandId: 'test.f3.pair.a', mode: 'execute' }, { commandId: 'test.f3.pair.b', mode: 'undo' }] })
    await expect(left.ledger.assertLegacyWriteAllowed(scope, 'test.f3.pair.a', 'undo')).resolves.toBeUndefined()
    await expect(left.ledger.assertLegacyWriteAllowed(scope, 'test.f3.pair.a', 'execute')).rejects.toMatchObject({ reason: 'migration_required' })
    await expect(left.ledger.assertLegacyWriteAllowed(scope, 'test.f3.pair.b', 'undo')).rejects.toMatchObject({ reason: 'migration_required' })
  })

  it.each(['exact', 'other-tenant', 'other-organization', 'null-organization'] as const)('retains the exact known-scope slice for %s legacy admission', async (variant) => {
    const left = host(first), bus = new CommandBus()
    const protectedCommand = `test.f3.scope.${variant}`
    let handled = 0
    await first.em.fork().nativeUpdate(CommandRecoveryNamespace, { ...scope, realm: 'fixture' }, { protectedWriters: [{ commandId: protectedCommand, mode: 'execute' }] })
    registerCommand({ id: protectedCommand, execute() { handled += 1; return { value: 'legacy' } } })
    const ctx = { ...left.invocation.ctx, auth: { ...left.invocation.ctx.auth!, tenantId: variant === 'other-tenant' ? randomUUID() : tenantId }, selectedOrganizationId: variant === 'null-organization' ? null : variant === 'other-organization' ? randomUUID() : organizationId }
    if (variant === 'exact') await expect(bus.execute(protectedCommand, { input: {}, ctx })).rejects.toMatchObject({ reason: 'migration_required', mutationStarted: false })
    else await bus.execute(protectedCommand, { input: {}, ctx })
    expect(handled).toBe(variant === 'exact' ? 0 : 1)
  })

  it.each(['empty-tenant', 'malformed-tenant', 'malformed-organization', 'missing-tenant-malformed-organization'] as const)('refuses supplied %s on an unprotected command without treating it as absent scope', async (variant) => {
    const left = host(first), bus = new CommandBus()
    const unprotectedCommand = `test.f3.invalid.${variant}`
    let prepared = 0, handled = 0
    registerCommand({ id: unprotectedCommand, async prepare() { prepared += 1; return {} }, execute() { handled += 1; return { prepared, handled } } })
    const ctx = { ...left.invocation.ctx, auth: variant === 'missing-tenant-malformed-organization' ? null : { ...left.invocation.ctx.auth!, tenantId: variant === 'empty-tenant' ? '' : variant === 'malformed-tenant' ? 'invalid-uuid' : tenantId }, selectedOrganizationId: variant === 'malformed-organization' || variant === 'missing-tenant-malformed-organization' ? 'invalid-uuid' : organizationId }
    await expect(bus.execute(unprotectedCommand, { input: {}, ctx })).rejects.toMatchObject({ reason: 'unsupported_scope', mutationStarted: false })
    expect({ prepared, handled }).toEqual({ prepared: 0, handled: 0 })
  })

  it.each(['known', 'missing'] as const)('refuses a real non-owner RLS-hidden protection for %s scope', async (branch) => {
    await withRestrictedRegistry('rls', async (restricted, registryAdmin) => {
      const left = host(restricted), bus = new CommandBus()
      const protectedCommand = `test.f3.rls.${branch}`
      let prepared = 0, handled = 0, intercepted = 0
      registerCommandInterceptors([{ moduleId: 'test', interceptors: [{ id: 'test.f3.before', targetCommand: protectedCommand, async beforeExecute() { intercepted += 1; return { ok: true } } }] }])
      await registryAdmin.em.fork().nativeUpdate(CommandRecoveryNamespace, { ...scope, realm: 'fixture' }, { protectedWriters: [{ commandId: protectedCommand, mode: 'execute' }] })
      const privateTable = [registryAdmin.config.get('schema')!, registryAdmin.em.getMetadata(CommandRecoveryNamespace).tableName].map((identifier) => registryAdmin.em.getPlatform().quoteIdentifier(identifier)).join('.')
      expect(await registryAdmin.em.execute(`select protected_writers from ${privateTable} where tenant_id = ? and organization_id = ?`, [tenantId, organizationId])).toEqual([{ protected_writers: [{ commandId: protectedCommand, mode: 'execute' }] }])
      registerCommand({ id: protectedCommand, async prepare() { prepared += 1; return {} }, execute() { handled += 1; return { prepared, handled } } })
      const ctx = branch === 'known' ? left.invocation.ctx : { ...left.invocation.ctx, auth: null, tenantId: undefined, organizationScope: null, selectedOrganizationId: null, organizationIds: null }
      await expect(bus.execute(protectedCommand, { input: {}, ctx })).rejects.toMatchObject({ reason: 'ledger_unavailable', status: 503, mutationStarted: false })
      expect({ prepared, handled, intercepted, emissions, writes }).toEqual({ prepared: 0, handled: 0, intercepted: 0, emissions: 0, writes: 0 })
      expect(await restricted.em.execute("select current_setting('row_security') as setting")).toEqual([{ setting: 'on' }])
    })
  })

  it.each([['known', 'permission'], ['missing', 'permission'], ['known', 'table'], ['missing', 'table']] as const)('sanitizes %s-scope real registry %s errors before legacy preparation', async (branch, failure) => {
    await withRestrictedRegistry(failure, async (restricted) => {
      const left = host(restricted), bus = new CommandBus()
      const unprotectedCommand = `test.f3.failure.${branch}.${failure}`
      let prepared = 0, handled = 0, intercepted = 0
      registerCommandInterceptors([{ moduleId: 'test', interceptors: [{ id: 'test.f3.before', targetCommand: unprotectedCommand, async beforeExecute() { intercepted += 1; return { ok: true } } }] }])
      registerCommand({ id: unprotectedCommand, async prepare() { prepared += 1; return {} }, execute() { handled += 1; return { prepared, handled } } })
      const ctx = branch === 'known' ? left.invocation.ctx : { ...left.invocation.ctx, auth: null, tenantId: undefined, organizationScope: null, selectedOrganizationId: null, organizationIds: null }
      const refusal = await bus.execute(unprotectedCommand, { input: {}, ctx }).then(() => null, (error: unknown) => error)
      expect(refusal).toMatchObject({ reason: failure === 'table' ? 'schema_unready' : 'ledger_unavailable', status: 503, mutationStarted: false })
      expect(refusal).toBeInstanceOf(Error)
      if (refusal instanceof Error) expect(refusal.message).not.toMatch(/permission denied|relation .* does not exist|select |protected_writers/i)
      expect({ prepared, handled, intercepted, emissions, writes }).toEqual({ prepared: 0, handled: 0, intercepted: 0, emissions: 0, writes: 0 })
      expect(await restricted.em.execute("select current_setting('row_security') as setting")).toEqual([{ setting: 'on' }])
    })
  })

  it.each([false, true])('isolates known-scope completeness from the actual caller transaction on refusal=%s', async (refuse) => {
    const left = host(first)
    const em = left.invocation.ctx.container.resolve<EntityManager>('em')
    await em.begin()
    try {
      const before = await em.execute("select current_setting('row_security') as setting, txid_current()::text as transaction_id")
      const admission = left.ledger.assertLegacyWriteAllowed(scope, refuse ? commandId : 'test.f3.isolation.unprotected', 'execute')
      if (refuse) await expect(admission).rejects.toMatchObject({ reason: 'migration_required' })
      else await expect(admission).resolves.toBeUndefined()
      expect(em.isInTransaction()).toBe(true)
      expect(await em.execute("select current_setting('row_security') as setting, txid_current()::text as transaction_id")).toEqual(before)
      expect(await second.em.execute("select current_setting('row_security') as setting")).toEqual([{ setting: 'on' }])
    } finally { await em.rollback() }
  })

  it('demonstrates that a tenantless negative admission snapshot cannot drain an already-admitted caller or its publisher', async () => {
    const left = host(first), bus = new CommandBus()
    const legacyCommand = 'test.f3.cutover.already-admitted'
    let preparationEntered!: () => void, releasePreparation!: () => void, releasePublisher!: () => void
    const entered = new Promise<void>((resolve) => { preparationEntered = resolve })
    const preparation = new Promise<void>((resolve) => { releasePreparation = resolve })
    const publisher = new Promise<void>((resolve) => { releasePublisher = resolve })
    let handled = 0, publisherSettled = false
    let publisherWork: Promise<void> | undefined
    registerCommand({ id: legacyCommand, async prepare() { preparationEntered(); await preparation; return {} }, execute() { handled += 1; publisherWork = publisher.then(() => { publisherSettled = true }); return { handled } } })
    const ctx = { ...left.invocation.ctx, auth: null, tenantId: undefined, organizationScope: null, selectedOrganizationId: null, organizationIds: null }
    const admitted = bus.execute(legacyCommand, { input: {}, ctx })
    try {
      await Promise.race([entered, admitted.then(() => { throw new Error('[internal] Legacy call completed before fixture preparation') })])
      await first.em.fork().nativeUpdate(CommandRecoveryNamespace, { ...scope, realm: 'fixture' }, { protectedWriters: [{ commandId: legacyCommand, mode: 'execute' }] })
      expect(handled).toBe(0)
      releasePreparation()
      await admitted
      expect(handled).toBe(1)
      expect(publisherSettled).toBe(false)
      releasePublisher()
      await publisherWork
      expect(publisherSettled).toBe(true)
    } finally {
      releasePreparation()
      releasePublisher()
      await admitted.catch(() => undefined)
      await publisherWork
    }
  })

  it('refuses disabled-transaction admission before SET LOCAL or a namespace read', async () => {
    const left = host(first), bus = new CommandBus()
    const originalEm = left.invocation.ctx.container.resolve<EntityManager>('em')
    const disabledEm = originalEm.fork({ clear: true, useContext: false, keepTransactionContext: false, disableTransactions: true })
    const encryption = left.invocation.ctx.container.resolve<TenantDataEncryptionService>('tenantEncryptionService')
    const ledger = new AuditCommandOperationLedger(disabledEm, encryption)
    left.invocation.ctx.container.register({ em: asValue(disabledEm), commandOperationLedger: asValue(ledger) })
    const connection = disabledEm.getConnection('write')
    const execute = connection.execute.bind(connection)
    let admissionQueries = 0, prepared = 0, handled = 0
    const spy = jest.spyOn(connection, 'execute').mockImplementation(async (query, params, method, transaction, loggerContext) => {
      if (typeof query === 'string' && (query.toLowerCase().includes('row_security') || query.includes(disabledEm.getMetadata(CommandRecoveryNamespace).tableName))) admissionQueries += 1
      return execute(query, params, method, transaction, loggerContext)
    })
    registerCommand({ id: 'test.f3.disabled-transactions', async prepare() { prepared += 1; return {} }, execute() { handled += 1; return { prepared, handled } } })
    try {
      await expect(bus.execute('test.f3.disabled-transactions', { input: {}, ctx: left.invocation.ctx })).rejects.toMatchObject({ reason: 'ledger_unavailable', status: 503, mutationStarted: false })
      expect({ admissionQueries, prepared, handled, emissions, writes }).toEqual({ admissionQueries: 0, prepared: 0, handled: 0, emissions: 0, writes: 0 })
    } finally { spy.mockRestore() }
  })

  it('keeps host protection command and mode pairs inseparable with unresolved scope', async () => {
    const left = host(first)
    await first.em.fork().nativeUpdate(CommandRecoveryNamespace, { ...scope, realm: 'fixture' }, { protectedWriters: [{ commandId: 'test.f3.host-pair.a', mode: 'execute' }, { commandId: 'test.f3.host-pair.b', mode: 'undo' }] })
    await expect(left.ledger.assertLegacyWriteAllowed(null, 'test.f3.host-pair.a', 'undo')).resolves.toBeUndefined()
    await expect(left.ledger.assertLegacyWriteAllowed(null, 'test.f3.host-pair.a', 'execute')).rejects.toMatchObject({ reason: 'unsupported_scope' })
    await expect(left.ledger.assertLegacyWriteAllowed(null, 'test.f3.host-pair.b', 'undo')).rejects.toMatchObject({ reason: 'unsupported_scope' })
  })

  it('preserves actual tenantless legacy execute when only another mode is protected', async () => {
    const left = host(first), bus = new CommandBus()
    const legacyCommand = 'test.f3.host-mode.execute'
    let handled = 0
    await first.em.fork().nativeUpdate(CommandRecoveryNamespace, { ...scope, realm: 'fixture' }, { protectedWriters: [{ commandId: legacyCommand, mode: 'undo' }] })
    registerCommand({ id: legacyCommand, execute() { handled += 1; return { handled } } })
    const ctx = { ...left.invocation.ctx, auth: null, tenantId: undefined, organizationScope: null, selectedOrganizationId: null, organizationIds: null }
    await bus.execute(legacyCommand, { input: {}, ctx })
    expect(handled).toBe(1)
  })

  it.each([false, true])('isolates missing-scope completeness from the actual caller transaction on refusal=%s', async (refuse) => {
    const left = host(first), bus = new CommandBus()
    const em = left.invocation.ctx.container.resolve<EntityManager>('em')
    const legacyCommand = `test.f3.host-isolation.${refuse}`
    let prepared = 0, handled = 0
    if (refuse) await first.em.fork().nativeUpdate(CommandRecoveryNamespace, { ...scope, realm: 'fixture' }, { protectedWriters: [{ commandId: legacyCommand, mode: 'execute' }] })
    registerCommand({ id: legacyCommand, async prepare() { prepared += 1; return {} }, execute() { handled += 1; return { prepared, handled } } })
    const ctx = { ...left.invocation.ctx, auth: null, tenantId: undefined, organizationScope: null, selectedOrganizationId: null, organizationIds: null }
    await em.begin()
    try {
      const before = await em.execute("select current_setting('row_security') as setting, txid_current()::text as transaction_id")
      const admission = bus.execute(legacyCommand, { input: {}, ctx })
      if (refuse) await expect(admission).rejects.toMatchObject({ reason: 'unsupported_scope', mutationStarted: false })
      else await admission
      expect({ prepared, handled }).toEqual({ prepared: refuse ? 0 : 1, handled: refuse ? 0 : 1 })
      expect(em.isInTransaction()).toBe(true)
      expect(await em.execute("select current_setting('row_security') as setting, txid_current()::text as transaction_id")).toEqual(before)
      expect(await second.em.execute("select current_setting('row_security') as setting")).toEqual([{ setting: 'on' }])
    } finally { await em.rollback() }
  })

  it.each([{ decodedRows: [] }, { decodedRows: [{}] }, { decodedRows: [{ registered: null }] }, { decodedRows: [{ registered: 'false' }] }])('refuses malformed host predicate driver results before legacy preparation: %j', async ({ decodedRows }) => {
    const left = host(first), bus = new CommandBus()
    const legacyCommand = 'test.f3.host-result-shape'
    const em = left.invocation.ctx.container.resolve<EntityManager>('em')
    const connection = em.getConnection('write')
    const execute = connection.execute.bind(connection)
    let prepared = 0, handled = 0, intercepted = 0, injectedResults = 0
    registerCommandInterceptors([{ moduleId: 'test', interceptors: [{ id: 'test.f3.result-shape.before', targetCommand: legacyCommand, async beforeExecute() { intercepted += 1; return { ok: true } } }] }])
    registerCommand({ id: legacyCommand, async prepare() { prepared += 1; return {} }, execute() { handled += 1; return { prepared, handled } } })
    const spy = jest.spyOn(connection, 'execute').mockImplementation(async (query, params, method, transaction, loggerContext) => {
      if (typeof query === 'string' && query.startsWith('select exists (select 1 from ') && query.includes('protected_writers @>')) {
        injectedResults += 1
        return decodedRows
      }
      return execute(query, params, method, transaction, loggerContext)
    })
    try {
      const ctx = { ...left.invocation.ctx, auth: null, tenantId: undefined, organizationScope: null, selectedOrganizationId: null, organizationIds: null }
      await expect(bus.execute(legacyCommand, { input: {}, ctx })).rejects.toMatchObject({ reason: 'ledger_unavailable', status: 503, mutationStarted: false })
      expect(injectedResults).toBe(1)
      expect({ prepared, handled, intercepted, emissions, writes }).toEqual({ prepared: 0, handled: 0, intercepted: 0, emissions: 0, writes: 0 })
    } finally { spy.mockRestore() }
  })

  it('preserves retired host protection through a fresh ORM client with no safe contracts', async () => {
    const left = host(first), bus = new CommandBus()
    const identity = await bus.issueSafeOperation(left.invocation)
    await left.ledger.beginRetirement(scope, identity.namespaceId)
    expect(await left.ledger.finishRetirement(scope, identity.namespaceId)).toBe(true)
    const config = privateConfig()
    const fresh = await MikroORM.init({ driver: PostgreSqlDriver, host: config.host, port: config.port, user: config.user, password: config.password, dbName: config.dbName, entities: [ActionLog, CommandRecoveryNamespace, CommandRecoveryOperation], pool: { min: 0, max: 2 } })
    try {
      const restarted = host(fresh)
      restarted.invocation.ctx.container.register('commandRecoveryContracts', asValue(createSafeRecoveryContracts([])))
      const ctx = { ...restarted.invocation.ctx, auth: null, tenantId: undefined, organizationScope: null, selectedOrganizationId: null, organizationIds: null }
      await expect(new CommandBus().execute(commandId, { input: { value: 'original' }, ctx })).rejects.toMatchObject({ reason: 'unsupported_scope', mutationStarted: false })
      expect({ writes, emissions }).toEqual({ writes: 0, emissions: 0 })
    } finally { await fresh.close(true) }
  })

  it.each(['known', 'missing'] as const)('sanitizes an actual cancelled %s-scope metadata query before preparation', async (branch) => {
    const config = privateConfig()
    if (!['127.0.0.1', 'localhost', '::1'].includes(config.host)) throw new Error('[internal] Cancellation requires a disposable loopback fixture')
    const lookupOrm = await MikroORM.init({ driver: PostgreSqlDriver, host: config.host, port: config.port, user: config.user, password: config.password, dbName: config.dbName, entities: [ActionLog, CommandRecoveryNamespace, CommandRecoveryOperation], pool: { min: 1, max: 1 } })
    const profile = `recovery_cancel_${randomUUID().replaceAll('-', '')}`
    const locker = first.em.fork()
    let admission: Promise<unknown> | undefined
    let backendPid = 0
    const metadata = first.em.getMetadata(CommandRecoveryNamespace)
    const table = [metadata.schema ?? 'public', metadata.tableName].map((identifier) => first.em.getPlatform().quoteIdentifier(identifier)).join('.')
    const cancelOwnedQuery = () => second.em.execute<{ cancelled: boolean }[]>('select pg_cancel_backend(pid) as cancelled from pg_stat_activity where pid = ? and datname = ? and application_name = ? and query like ? and wait_event_type = ?', [backendPid, config.dbName, profile, `%${metadata.tableName}%`, 'Lock'])
    try {
      await lookupOrm.em.execute("select set_config('application_name', ?, false), set_config('statement_timeout', '3000', false)", [profile])
      backendPid = (await lookupOrm.em.execute<{ pid: number }[]>('select pg_backend_pid() as pid'))[0].pid
      await locker.begin()
      await locker.execute(`lock table ${table} in access exclusive mode`)
      const left = host(lookupOrm), bus = new CommandBus()
      const legacyCommand = `test.f3.query-cancel.${branch}`
      let prepared = 0, handled = 0, intercepted = 0
      registerCommandInterceptors([{ moduleId: 'test', interceptors: [{ id: 'test.f3.query-cancel.before', targetCommand: legacyCommand, async beforeExecute() { intercepted += 1; return { ok: true } } }] }])
      registerCommand({ id: legacyCommand, async prepare() { prepared += 1; return {} }, execute() { handled += 1; return { prepared, handled } } })
      const ctx = branch === 'known' ? left.invocation.ctx : { ...left.invocation.ctx, auth: null, tenantId: undefined, organizationScope: null, selectedOrganizationId: null, organizationIds: null }
      admission = bus.execute(legacyCommand, { input: {}, ctx }).then((result) => result, (error: unknown) => error)
      let waiting = false
      for (let attempt = 0; attempt < 60 && !waiting; attempt += 1) {
        const rows = await second.em.execute<{ pid: number }[]>('select pid from pg_stat_activity where pid = ? and datname = ? and application_name = ? and query like ? and wait_event_type = ?', [backendPid, config.dbName, profile, `%${metadata.tableName}%`, 'Lock'])
        waiting = rows.length === 1
        if (!waiting) await new Promise((resolve) => setTimeout(resolve, 20))
      }
      expect(waiting).toBe(true)
      expect(await cancelOwnedQuery()).toEqual([{ cancelled: true }])
      const refusal = await admission
      expect(refusal).toMatchObject({ reason: 'ledger_unavailable', status: 503, mutationStarted: false })
      if (refusal instanceof Error) expect(refusal.message).not.toMatch(/canceling statement|select |protected_writers/i)
      expect({ prepared, handled, intercepted, emissions, writes }).toEqual({ prepared: 0, handled: 0, intercepted: 0, emissions: 0, writes: 0 })
      expect(await lookupOrm.em.execute("select current_setting('row_security') as setting")).toEqual([{ setting: 'on' }])
    } finally {
      if (backendPid) await cancelOwnedQuery()
      if (locker.isInTransaction()) await locker.rollback()
      await admission
      await lookupOrm.close(true)
    }
  })

  it('rehearses stop and drain before registration across an admitted domain and real publisher', async () => {
    const left = host(first), bus = new CommandBus()
    const legacyCommand = 'test.f3.cutover.drained'
    let preparationEntered!: () => void, releasePreparation!: () => void, domainEntered!: () => void, releaseDomain!: () => void, releasePublisher!: () => void, publicationCompleted!: () => void, publicationFailed!: (error: unknown) => void
    const entered = new Promise<void>((resolve) => { preparationEntered = resolve })
    const preparation = new Promise<void>((resolve) => { releasePreparation = resolve })
    const domainStarted = new Promise<void>((resolve) => { domainEntered = resolve })
    const domain = new Promise<void>((resolve) => { releaseDomain = resolve })
    const publisher = new Promise<void>((resolve) => { releasePublisher = resolve })
    const published = new Promise<void>((resolve, reject) => { publicationCompleted = resolve; publicationFailed = reject })
    void published.catch(() => undefined)
    let publisherWork: Promise<void> | undefined
    let abortCutover = false, reopened = false
    registerCommand({ id: legacyCommand, async prepare() { preparationEntered(); await preparation; return {} }, async execute(_input, ctx) {
      const inserted = await ctx.container.resolve<EntityManager>('em').execute<{ id: string }[]>('insert into recovery_fixture_writes (value) values (?) returning id', ['drain'])
      writes += 1
      publisherWork = (async () => { await publisher; await second.em.execute('insert into recovery_fixture_projection (id, revisions) values (?, 1)', [inserted[0].id]); emissions += 1 })()
      void publisherWork.then(publicationCompleted, publicationFailed)
      domainEntered()
      await domain
      return { id: inserted[0].id }
    } })
    const ctx = { ...left.invocation.ctx, auth: null, tenantId: undefined, organizationScope: null, selectedOrganizationId: null, organizationIds: null }
    const admitted = bus.execute(legacyCommand, { input: {}, ctx })
    const cutover = admitted.then(async () => { await published; if (abortCutover) return; await first.em.fork().nativeUpdate(CommandRecoveryNamespace, { ...scope, realm: 'fixture' }, { protectedWriters: [{ commandId: legacyCommand, mode: 'execute' }] }); reopened = true })
    void cutover.catch(() => undefined)
    const namespaceMetadata = first.em.getMetadata(CommandRecoveryNamespace)
    const namespaceTable = [namespaceMetadata.schema ?? 'public', namespaceMetadata.tableName].map((identifier) => first.em.getPlatform().quoteIdentifier(identifier)).join('.')
    const protectedCount = async () => (await second.em.execute<{ count: number }[]>(`select count(*)::int as count from ${namespaceTable} where tenant_id = ? and organization_id = ? and protected_writers @> ?::jsonb`, [tenantId, organizationId, JSON.stringify([{ commandId: legacyCommand, mode: 'execute' }])]))[0].count
    try {
      await Promise.race([entered, admitted.then(() => { throw new Error('[internal] Fixture call completed before preparation') })])
      expect(await protectedCount()).toBe(0)
      expect(reopened).toBe(false)
      releasePreparation()
      await Promise.race([domainStarted, admitted.then(() => { throw new Error('[internal] Fixture call completed before domain hold') })])
      expect(writes).toBe(1)
      expect(await protectedCount()).toBe(0)
      expect(reopened).toBe(false)
      releaseDomain()
      await admitted
      expect(emissions).toBe(0)
      expect(await protectedCount()).toBe(0)
      expect(reopened).toBe(false)
      releasePublisher()
      await publisherWork
      await cutover
      expect(reopened).toBe(true)
      expect(await protectedCount()).toBe(1)
      expect(await second.em.execute('select count(*)::int as count from recovery_fixture_projection')).toEqual([{ count: 1 }])
      const restarted = host(second)
      const missing = { ...restarted.invocation.ctx, auth: null, tenantId: undefined, organizationScope: null, selectedOrganizationId: null, organizationIds: null }
      await expect(new CommandBus().execute(legacyCommand, { input: {}, ctx: missing })).rejects.toMatchObject({ reason: 'unsupported_scope', mutationStarted: false })
      expect({ writes, emissions }).toEqual({ writes: 1, emissions: 1 })
    } finally {
      abortCutover = true
      releasePreparation(); releaseDomain(); releasePublisher()
      await admitted.catch(() => undefined)
      if (!publisherWork) publicationCompleted()
      await publisherWork?.catch(() => undefined)
      await cutover.catch(() => undefined)
    }
  })

  it('preserves retired host protection through an actual fresh process with no safe contracts', async () => {
    const left = host(first), bus = new CommandBus()
    const identity = await bus.issueSafeOperation(left.invocation)
    await left.ledger.beginRetirement(scope, identity.namespaceId)
    expect(await left.ledger.finishRetirement(scope, identity.namespaceId)).toBe(true)
    const output = join(dirname(configPath), 'restart-process-result.json')
    let childPid: number | undefined, childStartTicks: string | null = null, timedOut = false, childOutput = ''
    let exitCode: number | null = null
    try {
      exitCode = await new Promise<number | null>((resolve, reject) => {
        const child = spawn(process.execPath, [process.argv[1], '--config', jestConfigPath, '--runInBand', '--watch=false', '--runTestsByPath', __filename, '--testNamePattern', 'fresh-process legacy admission probe', '--json', '--outputFile', output], { env: { ...process.env, OM_RECOVERY_TEST_CONFIG: configPath, OM_RECOVERY_RESTART_PROBE: JSON.stringify({ ...scope, commandId, namespaceId: identity.namespaceId }) }, stdio: ['ignore', 'pipe', 'pipe'] })
        childPid = child.pid
        if (child.pid && process.platform === 'linux') childStartTicks = readFileSync(`/proc/${child.pid}/stat`, 'utf8').split(') ')[1].split(' ')[19]
        const capture = (chunk: Buffer) => { childOutput = (childOutput + chunk.toString()).slice(-18000) }
        child.stdout?.on('data', capture); child.stderr?.on('data', capture)
        const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL') }, 45000)
        child.once('error', (error) => { clearTimeout(timer); reject(error) })
        child.once('close', (code) => { clearTimeout(timer); resolve(code) })
      })
      expect(timedOut).toBe(false)
      expect({ exitCode, ...(exitCode === 0 ? {} : { childOutput }) }).toEqual({ exitCode: 0 })
      const result = JSON.parse(readFileSync(output, 'utf8')) as { numPassedTests: number; numFailedTests: number }
      expect(result.numPassedTests).toBe(1)
      expect(result.numFailedTests).toBe(0)
      expect(childPid).toBeDefined()
      if (process.env.OM_RECOVERY_RESTART_EVIDENCE) writeFileSync(process.env.OM_RECOVERY_RESTART_EVIDENCE, JSON.stringify({ childPid, childStartTicks, exitCode, timedOut, numPassedTests: result.numPassedTests, numFailedTests: result.numFailedTests }), { mode: 0o600 })
    } finally { if (existsSync(output)) unlinkSync(output) }
    expect({ writes, emissions }).toEqual({ writes: 0, emissions: 0 })
  }, 60000)

  it.each(['owner', 'publisher'] as const)('refuses R2 when only a live %s operation is hidden from the non-owner retirement client', async (phase) => {
    const left = host(first), bus = new CommandBus()
    let release!: () => void, entered!: () => void
    const started = new Promise<void>((resolve) => { entered = resolve })
    const held = { entered, wait: new Promise<void>((resolve) => { release = resolve }) }
    if (phase === 'owner') handlerGate = held
    else publisherGate = held
    const identity = await bus.issueSafeOperation(left.invocation)
    const execution = bus.executeSafeOperation(identity, left.invocation)
    try {
      await started
      const active = await left.ledger.read(scope, identity)
      expect(active.owner).not.toBeNull()
      expect(active.state).toBe(phase === 'owner' ? 'executing' : 'effects_pending')
      if (phase === 'publisher') expect(active.dispatchStageId).not.toBeNull()
      await left.ledger.beginRetirement(scope, identity.namespaceId)
      await withRetirementProfile(true, async (subject, admin, tables) => {
        expect(await subject.em.execute(`select state from ${tables.namespace} where id = ?`, [identity.namespaceId])).toEqual([{ state: 'retiring' }])
        expect(await subject.em.execute(`update ${tables.namespace} set state = state where id = ? returning id`, [identity.namespaceId])).toEqual([{ id: identity.namespaceId }])
        expect(await subject.em.execute(`select id from ${tables.operations} where namespace_id = ?`, [identity.namespaceId])).toEqual([])
        const snapshot = async () => ({ namespaces: await admin.em.execute(`select * from ${tables.namespace} order by id`), operations: await admin.em.execute(`select * from ${tables.operations} order by id`) })
        const before = await snapshot()
        const connection = subject.em.getConnection('write'), execute = connection.execute.bind(connection)
        let namespaceLocked = false, operationReadAttempted = false
        const spy = jest.spyOn(connection, 'execute').mockImplementation(async (query, params, method, transaction, loggerContext) => {
          if (typeof query === 'string') {
            if (query.includes('audit_log_recovery_namespaces') && query.toLowerCase().includes('for update')) namespaceLocked = true
            if (query.includes('audit_log_recovery_operations') && query.toLowerCase().startsWith('select')) { expect(namespaceLocked).toBe(true); operationReadAttempted = true }
          }
          return execute(query, params, method, transaction, loggerContext)
        })
        let outcome: unknown
        try {
          outcome = await host(subject).ledger.finishRetirement(scope, identity.namespaceId).then((retired) => ({ kind: 'resolved', retired }), (error: unknown) => error)
        } finally { spy.mockRestore() }
        const after = await snapshot()
        const namespaceState = (after.namespaces as { state: string }[])[0].state
        const observed = outcome instanceof Error ? outcome : { ...outcome as object, namespaceState }
        expect(observed).toMatchObject({ reason: 'ledger_unavailable', status: 503, mutationStarted: false })
        expect(operationReadAttempted).toBe(true)
        expect(after).toEqual(before)
        expect(await subject.em.execute("select current_setting('row_security') as setting")).toEqual([{ setting: 'on' }])
      })
    } finally { release(); await execution }
  })

  it.each([false, true])('retires a fully visible quiescent scope without erasing its neighboring scope (nullOrganization=%s)', async (nullOrganization) => {
    const left = host(first), bus = new CommandBus()
    const nullScope = { tenantId, organizationId: null }
    await first.em.fork().insert(CommandRecoveryNamespace, { ...nullScope, scopeKey: `${tenantId}:-`, realm: 'fixture', state: 'active', generation: 1, protectedWriters: [{ commandId, mode: 'execute' }], payloadRetentionHours: 1, admissionCapacity: 32, createdAt: new Date(), updatedAt: new Date() })
    const binding = { ...await contract.authorizeCurrent(left.invocation), ...nullScope }
    const nullOperation = await left.ledger.issue(binding, 'fixture-key-1', async () => 'a'.repeat(64), { binding, intent: { value: 'null-org' }, stages: [], attemptHistory: [] })
    const concrete = await bus.issueSafeOperation(left.invocation)
    if (nullOrganization) await left.ledger.acquire(scope, concrete, (await left.ledger.read(scope, concrete)).revision)
    else { strongReceipt = true; await bus.executeSafeOperation(concrete, left.invocation); await left.ledger.acquire(nullScope, nullOperation.identity, nullOperation.revision) }
    const target = nullOrganization ? nullOperation.identity : concrete
    const targetScope = nullOrganization ? nullScope : scope
    await left.ledger.beginRetirement(targetScope, target.namespaceId)
    await withRetirementProfile(false, async (subject, admin, tables) => {
      const neighbors = () => admin.em.execute(`select * from ${tables.operations} where namespace_id <> ? order by id`, [target.namespaceId])
      const before = await neighbors()
      expect(await host(subject).ledger.finishRetirement(targetScope, target.namespaceId)).toBe(true)
      expect(await admin.em.execute(`select state from ${tables.namespace} where id = ?`, [target.namespaceId])).toEqual([{ state: 'retired' }])
      expect(await admin.em.execute(`select evidence_json, quiescence_proof_id, dispatch_stage_id from ${tables.operations} where namespace_id = ?`, [target.namespaceId])).toEqual([{ evidence_json: null, quiescence_proof_id: null, dispatch_stage_id: null }])
      expect(await neighbors()).toEqual(before)
    })
  })

  it.each([false, true])('isolates R2 from an actual ambient transaction and resets its setting when unresolved=%s', async (unresolved) => {
    const left = host(first), bus = new CommandBus()
    const identity = await bus.issueSafeOperation(left.invocation)
    if (unresolved) await left.ledger.acquire(scope, identity, (await left.ledger.read(scope, identity)).revision)
    await left.ledger.beginRetirement(scope, identity.namespaceId)
    const em = left.invocation.ctx.container.resolve<EntityManager>('em')
    await em.begin()
    try {
      const before = await em.execute("select current_setting('row_security') as setting, txid_current()::text as transaction_id")
      expect(await left.ledger.finishRetirement(scope, identity.namespaceId)).toBe(!unresolved)
      expect(em.isInTransaction()).toBe(true)
      expect(await em.execute("select current_setting('row_security') as setting, txid_current()::text as transaction_id")).toEqual(before)
      expect(await second.em.execute('select state from audit_log_recovery_namespaces where id = ?', [identity.namespaceId])).toEqual([{ state: unresolved ? 'retiring' : 'retired' }])
      expect(await second.em.execute("select current_setting('row_security') as setting")).toEqual([{ setting: 'on' }])
    } finally { await em.rollback() }
    expect(await second.em.execute('select state from audit_log_recovery_namespaces where id = ?', [identity.namespaceId])).toEqual([{ state: unresolved ? 'retiring' : 'retired' }])
  })

  it('refuses disabled-transaction R2 before SET LOCAL, namespace locking or operation enumeration', async () => {
    const left = host(first), bus = new CommandBus()
    const identity = await bus.issueSafeOperation(left.invocation)
    await left.ledger.beginRetirement(scope, identity.namespaceId)
    const em = left.invocation.ctx.container.resolve<EntityManager>('em').fork({ clear: true, useContext: false, keepTransactionContext: false, disableTransactions: true })
    const encryption = left.invocation.ctx.container.resolve<TenantDataEncryptionService>('tenantEncryptionService')
    const connection = em.getConnection('write'), execute = connection.execute.bind(connection)
    let queries = 0
    const spy = jest.spyOn(connection, 'execute').mockImplementation(async (query, params, method, transaction, loggerContext) => { queries += 1; return execute(query, params, method, transaction, loggerContext) })
    try {
      await expect(new AuditCommandOperationLedger(em, encryption).finishRetirement(scope, identity.namespaceId)).rejects.toMatchObject({ reason: 'ledger_unavailable', status: 503, mutationStarted: false })
      expect(queries).toBe(0)
    } finally { spy.mockRestore() }
    expect(await first.em.execute('select state from audit_log_recovery_namespaces where id = ?', [identity.namespaceId])).toEqual([{ state: 'retiring' }])
    expect((await left.ledger.read(scope, identity)).evidence).toBeDefined()
  })
})
