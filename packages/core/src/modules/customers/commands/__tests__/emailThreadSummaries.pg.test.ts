/** @jest-environment node */
import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/core'
import { PostgreSqlDriver, type EntityManager } from '@mikro-orm/postgresql'
import { asValue, createContainer } from 'awilix'
import type { StartedTestContainer } from 'testcontainers'
import { CommandBus, type CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { decryptWithAesGcm, isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import { registerEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import { lockEntityReferences } from '@open-mercato/shared/lib/entities/reference-lock'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { registerTenantEncryptionSubscriber } from '@open-mercato/shared/lib/encryption/subscriber'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { EncryptionMap } from '@open-mercato/core/modules/entities/data/entities'
import { CustomerEmailThreadSummary, CustomerEmailThreadSummaryEpoch } from '../../data/entities'
import type { EmailThreadSummaryCreateCommandInput } from '../../data/validators'
import {
  bumpEpochAndPurgeEmailThreadSummaries,
  countEmailThreadSummaries,
  deleteEmailThreadSummariesForEntity,
  readSummaryEpoch,
} from '../../lib/emailThreadSummaryStore'
import { EMAIL_THREAD_SUMMARY_CREATE_COMMAND_ID, type EmailThreadSummaryCreateResult } from '../emailThreadSummaries'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn().mockResolvedValue({ translate: (_key: string, fallback?: string) => fallback ?? _key }),
}))

type EpochLockHold = (transactionalEm: EntityManager) => Promise<void>
const mockEpochLockHold: { current: EpochLockHold | null } = { current: null }
jest.mock('../../lib/emailThreadSummaryStore', () => {
  const actual: typeof import('../../lib/emailThreadSummaryStore') = jest.requireActual('../../lib/emailThreadSummaryStore')
  return {
    ...actual,
    lockSummaryEpoch: async (transactionalEm: EntityManager, tenantId: string) => {
      const epoch = await actual.lockSummaryEpoch(transactionalEm, tenantId)
      if (mockEpochLockHold.current) await mockEpochLockHold.current(transactionalEm)
      return epoch
    },
  }
})

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const DB = { dbName: 'thread_summary', user: 'thread_summary', password: 'thread_summary' }
const DEK = Buffer.alloc(32, 5).toString('base64')
const SUMMARY_ENTITY_TYPE = 'customers:customer_email_thread_summary'
const SUMMARY_TEXT = 'ZXQ-MARKER the customer threatens to cancel the renewal unless pricing changes'
const SENTIMENT = 'negative'

type TestOrm = MikroORM<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>
type Scope = { tenantId: string; organizationId: string }
type SummaryRow = {
  id: string
  tenant_id: string
  organization_id: string
  entity_id: string
  thread_key: string
  message_set_digest: string
  locale: string
  summary: string
  sentiment: string
  message_count: number
}
type LoggedAction = Record<string, unknown>

