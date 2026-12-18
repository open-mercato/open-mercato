import {
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
  type QueryResult,
} from 'kysely'
import type { EntityManager } from '@mikro-orm/postgresql'
import { registerEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import {
  getTranslatableFieldsRegistry,
  registerTranslatableFields,
} from '@open-mercato/shared/lib/localization/translatable-fields'
import handleUpsertOne from '../subscribers/upsert_one'

jest.mock('@open-mercato/shared/lib/encryption/customFieldValues', () => ({
  resolveTenantEncryptionService: () => null,
}))

jest.mock('@open-mercato/shared/lib/indexers/error-log', () => ({
  recordIndexerError: jest.fn(async () => undefined),
}))

const mockReplaceTokens = jest.fn(async () => undefined)
const mockDeleteTokens = jest.fn(async () => undefined)
jest.mock('../lib/search-tokens', () => ({
  ...jest.requireActual('../lib/search-tokens'),
  replaceSearchTokensForRecord: (...args: unknown[]) => mockReplaceTokens(...args),
  deleteSearchTokensForRecord: (...args: unknown[]) => mockDeleteTokens(...args),
}))

type RecordedStatement = {
  connId: number
  sql: string
  parameters: readonly unknown[]
}

class AdvisoryLockMutex {
  private readonly holders = new Map<string, { connId: number; waiters: Array<() => void> }>()

  async acquire(key: string, connId: number): Promise<void> {
    const entry = this.holders.get(key)
    if (!entry) {
      this.holders.set(key, { connId, waiters: [] })
      return
    }
    if (entry.connId === connId) return
    await new Promise<void>((resolve) => {
      entry.waiters.push(resolve)
    })
    this.holders.set(key, { connId, waiters: entry.waiters })
  }

  releaseForConnection(connId: number): void {
    for (const [key, entry] of this.holders.entries()) {
      if (entry.connId !== connId) continue
      const next = entry.waiters.shift()
      if (next) {
        entry.connId = -1
        next()
      } else {
        this.holders.delete(key)
      }
    }
  }
}

const PRODUCT_ENTITY_TYPE = 'catalog:catalog_product'
const CUSTOMER_ENTITY_TYPE = 'customers:customer_entity'
const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const PRODUCT_ID = '33333333-3333-4333-8333-333333333333'
const CUSTOMER_ID = '44444444-4444-4444-8444-444444444444'

const PRODUCT_METADATA = {
  className: 'CatalogProduct',
  tableName: 'catalog_products',
  primaryKeys: ['id'],
  properties: {
    id: { fieldNames: ['id'] },
    tenantId: { fieldNames: ['tenant_id'] },
    organizationId: { fieldNames: ['organization_id'] },
    deletedAt: { fieldNames: ['deleted_at'] },
  },
}

const CUSTOMER_METADATA = {
  className: 'CustomerEntity',
  tableName: 'customer_entities',
  primaryKeys: ['id'],
  properties: {
    id: { fieldNames: ['id'] },
    tenantId: { fieldNames: ['tenant_id'] },
    organizationId: { fieldNames: ['organization_id'] },
    deletedAt: { fieldNames: ['deleted_at'] },
  },
}

const TRANSLATIONS_METADATA = {
  className: 'EntityTranslation',
  tableName: 'entity_translations',
  primaryKeys: ['id'],
  properties: {
    id: { fieldNames: ['id'] },
  },
}

function createSerializedHarness(options?: {
  onBeforeTranslationRead?: (connId: number) => Promise<void>
  initialTranslations?: Record<string, Record<string, string>>
  onBeforeFirstDeferredLock?: () => Promise<void>
}) {
  const statements: RecordedStatement[] = []
  const mutex = new AdvisoryLockMutex()
  let nextConnId = 1
  let refreshLockCount = 0
  const state: {
    translations: Record<string, Record<string, string>>
    indexedDoc: Record<string, unknown> | null
    projectionWriteId: string | null
    sourceTitle: string
    sourceDigest: string
  } = {
    translations: options?.initialTranslations ?? { en: { title: 'Initial' } },
    indexedDoc: null,
    projectionWriteId: null,
    sourceTitle: 'Base Title',
    sourceDigest: 'old fixture value',
  }

  const driver: Driver = {
    async init() {},
    async acquireConnection(): Promise<DatabaseConnection> {
      const connId = nextConnId++
      const connection: DatabaseConnection = {
        async executeQuery<R>(compiled: CompiledQuery): Promise<QueryResult<R>> {
          const text = compiled.sql
          statements.push({ connId, sql: text, parameters: compiled.parameters })

          if (text.includes('pg_advisory_xact_lock')) {
            refreshLockCount += 1
            if (refreshLockCount === 2) await options?.onBeforeFirstDeferredLock?.()
            const lockKey = String(compiled.parameters[0] ?? '')
            await mutex.acquire(lockKey, connId)
            return { rows: [] }
          }
          if (text.startsWith('select "id" from "catalog_products"') && text.includes('for share')) {
            return { rows: [{ id: PRODUCT_ID } as unknown as R] }
          }
          if (text.startsWith('select "id" from "customer_entities"') && text.includes('for share')) {
            return { rows: [{ id: CUSTOMER_ID } as unknown as R] }
          }
          if (text.startsWith('select "organization_id", "tenant_id" from "catalog_products"')) {
            return { rows: [{ organization_id: ORG_ID, tenant_id: TENANT_ID } as unknown as R] }
          }
          if (text.startsWith('select "organization_id", "tenant_id" from "customer_entities"')) {
            return { rows: [{ organization_id: ORG_ID, tenant_id: TENANT_ID } as unknown as R] }
          }
          if (text.startsWith('select * from "catalog_products"')) {
            return {
              rows: [{
                id: PRODUCT_ID,
                title: state.sourceTitle,
                password_hash: state.sourceDigest,
                tenant_id: TENANT_ID,
                organization_id: ORG_ID,
                deleted_at: null,
              } as unknown as R],
            }
          }
          if (text.startsWith('select * from "customer_entities"')) {
            return {
              rows: [{
                id: CUSTOMER_ID,
                display_name: 'Acme Corp',
                tenant_id: TENANT_ID,
                organization_id: ORG_ID,
                deleted_at: null,
              } as unknown as R],
            }
          }
          if (text.startsWith('select "translations" from "entity_translations"')) {
            if (options?.onBeforeTranslationRead) {
              await options.onBeforeTranslationRead(connId)
            }
            return {
              rows: [{ translations: structuredClone(state.translations) } as unknown as R],
            }
          }
          if (text.startsWith('select "deleted_at", xmin::text')) {
            return {
              rows: state.indexedDoc
                ? [{ projectionWriteId: state.projectionWriteId, deleted_at: null } as unknown as R]
                : [],
            }
          }
          if (text.startsWith('select "id", "deleted_at" from "entity_indexes"')) {
            return {
              rows: state.indexedDoc
                ? [{ id: 'idx-1', deleted_at: null } as unknown as R]
                : [],
            }
          }
          if (text.startsWith('insert into "entity_indexes"')) {
            const docParam = compiled.parameters.find((param) => typeof param === 'string' && param.startsWith('{'))
            if (typeof docParam === 'string') {
              state.indexedDoc = JSON.parse(docParam) as Record<string, unknown>
            }
            state.projectionWriteId = String(connId)
            return { rows: [{ projectionWriteId: state.projectionWriteId } as unknown as R] }
          }
          return { rows: [] }
        },
        async *streamQuery() {
          throw new Error('[internal] streaming unsupported')
        },
      }
      ;(connection as DatabaseConnection & { __connId: number }).__connId = connId
      return connection
    },
    async beginTransaction() {},
    async commitTransaction(connection) {
      mutex.releaseForConnection((connection as DatabaseConnection & { __connId: number }).__connId)
    },
    async rollbackTransaction(connection) {
      mutex.releaseForConnection((connection as DatabaseConnection & { __connId: number }).__connId)
    },
    async releaseConnection() {},
    async destroy() {},
  }

  const db = new Kysely<Record<string, Record<string, unknown>>>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })

  const allMeta = [PRODUCT_METADATA, CUSTOMER_METADATA, TRANSLATIONS_METADATA]
  const em = {
    fork: () => em,
    getKysely: () => db,
    getMetadata: () => ({
      find: (className: string) => allMeta.find((meta) => meta.className === className),
      getAll: () => new Map(allMeta.map((meta) => [meta.className, meta])),
    }),
  } as unknown as EntityManager

  const emitEvent = jest.fn(async () => undefined)
  const ctx = {
    resolve: <T = unknown>(name: string): T => {
      if (name === 'em') return em as T
      if (name === 'eventBus') return { emitEvent } as T
      throw new Error(`Unexpected resolve(${name})`)
    },
    eventScope: { tenantId: TENANT_ID, organizationId: ORG_ID },
  }

  return { state, statements, em, ctx, emitEvent }
}

