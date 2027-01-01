/** @jest-environment node */
import { randomUUID } from 'node:crypto'
import { MigrationRunner } from '@mikro-orm/migrations'
import { MikroORM, ReflectMetadataProvider, type PostgreSqlDriver } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { Organization, Tenant } from '@open-mercato/core/modules/directory/data/entities'
import { ActionLog, type ActionLogExecutionState } from '../../data/entities'
import {
  CREDENTIAL_HISTORY_RESOURCE_KINDS,
  createPgCredentialHistoryExecutor,
  stripCredentialHistory,
} from '../../lib/credentialHistoryCleanup'
import { Migration20261217120000_audit_logs_credential_cleanup } from '../../migrations/Migration20261217120000_audit_logs_credential_cleanup'
import { ActionLogService } from '../actionLogService'

const PG_URL = process.env.OM_AUDIT_STRIP_PG_URL
const useContainer = !PG_URL && process.env.OM_PG_INTEGRATION === '1'
const describeWithPostgres = PG_URL || useContainer ? describe : describe.skip

describeWithPostgres('ActionLogService stripped_at, stripForResources, and stripCredentialHistory on PostgreSQL', () => {
  jest.setTimeout(120_000)

  let postgres: StartedTestContainer | undefined
  let orm: MikroORM<PostgreSqlDriver>
  let pgUrl: string

  beforeAll(async () => {
    let ormConfig: Parameters<typeof MikroORM.init<PostgreSqlDriver>>[0]
    if (PG_URL) {
      pgUrl = PG_URL
      ormConfig = {
        clientUrl: PG_URL,
        metadataProvider: ReflectMetadataProvider,
        entities: [ActionLog, Tenant, Organization],
      }
    } else {
      const { GenericContainer, Wait } = await import('testcontainers')
      postgres = await new GenericContainer('postgres:16-alpine')
        .withEnvironment({
          POSTGRES_DB: 'audit_strip_test',
          POSTGRES_USER: 'audit_strip_test',
          POSTGRES_PASSWORD: 'audit_strip_test',
        })
        .withExposedPorts(5432)
        .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
        .start()
      const host = postgres.getHost()
      const port = postgres.getMappedPort(5432)
      pgUrl = `postgres://audit_strip_test:audit_strip_test@${host}:${port}/audit_strip_test`
      ormConfig = {
        host,
        port,
        dbName: 'audit_strip_test',
        user: 'audit_strip_test',
        password: 'audit_strip_test',
        metadataProvider: ReflectMetadataProvider,
        entities: [ActionLog, Tenant, Organization],
      }
    }

    orm = await MikroORM.init<PostgreSqlDriver>(ormConfig)
    await orm.schema.create()
  }, 120_000)

  afterAll(async () => {
    try {
      await orm?.close(true)
    } finally {
      await postgres?.stop()
    }
  })

  async function seedRow(input: {
    id?: string
    tenantId: string | null
    organizationId?: string | null
    actorUserId?: string | null
    commandId?: string
    actionLabel?: string | null
    actionType?: string | null
    resourceKind?: string | null
    resourceId?: string | null
    parentResourceKind?: string | null
    parentResourceId?: string | null
    relatedResourceKind?: string | null
    relatedResourceId?: string | null
    executionState?: ActionLogExecutionState
    undoToken?: string | null
    commandPayload?: unknown
    snapshotBefore?: unknown
    snapshotAfter?: unknown
    changesJson?: unknown
    contextJson?: unknown
    changedFields?: string[] | null
    primaryChangedField?: string | null
    correlationKeys?: string[] | null
    sourceKey?: string | null
    strippedAt?: Date | null
    createdAt?: Date
    updatedAt?: Date
  }): Promise<string> {
    const id = input.id ?? randomUUID()
    const now = input.createdAt ?? new Date()
    const updatedAt = input.updatedAt ?? now
    const db = orm.em.fork().getKysely<any>()
    await db
      .insertInto('action_logs')
      .values({
        id,
        tenant_id: input.tenantId,
        organization_id: input.organizationId ?? null,
        actor_user_id: input.actorUserId ?? null,
        command_id: input.commandId ?? 'customers.people.update',
        action_label: input.actionLabel ?? 'Update fixture',
        action_type: input.actionType ?? 'edit',
        resource_kind: input.resourceKind ?? 'customers.person',
        resource_id: input.resourceId ?? null,
        parent_resource_kind: input.parentResourceKind ?? null,
        parent_resource_id: input.parentResourceId ?? null,
        related_resource_kind: input.relatedResourceKind ?? null,
        related_resource_id: input.relatedResourceId ?? null,
        execution_state: input.executionState ?? 'done',
        undo_token: input.undoToken ?? null,
        command_payload: input.commandPayload === undefined ? { __redoInput: { name: 'fixture' } } : input.commandPayload,
        snapshot_before: input.snapshotBefore === undefined ? { name: 'Before Fixture' } : input.snapshotBefore,
        snapshot_after: input.snapshotAfter === undefined ? { name: 'After Fixture' } : input.snapshotAfter,
        changes_json: input.changesJson === undefined ? { name: { from: 'Before Fixture', to: 'After Fixture' } } : input.changesJson,
        context_json: input.contextJson === undefined ? { source: 'ui' } : input.contextJson,
        changed_fields: input.changedFields === undefined ? ['name'] : input.changedFields,
        primary_changed_field: input.primaryChangedField === undefined ? 'name' : input.primaryChangedField,
        correlation_keys: input.correlationKeys ?? ['corr-1'],
        source_key: input.sourceKey ?? 'ui',
        stripped_at: input.strippedAt ?? null,
        created_at: now,
        updated_at: updatedAt,
      })
      .execute()
    return id
  }

  async function readRawRow(id: string): Promise<Record<string, unknown> | undefined> {
    const db = orm.em.fork().getKysely<any>()
    return db.selectFrom('action_logs').selectAll().where('id', '=', id).executeTakeFirst()
  }

  function toTimestampMs(value: unknown): number {
    if (value instanceof Date) return value.getTime()
    if (typeof value === 'string' && value.trim().length > 0) return Date.parse(value)
    return Number.NaN
  }

  it('matches each action once by any changed field within scope, including legacy projections', async () => {
    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const scope = { tenantId, organizationId }
    const both = await seedRow({ ...scope, primaryChangedField: 'entity.displayName', changedFields: ['entity.displayName', 'status'] })
    const single = await seedRow({ ...scope, primaryChangedField: 'status', changedFields: ['status'] })
    const legacy = await seedRow({ ...scope, changedFields: null, primaryChangedField: null, changesJson: { status: { to: 'active' } } })
    await seedRow({ tenantId, organizationId: randomUUID(), changedFields: ['status'] })
    const service = new ActionLogService(orm.em.fork())
    for (const { fieldNames, expected } of [
      { fieldNames: ['entity.displayName'], expected: [both] },
      { fieldNames: ['status'], expected: [both, single, legacy] },
      { fieldNames: ['entity.displayName', 'status'], expected: [both, single, legacy] },
    ]) {
      const result = await service.listScoped(
        { kind: 'tenant', tenantId, organizations: { kind: 'some', ids: [organizationId] } },
        { fieldNames },
      )
      expect(result.items.map((row) => row.id).sort()).toEqual(expected.sort())
      expect(result.total).toBe(expected.length)
    }
  })

  it('strips across resource_id, parent_resource_id, and related_resource_id with tenant/org isolation, preserved metadata, undoing retry, and idempotency', async () => {
    const tenantA = randomUUID()
    const tenantB = randomUUID()
    const orgA = randomUUID()
    const orgB = randomUUID()
    const actorId = randomUUID()
    const personId = randomUUID()
    const otherPersonId = randomUUID()
    const priorStrippedAt = new Date('2026-11-15T00:00:00.000Z')

    const directRow = await seedRow({
      tenantId: tenantA,
      organizationId: orgA,
      actorUserId: actorId,
      resourceKind: 'customers.person',
      resourceId: personId,
      undoToken: `tok-direct-${randomUUID()}`,
    })
    const childRow = await seedRow({
      tenantId: tenantA,
      organizationId: orgA,
      actorUserId: actorId,
      resourceKind: 'customers.interaction',
      resourceId: randomUUID(),
      parentResourceKind: 'customers.person',
      parentResourceId: personId,
      undoToken: `tok-child-${randomUUID()}`,
    })
    const relatedRow = await seedRow({
      tenantId: tenantA,
      organizationId: orgA,
      actorUserId: actorId,
      resourceKind: 'sales.deal',
      resourceId: randomUUID(),
      relatedResourceKind: 'customers.person',
      relatedResourceId: personId,
      undoToken: `tok-related-${randomUUID()}`,
    })
    const alreadyCredStrippedRow = await seedRow({
      tenantId: tenantA,
      organizationId: orgA,
      actorUserId: actorId,
      resourceKind: 'auth.user',
      resourceId: personId,
      commandPayload: null,
      undoToken: null,
      strippedAt: priorStrippedAt,
      snapshotBefore: { email: 'fixture@example.test' },
    })
    const nullOrgRow = await seedRow({
      tenantId: tenantA,
      organizationId: null,
      actorUserId: actorId,
      resourceKind: 'auth.user',
      resourceId: personId,
      undoToken: `tok-nullorg-${randomUUID()}`,
    })
    const undoingRow = await seedRow({
      tenantId: tenantA,
      organizationId: orgA,
      actorUserId: actorId,
      resourceKind: 'customers.person',
      resourceId: personId,
      executionState: 'undoing',
      undoToken: `tok-undoing-${randomUUID()}`,
    })
    const otherOrgRow = await seedRow({
      tenantId: tenantA,
      organizationId: orgB,
      actorUserId: actorId,
      resourceKind: 'customers.person',
      resourceId: personId,
      undoToken: `tok-otherorg-${randomUUID()}`,
    })
    const controlSameTenantRow = await seedRow({
      tenantId: tenantA,
      organizationId: orgA,
      actorUserId: actorId,
      resourceKind: 'customers.person',
      resourceId: otherPersonId,
      undoToken: `tok-control-${randomUUID()}`,
    })
    const otherTenantRow = await seedRow({
      tenantId: tenantB,
      organizationId: orgA,
      actorUserId: actorId,
      resourceKind: 'customers.person',
      resourceId: personId,
      undoToken: `tok-othertenant-${randomUUID()}`,
    })

    const service = new ActionLogService(orm.em.fork())
    const refs = [
      { entityType: 'customers:customer_entity', recordId: personId, organizationId: orgA },
      { entityType: 'auth:user', recordId: personId, organizationId: null },
      // Cross-org ref outside orgA scope must be ignored fail-closed
      { entityType: 'customers:customer_entity', recordId: personId, organizationId: orgB },
    ]

    const first = await service.stripForResources({ tenantId: tenantA, organizationId: orgA }, refs)
    expect(first.stripped).toBe(5)
    expect(first.pending).toBe(1)
    expect(first.pendingRefs).toHaveLength(1)

    for (const id of [directRow, childRow, relatedRow, alreadyCredStrippedRow, nullOrgRow]) {
      const row = await readRawRow(id)
      expect(row?.command_payload).toBeNull()
      expect(row?.snapshot_before).toBeNull()
      expect(row?.snapshot_after).toBeNull()
      expect(row?.changes_json).toBeNull()
      expect(row?.context_json).toBeNull()
      expect(row?.undo_token).toBeNull()
      expect(Number.isFinite(toTimestampMs(row?.stripped_at))).toBe(true)
      // Accountability metadata survives
      expect(row?.actor_user_id).toBe(actorId)
      expect(row?.action_type).toBe('edit')
      expect(row?.primary_changed_field).toBe('name')
      expect(row?.source_key).toBe('ui')
      expect(Number.isFinite(toTimestampMs(row?.created_at))).toBe(true)
    }

    // Already-marked row preserved its original stripped_at timestamp via coalesce
    const credRow = await readRawRow(alreadyCredStrippedRow)
    expect(toTimestampMs(credRow?.stripped_at)).toBe(priorStrippedAt.getTime())

    // Undoing row was skipped; other org, control record, and other tenant untouched
    expect((await readRawRow(undoingRow))?.stripped_at).toBeNull()
    expect((await readRawRow(otherOrgRow))?.stripped_at).toBeNull()
    expect((await readRawRow(controlSameTenantRow))?.stripped_at).toBeNull()
    expect((await readRawRow(otherTenantRow))?.stripped_at).toBeNull()

    // Once the in-flight undo finishes, repeating strips the remaining row, then becomes a 0-op
    await service.releaseUndoClaim(undoingRow)
    const second = await service.stripForResources({ tenantId: tenantA, organizationId: orgA }, refs)
    expect(second).toEqual({ stripped: 1, pending: 0, pendingRefs: [] })
    expect(Number.isFinite(toTimestampMs((await readRawRow(undoingRow))?.stripped_at))).toBe(true)

    const third = await service.stripForResources({ tenantId: tenantA, organizationId: orgA }, refs)
    expect(third).toEqual({ stripped: 0, pending: 0, pendingRefs: [] })
  })

  it('refuses stripped rows across all service replay filters and undoableOnly list queries on PostgreSQL', async () => {
    const tenantId = randomUUID()
    const orgId = randomUUID()
    const actorId = randomUUID()
    const resourceId = randomUUID()
    const tOlder = new Date('2026-12-01T10:00:00.000Z')
    const tNewer = new Date('2026-12-01T11:00:00.000Z')

    const strippedDoneToken = `tok-stripped-done-${randomUUID()}`
    const activeDoneToken = `tok-active-done-${randomUUID()}`

    const strippedDoneId = await seedRow({
      tenantId,
      organizationId: orgId,
      actorUserId: actorId,
      resourceKind: 'customers.person',
      resourceId,
      executionState: 'done',
      undoToken: strippedDoneToken,
      strippedAt: tNewer,
      createdAt: tNewer,
      updatedAt: tNewer,
    })
    const activeDoneId = await seedRow({
      tenantId,
      organizationId: orgId,
      actorUserId: actorId,
      resourceKind: 'customers.person',
      resourceId,
      executionState: 'done',
      undoToken: activeDoneToken,
      strippedAt: null,
      createdAt: tOlder,
      updatedAt: tOlder,
    })
    const strippedUndoneId = await seedRow({
      tenantId,
      organizationId: orgId,
      actorUserId: actorId,
      resourceKind: 'customers.person',
      resourceId,
      executionState: 'undone',
      undoToken: null,
      strippedAt: tNewer,
      createdAt: tNewer,
      updatedAt: tNewer,
    })
    const activeUndoneId = await seedRow({
      tenantId,
      organizationId: orgId,
      actorUserId: actorId,
      resourceKind: 'customers.person',
      resourceId,
      executionState: 'undone',
      undoToken: null,
      strippedAt: null,
      createdAt: tOlder,
      updatedAt: tOlder,
    })

    const service = new ActionLogService(orm.em.fork())

    expect(await service.claimForUndo(strippedDoneId)).toBe(false)
    expect(await service.claimForRedo(strippedUndoneId)).toBe(false)
    expect(await service.findByUndoToken(strippedDoneToken)).toBeNull()
    expect((await service.findByUndoToken(activeDoneToken))?.id).toBe(activeDoneId)

    expect((await service.latestUndoableForActor(actorId, { tenantId, organizationId: orgId }))?.id).toBe(activeDoneId)
    expect(
      (await service.latestUndoableForResource({
        actorUserId: actorId,
        tenantId,
        organizationId: orgId,
        resourceKind: 'customers.person',
        resourceId,
      }))?.id,
    ).toBe(activeDoneId)
    expect((await service.latestUndoneForActor(actorId, { tenantId, organizationId: orgId }))?.id).toBe(activeUndoneId)

    const undoableList = await service.listScoped(
      { kind: 'tenant', tenantId, organizations: { kind: 'some', ids: [orgId] } },
      { undoableOnly: true },
    )
    expect(undoableList.items.map((item) => item.id)).toEqual([activeDoneId])
  })

  it('executes stripCredentialHistory against PostgreSQL via MikroORM execute and pg adapter, preserving snapshots and resuming cleanly', async () => {
    const targetTenant = randomUUID()
    const controlTenant = randomUUID()
    const orgId = randomUUID()
    const priorStrippedAt = new Date('2026-11-10T00:00:00.000Z')

    const affectedIds: string[] = []
    for (const kind of CREDENTIAL_HISTORY_RESOURCE_KINDS) {
      affectedIds.push(
        await seedRow({
          tenantId: targetTenant,
          organizationId: orgId,
          resourceKind: kind,
          executionState: kind === 'checkout.link' ? 'undone' : 'done',
          undoToken: kind === 'checkout.link' ? null : `tok-${kind}-${randomUUID()}`,
          commandPayload: { __redoInput: { fixtureField: `synthetic-${kind}` } },
          snapshotBefore: { preserved: `before-${kind}` },
          snapshotAfter: { preserved: `after-${kind}` },
          changesJson: { label: { from: 'a', to: 'b' } },
          contextJson: { source: 'fixture' },
        }),
      )
    }

    const unaffectedSameTenant = await seedRow({
      tenantId: targetTenant,
      organizationId: orgId,
      resourceKind: 'customers.person',
      undoToken: `tok-unaffected-${randomUUID()}`,
    })
    const alreadyStrippedSameTenant = await seedRow({
      tenantId: targetTenant,
      organizationId: orgId,
      resourceKind: 'auth.user',
      commandPayload: null,
      undoToken: null,
      strippedAt: priorStrippedAt,
    })
    const controlTenantAffected = await seedRow({
      tenantId: controlTenant,
      organizationId: orgId,
      resourceKind: 'auth.user',
      undoToken: `tok-control-tenant-${randomUUID()}`,
    })

    // First run via MikroORM connection.execute (same contract as Migration.execute), failing on batch 2
    const connection = orm.em.fork().getConnection()
    let updateCalls = 0
    const flakyExecutor = async (sqlText: string, params: readonly unknown[] = []) => {
      if (sqlText.trim().toLowerCase().startsWith('update ')) {
        updateCalls += 1
        if (updateCalls === 2) {
          throw new Error('simulated mid-run failure on batch 2')
        }
      }
      return connection.execute(sqlText, [...params])
    }

    await expect(
      stripCredentialHistory(flakyExecutor, { tenantId: targetTenant, batchSize: 2 }),
    ).rejects.toThrow('simulated mid-run failure on batch 2')

    // Resume via pg.Client adapter to prove both executor surfaces on real Postgres
    const { Client } = await import('pg')
    const pgClient = new Client({ connectionString: pgUrl })
    await pgClient.connect()
    try {
      const pgExec = createPgCredentialHistoryExecutor(pgClient)
      const resumed = await stripCredentialHistory(pgExec, { tenantId: targetTenant, batchSize: 2 })
      expect(resumed).toEqual({
        tenantsProcessed: 1,
        batches: 2,
        stripped: 4,
      })

      // Idempotent re-run
      const rerun = await stripCredentialHistory(pgExec, { tenantId: targetTenant, batchSize: 2 })
      expect(rerun).toEqual({ tenantsProcessed: 1, batches: 0, stripped: 0 })
    } finally {
      await pgClient.end()
    }

    for (const id of affectedIds) {
      const row = await readRawRow(id)
      expect(row?.command_payload).toBeNull()
      expect(row?.undo_token).toBeNull()
      expect(Number.isFinite(toTimestampMs(row?.stripped_at))).toBe(true)
      expect(row?.snapshot_before).not.toBeNull()
      expect(row?.snapshot_after).not.toBeNull()
      expect(row?.changes_json).not.toBeNull()
      expect(row?.context_json).not.toBeNull()
    }

    expect((await readRawRow(unaffectedSameTenant))?.stripped_at).toBeNull()
    expect((await readRawRow(unaffectedSameTenant))?.undo_token).toBeTruthy()
    expect(toTimestampMs((await readRawRow(alreadyStrippedSameTenant))?.stripped_at)).toBe(priorStrippedAt.getTime())
    expect((await readRawRow(controlTenantAffected))?.stripped_at).toBeNull()
    expect((await readRawRow(controlTenantAffected))?.undo_token).toBeTruthy()
  })

  it('runs the non-transactional migration across tenant and null-tenant partitions and can rerun safely', async () => {
    const ids = await Promise.all([randomUUID(), randomUUID(), null].map((tenantId) => seedRow({
      tenantId,
      resourceKind: 'auth.user',
      commandPayload: { synthetic: true },
      undoToken: randomUUID(),
      snapshotBefore: { preserved: true },
    })))
    const controlId = await seedRow({
      tenantId: randomUUID(),
      resourceKind: 'customers.person',
      commandPayload: { synthetic: true },
    })
    const controlBefore = await readRawRow(controlId)
    const migration = new Migration20261217120000_audit_logs_credential_cleanup(orm.em.getDriver(), orm.config)

    const runner = new MigrationRunner(orm.em.getDriver(), { transactional: true }, orm.config)

    expect(migration.isTransactional()).toBe(false)
    await runner.run(migration, 'up')

    const strippedRows = await Promise.all(ids.map(readRawRow))
    for (const row of strippedRows) {
      expect(row).toMatchObject({
        command_payload: null,
        undo_token: null,
        snapshot_before: { preserved: true },
      })
      expect(Number.isFinite(toTimestampMs(row?.stripped_at))).toBe(true)
    }
    expect(await readRawRow(controlId)).toEqual(controlBefore)

    await runner.run(migration, 'up')
    expect(await Promise.all(ids.map(readRawRow))).toEqual(strippedRows)
  })
})
