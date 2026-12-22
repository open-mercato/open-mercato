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
import { registerEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import { databaseTenantInferred } from '@open-mercato/shared/lib/events/organization-scope'
import { emitTranslationsEvent } from '../../events'
import retryCleanup, { metadata as retryMetadata } from '../cleanup-retry'
import handle from '../cleanup'

jest.mock('../../events', () => ({
  emitTranslationsEvent: jest.fn(async () => undefined),
}))

const emit = jest.mocked(emitTranslationsEvent)
const reportError = jest.fn()

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError }),
  reportTelemetryError: (...args: unknown[]) => reportError(...args),
}))

type RecordedQuery = { sql: string; parameters: readonly unknown[] }

type FakeEntityMetadata = {
  className: string
  tableName: string
  schema?: string
  primaryKeys: string[]
  properties: Record<string, { fieldNames: string[] }>
}

const RESOURCE_ENTITY_TYPE = 'resources:resources_resource'
const RESOURCE_METADATA: FakeEntityMetadata = {
  className: 'ResourcesResource',
  tableName: 'resources_resources',
  primaryKeys: ['id'],
  properties: {
    id: { fieldNames: ['id'] },
    organizationId: { fieldNames: ['organization_id'] },
    tenantId: { fieldNames: ['tenant_id'] },
    deletedAt: { fieldNames: ['deleted_at'] },
  },
}
const CODED_ENTITY_TYPE = 'example:coded_record'
const CODED_METADATA: FakeEntityMetadata = {
  className: 'CodedRecord',
  tableName: 'example_coded_records',
  primaryKeys: ['code'],
  properties: {
    code: { fieldNames: ['record_code'] },
    deletedAt: { fieldNames: ['removed_at'] },
  },
}
const COMPOSITE_ENTITY_TYPE = 'example:composite_record'
const COMPOSITE_METADATA: FakeEntityMetadata = {
  className: 'CompositeRecord',
  tableName: 'example_composite_records',
  primaryKeys: ['first', 'second'],
  properties: {
    first: { fieldNames: ['first'] },
    second: { fieldNames: ['second'] },
    deletedAt: { fieldNames: ['deleted_at'] },
  },
}
const SCHEMA_ENTITY_TYPE = 'example:schema_record'
const SCHEMA_METADATA: FakeEntityMetadata = {
  className: 'SchemaRecord',
  tableName: 'example_schema_records',
  schema: 'tenant_data',
  primaryKeys: ['id'],
  properties: {
    id: { fieldNames: ['id'] },
    organizationId: { fieldNames: ['organization_id'] },
    tenantId: { fieldNames: ['tenant_id'] },
    deletedAt: { fieldNames: ['deleted_at'] },
  },
}
const HARD_DELETE_ENTITY_TYPE = 'example:hard_record'
const HARD_DELETE_METADATA: FakeEntityMetadata = {
  className: 'HardRecord',
  tableName: 'example_hard_records',
  primaryKeys: ['id'],
  properties: {
    id: { fieldNames: ['id'] },
    organizationId: { fieldNames: ['organization_id'] },
    tenantId: { fieldNames: ['tenant_id'] },
  },
}

function createHarness(
  failure?: Error,
  eventScope: { tenantId: string | null; organizationId?: string | null; allowAllTenants?: boolean } | undefined = {
    tenantId: 'tenant-1',
    organizationId: 'org-1',
  },
) {
  const queries: RecordedQuery[] = []
  const connection: DatabaseConnection = {
    async executeQuery<R>(compiled: CompiledQuery): Promise<QueryResult<R>> {
      queries.push({ sql: compiled.sql, parameters: compiled.parameters })
      if (failure) throw failure
      return { rows: [] }
    },
    async *streamQuery() {
      throw new Error('[internal] streaming is not supported by the fake driver')
    },
  }
  const driver: Driver = {
    async init() {},
    async acquireConnection() {
      return connection
    },
    async beginTransaction() {},
    async commitTransaction() {},
    async rollbackTransaction() {},
    async releaseConnection() {},
    async destroy() {},
  }
  const db = new Kysely<Record<string, never>>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  const allMetadata = [RESOURCE_METADATA, SCHEMA_METADATA, HARD_DELETE_METADATA, CODED_METADATA, COMPOSITE_METADATA]
  const em = {
    getKysely: () => db,
    getMetadata: () => ({
      find: (className: string) => allMetadata.find((meta) => meta.className === className),
      getAll: () => new Map(allMetadata.map((meta) => [meta.className, meta])),
    }),
  }
  const resolve = jest.fn(<T = unknown>() => em as T)
  const ctx = { resolve, eventScope }
  return { ctx, queries, resolve }
}