describe('query_index refresh serialization advisory lock', () => {
  beforeAll(() => {
    registerEntityIds({
      catalog: { catalog_product: PRODUCT_ENTITY_TYPE },
      customers: { customer_entity: CUSTOMER_ENTITY_TYPE },
    })
  })

  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('acquires pg_advisory_xact_lock BEFORE lockLiveTranslationOwner (FOR SHARE) and BEFORE reading translations', async () => {
    const { statements, ctx, state, emitEvent } = createSerializedHarness({
      initialTranslations: { en: { title: 'Translated Title' } },
    })

    await handleUpsertOne(
      {
        entityType: PRODUCT_ENTITY_TYPE,
        recordId: PRODUCT_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        suppressCoverage: true,
        translationRefresh: true,
      },
      ctx,
    )

    const lockIndex = statements.findIndex((s) => s.sql.includes('pg_advisory_xact_lock'))
    const forShareIndex = statements.findIndex((s) => s.sql.includes('for share'))
    const translationsReadIndex = statements.findIndex((s) => s.sql.includes('from "entity_translations"'))
    const indexWriteIndex = statements.findIndex((s) => s.sql.startsWith('insert into "entity_indexes"'))

    expect(lockIndex).toBeGreaterThanOrEqual(0)
    expect(forShareIndex).toBeGreaterThan(lockIndex)
    expect(translationsReadIndex).toBeGreaterThan(forShareIndex)
    expect(indexWriteIndex).toBeGreaterThan(translationsReadIndex)
    expect(statements[lockIndex].parameters).toEqual([
      `om:qi:refresh:${PRODUCT_ENTITY_TYPE}:${PRODUCT_ID}:${TENANT_ID}:${ORG_ID}`,
    ])
    expect(state.indexedDoc?.['l10n:en:title']).toBe('Translated Title')
    expect(emitEvent).toHaveBeenCalledWith(
      'search.index_record',
      { entityId: PRODUCT_ENTITY_TYPE, recordId: PRODUCT_ID, organizationId: ORG_ID, tenantId: TENANT_ID },
      { rethrowHandlerErrors: true, tenantId: TENANT_ID, organizationId: ORG_ID },
    )
  })

  it('serializes overlapping translation refresh and undo refresh so the undo value always wins', async () => {
    let releaseFirstRefresh!: () => void
    const firstRefreshPaused = new Promise<void>((resolve) => {
      releaseFirstRefresh = resolve
    })
    let firstRefreshEntered!: () => void
    const firstEnteredPromise = new Promise<void>((resolve) => {
      firstRefreshEntered = resolve
    })
    let readCount = 0

    const { state, ctx } = createSerializedHarness({
      initialTranslations: { en: { title: 'Updated Before Undo' } },
      onBeforeTranslationRead: async () => {
        readCount += 1
        if (readCount === 1) {
          firstRefreshEntered()
          await firstRefreshPaused
        }
      },
    })

    const payload = {
      entityType: PRODUCT_ENTITY_TYPE,
      recordId: PRODUCT_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      suppressCoverage: true,
      translationRefresh: true,
    }

    // Earlier refresh acquires the refresh lock and pauses before reading translations.
    const earlierRefresh = handleUpsertOne(payload, ctx)
    await firstEnteredPromise

    // Undo commits the reverted translation value and immediately starts its refresh while
    // the earlier refresh still holds the advisory lock.
    state.translations = { en: { title: 'Restored By Undo' } }
    const undoRefresh = handleUpsertOne(payload, ctx)

    // Let the earlier refresh finish and release the advisory lock; the undo refresh then runs second.
    releaseFirstRefresh()
    await Promise.all([earlierRefresh, undoRefresh])

    expect(readCount).toBe(2)
    expect(state.indexedDoc?.['l10n:en:title']).toBe('Restored By Undo')
  })

  it.each([
    { title: 'caller-provided title', useCallerDoc: true, tokenOrgId: undefined },
    { title: 'Base Title', useCallerDoc: false, tokenOrgId: ORG_ID },
  ])('builds tokens for $title under the deferred refresh lock when a stored field is filtered', async ({ title, useCallerDoc, tokenOrgId }) => {
    const env = jest.replaceProperty(process, 'env', { ...process.env, OM_SEARCH_FIELD_BLOCKLIST: 'organization_id' })
    try {
      const { state, statements, ctx } = createSerializedHarness({
        initialTranslations: { en: { title: 'Initial Value' } },
      })

      await handleUpsertOne(
        {
          entityType: PRODUCT_ENTITY_TYPE,
          recordId: PRODUCT_ID,
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          suppressCoverage: true,
          ...(useCallerDoc ? { searchTokenDoc: { title: 'caller-provided title' } } : {}),
        },
        ctx,
      )

      const locks = statements.filter((statement) => statement.sql.includes('pg_advisory_xact_lock'))
      expect(locks).toHaveLength(2)
      const freshDocReads = statements.filter((statement) => statement.sql.startsWith('select "deleted_at", xmin::text'))
      expect(freshDocReads).toHaveLength(1)
      expect(mockReplaceTokens).toHaveBeenCalledTimes(1)
      expect(mockReplaceTokens).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ doc: expect.objectContaining({ title }) }),
        expect.anything(),
      )
      const [, tokenInput] = jest.mocked(mockReplaceTokens).mock.calls[0] as unknown as [unknown, { doc: Record<string, unknown> }]
      expect(tokenInput.doc.organization_id).toBe(tokenOrgId)
      expect(state.indexedDoc?.['l10n:en:title']).toBe('Initial Value')
      expect(state.indexedDoc).not.toHaveProperty('organization_id')
    } finally {
      env.restore()
    }
  })

  it.each(['identical', 'different'] as const)('leaves token maintenance to the newer writer when its stored JSON is %s', async (projectionShape) => {
    const payload = {
      entityType: PRODUCT_ENTITY_TYPE,
      recordId: PRODUCT_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      suppressCoverage: true,
    }
    let earlierProjection: Record<string, unknown> | null = null
    const { state, ctx } = createSerializedHarness({
      onBeforeFirstDeferredLock: async () => {
        earlierProjection = structuredClone(state.indexedDoc)
        state.sourceDigest = 'new fixture value'
        if (projectionShape === 'different') state.sourceTitle = 'New display title'
        await handleUpsertOne({ ...payload, searchTokenDoc: { title: 'newer token source' } }, ctx)
      },
    })

    await handleUpsertOne({ ...payload, searchTokenDoc: { title: 'stale token source' } }, ctx)

    if (projectionShape === 'identical') expect(state.indexedDoc).toEqual(earlierProjection)
    else expect(state.indexedDoc).not.toEqual(earlierProjection)
    expect(state.indexedDoc).not.toHaveProperty('password_hash')
    expect(mockReplaceTokens).toHaveBeenCalledTimes(1)
    expect(mockReplaceTokens).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ doc: expect.objectContaining({ title: 'newer token source' }) }),
      expect.anything(),
    )
  })

  it('skips refresh-lock transactions for non-translatable entities once the translatable-fields registry is loaded', async () => {
    const previousRegistry = getTranslatableFieldsRegistry()
    try {
      ;(globalThis as Record<string, unknown>).__openMercatoTranslatableFields__ = {}
      registerTranslatableFields({ [PRODUCT_ENTITY_TYPE]: ['title'] })

      const nonTranslatable = createSerializedHarness({ initialTranslations: {} })
      await handleUpsertOne(
        {
          entityType: CUSTOMER_ENTITY_TYPE,
          recordId: CUSTOMER_ID,
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          suppressCoverage: true,
        },
        nonTranslatable.ctx,
      )
      expect(nonTranslatable.statements.filter((s) => s.sql.includes('pg_advisory_xact_lock'))).toHaveLength(0)
      expect(nonTranslatable.statements.filter((s) => s.sql.startsWith('select "deleted_at", xmin::text'))).toHaveLength(0)
      expect(nonTranslatable.statements.filter((s) => s.sql.includes('SAVEPOINT'))).toHaveLength(0)
      expect(nonTranslatable.state.indexedDoc?.display_name).toBe('Acme Corp')
      expect(mockReplaceTokens).toHaveBeenCalledTimes(1)

      jest.clearAllMocks()

      const translatable = createSerializedHarness({ initialTranslations: { en: { title: 'Translated' } } })
      await handleUpsertOne(
        {
          entityType: PRODUCT_ENTITY_TYPE,
          recordId: PRODUCT_ID,
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          suppressCoverage: true,
        },
        translatable.ctx,
      )
      expect(translatable.statements.filter((s) => s.sql.includes('pg_advisory_xact_lock'))).toHaveLength(2)
      expect(translatable.statements.filter((s) => s.sql.startsWith('select "deleted_at", xmin::text'))).toHaveLength(1)
      expect(translatable.state.indexedDoc?.['l10n:en:title']).toBe('Translated')
      expect(mockReplaceTokens).toHaveBeenCalledTimes(1)
    } finally {
      ;(globalThis as Record<string, unknown>).__openMercatoTranslatableFields__ = previousRegistry
    }
  })
})
