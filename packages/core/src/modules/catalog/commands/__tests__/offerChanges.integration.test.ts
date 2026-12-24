/** @jest-environment node */
import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/core'
import { PostgreSqlDriver, type EntityManager } from '@mikro-orm/postgresql'
import type { CommandHandler, CommandRuntimeContext, CommandUndoLogEntry } from '@open-mercato/shared/lib/commands'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import type { StartedTestContainer } from 'testcontainers'
import { registerDeletedTranslationHooks } from '@open-mercato/core/helpers/localization/deletedTranslations'
import { E } from '#generated/entities.ids.generated'
import { EntityTranslation } from '@open-mercato/core/modules/translations/data/entities'
import { deletedTranslationHooks } from '@open-mercato/core/modules/translations/lib/deleted-translations'
import { CatalogOffer, CatalogProduct } from '../../data/entities'
import { productUpdateSchema } from '../../data/validators'
import { offerChangesHeader, offerChangesProtocol, type OfferChangesSnapshot } from '../../lib/offerChangesProtocol'

const registered = new Map<string, CommandHandler<Record<string, unknown>, Result>>()
const customValues = new Map<string, Record<string, unknown>>()
const emitEvent = jest.fn().mockResolvedValue(undefined)
const markOrmEntityChange = jest.fn()

type Result = {
  offerId?: string
  productId?: string
  updatedAt: string
  offers?: OfferChangesSnapshot[]
  offerChangesProtocol?: string
}

jest.mock('@open-mercato/shared/lib/commands', () => ({
  registerCommand: (handler: CommandHandler<Record<string, unknown>, Result>) => registered.set(handler.id, handler),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string, fallback?: string) => fallback ?? key }),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (em: EntityManager, ...args: Parameters<EntityManager['find']>) => em.find(...args.slice(0, 3) as typeof args),
  findOneWithDecryption: (em: EntityManager, ...args: Parameters<EntityManager['findOne']>) => em.findOne(...args.slice(0, 3) as typeof args),
}))
jest.mock('@open-mercato/shared/lib/crud/custom-fields', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/crud/custom-fields'),
  loadCustomFieldValues: async ({ recordIds }: { recordIds: string[] }) => Object.fromEntries(
    recordIds.map((recordId) => [recordId, Object.fromEntries(
      Object.entries(customValues.get(recordId) ?? {}).map(([key, value]) => [`cf_${key}`, value]),
    )]),
  ),
}))
jest.mock('@open-mercato/shared/lib/commands/customFieldSnapshots', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/commands/customFieldSnapshots'),
  loadCustomFieldSnapshot: async (_em: EntityManager, { recordId }: { recordId: string }) =>
    ({ ...customValues.get(recordId) }),
}))

function command(id: string) {
  const handler = registered.get(id)
  if (!handler) throw new Error('[internal] command missing: ' + id)
  return handler
}

function gate() {
  let signal!: () => void
  let release!: () => void
  const reached = new Promise<void>((resolve) => { signal = resolve })
  const resumed = new Promise<void>((resolve) => { release = resolve })
  return { reached, release, pause: async () => { signal(); await resumed } }
}

function expectedConflict(currentUpdatedAt: string, expectedUpdatedAt: string) {
  return { status: 409, body: { error: 'record_modified', code: 'optimistic_lock_conflict', currentUpdatedAt, expectedUpdatedAt } }
}

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

describe('product offer changes request', () => {
  const id = randomUUID()
  const token = '2026-01-01T10:00:00.000Z'
  const upsert = { id, channelId: randomUUID(), title: 'Synthetic offer', updatedAt: token }

  it('keeps the legacy request and accepts versioned custom fields', () => {
    expect(productUpdateSchema.parse({ id, offers: [upsert] }).offers?.[0]).not.toHaveProperty('id')
    const result = productUpdateSchema.parse({
      id, offerChanges: { upserts: [{ ...upsert, 'cf:source': 'manual', customFields: { memo: null } }], deletes: [] },
    })
    expect(result.offerChanges?.upserts[0]).toMatchObject({ 'cf:source': 'manual', customFields: { memo: null } })
  })

  it.each([
    { offerChanges: { upserts: [{ ...upsert, updatedAt: undefined }], deletes: [] } },
    { offerChanges: { upserts: [{ ...upsert, id: undefined }], deletes: [] } },
    { offerChanges: { upserts: [upsert], deletes: [{ id }] } },
    { offerChanges: { upserts: [upsert], deletes: [{ id: id.toUpperCase(), updatedAt: token }] } },
    { offerChanges: { upserts: [{ ...upsert, organizationId: randomUUID() }], deletes: [] } },
    { offers: [], offerChanges: { upserts: [], deletes: [] } },
  ])('rejects invalid or ambiguous offer deltas %#', (input) => {
    expect(productUpdateSchema.safeParse({ id, ...input }).success).toBe(false)
  })
})