describeWithPostgres('customers.email_thread_summaries.create against PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: TestOrm
  const commandBus = new CommandBus()
  const loggedActions: LoggedAction[] = []
  const kms = {
    getTenantDek: async (tenantId: string) => ({ tenantId, key: DEK, fetchedAt: Date.now() }),
    createTenantDek: async (tenantId: string) => ({ tenantId, key: DEK, fetchedAt: Date.now() }),
    isHealthy: () => true,
  }

  beforeAll(async () => {
    jest.replaceProperty(process, 'env', { ...process.env, TENANT_DATA_ENCRYPTION: 'yes' })
    registerEntityIds({
      customers: {
        customer_email_thread_summary: SUMMARY_ENTITY_TYPE,
        customer_email_thread_summary_epoch: 'customers:customer_email_thread_summary_epoch',
      },
    })
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: DB.dbName, POSTGRES_USER: DB.user, POSTGRES_PASSWORD: DB.password })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    orm = await MikroORM.init<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>({
      driver: PostgreSqlDriver,
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      ...DB,
      entities: [CustomerEmailThreadSummary, CustomerEmailThreadSummaryEpoch, EncryptionMap],
      pool: { min: 0, max: 8 },
      debug: false,
    })
    await orm.schema.create()
    await sqlRows('create table customer_entities (id uuid primary key, tenant_id uuid not null, organization_id uuid not null, deleted_at timestamptz)')
    registerTenantEncryptionSubscriber(orm.em, new TenantDataEncryptionService(orm.em, { kms }))
  }, 180_000)

  afterAll(async () => {
    try {
      await orm?.close(true)
    } finally {
      await postgres?.stop()
      jest.restoreAllMocks()
    }
  }, 60_000)

  beforeEach(() => {
    loggedActions.length = 0
    mockEpochLockHold.current = null
  })

  function newScope(tenantId: string = randomUUID()): Scope {
    return { tenantId, organizationId: randomUUID() }
  }

  function buildInput(
    scope: Scope,
    overrides: Partial<EmailThreadSummaryCreateCommandInput> = {},
  ): EmailThreadSummaryCreateCommandInput {
    return {
      ...scope,
      entityId: randomUUID(),
      threadKey: `thread-${randomUUID()}`,
      messageSetDigest: 'a'.repeat(64),
      locale: 'en',
      summary: SUMMARY_TEXT,
      sentiment: SENTIMENT,
      messageCount: 3,
      expectedEpoch: 0,
      ...overrides,
    }
  }

  function buildCtx(scope: Scope, options: { withEncryptionService?: boolean } = {}): CommandRuntimeContext {
    const em = orm.em.fork()
    const container = createContainer()
    container.register({
      em: asValue(em),
      actionLogService: asValue({
        log: async (entry: LoggedAction) => {
          const stored = { ...entry, id: randomUUID() }
          loggedActions.push(stored)
          return stored
        },
      }),
    })
    if (options.withEncryptionService) {
      container.register({ tenantEncryptionService: asValue(new TenantDataEncryptionService(em, { kms })) })
    }
    return {
      container,
      auth: { sub: randomUUID(), tenantId: scope.tenantId, orgId: scope.organizationId, roles: [] },
      organizationScope: null,
      selectedOrganizationId: scope.organizationId,
      organizationIds: [scope.organizationId],
    } as unknown as CommandRuntimeContext
  }

  async function executeCreate(
    input: EmailThreadSummaryCreateCommandInput,
    options: { withEncryptionService?: boolean } = {},
  ): Promise<EmailThreadSummaryCreateResult> {
    await sqlRows(
      'insert into customer_entities (id, tenant_id, organization_id) values (?, ?, ?) on conflict do nothing',
      [input.entityId, input.tenantId, input.organizationId],
    )
    const execution = await commandBus.execute<EmailThreadSummaryCreateCommandInput, EmailThreadSummaryCreateResult>(
      EMAIL_THREAD_SUMMARY_CREATE_COMMAND_ID,
      { input, ctx: buildCtx({ tenantId: input.tenantId, organizationId: input.organizationId }, options) },
    )
    return execution.result
  }

  async function sqlRows<Row>(text: string, params: unknown[] = []): Promise<Row[]> {
    return orm.em.fork().getConnection().execute<Row[]>(text, params)
  }

  function summaryRows(scope: { tenantId: string; organizationId?: string }): Promise<SummaryRow[]> {
    return scope.organizationId
      ? sqlRows<SummaryRow>(
          'select * from customer_email_thread_summaries where tenant_id = ? and organization_id = ? order by created_at, id',
          [scope.tenantId, scope.organizationId],
        )
      : sqlRows<SummaryRow>('select * from customer_email_thread_summaries where tenant_id = ? order by created_at, id', [
          scope.tenantId,
        ])
  }

  function epochRows(tenantId: string): Promise<Array<{ tenant_id: string; epoch: number }>> {
    return sqlRows('select tenant_id, epoch from customer_email_thread_summary_epochs where tenant_id = ?', [tenantId])
  }

  async function waitUntilBlockedBy(blockerPid: number, pending: Promise<unknown>): Promise<void> {
    let settled = false
    void pending.then(() => { settled = true }, () => { settled = true })
    for (let attempt = 0; attempt < 400; attempt += 1) {
      const rows = await sqlRows<{ waiting: number }>(
        'select count(*)::int as waiting from pg_stat_activity where ? = any(pg_blocking_pids(pid))',
        [blockerPid],
      )
      if (rows[0].waiting > 0) return
      if (settled) throw new Error('[internal] The waiting transaction finished without waiting for the blocker')
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    throw new Error('[internal] The waiting transaction never waited for the blocker')
  }

  function holdNextEpochLock(): { lockedBy: Promise<number>; release: () => void } {
    let publishPid: (pid: number) => void = () => undefined
    let release: () => void = () => undefined
    const lockedBy = new Promise<number>((resolve) => { publishPid = resolve })
    const released = new Promise<void>((resolve) => { release = resolve })
    mockEpochLockHold.current = async (transactionalEm) => {
      mockEpochLockHold.current = null
      const [{ pid }] = await transactionalEm.execute<Array<{ pid: number }>>('select pg_backend_pid() as pid')
      publishPid(pid)
      await released
    }
    return { lockedBy, release }
  }

  it('inserts the epoch row and the summary for the first summary of a tenant', async () => {
    const scope = newScope()
    const input = buildInput(scope)
    expect(await readSummaryEpoch(orm.em.fork(), scope.tenantId)).toBe(0)
    expect(await epochRows(scope.tenantId)).toEqual([])

    const result = await executeCreate(input)

    expect(result).toEqual({ id: expect.any(String), inserted: true })
    expect(Object.keys(result).sort()).toEqual(['id', 'inserted'])
    expect(await epochRows(scope.tenantId)).toEqual([{ tenant_id: scope.tenantId, epoch: 0 }])
    const rows = await summaryRows(scope)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      id: result.id,
      tenant_id: scope.tenantId,
      organization_id: scope.organizationId,
      entity_id: input.entityId,
      thread_key: input.threadKey,
      message_set_digest: input.messageSetDigest,
      locale: 'en',
      summary: SUMMARY_TEXT,
      sentiment: SENTIMENT,
      message_count: 3,
    })
    expect(await countEmailThreadSummaries(orm.em.fork(), scope)).toBe(1)
  })

  it('writes one ids-only, non-replayable audit entry for the insert', async () => {
    const scope = newScope()
    const input = buildInput(scope)

    const result = await executeCreate(input)

    expect(loggedActions).toHaveLength(1)
    expect(loggedActions[0]).toMatchObject({
      commandId: EMAIL_THREAD_SUMMARY_CREATE_COMMAND_ID,
      resourceKind: 'customers.email_thread_summary',
      resourceId: result.id,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
    })
    const serialized = JSON.stringify(loggedActions)
    expect(serialized).not.toContain(SUMMARY_TEXT)
    expect(serialized).not.toContain('ZXQ-MARKER')
    expect(serialized).not.toContain(SENTIMENT)
    expect(loggedActions[0].undoToken ?? null).toBeNull()
  })

  it('answers inserted=false for a second identical key and keeps exactly one row', async () => {
    const scope = newScope()
    const input = buildInput(scope)
    const first = await executeCreate(input)
    loggedActions.length = 0

    const second = await executeCreate({ ...input, summary: 'A different summary of the same window', sentiment: 'positive' })

    expect(first.inserted).toBe(true)
    expect(second).toEqual({ id: null, inserted: false })
    const rows = await summaryRows(scope)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ id: first.id, summary: SUMMARY_TEXT, sentiment: SENTIMENT })
    expect(await epochRows(scope.tenantId)).toEqual([{ tenant_id: scope.tenantId, epoch: 0 }])
    expect(loggedActions).toEqual([])
  })

  it('lets only one of several concurrent identical inserts win', async () => {
    const scope = newScope()
    const input = buildInput(scope)

    const results = await Promise.all(Array.from({ length: 5 }, () => executeCreate(input)))

    const winners = results.filter((result) => result.inserted)
    const losers = results.filter((result) => !result.inserted)
    expect(winners).toEqual([{ id: expect.any(String), inserted: true }])
    expect(losers).toHaveLength(4)
    for (const loser of losers) {
      expect(loser).toEqual({ id: null, inserted: false })
      expect(Object.keys(loser).sort()).toEqual(['id', 'inserted'])
    }
    expect((await summaryRows(scope)).map((row) => row.id)).toEqual([winners[0].id])
    expect(await epochRows(scope.tenantId)).toHaveLength(1)
  })

  it('treats every part of the key as distinguishing', async () => {
    const scope = newScope()
    const input = buildInput(scope)
    const variants: EmailThreadSummaryCreateCommandInput[] = [
      input,
      { ...input, locale: 'pl' },
      { ...input, messageSetDigest: 'b'.repeat(64) },
      { ...input, threadKey: `${input.threadKey}-other` },
      { ...input, entityId: randomUUID() },
    ]

    for (const variant of variants) {
      expect(await executeCreate(variant)).toMatchObject({ inserted: true })
    }

    expect(await summaryRows(scope)).toHaveLength(variants.length)
  })

  it('purges the tenant, bumps the epoch and refuses a later insert that carries the old epoch', async () => {
    const scope = newScope()
    const input = buildInput(scope)
    const epochAtStart = await readSummaryEpoch(orm.em.fork(), scope.tenantId)
    expect(await executeCreate({ ...input, expectedEpoch: epochAtStart })).toMatchObject({ inserted: true })
    expect(await executeCreate(buildInput(scope))).toMatchObject({ inserted: true })
    loggedActions.length = 0

    const removed = await bumpEpochAndPurgeEmailThreadSummaries(orm.em.fork(), { tenantId: scope.tenantId })

    expect(removed).toBe(2)
    expect(await summaryRows(scope)).toEqual([])
    expect(await readSummaryEpoch(orm.em.fork(), scope.tenantId)).toBe(epochAtStart + 1)

    const stale = await executeCreate({ ...input, expectedEpoch: epochAtStart })

    expect(stale).toEqual({ id: null, inserted: false, reason: 'stale' })
    expect(await summaryRows(scope)).toEqual([])
    expect(loggedActions).toEqual([])

    const fresh = await executeCreate({ ...input, expectedEpoch: epochAtStart + 1 })

    expect(fresh).toMatchObject({ inserted: true })
    expect(await summaryRows(scope)).toHaveLength(1)
  })

  it('bumps the epoch of a tenant that never stored a summary, so an in-flight first insert is refused', async () => {
    const scope = newScope()
    const epochAtStart = await readSummaryEpoch(orm.em.fork(), scope.tenantId)

    const removed = await bumpEpochAndPurgeEmailThreadSummaries(orm.em.fork(), { tenantId: scope.tenantId })

    expect(epochAtStart).toBe(0)
    expect(removed).toBe(0)
    expect(await epochRows(scope.tenantId)).toEqual([{ tenant_id: scope.tenantId, epoch: 1 }])
    expect(await executeCreate(buildInput(scope, { expectedEpoch: epochAtStart }))).toEqual({
      id: null,
      inserted: false,
      reason: 'stale',
    })
    expect(await summaryRows(scope)).toEqual([])
  })

  it('makes an insert that races an uncommitted erasure wait and then see the bumped epoch', async () => {
    const scope = newScope()
    const input = buildInput(scope)
    expect(await executeCreate(buildInput(scope))).toMatchObject({ inserted: true })
    const epochAtStart = await readSummaryEpoch(orm.em.fork(), scope.tenantId)

    const erasure = orm.em.fork()
    await erasure.begin()
    let pending: Promise<EmailThreadSummaryCreateResult> | undefined
    try {
      const [{ pid }] = await erasure.execute<Array<{ pid: number }>>('select pg_backend_pid() as pid')
      await bumpEpochAndPurgeEmailThreadSummaries(erasure, { tenantId: scope.tenantId })
      pending = executeCreate({ ...input, expectedEpoch: epochAtStart })
      await waitUntilBlockedBy(pid, pending)
      await erasure.commit()
    } catch (error) {
      await erasure.rollback()
      await pending?.catch(() => undefined)
      throw error
    }

    expect(await pending).toEqual({ id: null, inserted: false, reason: 'stale' })
    expect(await summaryRows(scope)).toEqual([])
    expect(await readSummaryEpoch(orm.em.fork(), scope.tenantId)).toBe(epochAtStart + 1)
  })

  it('makes an erasure that races an uncommitted insert wait and then delete the inserted row', async () => {
    const scope = newScope()
    expect(await executeCreate(buildInput(scope))).toMatchObject({ inserted: true })
    const epochAtStart = await readSummaryEpoch(orm.em.fork(), scope.tenantId)
    const input = buildInput(scope, { expectedEpoch: epochAtStart })
    const hold = holdNextEpochLock()

    const pendingCreate = executeCreate(input)
    let pendingErasure: Promise<number> | undefined
    try {
      const commandPid = await Promise.race([
        hold.lockedBy,
        pendingCreate.then(() => {
          throw new Error('[internal] The command finished without taking the epoch lock')
        }),
      ])
      pendingErasure = bumpEpochAndPurgeEmailThreadSummaries(orm.em.fork(), { tenantId: scope.tenantId })
      await waitUntilBlockedBy(commandPid, pendingErasure)
    } catch (error) {
      hold.release()
      await pendingCreate.catch(() => undefined)
      await pendingErasure?.catch(() => undefined)
      throw error
    }
    hold.release()

    expect(await pendingCreate).toEqual({ id: expect.any(String), inserted: true })
    expect(await pendingErasure).toBe(2)
    expect(await summaryRows(scope)).toEqual([])
    expect(await readSummaryEpoch(orm.em.fork(), scope.tenantId)).toBe(epochAtStart + 1)
    expect(await executeCreate({ ...input, threadKey: `${input.threadKey}-after` })).toEqual({
      id: null,
      inserted: false,
      reason: 'stale',
    })
  })

  it('makes an insert that races a customer merge wait and then refuses it for the merged-away record', async () => {
    const scope = newScope()
    const input = buildInput(scope)
    expect(await executeCreate(input)).toMatchObject({ inserted: true })

    const merge = orm.em.fork()
    await merge.begin()
    let pending: Promise<EmailThreadSummaryCreateResult> | undefined
    try {
      const [{ pid }] = await merge.execute<Array<{ pid: number }>>('select pg_backend_pid() as pid')
      await lockEntityReferences(merge, [{ ...scope, entityId: 'customers:customer_entity', recordId: input.entityId }])
      expect(await deleteEmailThreadSummariesForEntity(merge, { ...scope, entityId: input.entityId })).toBe(1)
      await merge.execute('update customer_entities set deleted_at = now() where id = ?', [input.entityId])
      pending = executeCreate({ ...input, threadKey: `${input.threadKey}-late` })
      await waitUntilBlockedBy(pid, pending)
      await merge.commit()
    } catch (error) {
      await merge.rollback()
      await pending?.catch(() => undefined)
      throw error
    }

    expect(await pending).toEqual({ id: null, inserted: false, reason: 'stale' })
    expect(await summaryRows(scope)).toEqual([])
    expect(await readSummaryEpoch(orm.em.fork(), scope.tenantId)).toBe(0)
  })

  it('makes the first insert of a tenant wait for an uncommitted first erasure and then see the bumped epoch', async () => {
    const scope = newScope()
    const epochAtStart = await readSummaryEpoch(orm.em.fork(), scope.tenantId)
    const input = buildInput(scope, { expectedEpoch: epochAtStart })
    expect(epochAtStart).toBe(0)
    expect(await epochRows(scope.tenantId)).toEqual([])

    const erasure = orm.em.fork()
    await erasure.begin()
    let pendingCreate: Promise<EmailThreadSummaryCreateResult> | undefined
    try {
      const [{ pid: erasePid }] = await erasure.execute<Array<{ pid: number }>>('select pg_backend_pid() as pid')
      expect(await bumpEpochAndPurgeEmailThreadSummaries(erasure, { tenantId: scope.tenantId })).toBe(0)
      pendingCreate = executeCreate(input)
      await waitUntilBlockedBy(erasePid, pendingCreate)
      await erasure.commit()
    } catch (error) {
      await erasure.rollback()
      await pendingCreate?.catch(() => undefined)
      throw error
    }

    expect(await pendingCreate).toEqual({ id: null, inserted: false, reason: 'stale' })
    expect(await summaryRows(scope)).toEqual([])
    expect(await epochRows(scope.tenantId)).toEqual([{ tenant_id: scope.tenantId, epoch: 1 }])
  })

  it('makes the first erasure of a tenant wait for an uncommitted first insert and then delete the inserted row', async () => {
    const scope = newScope()
    const epochAtStart = await readSummaryEpoch(orm.em.fork(), scope.tenantId)
    const input = buildInput(scope, { expectedEpoch: epochAtStart })
    expect(epochAtStart).toBe(0)
    expect(await epochRows(scope.tenantId)).toEqual([])
    const hold = holdNextEpochLock()

    const pendingCreate = executeCreate(input)
    let pendingErasure: Promise<number> | undefined
    try {
      const commandPid = await Promise.race([
        hold.lockedBy,
        pendingCreate.then(() => {
          throw new Error('[internal] The command finished without taking the epoch lock')
        }),
      ])
      pendingErasure = bumpEpochAndPurgeEmailThreadSummaries(orm.em.fork(), { tenantId: scope.tenantId })
      await waitUntilBlockedBy(commandPid, pendingErasure)
    } catch (error) {
      hold.release()
      await pendingCreate.catch(() => undefined)
      await pendingErasure?.catch(() => undefined)
      throw error
    }
    hold.release()

    const created = await pendingCreate
    expect(created).toEqual({ id: expect.any(String), inserted: true })
    expect(await pendingErasure).toBe(1)
    expect(await summaryRows(scope)).toEqual([])
    expect(await epochRows(scope.tenantId)).toEqual([{ tenant_id: scope.tenantId, epoch: 1 }])
    expect(await executeCreate({ ...input, threadKey: `${input.threadKey}-after` })).toEqual({
      id: null,
      inserted: false,
      reason: 'stale',
    })
  })

  it('leaves another organization and another tenant untouched by an organization-scoped purge', async () => {
    const purged = newScope()
    const sibling = newScope(purged.tenantId)
    const otherTenant = newScope()
    expect(await executeCreate(buildInput(purged))).toMatchObject({ inserted: true })
    expect(await executeCreate(buildInput(purged))).toMatchObject({ inserted: true })
    const siblingInsert = await executeCreate(buildInput(sibling))
    const otherTenantInsert = await executeCreate(buildInput(otherTenant))

    const removed = await bumpEpochAndPurgeEmailThreadSummaries(orm.em.fork(), purged)

    expect(removed).toBe(2)
    expect(await summaryRows(purged)).toEqual([])
    expect((await summaryRows(sibling)).map((row) => row.id)).toEqual([siblingInsert.id])
    expect((await summaryRows(otherTenant)).map((row) => row.id)).toEqual([otherTenantInsert.id])
    expect(await countEmailThreadSummaries(orm.em.fork(), { tenantId: purged.tenantId })).toBe(1)
    expect(await countEmailThreadSummaries(orm.em.fork(), purged)).toBe(0)
    expect(await countEmailThreadSummaries(orm.em.fork(), sibling)).toBe(1)
    expect(await readSummaryEpoch(orm.em.fork(), purged.tenantId)).toBe(1)
    expect(await readSummaryEpoch(orm.em.fork(), otherTenant.tenantId)).toBe(0)
    expect(await executeCreate(buildInput(sibling, { expectedEpoch: 0 }))).toEqual({
      id: null,
      inserted: false,
      reason: 'stale',
    })
    expect(await executeCreate(buildInput(otherTenant, { expectedEpoch: 0 }))).toMatchObject({ inserted: true })
  })

  it('rejects a sentiment outside the check constraint without leaking the summary in the error', async () => {
    const scope = newScope()
    const em = orm.em.fork()
    const now = new Date()

    const rejection = await em
      .getConnection()
      .execute(
        `insert into customer_email_thread_summaries
           (tenant_id, organization_id, entity_id, thread_key, message_set_digest, locale, summary, sentiment, message_count, created_at, updated_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [scope.tenantId, scope.organizationId, randomUUID(), 'thread', 'a'.repeat(64), 'en', SUMMARY_TEXT, 'furious', 1, now, now],
      )
      .then(() => null, (error: unknown) => error)

    expect(rejection).toMatchObject({ code: '23514' })
    expect(await summaryRows(scope)).toEqual([])
  })

  it('stores the summary column as ciphertext for a tenant that uses encryption, healing the missing map first', async () => {
    const scope = newScope()
    const seedEm = orm.em.fork()
    seedEm.create(EncryptionMap, {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      entityId: 'customers:customer_interaction',
      fieldsJson: [{ field: 'title' }],
      isActive: true,
    }, { partial: true })
    await seedEm.flush()
    const input = buildInput(scope)

    const result = await executeCreate(input, { withEncryptionService: true })

    expect(result).toEqual({ id: expect.any(String), inserted: true })
    const maps = await sqlRows<{ fields_json: Array<{ field: string }>; is_active: boolean }>(
      'select fields_json, is_active from encryption_maps where tenant_id = ? and entity_id = ? and deleted_at is null',
      [scope.tenantId, SUMMARY_ENTITY_TYPE],
    )
    expect(maps).toHaveLength(1)
    expect(maps[0].is_active).toBe(true)
    expect(maps[0].fields_json.map((rule) => rule.field)).toContain('summary')

    const rows = await summaryRows(scope)
    expect(rows).toHaveLength(1)
    expect(rows[0].summary).not.toBe(SUMMARY_TEXT)
    expect(rows[0].summary).not.toContain('ZXQ-MARKER')
    expect(isEncryptedPayloadShape(rows[0].summary)).toBe(true)
    expect(decryptWithAesGcm(rows[0].summary, DEK)).toBe(SUMMARY_TEXT)
    expect(rows[0].sentiment).toBe(SENTIMENT)
    expect(JSON.stringify(rows)).not.toContain('ZXQ-MARKER')
    expect(JSON.stringify(loggedActions)).not.toContain('ZXQ-MARKER')

    const stored = await findOneWithDecryption(
      orm.em.fork(),
      CustomerEmailThreadSummary,
      { id: String(result.id), ...scope },
      undefined,
      scope,
    )
    expect(stored).toMatchObject({ summary: SUMMARY_TEXT, sentiment: SENTIMENT, messageCount: 3 })

    expect(await executeCreate(input, { withEncryptionService: true })).toEqual({ id: null, inserted: false })
    expect(await summaryRows(scope)).toHaveLength(1)
  })

  it('stores plaintext for a tenant with no encryption maps, the documented non-encrypted default', async () => {
    const scope = newScope()

    const result = await executeCreate(buildInput(scope), { withEncryptionService: true })

    expect(result).toMatchObject({ inserted: true })
    const rows = await summaryRows(scope)
    expect(rows[0].summary).toBe(SUMMARY_TEXT)
    expect(
      await sqlRows('select id from encryption_maps where tenant_id = ? and entity_id = ?', [scope.tenantId, SUMMARY_ENTITY_TYPE]),
    ).toEqual([])
  })
})
