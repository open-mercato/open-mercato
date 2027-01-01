/** @jest-environment node */
import { randomBytes, randomUUID } from 'node:crypto'
import { MikroORM, ReflectMetadataProvider, type PostgreSqlDriver } from '@mikro-orm/postgresql'
import { sql } from 'kysely'
import type { StartedTestContainer } from 'testcontainers'
import { encryptWithAesGcm, generateDek, isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import { registerEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { createKmsService, resetKmsServiceForTests } from '@open-mercato/shared/lib/encryption/kms'
import { registerTenantEncryptionSubscriber } from '@open-mercato/shared/lib/encryption/subscriber'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { EncryptionMap } from '@open-mercato/core/modules/entities/data/entities'
import { ModuleConfig } from '@open-mercato/core/modules/configs/data/entities'
import { createModuleConfigService } from '@open-mercato/core/modules/configs/lib/module-config-service'
import { Organization, Tenant } from '@open-mercato/core/modules/directory/data/entities'
import { retentionTenantSettingsLockKey } from '@open-mercato/shared/lib/retention/prune'
import { ActionLog, type ActionLogExecutionState } from '../../data/entities'
import { defaultEncryptionMaps } from '../../encryption'
import { createAuditLogsPrivacyHandler } from '../../lib/privacy'
import {
  ACTION_LOGS_RETENTION_ENV_VAR,
  ACTION_LOGS_TENANT_CONFIG_NAME,
  AUDIT_LOGS_MODULE_ID,
  pruneAuditLogsOperationalData,
} from '../../lib/retention'
import { ActionLogService } from '../actionLogService'

const PG_URL = process.env.OM_AUDIT_PRUNE_PG_URL
const useContainer = !PG_URL && process.env.OM_PG_INTEGRATION === '1'
const describeWithPostgres = PG_URL || useContainer ? describe : describe.skip

describeWithPostgres('ActionLogService.pruneExpiredActionLogs on PostgreSQL', () => {
  jest.setTimeout(120_000)

  const savedEnv = { ...process.env }
  const masterSecret = randomBytes(32).toString('hex')
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM<PostgreSqlDriver>
  let ormConfig: Parameters<typeof MikroORM.init<PostgreSqlDriver>>[0]

  beforeAll(async () => {
    registerEntityIds({
      audit_logs: {
        action_log: 'audit_logs:action_log',
      },
    } as never)

    if (PG_URL) {
      ormConfig = {
        clientUrl: PG_URL,
        metadataProvider: ReflectMetadataProvider,
        entities: [ActionLog, EncryptionMap, ModuleConfig, Tenant, Organization],
      }
    } else {
      const { GenericContainer, Wait } = await import('testcontainers')
      postgres = await new GenericContainer('postgres:16-alpine')
        .withEnvironment({
          POSTGRES_DB: 'audit_prune_test',
          POSTGRES_USER: 'audit_prune_test',
          POSTGRES_PASSWORD: 'audit_prune_test',
        })
        .withExposedPorts(5432)
        .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
        .start()
      ormConfig = {
        host: postgres.getHost(),
        port: postgres.getMappedPort(5432),
        dbName: 'audit_prune_test',
        user: 'audit_prune_test',
        password: 'audit_prune_test',
        metadataProvider: ReflectMetadataProvider,
        entities: [ActionLog, EncryptionMap, ModuleConfig, Tenant, Organization],
      }
    }

    orm = await MikroORM.init<PostgreSqlDriver>(ormConfig)
    await orm.schema.create()
  }, 120_000)

  afterAll(async () => {
    resetKmsServiceForTests()
    for (const key of Object.keys(process.env)) {
      if (!(key in savedEnv)) delete process.env[key]
    }
    Object.assign(process.env, savedEnv)
    try {
      await orm?.close(true)
    } finally {
      await postgres?.stop()
    }
  })

  function configureEncryptionEnv(enabled: boolean) {
    resetKmsServiceForTests()
    process.env.TENANT_DATA_ENCRYPTION = enabled ? 'yes' : 'no'
    if (enabled) {
      process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY = masterSecret
    } else {
      delete process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY
    }
    delete process.env.TENANT_DATA_ENCRYPTION_KEY
    delete process.env.VAULT_ADDR
    delete process.env.VAULT_TOKEN
    delete process.env.OM_KMS_DRIVER
    delete process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY
  }

  async function seedTenantWithOrgs(options: { withEncryptionMap: boolean }) {
    const em = orm.em.fork()
    const tenantId = randomUUID()
    const orgAId = randomUUID()
    const orgBId = randomUUID()
    const tenant = em.create(Tenant, { id: tenantId, name: `Tenant ${tenantId.slice(0, 8)}` })
    em.create(Organization, { id: orgAId, tenant, name: 'Org A' })
    em.create(Organization, { id: orgBId, tenant, name: 'Org B' })
    if (options.withEncryptionMap) {
      const actionLogMap = defaultEncryptionMaps.find((entry) => entry.entityId === 'audit_logs:action_log')!
      em.create(EncryptionMap, {
        tenantId,
        organizationId: null,
        entityId: actionLogMap.entityId,
        fieldsJson: actionLogMap.fields,
        isActive: true,
      })
    }
    await em.flush()
    return { tenantId, orgAId, orgBId }
  }

  async function createEncryptedRuntime() {
    configureEncryptionEnv(true)
    const runtimeOrm = await MikroORM.init<PostgreSqlDriver>(ormConfig)
    const kms = createKmsService()
    const encryption = new TenantDataEncryptionService(runtimeOrm.em, { kms })
    registerTenantEncryptionSubscriber(runtimeOrm.em, encryption)
    return {
      orm: runtimeOrm,
      kms,
      encryption,
      createService: () => {
        const em = runtimeOrm.em.fork()
        const scopedEncryption = new TenantDataEncryptionService(em, { kms })
        return {
          em,
          encryption: scopedEncryption,
          service: new ActionLogService(em, scopedEncryption),
        }
      },
      close: () => runtimeOrm.close(true),
    }
  }

  async function backdateLog(id: string, createdAtIsoOrSql: { iso?: string; daysAgo?: number }) {
    const db = orm.em.fork().getKysely<any>()
    if (createdAtIsoOrSql.iso) {
      await db
        .updateTable('action_logs')
        .set({ created_at: sql`${createdAtIsoOrSql.iso}::timestamptz` })
        .where('id', '=', id)
        .execute()
    } else {
      const days = createdAtIsoOrSql.daysAgo ?? 120
      await db
        .updateTable('action_logs')
        .set({ created_at: sql`now() - (${days} * interval '1 day')` })
        .where('id', '=', id)
        .execute()
    }
  }

  async function insertRawLog(input: {
    id?: string
    tenantId: string
    organizationId?: string | null
    commandId: string
    resourceKind?: string | null
    executionState?: ActionLogExecutionState
    createdAtIso?: string
    daysAgo?: number
  }): Promise<string> {
    const id = input.id ?? randomUUID()
    const db = orm.em.fork().getKysely<any>()
    const createdAtExpr = input.createdAtIso
      ? sql`${input.createdAtIso}::timestamptz`
      : sql`now() - (${input.daysAgo ?? 120} * interval '1 day')`
    await db
      .insertInto('action_logs')
      .values({
        id,
        tenant_id: input.tenantId,
        organization_id: input.organizationId ?? null,
        command_id: input.commandId,
        action_label: `Seed ${id.slice(0, 8)}`,
        resource_kind: input.resourceKind ?? null,
        execution_state: input.executionState ?? 'done',
        created_at: createdAtExpr,
        updated_at: createdAtExpr,
      })
      .execute()
    return id
  }

  async function listRemainingIds(tenantId: string): Promise<Set<string>> {
    const db = orm.em.fork().getKysely<any>()
    const rows = await db
      .selectFrom('action_logs')
      .select(['id'])
      .where('tenant_id', '=', tenantId)
      .execute()
    return new Set(rows.map((row: { id: string }) => row.id))
  }

  async function readRawCommandId(id: string): Promise<string | null> {
    const db = orm.em.fork().getKysely<any>()
    const row = await db
      .selectFrom('action_logs')
      .select(['command_id'])
      .where('id', '=', id)
      .executeTakeFirst()
    return row?.command_id ?? null
  }

  it('protects encrypted DSR/subject export and erasure evidence while pruning old ordinary logs with tenant/org isolation and dry-run/apply parity', async () => {
    const runtime = await createEncryptedRuntime()
    try {
      const tenantA = await seedTenantWithOrgs({ withEncryptionMap: true })
      const tenantB = await seedTenantWithOrgs({ withEncryptionMap: true })
      const { service } = runtime.createService()
      const handler = createAuditLogsPrivacyHandler(service)

      const seedEncrypted = async (params: {
        tenantId: string
        organizationId: string | null
        commandId: string
        resourceKind?: string | null
        executionState?: ActionLogExecutionState
        daysAgo: number
      }) => {
        const created = await service.log({
          tenantId: params.tenantId,
          organizationId: params.organizationId,
          commandId: params.commandId,
          resourceKind: params.resourceKind ?? undefined,
          executionState: params.executionState ?? 'done',
        })
        expect(created?.id).toBeTruthy()
        const rawStored = await readRawCommandId(created!.id)
        expect(isEncryptedPayloadShape(rawStored)).toBe(true)
        await backdateLog(created!.id, { daysAgo: params.daysAgo })
        return created!.id
      }

      // Old ordinary logs in Tenant A (should be pruned)
      const oldOrdinaryOrgA1 = await seedEncrypted({
        tenantId: tenantA.tenantId,
        organizationId: tenantA.orgAId,
        commandId: 'customers.people.update',
        resourceKind: 'customers.person',
        daysAgo: 150,
      })
      const oldOrdinaryOrgA2 = await seedEncrypted({
        tenantId: tenantA.tenantId,
        organizationId: tenantA.orgAId,
        commandId: 'data.export',
        resourceKind: 'customers:customer_entity',
        daysAgo: 145,
      })
      const oldOrdinaryOrgB = await seedEncrypted({
        tenantId: tenantA.tenantId,
        organizationId: tenantA.orgBId,
        commandId: 'sales.orders.update',
        resourceKind: 'sales.order',
        daysAgo: 140,
      })
      const oldOrdinaryNullOrg = await seedEncrypted({
        tenantId: tenantA.tenantId,
        organizationId: null,
        commandId: 'data_exit.part.download',
        resourceKind: 'data_exit.run',
        daysAgo: 135,
      })

      // Old DSR/privacy evidence in Tenant A — both with and without resource_kind (MUST survive)
      const dsrIds = [
        await seedEncrypted({
          tenantId: tenantA.tenantId,
          organizationId: tenantA.orgAId,
          commandId: 'privacy.requests.close',
          resourceKind: 'privacy.request',
          daysAgo: 160,
        }),
        await seedEncrypted({
          tenantId: tenantA.tenantId,
          organizationId: tenantA.orgAId,
          commandId: 'privacy.retention.run',
          resourceKind: 'privacy.retention_operation',
          daysAgo: 158,
        }),
        await seedEncrypted({
          tenantId: tenantA.tenantId,
          organizationId: tenantA.orgAId,
          commandId: 'privacy.requests.intake',
          resourceKind: null,
          daysAgo: 156,
        }),
        await seedEncrypted({
          tenantId: tenantA.tenantId,
          organizationId: tenantA.orgAId,
          commandId: 'data_exit.subject.export',
          resourceKind: 'data_exit.subject_export',
          daysAgo: 154,
        }),
        await seedEncrypted({
          tenantId: tenantA.tenantId,
          organizationId: tenantA.orgAId,
          commandId: 'data_exit.subject.resolve',
          resourceKind: null,
          daysAgo: 152,
        }),
        await seedEncrypted({
          tenantId: tenantA.tenantId,
          organizationId: tenantA.orgAId,
          commandId: 'data_exit.subject_erasure.completed',
          resourceKind: 'data_exit.subject_erasure',
          daysAgo: 151,
        }),
        await seedEncrypted({
          tenantId: tenantA.tenantId,
          organizationId: null,
          commandId: 'data_exit.subject_erasure.requested',
          resourceKind: null,
          daysAgo: 149,
        }),
      ]

      // Controls in Tenant A that MUST survive
      const recentOrdinary = await seedEncrypted({
        tenantId: tenantA.tenantId,
        organizationId: tenantA.orgAId,
        commandId: 'customers.people.update',
        resourceKind: 'customers.person',
        daysAgo: 15,
      })
      const undoingOldOrdinary = await seedEncrypted({
        tenantId: tenantA.tenantId,
        organizationId: tenantA.orgAId,
        commandId: 'customers.people.update',
        resourceKind: 'customers.person',
        daysAgo: 165,
      })
      expect(await service.claimForUndo(undoingOldOrdinary)).toBe(true)

      // Cross-tenant controls in Tenant B (MUST survive untouched)
      const tenantBOldOrdinary = await seedEncrypted({
        tenantId: tenantB.tenantId,
        organizationId: tenantB.orgAId,
        commandId: 'customers.people.update',
        resourceKind: 'customers.person',
        daysAgo: 180,
      })
      const tenantBOldDsr = await seedEncrypted({
        tenantId: tenantB.tenantId,
        organizationId: tenantB.orgAId,
        commandId: 'data_exit.subject_erasure.completed',
        resourceKind: null,
        daysAgo: 180,
      })

      const cutoff = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000)

      // 1. Org-scoped dry-run and apply for Org A only
      const orgADryRun = await handler.pruneExpired(
        { tenantId: tenantA.tenantId, organizationId: tenantA.orgAId },
        cutoff,
        { dryRun: true, limit: 10 },
      )
      expect(orgADryRun).toEqual({ deleted: 2, anonymized: 0, done: true })
      expect((await listRemainingIds(tenantA.tenantId)).has(oldOrdinaryOrgA1)).toBe(true)
      expect((await listRemainingIds(tenantA.tenantId)).has(oldOrdinaryOrgA2)).toBe(true)

      const orgAApply = await handler.pruneExpired(
        { tenantId: tenantA.tenantId, organizationId: tenantA.orgAId },
        cutoff,
        { dryRun: false, limit: 10 },
      )
      expect(orgAApply).toEqual({ deleted: 2, anonymized: 0, done: true })

      const afterOrgA = await listRemainingIds(tenantA.tenantId)
      expect(afterOrgA.has(oldOrdinaryOrgA1)).toBe(false)
      expect(afterOrgA.has(oldOrdinaryOrgA2)).toBe(false)
      expect(afterOrgA.has(oldOrdinaryOrgB)).toBe(true)
      expect(afterOrgA.has(oldOrdinaryNullOrg)).toBe(true)
      for (const id of dsrIds) expect(afterOrgA.has(id)).toBe(true)

      // 2. Tenant-wide dry-run and batched apply for remaining Tenant A ordinary rows (Org B + null org)
      const tenantDryRun = await handler.pruneExpired(
        { tenantId: tenantA.tenantId },
        cutoff,
        { dryRun: true, limit: 1 },
      )
      expect(tenantDryRun).toEqual({ deleted: 1, anonymized: 0, done: false })

      const batch1 = await handler.pruneExpired(
        { tenantId: tenantA.tenantId },
        cutoff,
        { dryRun: false, limit: 1 },
      )
      expect(batch1).toEqual({ deleted: 1, anonymized: 0, done: false })

      const batch2 = await handler.pruneExpired(
        { tenantId: tenantA.tenantId },
        cutoff,
        { dryRun: false, limit: 1 },
      )
      expect(batch2).toEqual({ deleted: 1, anonymized: 0, done: true })

      const batch3 = await handler.pruneExpired(
        { tenantId: tenantA.tenantId },
        cutoff,
        { dryRun: false, limit: 10 },
      )
      expect(batch3).toEqual({ deleted: 0, anonymized: 0, done: true })

      const remainingA = await listRemainingIds(tenantA.tenantId)
      expect(remainingA.has(oldOrdinaryOrgB)).toBe(false)
      expect(remainingA.has(oldOrdinaryNullOrg)).toBe(false)
      expect(remainingA.has(recentOrdinary)).toBe(true)
      expect(remainingA.has(undoingOldOrdinary)).toBe(true)
      for (const id of dsrIds) expect(remainingA.has(id)).toBe(true)

      const remainingB = await listRemainingIds(tenantB.tenantId)
      expect(remainingB.has(tenantBOldOrdinary)).toBe(true)
      expect(remainingB.has(tenantBOldDsr)).toBe(true)
    } finally {
      await runtime.close()
    }
  })

  it('paginates cleanly past >100 encrypted DSR rows with microsecond and tied timestamps without stalling', async () => {
    const runtime = await createEncryptedRuntime()
    try {
      const { tenantId, orgAId } = await seedTenantWithOrgs({ withEncryptionMap: true })
      const { service, encryption } = runtime.createService()
      const dek = (await encryption.getReadDeks(tenantId))[0] ?? await runtime.kms.createTenantDek(tenantId)
      expect(dek?.key).toBeTruthy()

      // Seed 115 old encrypted DSR rows (resource_kind = null so SQL cannot exclude them)
      // Mix microsecond PG timestamps and tied timestamps so cursor advancement is genuinely exercised.
      const dsrIds: string[] = []
      const dsrCommands = [
        'privacy.requests.close',
        'data_exit.subject.export',
        'data_exit.subject_erasure.completed',
      ]
      for (let i = 0; i < 115; i += 1) {
        const cmd = dsrCommands[i % dsrCommands.length]
        const encryptedCmd = encryptWithAesGcm(cmd, dek!.key).value!
        const createdAtIso = i >= 95 && i <= 105
          ? '2026-01-10T12:00:00.123456Z'
          : `2026-01-05T00:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.${String((i * 7919) % 999999).padStart(6, '0')}Z`
        dsrIds.push(await insertRawLog({
          tenantId,
          organizationId: orgAId,
          commandId: encryptedCmd,
          resourceKind: null,
          createdAtIso,
        }))
      }

      // Seed 5 old encrypted ordinary rows chronologically AFTER the 115 DSR rows (including tied microsecond timestamps)
      const ordinaryIds: string[] = []
      const ordinaryTimestamps = [
        '2026-02-01T10:00:00.654321Z',
        '2026-02-01T10:00:00.654321Z',
        '2026-02-02T10:00:00.000789Z',
        '2026-02-03T10:00:00.111222Z',
        '2026-02-04T10:00:00.999999Z',
      ]
      for (const ts of ordinaryTimestamps) {
        ordinaryIds.push(await insertRawLog({
          tenantId,
          organizationId: orgAId,
          commandId: encryptWithAesGcm('customers.people.update', dek!.key).value!,
          resourceKind: null,
          createdAtIso: ts,
        }))
      }

      const cutoff = new Date('2026-06-01T00:00:00.000Z')

      const dryRun = await service.pruneExpiredActionLogs({ tenantId }, cutoff, { dryRun: true, limit: 2 })
      expect(dryRun).toEqual({ deleted: 2, anonymized: 0, done: false })

      const batch1 = await service.pruneExpiredActionLogs({ tenantId }, cutoff, { dryRun: false, limit: 2 })
      expect(batch1).toEqual({ deleted: 2, anonymized: 0, done: false })

      const batch2 = await service.pruneExpiredActionLogs({ tenantId }, cutoff, { dryRun: false, limit: 2 })
      expect(batch2).toEqual({ deleted: 2, anonymized: 0, done: false })

      const batch3 = await service.pruneExpiredActionLogs({ tenantId }, cutoff, { dryRun: false, limit: 2 })
      expect(batch3).toEqual({ deleted: 1, anonymized: 0, done: true })

      const batch4 = await service.pruneExpiredActionLogs({ tenantId }, cutoff, { dryRun: false, limit: 2 })
      expect(batch4).toEqual({ deleted: 0, anonymized: 0, done: true })

      const remaining = await listRemainingIds(tenantId)
      expect(remaining.size).toBe(115)
      for (const id of dsrIds) expect(remaining.has(id)).toBe(true)
      for (const id of ordinaryIds) expect(remaining.has(id)).toBe(false)
    } finally {
      await runtime.close()
    }
  })

  it('handles historical mixed data and fails closed on unreadable wrong-key ciphertext while pruning readable rows', async () => {
    const runtime = await createEncryptedRuntime()
    try {
      const { tenantId, orgAId } = await seedTenantWithOrgs({ withEncryptionMap: true })
      const { service, encryption } = runtime.createService()
      const tenantDek = (await encryption.getReadDeks(tenantId))[0] ?? await runtime.kms.createTenantDek(tenantId)
      const lostDek = generateDek()

      const historicalPlainOrdinary = await insertRawLog({
        tenantId,
        organizationId: orgAId,
        commandId: 'customers.people.update',
        resourceKind: 'customers.person',
        daysAgo: 200,
      })
      const historicalPlainDsr = await insertRawLog({
        tenantId,
        organizationId: orgAId,
        commandId: 'privacy.requests.close',
        resourceKind: null,
        daysAgo: 200,
      })
      const encryptedOrdinary = await insertRawLog({
        tenantId,
        organizationId: orgAId,
        commandId: encryptWithAesGcm('sales.orders.update', tenantDek!.key).value!,
        resourceKind: null,
        daysAgo: 180,
      })
      const encryptedDsr = await insertRawLog({
        tenantId,
        organizationId: orgAId,
        commandId: encryptWithAesGcm('data_exit.subject_erasure.completed', tenantDek!.key).value!,
        resourceKind: null,
        daysAgo: 180,
      })
      const unreadableWrongKey = await insertRawLog({
        tenantId,
        organizationId: orgAId,
        commandId: encryptWithAesGcm('customers.people.update', lostDek).value!,
        resourceKind: null,
        daysAgo: 175,
      })

      const cutoff = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000)

      const dryRun = await service.pruneExpiredActionLogs({ tenantId }, cutoff, { dryRun: true, limit: 10 })
      expect(dryRun).toEqual({ deleted: 2, anonymized: 0, done: true })

      const applied = await service.pruneExpiredActionLogs({ tenantId }, cutoff, { dryRun: false, limit: 10 })
      expect(applied).toEqual({ deleted: 2, anonymized: 0, done: true })

      const remaining = await listRemainingIds(tenantId)
      expect(remaining.has(historicalPlainOrdinary)).toBe(false)
      expect(remaining.has(encryptedOrdinary)).toBe(false)
      expect(remaining.has(historicalPlainDsr)).toBe(true)
      expect(remaining.has(encryptedDsr)).toBe(true)
      expect(remaining.has(unreadableWrongKey)).toBe(true)
    } finally {
      await runtime.close()
    }
  })

  it('prunes unencrypted fixtures accurately, retains plaintext DSR and cross-tenant controls, and fails closed on historical ciphertext when encryption is off', async () => {
    configureEncryptionEnv(false)
    const tenantA = await seedTenantWithOrgs({ withEncryptionMap: false })
    const tenantB = await seedTenantWithOrgs({ withEncryptionMap: false })
    const historicalDek = generateDek()

    const plainOrdinary1 = await insertRawLog({
      tenantId: tenantA.tenantId,
      organizationId: tenantA.orgAId,
      commandId: 'customers.people.update',
      resourceKind: 'customers.person',
      daysAgo: 150,
    })
    const plainOrdinary2 = await insertRawLog({
      tenantId: tenantA.tenantId,
      organizationId: tenantA.orgBId,
      commandId: 'data.export',
      resourceKind: 'customers:customer_entity',
      daysAgo: 145,
    })
    const plainDsrPrivacy = await insertRawLog({
      tenantId: tenantA.tenantId,
      organizationId: tenantA.orgAId,
      commandId: 'privacy.requests.close',
      resourceKind: null,
      daysAgo: 150,
    })
    const plainDsrExport = await insertRawLog({
      tenantId: tenantA.tenantId,
      organizationId: tenantA.orgAId,
      commandId: 'data_exit.subject.export',
      resourceKind: null,
      daysAgo: 150,
    })
    const plainDsrErasure = await insertRawLog({
      tenantId: tenantA.tenantId,
      organizationId: tenantA.orgAId,
      commandId: 'data_exit.subject_erasure.completed',
      resourceKind: null,
      daysAgo: 150,
    })
    // Historical ciphertext written while encryption was previously enabled
    const historicalEncryptedOrdinary = await insertRawLog({
      tenantId: tenantA.tenantId,
      organizationId: tenantA.orgAId,
      commandId: encryptWithAesGcm('customers.people.update', historicalDek).value!,
      resourceKind: null,
      daysAgo: 160,
    })
    const historicalEncryptedDsr = await insertRawLog({
      tenantId: tenantA.tenantId,
      organizationId: tenantA.orgAId,
      commandId: encryptWithAesGcm('privacy.retention.run', historicalDek).value!,
      resourceKind: null,
      daysAgo: 160,
    })
    // Cross-tenant control
    const tenantBOrdinary = await insertRawLog({
      tenantId: tenantB.tenantId,
      organizationId: tenantB.orgAId,
      commandId: 'customers.people.update',
      resourceKind: 'customers.person',
      daysAgo: 180,
    })

    const service = new ActionLogService(orm.em.fork())
    const cutoff = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000)

    const dryRun = await service.pruneExpiredActionLogs({ tenantId: tenantA.tenantId }, cutoff, { dryRun: true, limit: 10 })
    expect(dryRun).toEqual({ deleted: 2, anonymized: 0, done: true })

    const applied = await service.pruneExpiredActionLogs({ tenantId: tenantA.tenantId }, cutoff, { dryRun: false, limit: 10 })
    expect(applied).toEqual({ deleted: 2, anonymized: 0, done: true })

    const remainingA = await listRemainingIds(tenantA.tenantId)
    expect(remainingA.has(plainOrdinary1)).toBe(false)
    expect(remainingA.has(plainOrdinary2)).toBe(false)
    expect(remainingA.has(plainDsrPrivacy)).toBe(true)
    expect(remainingA.has(plainDsrExport)).toBe(true)
    expect(remainingA.has(plainDsrErasure)).toBe(true)
    expect(remainingA.has(historicalEncryptedOrdinary)).toBe(true)
    expect(remainingA.has(historicalEncryptedDsr)).toBe(true)

    const remainingB = await listRemainingIds(tenantB.tenantId)
    expect(remainingB.has(tenantBOrdinary)).toBe(true)
  })

  it('fails closed without deleting any row when KMS raises EncryptionUnavailableError', async () => {
    configureEncryptionEnv(true)
    const { tenantId, orgAId } = await seedTenantWithOrgs({ withEncryptionMap: true })
    const dek = generateDek()

    const plainOrdinary = await insertRawLog({
      tenantId,
      organizationId: orgAId,
      commandId: 'customers.people.update',
      resourceKind: 'customers.person',
      daysAgo: 180,
    })
    const encryptedDsr = await insertRawLog({
      tenantId,
      organizationId: orgAId,
      commandId: encryptWithAesGcm('data_exit.subject.export', dek).value!,
      resourceKind: null,
      daysAgo: 170,
    })
    const encryptedOrdinary = await insertRawLog({
      tenantId,
      organizationId: orgAId,
      commandId: encryptWithAesGcm('sales.orders.update', dek).value!,
      resourceKind: null,
      daysAgo: 160,
    })

    const unavailable = new EncryptionUnavailableError()
    const failingEncryption = {
      isEnabled: () => true,
      getReadDeks: jest.fn().mockRejectedValue(unavailable),
    } as unknown as TenantDataEncryptionService

    const service = new ActionLogService(orm.em.fork(), failingEncryption)
    const cutoff = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000)

    await expect(
      service.pruneExpiredActionLogs({ tenantId }, cutoff, { dryRun: false, limit: 10 }),
    ).rejects.toBe(unavailable)

    const remaining = await listRemainingIds(tenantId)
    expect(remaining.has(plainOrdinary)).toBe(true)
    expect(remaining.has(encryptedDsr)).toBe(true)
    expect(remaining.has(encryptedOrdinary)).toBe(true)
  })

  it('preserves remaining tenant rows when opt-out (0) is saved after the first batch on PostgreSQL', async () => {
    configureEncryptionEnv(false)
    const { tenantId, orgAId } = await seedTenantWithOrgs({ withEncryptionMap: false })

    const seededIds: string[] = []
    for (let index = 0; index < 4; index += 1) {
      seededIds.push(
        await insertRawLog({
          tenantId,
          organizationId: orgAId,
          commandId: 'customers.people.update',
          resourceKind: 'customers.person',
          daysAgo: 200 + index,
        }),
      )
    }

    const configService = createModuleConfigService({
      resolve: (name: string) => (name === 'em' ? orm.em.fork() : null),
    } as never)
    const container = {
      resolve: (name: string) => (name === 'moduleConfigService' ? configService : undefined),
    }

    const baseEm = orm.em.fork()
    const originalTransactional = baseEm.transactional.bind(baseEm)
    let optOutSaved = false
    baseEm.transactional = (async <T>(cb: (txEm: typeof baseEm) => Promise<T>): Promise<T> => {
      const result = await originalTransactional(cb)
      if (!optOutSaved) {
        const remainingNow = await listRemainingIds(tenantId)
        if (remainingNow.size === 2) {
          optOutSaved = true
          await configService.updateTenantRecordsAtomic!({
            tenantId,
            keys: [{ moduleId: AUDIT_LOGS_MODULE_ID, name: ACTION_LOGS_TENANT_CONFIG_NAME }],
            mutations: [
              {
                moduleId: AUDIT_LOGS_MODULE_ID,
                name: ACTION_LOGS_TENANT_CONFIG_NAME,
                value: 0,
                mode: 'upsert',
              },
            ],
            lockKey: retentionTenantSettingsLockKey(tenantId),
          })
        }
      }
      return result
    }) as typeof baseEm.transactional

    const result = await pruneAuditLogsOperationalData({
      em: baseEm,
      container,
      batchSize: 2,
      env: { [ACTION_LOGS_RETENTION_ENV_VAR]: '30' },
      logReport: false,
    })

    expect(optOutSaved).toBe(true)
    expect(result.skippedTenants).toBe(1)
    const remaining = await listRemainingIds(tenantId)
    expect(remaining.size).toBe(2)
    for (const id of remaining) {
      expect(seededIds).toContain(id)
    }
  })

  it('bounds tenantless page scans across multiple unreadable pages and resumes from cursor to prune an eligible row on PostgreSQL', async () => {
    configureEncryptionEnv(false)
    const dek = generateDek()
    const encryptedCmd = encryptWithAesGcm('system.maintenance.run', dek).value!
    const baseMs = Date.now() - 400 * 24 * 60 * 60 * 1000
    const db = orm.em.fork().getKysely<any>()

    const unreadableIds: string[] = []
    for (let index = 0; index < 210; index += 1) {
      const id = randomUUID()
      const createdAt = new Date(baseMs + index * 1_000)
      await db
        .insertInto('action_logs')
        .values({
          id,
          tenant_id: null,
          organization_id: null,
          command_id: encryptedCmd,
          action_label: 'Encrypted tenantless fixture',
          execution_state: 'done',
          created_at: createdAt,
          updated_at: createdAt,
        })
        .execute()
      unreadableIds.push(id)
    }

    const eligibleId = randomUUID()
    const eligibleCreatedAt = new Date(baseMs + 300_000)
    await db
      .insertInto('action_logs')
      .values({
        id: eligibleId,
        tenant_id: null,
        organization_id: null,
        command_id: 'system.maintenance.run',
        action_label: 'Eligible tenantless fixture',
        execution_state: 'done',
        created_at: eligibleCreatedAt,
        updated_at: eligibleCreatedAt,
      })
      .execute()

    const service = new ActionLogService(orm.em.fork())
    const cutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)

    const pass1 = await service.pruneExpiredTenantlessActionLogs(cutoff, {
      dryRun: false,
      limit: 10,
      maxScanPages: 1,
    })
    expect(pass1.deleted).toBe(0)
    expect(pass1.done).toBe(false)
    expect(pass1.nextCursor).toBeTruthy()

    const pass2 = await service.pruneExpiredTenantlessActionLogs(cutoff, {
      dryRun: false,
      limit: 10,
      maxScanPages: 1,
      cursor: pass1.nextCursor,
    })
    expect(pass2.deleted).toBe(0)
    expect(pass2.done).toBe(false)
    expect(pass2.nextCursor).toBeTruthy()

    const pass3 = await service.pruneExpiredTenantlessActionLogs(cutoff, {
      dryRun: false,
      limit: 10,
      maxScanPages: 1,
      cursor: pass2.nextCursor,
    })
    expect(pass3).toEqual({ deleted: 1, anonymized: 0, done: true })

    const survivingRows: Array<{ id: string }> = await orm.em.fork().execute(
      `select id from action_logs where id in (${[...unreadableIds, eligibleId].map(() => '?').join(', ')})`,
      [...unreadableIds, eligibleId],
    )
    const survivingSet = new Set(survivingRows.map((row) => row.id))
    expect(survivingSet.has(eligibleId)).toBe(false)
    expect(survivingSet.size).toBe(unreadableIds.length)
  })
})
