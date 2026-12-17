/** @jest-environment node */
import {
  Kysely,
  PostgresDialect,
  sql,
  type Generated,
  type KyselyPlugin,
  type PluginTransformQueryArgs,
  type PluginTransformResultArgs,
  type QueryResult,
  type RootOperationNode,
  type UnknownRow,
} from 'kysely'
import { randomUUID } from 'node:crypto'
import { MikroORM, PostgreSqlDriver } from '@mikro-orm/postgresql'
import { EntityTranslation, EntityTranslationReindexOutbox } from '../../data/entities'
import { Migration20261216120000_translation_reindex_outbox } from '../../migrations/Migration20261216120000_translation_reindex_outbox'
import { deletedTranslationHooks } from '../../lib/deleted-translations'
import { translationEditorVersion } from '../../lib/editor-version'
import { Pool } from 'pg'
import type { StartedTestContainer } from 'testcontainers'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'

const registerCommand = jest.fn()
const mockEmitTranslationsEvent = jest.fn<Promise<void>, unknown[]>().mockResolvedValue(undefined)

jest.mock('@open-mercato/shared/lib/commands', () => ({
  registerCommand,
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))

jest.mock('../../events', () => ({
  emitTranslationsEvent: mockEmitTranslationsEvent,
}))

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

type Translations = Record<string, Record<string, string | null>>

type TestDatabase = {
  entity_translations: {
    id: Generated<string>
    entity_type: string
    entity_id: string
    organization_id: string | null
    tenant_id: string | null
    translations: Translations
    created_at: Generated<Date>
    updated_at: Generated<Date>
  }
}

type Deferred = { promise: Promise<void>; resolve: () => void }

type Outcome = { ok: true } | { ok: false; status?: number; code?: string }

type TranslationKey = Omit<typeof KEY, 'organizationId'> & { organizationId: string | null }
type SaveHandler = CommandHandler<TranslationKey & { translations: Translations }, { rowId: string }>
type DeleteHandler = CommandHandler<TranslationKey, { deleted: boolean }>
type LogEntry = Record<string, unknown>

const KEY = {
  entityType: 'catalog:catalog_product',
  entityId: '11111111-1111-4111-8111-111111111111',
  organizationId: '22222222-2222-4222-8222-222222222222',
  tenantId: '33333333-3333-4333-8333-333333333333',
}

const GLOBAL_KEY = { ...KEY, organizationId: null }

const CONFLICT = expect.objectContaining({ ok: false, status: 409, code: 'translations.errors.undoConflict' })
const LOCK_WAIT_TIMEOUT_MS = 10_000
const LOCK_WAIT_POLL_MS = 25

function createDeferred(): Deferred {
  let resolve: () => void = () => undefined
  const promise = new Promise<void>((resolveDeferred) => {
    resolve = resolveDeferred
  })
  return { promise, resolve }
}

class FirstSelectGate implements KyselyPlugin {
  private armed = false
  private readonly gated = new WeakSet<object>()
  reached = createDeferred()
  release = createDeferred()

  arm(): void {
    this.armed = true
    this.reached = createDeferred()
    this.release = createDeferred()
  }

  transformQuery(args: PluginTransformQueryArgs): RootOperationNode {
    if (this.armed && args.node.kind === 'SelectQueryNode') {
      this.armed = false
      this.gated.add(args.queryId)
    }
    return args.node
  }

  async transformResult(args: PluginTransformResultArgs): Promise<QueryResult<UnknownRow>> {
    if (this.gated.has(args.queryId)) {
      this.gated.delete(args.queryId)
      this.reached.resolve()
      await this.release.promise
    }
    return args.result
  }
}

async function settle(promise: Promise<unknown>): Promise<Outcome> {
  try {
    await promise
    return { ok: true }
  } catch (error) {
    const failure = error as { status?: number; body?: { code?: string }; code?: string }
    return { ok: false, status: failure.status, code: failure.body?.code ?? failure.code }
  }
}

describeWithPostgres('translations undo against concurrent saves on real PostgreSQL', () => {
  let postgres: StartedTestContainer | null = null
  let pool: Pool | null = null
  let database: Kysely<TestDatabase> | null = null
  let save: SaveHandler
  let remove: DeleteHandler
  const gate = new FirstSelectGate()

  function db(): Kysely<TestDatabase> {
    if (!database) throw new Error('[internal] database is not started')
    return database
  }

  function ctx(): CommandRuntimeContext {
    return {
      container: {
        resolve: (name: string) => {
          if (name === 'em') return { getKysely: () => db() }
          throw new Error(`[internal] unexpected resolve ${name}`)
        },
      },
      auth: null,
      organizationScope: null,
      selectedOrganizationId: KEY.organizationId,
      organizationIds: [KEY.organizationId],
    } as unknown as CommandRuntimeContext
  }

  async function runSave(translations: Translations, key: TranslationKey = KEY): Promise<LogEntry> {
    const input = { ...key, translations }
    const prepared = await save.prepare!(input, ctx())
    const result = await save.execute(input, ctx())
    const after = await save.captureAfter!(input, result, ctx())
    const log = await save.buildLog!({ input, result, ctx: ctx(), snapshots: { before: prepared?.before, after } } as never)
    return JSON.parse(JSON.stringify(log)) as LogEntry
  }

  async function runSaveWithLaterSaveBeforeCapture(translations: Translations, laterTranslations: Translations): Promise<LogEntry> {
    const input = { ...KEY, translations }
    const prepared = await save.prepare!(input, ctx())
    const result = await save.execute(input, ctx())
    await runSave(laterTranslations)
    const after = await save.captureAfter!(input, result, ctx())
    const log = await save.buildLog!({ input, result, ctx: ctx(), snapshots: { before: prepared?.before, after } } as never)
    return JSON.parse(JSON.stringify(log)) as LogEntry
  }

  async function runDelete(input: TranslationKey = KEY): Promise<LogEntry> {
    const prepared = await remove.prepare!(input, ctx())
    const result = await remove.execute(input, ctx())
    const log = await remove.buildLog!({ input, result, ctx: ctx(), snapshots: { before: prepared?.before } } as never)
    return JSON.parse(JSON.stringify(log)) as LogEntry
  }

  function undo(handler: SaveHandler | DeleteHandler, logEntry: LogEntry): Promise<unknown> {
    return Promise.resolve(handler.undo!({ input: {} as never, ctx: ctx(), logEntry: logEntry as never }))
  }

  async function current(organizationId: string | null = KEY.organizationId): Promise<Translations | null> {
    const row = await db()
      .selectFrom('entity_translations')
      .select('translations')
      .where(sql<boolean>`organization_id is not distinct from ${organizationId}`)
      .executeTakeFirst()
    return row?.translations ?? null
  }

  async function sawLockWaiter(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const waiting = await sql<{ count: string }>`
        select count(*)::text as count from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'
      `.execute(db())
      if (Number(waiting.rows[0]?.count ?? 0) > 0) return true
      await new Promise((resolve) => setTimeout(resolve, LOCK_WAIT_POLL_MS))
    }
    return false
  }

  async function applyOutboxMigration(direction: 'up' | 'down'): Promise<void> {
    const orm = await MikroORM.init({
      entities: [EntityTranslationReindexOutbox],
      driver: PostgreSqlDriver,
      dbName: 'translations_test',
      connect: false,
    })
    try {
      const migration = new Migration20261216120000_translation_reindex_outbox(orm.em.getDriver(), orm.config)
      await migration[direction]()
      for (const statement of migration.getQueries()) {
        await sql.raw(String(statement)).execute(db())
      }
    } finally {
      await orm.close()
    }
  }

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_USER: 'translations_test', POSTGRES_PASSWORD: 'translations_test', POSTGRES_DB: 'translations_test' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .withStartupTimeout(60_000)
      .start()
    pool = new Pool({
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      user: 'translations_test',
      password: 'translations_test',
      database: 'translations_test',
      max: 10,
    })
    database = new Kysely<TestDatabase>({ dialect: new PostgresDialect({ pool }), plugins: [gate] })
    await sql`
      create table entity_translations (
        id uuid not null default gen_random_uuid() primary key,
        entity_type text not null,
        entity_id text not null,
        organization_id uuid null,
        tenant_id uuid null,
        translations jsonb not null default '{}',
        created_at timestamptz not null default now(),
        updated_at timestamptz not null default now()
      )
    `.execute(db())
    await sql`
      create unique index entity_translations_scope_uq on entity_translations (
        entity_type,
        entity_id,
        coalesce(organization_id, '00000000-0000-0000-0000-000000000000'),
        coalesce(tenant_id, '00000000-0000-0000-0000-000000000000')
      )
    `.execute(db())
    await applyOutboxMigration('up')
    jest.isolateModules(() => {
      require('../translations')
    })
    save = registerCommand.mock.calls.find(([handler]) => handler.id === 'translations.translation.save')?.[0]
    remove = registerCommand.mock.calls.find(([handler]) => handler.id === 'translations.translation.delete')?.[0]
    if (!save || !remove) throw new Error('[internal] translation commands were not registered')
  }, 120_000)

  afterAll(async () => {
    try {
      await database?.destroy()
    } finally {
      await postgres?.stop()
    }
  })

  beforeEach(async () => {
    await sql`delete from entity_translation_reindex_outbox`.execute(db())
    await sql`delete from entity_translations`.execute(db())
  })

  it('restores a deletion snapshot in one statement while preserving replacement translations', async () => {
    const orm = await MikroORM.init({
      driver: PostgreSqlDriver, entities: [EntityTranslation, EntityTranslationReindexOutbox], host: postgres!.getHost(),
      port: postgres!.getMappedPort(5432), dbName: 'translations_test',
      user: 'translations_test', password: 'translations_test',
    })
    try {
      const em = orm.em.fork()
      const rows = Array.from({ length: 3 }, () => ({
        id: randomUUID(), entityId: randomUUID(), entityType: KEY.entityType,
        translations: { en: { name: 'Original' } }, createdAt: new Date().toISOString(),
      }))
      await runSave({ en: { name: 'Replacement' } }, { ...KEY, entityId: rows[1].entityId })
      const execute = jest.spyOn(em, 'execute')
      await deletedTranslationHooks.restore(em, KEY, rows)
      expect(execute).toHaveBeenCalledTimes(1)
      for (const [i, row] of rows.entries()) {
        const saved = await em.findOneOrFail(EntityTranslation, { entityId: row.entityId })
        expect(saved.translations).toEqual(i === 1 ? { en: { name: 'Replacement' } } : row.translations)
        if (i !== 1) expect(saved.id).toBe(row.id)
      }
    } finally {
      await orm.close(true)
    }
  })

  it.each(['save', 'delete'] as const)('replays an editor %s after undo and rejects later edits and replacement rows', async (action) => {
    const original = { en: { name: 'Shoe' }, de: { name: 'Schuh' } }
    const edited = { de: { name: 'Schuh' } }
    await runSave(original)
    const row = await db().selectFrom('entity_translations').selectAll().executeTakeFirstOrThrow()
    const input = { ...KEY, translations: edited, editorVersion: translationEditorVersion(row), editableFields: ['name'] }
    const log = action === 'save' ? await runSave(edited, input) : await runDelete(input)
    const command = action === 'save' ? save : remove
    await undo(command, log)
    expect(await current()).toEqual(original)
    const redo = () => Promise.resolve(command.redo!({ input, ctx: ctx(), logEntry: log as never }))
    await redo()
    expect(await current()).toEqual(action === 'save' ? edited : null)

    await undo(command, log)
    await runSave({ en: { name: 'Another edit' } })
    await expect(redo()).rejects.toMatchObject({ status: 409 })
    expect(await current()).toEqual({ en: { name: 'Another edit' } })

    await runDelete()
    await runSave(original)
    await expect(redo()).rejects.toMatchObject({ status: 409 })
    expect(await current()).toEqual(original)
  })

  it('keeps the winning editor draft when two first saves both see no translation row', async () => {
    const editor = { ...KEY, editorVersion: 'absent', editableFields: ['name'] }
    gate.arm()
    const delayed = settle(save.execute({ ...editor, translations: { en: { name: 'Delayed draft' } } }, ctx()))
    await gate.reached.promise
    try {
      await save.execute({ ...editor, translations: { en: { name: 'Committed draft' } } }, ctx())
    } finally {
      gate.release.resolve()
    }
    expect(await delayed).toEqual({ ok: false, status: 409, code: 'translation_editor_conflict' })
    expect(await current()).toEqual({ en: { name: 'Committed draft' } })
  })

  it('keeps a save that commits while the undo is checking the row', async () => {
    await runSave({ en: { name: 'Shoe' } })
    const log = await runSave({ en: { name: 'Sneaker' } })
    const newer = { en: { name: 'Sneaker' }, fr: { name: 'Baskets' } }

    gate.arm()
    const undone = settle(undo(save, log))
    await gate.reached.promise
    const saved = settle(save.execute({ ...KEY, translations: newer }, ctx()))
    const saveWaitedForUndo = await sawLockWaiter(LOCK_WAIT_TIMEOUT_MS)
    gate.release.resolve()

    expect(await undone).toEqual({ ok: true })
    expect(await saved).toEqual({ ok: true })
    expect(await current()).toEqual(newer)
    expect(saveWaitedForUndo).toBe(true)
  })

  it('refuses the undo when a save was still uncommitted as the undo started', async () => {
    await runSave({ en: { name: 'Shoe' } })
    const log = await runSave({ en: { name: 'Sneaker' } })
    const newer = { en: { name: 'Sneaker' }, fr: { name: 'Baskets' } }

    const client = await pool!.connect()
    try {
      await client.query('begin')
      await client.query('update entity_translations set translations = $1::jsonb, updated_at = now()', [JSON.stringify(newer)])
      const undone = settle(undo(save, log))
      expect(await sawLockWaiter(LOCK_WAIT_TIMEOUT_MS)).toBe(true)
      await client.query('commit')

      expect(await undone).toEqual(CONFLICT)
    } finally {
      client.release()
    }
    expect(await current()).toEqual(newer)
  })

  it('refuses the undo when another save committed between the save and its after snapshot', async () => {
    await runSave({ en: { name: 'Shoe' } })
    const newer = { en: { name: 'Sneaker' }, fr: { name: 'Baskets' } }
    const log = await runSaveWithLaterSaveBeforeCapture({ en: { name: 'Sneaker' } }, newer)

    expect(await settle(undo(save, log))).toEqual(CONFLICT)
    expect(await current()).toEqual(newer)
  })

  it('refuses a create undo when another save committed between the create and its after snapshot', async () => {
    const newer = { en: { name: 'Shoe' }, de: { name: 'Schuh' } }
    const log = await runSaveWithLaterSaveBeforeCapture({ en: { name: 'Shoe' } }, newer)

    expect(await settle(undo(save, log))).toEqual(CONFLICT)
    expect(await current()).toEqual(newer)
  })

  it('refuses a stale undo of a global row and leaves the organization row alone', async () => {
    await runSave({ en: { name: 'Organization shoe' } })
    await runSave({ en: { name: 'Shoe' } }, GLOBAL_KEY)
    const log = await runSave({ en: { name: 'Sneaker' } }, GLOBAL_KEY)
    const newer = { en: { name: 'Sneaker' }, fr: { name: 'Baskets' } }

    const client = await pool!.connect()
    try {
      await client.query('begin')
      await client.query(
        'update entity_translations set translations = $1::jsonb, updated_at = now() where organization_id is null',
        [JSON.stringify(newer)],
      )
      const undone = settle(undo(save, log))
      expect(await sawLockWaiter(LOCK_WAIT_TIMEOUT_MS)).toBe(true)
      await client.query('commit')

      expect(await undone).toEqual(CONFLICT)
    } finally {
      client.release()
    }
    expect(await current(null)).toEqual(newer)
    expect(await current()).toEqual({ en: { name: 'Organization shoe' } })
  })

  it('answers 409 when translations are re-created while a delete is being undone', async () => {
    await runSave({ en: { name: 'Shoe' } })
    const log = await runDelete()
    const newer = { de: { name: 'Schuh' } }

    gate.arm()
    const undone = settle(undo(remove, log))
    await gate.reached.promise
    await save.execute({ ...KEY, translations: newer }, ctx())
    gate.release.resolve()

    expect(await undone).toEqual(CONFLICT)
    expect(await current()).toEqual(newer)
  })

  it('drains outbox rows cleanly on real PostgreSQL with lossless dispatch_token CAS, backoff, and reconcile recovery', async () => {
    const {
      dispatchTranslationReindexIntent,
      reconcileTranslationReindexOutbox,
    } = require('../../lib/reindex-outbox') as typeof import('../../lib/reindex-outbox')
    const countOutbox = async () => {
      const result = await sql<{ count: string }>`select count(*)::text as count from entity_translation_reindex_outbox`.execute(db())
      return Number(result.rows[0]?.count ?? 0)
    }

    await runSave({ en: { name: 'Shoe' } })
    expect(await countOutbox()).toBe(0)

    const log = await runSave({ en: { name: 'Sneaker' } })
    expect(await countOutbox()).toBe(0)

    await undo(save, log)
    expect(await countOutbox()).toBe(0)

    // Simulate transient queue failure: backoff & error must persist on real Postgres (microsecond-safe CAS).
    mockEmitTranslationsEvent.mockRejectedValueOnce(new Error('broker down'))
    await runSave({ en: { name: 'Boot' } })
    expect(await countOutbox()).toBe(1)
    const persisted = await sql<{ id: string; dispatch_token: string; attempts: number; last_error: string | null; next_attempt_at: Date; updated_at: Date }>`
      select id, dispatch_token, attempts, last_error, next_attempt_at, updated_at from entity_translation_reindex_outbox
    `.execute(db())
    expect(persisted.rows).toHaveLength(1)
    expect(persisted.rows[0].attempts).toBe(1)
    expect(persisted.rows[0].last_error).toBe('broker down')

    // Stale CAS delete must NOT erase a newer write's row.
    const staleRow = persisted.rows[0]
    mockEmitTranslationsEvent.mockRejectedValueOnce(new Error('still down'))
    await runSave({ en: { name: 'Sandal' } })
    await dispatchTranslationReindexIntent(db() as never, {
      id: staleRow.id,
      entityType: KEY.entityType,
      entityId: KEY.entityId,
      organizationId: KEY.organizationId,
      tenantId: KEY.tenantId,
      eventId: 'translations.translation.updated',
      dispatchToken: staleRow.dispatch_token,
      attempts: staleRow.attempts,
      updatedAt: staleRow.updated_at,
    })
    expect(await countOutbox()).toBe(1)

    // Reconcile once due drains the remaining row to 0.
    const em = { getKysely: () => db() } as never
    const afterDue = new Date(Date.now() + 60_000)
    const reconciled = await reconcileTranslationReindexOutbox(em, { tenantId: KEY.tenantId, now: afterDue })
    expect(reconciled).toEqual({ processed: 1, succeeded: 1, failed: 0 })
    expect(await countOutbox()).toBe(0)
  })

  it('rolls back only the translation reindex outbox table', async () => {
    await applyOutboxMigration('down')
    try {
      const result = await sql<{ outbox: string | null; translations: string | null }>`
        select to_regclass('entity_translation_reindex_outbox')::text as outbox,
               to_regclass('entity_translations')::text as translations
      `.execute(db())
      expect(result.rows).toEqual([{ outbox: null, translations: 'entity_translations' }])
    } finally {
      await applyOutboxMigration('up')
    }
  })

})