function payloadFor(entityType: string, recordId: string) {
  return {
    entityType,
    recordId,
    organizationId: 'org-1',
    tenantId: 'tenant-1',
  }
}

describe('translations cleanup subscriber', () => {
  beforeAll(() => {
    registerEntityIds({
      resources: { resources_resource: RESOURCE_ENTITY_TYPE },
      example: {
        schema_record: SCHEMA_ENTITY_TYPE,
        hard_record: HARD_DELETE_ENTITY_TYPE,
        coded_record: CODED_ENTITY_TYPE,
        composite_record: COMPOSITE_ENTITY_TYPE,
        missing_entity: 'example:missing_entity',
      },
    })
  })

  beforeEach(() => {
    reportError.mockClear()
    emit.mockClear()
  })

  it('only purges an exact scoped translation whose owner no longer exists', async () => {
    const { ctx, queries } = createHarness()

    await handle(payloadFor(RESOURCE_ENTITY_TYPE, 'res-1'), ctx)

    expect(queries).toHaveLength(1)
    expect(queries[0]).toEqual({
      sql: 'delete from "entity_translations" where "entity_type" = $1 and "entity_id" = $2 and tenant_id is not distinct from $3 and organization_id is not distinct from $4 and not exists (select "id" from "resources_resources" where "id" = $5 and "tenant_id" is not distinct from $6 and "organization_id" is not distinct from $7)',
      parameters: [RESOURCE_ENTITY_TYPE, 'res-1', 'tenant-1', 'org-1', 'res-1', 'tenant-1', 'org-1'],
    })
    expect(emit).not.toHaveBeenCalled()
  })

  it.each([
    [CODED_ENTITY_TYPE, 'from "example_coded_records" where "record_code" = $5'],
    [SCHEMA_ENTITY_TYPE, 'from "tenant_data"."example_schema_records" where "id" = $5'],
    [HARD_DELETE_ENTITY_TYPE, 'from "example_hard_records" where "id" = $5'],
  ])('uses the owner metadata for %s', async (entityType, expected) => {
    const { ctx, queries } = createHarness()

    await handle(payloadFor(entityType, 'record-1'), ctx)

    expect(queries).toHaveLength(1)
    expect(queries[0].sql).toContain(expected)
  })

  it('keeps the existing cleanup for legacy owners with unsupported composite primary keys', async () => {
    const { ctx, queries } = createHarness()

    await handle(payloadFor(COMPOSITE_ENTITY_TYPE, 'comp-1'), ctx)

    expect(queries).toHaveLength(1)
    expect(queries[0].sql).not.toContain('exists')
    expect(queries[0].parameters).toEqual([COMPOSITE_ENTITY_TYPE, 'comp-1', 'tenant-1', 'org-1'])
  })

  it('looks for a custom-entity owner in doc storage, even if its name matches a system entity', async () => {
    const { ctx, queries } = createHarness(undefined, { tenantId: 'tenant-1', organizationId: null })

    await handle({ ...payloadFor('user:resources_resource', 'custom-1'), organizationId: null }, ctx)

    expect(queries[0].sql).toContain('from "custom_entities_storage" where "entity_type" = $5 and "entity_id" = $6')
    expect(queries[0].parameters).toEqual([
      'user:resources_resource', 'custom-1', 'tenant-1', null,
      'user:resources_resource', 'custom-1', 'tenant-1', null,
    ])
  })

  it('matches a field-definition translation by the logical key and exact scope', async () => {
    const { ctx, queries } = createHarness()

    await handle(payloadFor('entities:custom_field_def', 'example:todo:status'), ctx)

    expect(queries[0].sql).toContain('from "custom_field_defs" where "entity_id" = $5 and "key" = $6')
    expect(queries[0].parameters).toEqual([
      'entities:custom_field_def', 'example:todo:status', 'tenant-1', 'org-1',
      'example:todo', 'status', 'tenant-1', 'org-1',
    ])
  })

  it('accepts omitted payload organizationId on tenant-wide buildDeletePayload when trusted scope organizationId is null', async () => {
    const { ctx, queries } = createHarness(undefined, { tenantId: 'tenant-1', organizationId: null })

    await handle({
      entityType: RESOURCE_ENTITY_TYPE,
      recordId: 'role-1',
      tenantId: 'tenant-1',
    }, ctx)

    expect(queries).toHaveLength(1)
    expect(queries[0].parameters).toEqual([
      RESOURCE_ENTITY_TYPE, 'role-1', 'tenant-1', null,
      'role-1', 'tenant-1', null,
    ])
  })

  it.each([
    ['missing eventScope', { eventScope: undefined }],
    ['missing organizationId in eventScope', { eventScope: { tenantId: 'tenant-1' } }],
    ['allowAllTenants', { eventScope: { tenantId: null, organizationId: null, allowAllTenants: true } }],
    ['databaseTenantInferred', { eventScope: { tenantId: 'tenant-1', organizationId: 'org-1' }, ...databaseTenantInferred }],
    ['tenant mismatch', { eventScope: { tenantId: 'tenant-2', organizationId: 'org-1' } }],
    ['organization mismatch', { eventScope: { tenantId: 'tenant-1', organizationId: 'org-2' } }],
  ])('rejects untrusted cleanup at the cleanup.ts boundary (%s) with zero SQL and zero retry', async (_label, extraCtx) => {
    const { ctx, queries, resolve } = createHarness()
    const scope = payloadFor(RESOURCE_ENTITY_TYPE, 'res-1')

    await expect(handle(scope, { ...ctx, ...extraCtx } as never)).rejects.toThrow(
      'matching trusted tenant and organization scope',
    )

    expect(resolve).not.toHaveBeenCalled()
    expect(queries).toHaveLength(0)
    expect(reportError).not.toHaveBeenCalled()
    expect(emit).not.toHaveBeenCalled()
  })

  it('skips the owner commands that already captured and purged translations', async () => {
    const { ctx, queries } = createHarness()

    await handle({ ...payloadFor(RESOURCE_ENTITY_TYPE, 'res-1'), translationsHandled: true }, ctx)

    expect(queries).toHaveLength(0)
    expect(emit).not.toHaveBeenCalled()
  })

  it('schedules a persistent retry if the scoped lookup and delete fail', async () => {
    const failure = new Error('[internal] database temporarily unavailable')
    const { ctx, queries } = createHarness(failure)
    const scope = payloadFor(RESOURCE_ENTITY_TYPE, 'res-1')

    await handle(scope, ctx)

    expect(queries).toHaveLength(1)
    expect(reportError).toHaveBeenCalledWith(
      failure,
      expect.objectContaining({ code: 'translations.cleanup_failed' }),
    )
    expect(emit).toHaveBeenCalledTimes(1)
    expect(emit).toHaveBeenCalledWith(retryMetadata.event, scope, {
      persistent: true,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
    })
  })

  it('rechecks the same scope on retry and allows the event worker to retry errors', async () => {
    const failure = new Error('[internal] database temporarily unavailable')
    const failed = createHarness(failure)
    const recovered = createHarness()
    const scope = payloadFor(RESOURCE_ENTITY_TYPE, 'res-1')
    const eventScope = { tenantId: scope.tenantId, organizationId: scope.organizationId }

    await expect(retryCleanup(scope, { ...failed.ctx, eventScope })).rejects.toThrow(failure)
    await retryCleanup(scope, { ...recovered.ctx, eventScope })

    expect(retryMetadata.persistent).toBe(true)
    expect(recovered.queries).toHaveLength(1)
    expect(recovered.queries).toEqual(failed.queries)
    expect(emit).not.toHaveBeenCalled()
  })

  it.each([
    ['missing', { eventScope: undefined }],
    ['without an organization', { eventScope: { tenantId: 'tenant-1' } }],
    ['allowAllTenants', { eventScope: { tenantId: null, organizationId: null, allowAllTenants: true } }],
    ['databaseTenantInferred', { eventScope: { tenantId: 'tenant-1', organizationId: 'org-1' }, ...databaseTenantInferred }],
    ['for another tenant', { eventScope: { tenantId: 'tenant-2', organizationId: 'org-1' } }],
    ['for another organization', { eventScope: { tenantId: 'tenant-1', organizationId: 'org-2' } }],
  ])('refuses retry cleanup when the trusted scope is %s', async (_label, extraCtx) => {
    const resolve = jest.fn()
    const scope = payloadFor(RESOURCE_ENTITY_TYPE, 'res-1')

    await expect(retryCleanup(scope, { resolve, ...extraCtx } as never)).rejects.toThrow(
      'matching trusted tenant and organization scope',
    )

    expect(resolve).not.toHaveBeenCalled()
  })

  it('accepts a trusted explicitly null organization for tenant-wide rows on retry', async () => {
    const { ctx, queries } = createHarness(undefined, { tenantId: 'tenant-1', organizationId: null })
    const scope = { ...payloadFor(RESOURCE_ENTITY_TYPE, 'res-1'), organizationId: null }

    await retryCleanup(scope, { ...ctx, eventScope: { tenantId: scope.tenantId, organizationId: null } })

    expect(queries).toHaveLength(1)
    expect(queries[0].parameters).toEqual([RESOURCE_ENTITY_TYPE, 'res-1', 'tenant-1', null, 'res-1', 'tenant-1', null])
  })
})