describeWithPostgres('catalog offer transactions against PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM<PostgreSqlDriver, EntityManager>
  const tenantId = randomUUID()
  const organizationId = randomUUID()
  const userId = randomUUID()
  const initialVersion = '2026-01-01T10:00:00.000Z'

  beforeAll(async () => {
    require('../products')
    require('../offers')
    registerDeletedTranslationHooks(deletedTranslationHooks)
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: 'catalog_offer_test', POSTGRES_USER: 'catalog_test', POSTGRES_PASSWORD: 'catalog_test' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    orm = await MikroORM.init({
      driver: PostgreSqlDriver,
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'catalog_offer_test',
      user: 'catalog_test',
      password: 'catalog_test',
      entities: [CatalogProduct, CatalogOffer, EntityTranslation],
      pool: { min: 0, max: 8 },
    })
    await orm.schema.create()
  }, 120_000)

  afterAll(async () => {
    await Promise.allSettled([orm?.close(true)])
    await Promise.allSettled([postgres?.stop()])
  })

  beforeEach(() => {
    customValues.clear()
    emitEvent.mockClear()
    markOrmEntityChange.mockClear()
  })

  function context(options: { parentVersion?: string; offerVersion?: string; pause?: () => Promise<void>; method?: string } = {}) {
    const headers = new Headers()
    if (options.parentVersion) {
      headers.set(offerChangesHeader, offerChangesProtocol)
      headers.set(OPTIMISTIC_LOCK_HEADER_NAME, options.parentVersion)
    }
    if (options.offerVersion) headers.set(OPTIMISTIC_LOCK_HEADER_NAME, options.offerVersion)
    const em = orm.em.fork()
    const services: Record<string, unknown> = {
      em,
      eventBus: { emitEvent },
      dataEngine: {
        markOrmEntityChange,
        setCustomFields: async ({ recordId, values }: { recordId: string; values: Record<string, unknown> }) => {
          const saved = { ...customValues.get(recordId) }
          for (const [key, value] of Object.entries(values)) {
            if (value === null) delete saved[key]
            else saved[key] = value
          }
          customValues.set(recordId, saved)
        },
      },
    }
    const ctx = {
      container: { resolve: (name: string) => services[name] },
      auth: { sub: userId, tenantId, orgId: organizationId },
      organizationScope: { tenantId, allowedIds: [organizationId] },
      selectedOrganizationId: organizationId,
      request: new Request('http://localhost/api/catalog/products', { method: options.method ?? 'PUT', headers }),
      beforeTransactionalWrite: options.pause,
    } as CommandRuntimeContext
    return ctx
  }

  async function seed(scope = { tenantId, organizationId }) {
    const em = orm.em.fork()
    const updatedAt = new Date(initialVersion)
    const product = em.create(CatalogProduct, { ...scope, title: 'Original product', updatedAt })
    const first = em.create(CatalogOffer, { ...scope, product, channelId: randomUUID(), title: 'First', updatedAt })
    const second = em.create(CatalogOffer, { ...scope, product, channelId: randomUUID(), title: 'Second', updatedAt })
    await em.flush()
    return { product, first, second }
  }

  function change(offer: CatalogOffer, title = 'Edited offer', extra = {}) {
    return { id: offer.id, channelId: offer.channelId, title, updatedAt: initialVersion, ...extra }
  }

  it('rolls back earlier parent and sibling changes when the offer batch fails during its write', async () => {
    const { product, first, second } = await seed()
    const em = orm.em.fork()
    await em.nativeUpdate(CatalogOffer, { id: second.id }, { deletedAt: new Date() })
    await expect(command('catalog.products.update').execute({
      id: product.id,
      title: 'Uncommitted parent',
      offerChanges: { upserts: [
        change(first, 'Uncommitted sibling'),
        { channelId: second.channelId, title: 'Violates the unique database constraint' },
      ], deletes: [] },
    }, context({ parentVersion: initialVersion }))).rejects.toMatchObject({ status: 400 })
    expect(await em.findOneOrFail(CatalogProduct, product.id)).toMatchObject({ title: product.title, updatedAt: product.updatedAt })
    expect(await em.findOneOrFail(CatalogOffer, first.id)).toMatchObject({ title: first.title, updatedAt: first.updatedAt })
    expect(emitEvent).not.toHaveBeenCalled()
    expect(markOrmEntityChange).not.toHaveBeenCalled()
  })

  it('preserves the committed direct edit and rolls back a stale parent/sibling batch', async () => {
    const { product, first, second } = await seed()
    const seedEm = orm.em.fork()
    seedEm.create(EntityTranslation, {
      entityType: E.catalog.catalog_offer,
      entityId: second.id,
      tenantId,
      organizationId,
      translations: { pl: { title: 'Druga oferta' } },
    })
    await seedEm.flush()
    const direct = await command('catalog.offers.update').execute({ id: first.id, title: 'Standalone edit' }, context({ offerVersion: initialVersion }))
    emitEvent.mockClear()
    await expect(command('catalog.products.update').execute({
      id: product.id,
      title: 'Losing parent',
      offerChanges: {
        upserts: [change(first), { channelId: randomUUID(), title: 'Losing new offer' }],
        deletes: [{ id: second.id, updatedAt: initialVersion }],
      },
    }, context({ parentVersion: initialVersion }))).rejects.toMatchObject(expectedConflict(direct.updatedAt, initialVersion))

    const em = orm.em.fork()
    expect(await em.findOneOrFail(CatalogProduct, product.id)).toMatchObject({ title: product.title, updatedAt: product.updatedAt })
    expect(await em.findOneOrFail(CatalogOffer, first.id)).toMatchObject({ title: 'Standalone edit' })
    expect(await em.count(CatalogOffer, { product: product.id })).toBe(2)
    expect(await em.count(EntityTranslation, { entityType: E.catalog.catalog_offer, entityId: second.id, tenantId, organizationId })).toBe(1)
    expect(emitEvent).not.toHaveBeenCalled()
    expect(markOrmEntityChange).not.toHaveBeenCalled()
  })

  it.each(['update', 'delete'] as const)('rejects a standalone %s waiting behind a nested writer', async (operation) => {
    const { product, first } = await seed()
    const locked = gate()
    const nested = command('catalog.products.update').execute({
      id: product.id, offerChanges: { upserts: [change(first)], deletes: [] },
    }, context({ parentVersion: initialVersion, pause: locked.pause }))
    const waiting = Promise.race([locked.reached, nested.then(() => { throw new Error('[internal] expected transaction gate') })])
    await waiting
    const direct = command('catalog.offers.' + operation).execute({ id: first.id, title: 'Losing edit' },
      context({ offerVersion: initialVersion, method: operation === 'delete' ? 'DELETE' : 'PUT' }))
    const directFailure = direct.catch((error: unknown) => error)
    let sawBlockedWriter = false
    try {
      const em = orm.em.fork()
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const [row] = await em.execute<Array<{ waiting: boolean }>>(
          "select exists (select from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock') as waiting",
        )
        if (row.waiting) {
          sawBlockedWriter = true
          break
        }
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
    } finally {
      locked.release()
    }
    const won = await nested
    expect(sawBlockedWriter).toBe(true)
    const nextVersion = won.offers?.find((offer) => offer.id === first.id)?.updatedAt
    expect(nextVersion).toBeDefined()
    expect(await directFailure).toMatchObject(expectedConflict(nextVersion!, initialVersion))
    expect(await orm.em.fork().findOneOrFail(CatalogOffer, first.id)).toMatchObject({ title: 'Edited offer' })
    expect(emitEvent).toHaveBeenCalledTimes(1)
  })

  it('returns a non-leaking conflict for a foreign id and rejects untouched-channel collisions', async () => {
    const { product, first, second } = await seed()
    const { first: foreign } = await seed({ tenantId, organizationId: randomUUID() })
    const ctx = context({ parentVersion: initialVersion })
    await expect(command('catalog.products.update').execute({
      id: product.id, offerChanges: { upserts: [change(foreign)], deletes: [] },
    }, ctx)).rejects.toMatchObject(expectedConflict(initialVersion, initialVersion))
    await expect(command('catalog.products.update').execute({
      id: product.id, offerChanges: { upserts: [change(first, 'Duplicate', { channelId: second.channelId })], deletes: [] },
    }, ctx)).rejects.toMatchObject({ status: 400 })
    expect(await orm.em.fork().count(CatalogOffer, { product: product.id })).toBe(2)
    expect(emitEvent).not.toHaveBeenCalled()
  })

  it('honors the resource lock allow-list with an unchanged scope boundary', async () => {
    const previous = process.env.OM_OPTIMISTIC_LOCK
    process.env.OM_OPTIMISTIC_LOCK = 'catalog.product'
    try {
      const { product, first } = await seed()
      const { first: foreign } = await seed({ tenantId, organizationId: randomUUID() })
      const update = command('catalog.products.update')
      const older = '2025-01-01T00:00:00.000Z'
      const ctx = context({ parentVersion: initialVersion })
      await expect(update.execute({
        id: product.id, offerChanges: { upserts: [change(foreign, 'Outside scope', { updatedAt: older })], deletes: [] },
      }, ctx)).rejects.toMatchObject({ status: 404 })
      const result = await update.execute({
        id: product.id, offerChanges: { upserts: [change(first, 'Allowed update', { updatedAt: older })], deletes: [] },
      }, ctx)
      expect(result.offers?.find((offer) => offer.id === first.id)).toMatchObject({ title: 'Allowed update' })
      expect(result.updatedAt).not.toBe(initialVersion)
    } finally {
      if (previous === undefined) delete process.env.OM_OPTIMISTIC_LOCK
      else process.env.OM_OPTIMISTIC_LOCK = previous
    }
  })

  it('audits owned versions and custom fields, cleans up and restores offer translations, supports another save, and undoes the aggregate', async () => {
    const { product, first, second } = await seed()
    const seedEm = orm.em.fork()
    seedEm.create(EntityTranslation, {
      entityType: E.catalog.catalog_offer,
      entityId: first.id,
      tenantId,
      organizationId,
      translations: { pl: { title: 'Pierwsza oferta' } },
    })
    seedEm.create(EntityTranslation, {
      entityType: E.catalog.catalog_offer,
      entityId: second.id,
      tenantId,
      organizationId,
      translations: { pl: { title: 'Druga oferta' } },
    })
    await seedEm.flush()
    customValues.set(first.id, { kept: 'before', cleared: 'before' })
    customValues.set(second.id, { restored: 'removed value' })
    const update = command('catalog.products.update')
    const ctx = context({ parentVersion: initialVersion })
    const input = {
      id: product.id, offerChanges: {
        upserts: [change(first, 'Edited offer', { customFields: { set: 'after', cleared: null } })],
        deletes: [{ id: second.id, updatedAt: initialVersion }],
      },
    }
    const before = await update.prepare?.(input, ctx)
    const result = await update.execute(input, ctx)
    const after = await update.captureAfter?.(input, result, ctx)
    const log = await update.buildLog?.({ ctx, input, result, snapshots: { ...before, after } })
    expect(result).toMatchObject({ offerChangesProtocol, offers: [{ id: first.id, title: 'Edited offer' }] })
    expect(customValues.get(first.id)).toEqual({ kept: 'before', set: 'after' })
    expect(log).toMatchObject({
      changes: { offers: {
        from: expect.arrayContaining([expect.objectContaining({ id: first.id, custom: { kept: 'before', cleared: 'before' } })]),
        to: [expect.objectContaining({ id: first.id, custom: { kept: 'before', set: 'after' } })],
      } },
    })
    expect(emitEvent.mock.calls.map((call) => call[1].crudAction)).toEqual(['deleted', 'updated'])
    expect(emitEvent.mock.calls[0][1]).toMatchObject({ recordId: second.id, crudAction: 'deleted', translationsHandled: true })
    const postDeleteEm = orm.em.fork()
    expect(await postDeleteEm.count(EntityTranslation, { entityType: E.catalog.catalog_offer, entityId: second.id, tenantId, organizationId })).toBe(0)
    expect(await postDeleteEm.count(EntityTranslation, { entityType: E.catalog.catalog_offer, entityId: first.id, tenantId, organizationId })).toBe(1)
    const undoLog = { commandPayload: log?.payload } as CommandUndoLogEntry
    await update.undo?.({ ctx, logEntry: undoLog })
    const restored = await orm.em.fork().find(CatalogOffer, { product: product.id }, { orderBy: { title: 'asc' } })
    expect(restored.map((offer) => offer.title)).toEqual(['First', 'Second'])
    expect(customValues.get(first.id)).toEqual({ kept: 'before', cleared: 'before' })
    expect(customValues.get(second.id)).toEqual({ restored: 'removed value' })
    const restoredTranslation = await orm.em.fork().findOne(EntityTranslation, {
      entityType: E.catalog.catalog_offer,
      entityId: second.id,
      tenantId,
      organizationId,
    })
    expect(restoredTranslation?.translations).toEqual({ pl: { title: 'Druga oferta' } })
    const reloadedProduct = await orm.em.fork().findOneOrFail(CatalogProduct, product.id)
    const next = await update.execute({
      id: product.id, offerChanges: {
        upserts: [change(restored[0], 'Second save', { updatedAt: restored[0].updatedAt.toISOString() })], deletes: [],
      },
    }, context({ parentVersion: reloadedProduct.updatedAt.toISOString() }))
    expect(next.offers?.find((offer) => offer.id === first.id)?.updatedAt).not.toBe(restored[0].updatedAt.toISOString())
    expect(next.offers).toHaveLength(2)
  })
})
