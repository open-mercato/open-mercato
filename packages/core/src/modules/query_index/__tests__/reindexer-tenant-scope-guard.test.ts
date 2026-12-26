import { registerLoggerExtension, type LoggerExtensionRecord } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { isTenantlessReindexTarget, reindexEntity } from '../lib/reindexer'
import {
  isTenantGlobalEntityType,
  listTenantGlobalEntityTypes,
  registerTenantGlobalEntityTypes,
  resetTenantGlobalEntityTypes,
} from '../lib/tenant-global'

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: jest.fn(() => undefined),
}))

const mockGetTelemetryRuntime = getTelemetryRuntime as jest.MockedFunction<typeof getTelemetryRuntime>

/** Thrown by the stub the moment the reindexer gets PAST the guard. */
class ReachedSweep extends Error {}

function createMetadataRegistry(columns: string[] = []) {
  const classNames = [
    'UserRole', 'Tenant', 'CustomerDealPersonLink', 'MessageRecipient',
    'CustomerUserRole', 'SomeFutureJoinRow', 'FeatureToggle', 'Plan', 'CustomerPersonProfile',
  ]
  const metadata = new Map(classNames.map((className) => [className, {
    className,
    tableName: className,
    properties: {
      ...(columns.includes('tenant_id') ? { tenantId: { fieldNames: ['tenant_id'] } } : {}),
      ...(columns.includes('organization_id') ? { organizationId: { fieldNames: ['organization_id'] } } : {}),
    },
  }]))
  return { find: (className: string) => metadata.get(className), getAll: () => metadata }
}

/** An entity manager whose `information_schema` probe fails with `message`. */
function createProbeFailingEm(message: string) {
  const chain: Record<string | symbol, unknown> = new Proxy({}, {
    get(_target, prop: string | symbol) {
      if (prop === 'execute' || prop === 'executeTakeFirst') {
        return async () => { throw new Error(message) }
      }
      if (prop === 'then') return undefined
      return () => chain
    },
  })
  return {
    getKysely: () => ({ selectFrom: () => chain }),
    getMetadata: () => createMetadataRegistry(),
  }
}

/**
 * A kysely-shaped stub that answers the `information_schema.columns` probe and
 * throws for every other table. Two things make it load-bearing:
 *  - a probe FAILURE would make every case look tenant-less and pass vacuously.
 *    `getColumnSet()` now returns `null` rather than an empty set for exactly that
 *    reason, so such a run refuses with `column-probe-failed` instead - and the
 *    negative controls below, which need `hasTenantCol` to come back true, remain
 *    the check that the probe is really being answered.
 *  - `seen` records every table touched, so a refusal can assert that the source
 *    table was never read and no job row was written.
 */
function createColumnAwareKysely(columns: string[]) {
  const seen: string[] = []
  const chainFor = (table: string): any => {
    const chain: any = new Proxy({}, {
      get(_target, prop: string | symbol) {
        if (prop === 'execute' || prop === 'executeTakeFirst') {
          return async () => {
            if (table !== 'information_schema.columns') throw new ReachedSweep(`reindex reached ${table}`)
            const rows = columns.map((column_name) => ({ column_name }))
            return prop === 'execute' ? rows : rows[0]
          }
        }
        // Kysely builders are not thenables; without this an `await` on the
        // builder itself would try to resolve the proxy.
        if (prop === 'then') return undefined
        return () => chain
      },
    })
    return chain
  }
  const track = (table: any) => {
    seen.push(String(table))
    return chainFor(String(table))
  }
  return { seen, db: { selectFrom: track, deleteFrom: track, insertInto: track, updateTable: track } }
}

function makeEm(columns: string[]) {
  const { db, seen } = createColumnAwareKysely(columns)
  const em: any = {
    getKysely: () => db,
    // Every entity type used below resolves to a table named after it, so the
    // real `resolveRegisteredEntityTableName` is exercised rather than mocked.
    getMetadata: () => createMetadataRegistry(columns),
  }
  return { em, seen }
}

const TENANT = '0e40f2bf-a7ab-465c-8040-20abbd8ad398'
/** `user_roles`: a join row with no tenant column and no organization column. */
const TENANT_LESS = ['id', 'user_id', 'role_id', 'created_at', 'deleted_at']
const TENANT_SCOPED = ['id', 'name', 'tenant_id', 'organization_id', 'created_at']

describe('reindexEntity refuses a tenant-scoped sweep it cannot scope', () => {
  let records: LoggerExtensionRecord[]
  let disposeLogger: () => void

  beforeEach(() => {
    records = []
    disposeLogger = registerLoggerExtension({ emit: (record) => { records.push(record) } })
  })

  afterEach(() => {
    disposeLogger()
    resetTenantGlobalEntityTypes()
  })

  it('refuses auth:user_role without touching the table', async () => {
    const { em, seen } = makeEm(TENANT_LESS)

    const result = await reindexEntity(em, {
      entityType: 'auth:user_role',
      tenantId: TENANT,
      organizationId: null,
    })

    expect(result).toEqual({
      processed: 0,
      total: 0,
      tenantScopes: [],
      scopes: [],
      refused: 'no-tenant-column',
    })
    // The refusal happens before anything is read or written: not the source
    // table, and not `entity_index_jobs` / `entity_index_coverage` either, so the
    // indexer panel gains no permanent `base N / indexed 0` gap.
    expect(seen).toEqual(['information_schema.columns'])
    expect(records.map((record) => record.message)).toContain(
      'Refusing tenant-scoped reindex of a table with no tenant_id column',
    )
  })

  it.each([
    'directory:tenant',
    'messages:message_recipient',
    'customer_accounts:customer_user_role',
  ])('refuses %s for the same reason', async (entityType) => {
    const { em, seen } = makeEm(TENANT_LESS)

    const result = await reindexEntity(em, { entityType, tenantId: TENANT })

    expect(result.processed).toBe(0)
    expect(seen).toEqual(['information_schema.columns'])
  })

  it('refuses default-excluded customers:customer_deal_person_link before probing columns, and still enforces no-tenant-column when opted back in', async () => {
    const { em: defaultEm, seen: defaultSeen } = makeEm(TENANT_LESS)
    const defaultResult = await reindexEntity(defaultEm, {
      entityType: 'customers:customer_deal_person_link',
      tenantId: TENANT,
    })
    expect(defaultResult.processed).toBe(0)
    expect(defaultResult.refused).toBe('configured-entity-exclusion')
    expect(defaultSeen).toEqual([])

    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      OM_QUERY_INDEX_ENTITY_BLOCKLIST: '-customers:customer_deal_person_link',
    })
    try {
      const { em: optedInEm, seen: optedInSeen } = makeEm(TENANT_LESS)
      const optedInResult = await reindexEntity(optedInEm, {
        entityType: 'customers:customer_deal_person_link',
        tenantId: TENANT,
      })
      expect(optedInResult.processed).toBe(0)
      expect(optedInResult.refused).toBe('no-tenant-column')
      expect(optedInSeen).toEqual(['information_schema.columns'])
    } finally {
      env.restore()
    }
  })

  it('refuses an entity type nobody has classified yet', async () => {
    // The whole reason this is a derived rule and not a denylist: a tenant-less
    // entity type that arrives with a later release must fail closed on its own,
    // with nobody having edited a list.
    const { em, seen } = makeEm(TENANT_LESS)

    const result = await reindexEntity(em, {
      entityType: 'some_future_module:some_future_join_row',
      tenantId: TENANT,
    })

    expect(result.processed).toBe(0)
    expect(seen).toEqual(['information_schema.columns'])
  })

  // A refusal used to be byte-identical to a successful zero-row sweep, so the surfaces an
  // operator reads - indexer_status_logs, the status page, the CLI's `0 / 0 (0.00%)` -
  // reported a green completion. That undercut the guard's own safety argument.
  it('reports WHY it refused, so the caller can tell it apart from an empty sweep', async () => {
    const { em } = makeEm(TENANT_LESS)

    const result = await reindexEntity(em, { entityType: 'auth:user_role', tenantId: TENANT })

    expect(result.refused).toBe('no-tenant-column')
  })

  // A probe failure proves nothing about the table. Read as an empty column set it made
  // EVERY entity type look tenant-less, so one transient database error refused the whole
  // sweep and reported it as a successful zero-row run - failing closed silently and
  // globally, which is the hardest state to diagnose.
  it('distinguishes a failed column probe from a table with no tenant column', async () => {
    const em: any = {
      getKysely: () => ({
        selectFrom: () => {
          const chain: any = new Proxy({}, {
            get(_t, prop: string | symbol) {
              if (prop === 'execute' || prop === 'executeTakeFirst') {
                return async () => { throw new Error('current transaction is aborted') }
              }
              if (prop === 'then') return undefined
              return () => chain
            },
          })
          return chain
        },
      }),
      getMetadata: () => createMetadataRegistry(),
    }

    const result = await reindexEntity(em, { entityType: 'auth:user_role', tenantId: TENANT })

    expect(result.refused).toBe('column-probe-failed')
    expect(records.map((record) => record.message)).toContain(
      "Refusing reindex: could not read the source table's columns",
    )
  })

  // The probe failure must refuse even for a type the allowlist would otherwise let
  // through: an unreadable schema cannot prove the table is tenant-less either.
  it('refuses a declared catalogue too when the probe fails', async () => {
    registerTenantGlobalEntityTypes('billing:plan')
    const em: any = {
      getKysely: () => ({
        selectFrom: () => {
          const chain: any = new Proxy({}, {
            get(_t, prop: string | symbol) {
              if (prop === 'execute' || prop === 'executeTakeFirst') {
                return async () => { throw new Error('statement timeout') }
              }
              if (prop === 'then') return undefined
              return () => chain
            },
          })
          return chain
        },
      }),
      getMetadata: () => createMetadataRegistry(),
    }

    const result = await reindexEntity(em, { entityType: 'billing:plan', tenantId: TENANT })

    expect(result.refused).toBe('column-probe-failed')
  })

  // A catch that records an error must also reach the error funnel; a telemetry backend
  // that throws must not turn the fail-closed refusal into a failed job.
  it('reports a failed column probe through telemetry with a stable code', async () => {
    const reportError = jest.fn()
    mockGetTelemetryRuntime.mockReturnValueOnce({ reportError } as never)

    const result = await reindexEntity(createProbeFailingEm('current transaction is aborted') as never, {
      entityType: 'auth:user_role',
      tenantId: TENANT,
    })

    expect(result.refused).toBe('column-probe-failed')
    expect(reportError).toHaveBeenCalledWith(expect.any(Error), {
      module: 'query_index',
      code: 'query_index.column_probe_failed',
      attributes: { table: expect.any(String) },
    })
  })

  it('still refuses when the telemetry backend itself throws', async () => {
    mockGetTelemetryRuntime.mockReturnValueOnce({
      reportError: () => { throw new Error('exporter unavailable') },
    } as never)

    const result = await reindexEntity(createProbeFailingEm('statement timeout') as never, {
      entityType: 'auth:user_role',
      tenantId: TENANT,
    })

    expect(result.refused).toBe('column-probe-failed')
  })

  it('still sweeps a platform-wide catalogue every tenant is meant to read', async () => {
    // Positive control, and the reason the fix is not "index everything under
    // NULL". Reaching `entity_index_jobs` means the guard let it through.
    const { em, seen } = makeEm(TENANT_LESS)

    await expect(
      reindexEntity(em, { entityType: 'feature_toggles:feature_toggle', tenantId: TENANT }),
    ).rejects.toBeInstanceOf(ReachedSweep)
    expect(seen).toContain('entity_index_jobs')
  })

  it('still sweeps an entity type a module registered as tenant-global', async () => {
    registerTenantGlobalEntityTypes('billing:plan')
    const { em, seen } = makeEm(TENANT_LESS)

    await expect(
      reindexEntity(em, { entityType: 'billing:plan', tenantId: TENANT }),
    ).rejects.toBeInstanceOf(ReachedSweep)
    expect(seen).toContain('entity_index_jobs')
  })

  it('still sweeps an ordinary tenant-scoped entity', async () => {
    // The control that stops the whole suite passing vacuously: if the
    // `information_schema` stub were broken, `hasTenantCol` would be false here
    // too and this would refuse instead of throwing.
    const { em, seen } = makeEm(TENANT_SCOPED)

    await expect(
      reindexEntity(em, { entityType: 'customers:customer_person_profile', tenantId: TENANT }),
    ).rejects.toBeInstanceOf(ReachedSweep)
    expect(seen).toContain('entity_index_jobs')
  })

  it.each([
    ['null', null],
    ['undefined', undefined],
  ])('still sweeps a tenant-less table when the tenant scope is %s', async (_label, tenantId) => {
    // Not an oversight. With no non-null tenant the reindexer sets no
    // `scopeOverrides.tenantId`, so rows land under `tenant_id = NULL` —
    // invisible to both readers, but filed under nobody. Nothing crosses a tenant
    // boundary, so there is nothing here to refuse.
    const { em, seen } = makeEm(TENANT_LESS)

    await expect(
      reindexEntity(em, { entityType: 'auth:user_role', tenantId }),
    ).rejects.toBeInstanceOf(ReachedSweep)
    expect(seen).toContain('entity_index_jobs')
  })
})

describe('isTenantlessReindexTarget lets an all-entities sweep skip tenant-less tables up front', () => {
  const GUARD_WARNING = 'Refusing tenant-scoped reindex of a table with no tenant_id column'
  let records: LoggerExtensionRecord[]
  let disposeLogger: () => void

  beforeEach(() => {
    records = []
    disposeLogger = registerLoggerExtension({ emit: (record) => { records.push(record) } })
  })

  afterEach(() => {
    disposeLogger()
    resetTenantGlobalEntityTypes()
  })

  it.each([
    'auth:user_role',
    'directory:tenant',
    'customers:customer_deal_person_link',
    'messages:message_recipient',
    'customer_accounts:customer_user_role',
  ])('flags %s without logging the guard warning', async (entityType) => {
    const { em, seen } = makeEm(TENANT_LESS)

    await expect(isTenantlessReindexTarget(em, entityType)).resolves.toBe(true)
    expect(seen).toEqual(['information_schema.columns'])
    expect(records.map((record) => record.message)).not.toContain(GUARD_WARNING)
  })

  it('does not flag an ordinary tenant-scoped entity', async () => {
    const { em } = makeEm(TENANT_SCOPED)

    await expect(isTenantlessReindexTarget(em, 'customers:customer_person_profile')).resolves.toBe(false)
  })

  it('does not flag a platform-wide catalogue', async () => {
    const { em } = makeEm(TENANT_LESS)

    await expect(isTenantlessReindexTarget(em, 'feature_toggles:feature_toggle')).resolves.toBe(false)
  })

  // These are genuine misconfigurations or transient failures; they must still reach the
  // guard inside reindexEntity() so its own diagnostics surface.
  it('does not flag a declared catalogue whose table carries organization_id', async () => {
    registerTenantGlobalEntityTypes('billing:plan')
    const { em } = makeEm(['id', 'name', 'organization_id'])

    await expect(isTenantlessReindexTarget(em, 'billing:plan')).resolves.toBe(false)
  })

  it('does not flag a type whose column probe failed', async () => {
    await expect(
      isTenantlessReindexTarget(createProbeFailingEm('statement timeout') as never, 'auth:user_role'),
    ).resolves.toBe(false)
  })

  it('does not flag an unregistered entity type', async () => {
    const { em } = makeEm(TENANT_LESS)

    await expect(isTenantlessReindexTarget(em, 'nope:not_registered')).resolves.toBe(false)
  })

  it('a tenant-scoped sweep that filters first never trips the guard', async () => {
    const entityTypes = ['auth:user_role', 'messages:message_recipient', 'directory:tenant']
    const { em } = makeEm(TENANT_LESS)

    for (const entityType of entityTypes) {
      if (await isTenantlessReindexTarget(em, entityType)) continue
      await reindexEntity(em, { entityType, tenantId: TENANT })
    }

    expect(records.map((record) => record.message)).not.toContain(GUARD_WARNING)
  })

  it('leaves the guard itself in place for a caller that does not filter', async () => {
    const { em } = makeEm(TENANT_LESS)

    const result = await reindexEntity(em, { entityType: 'messages:message_recipient', tenantId: TENANT })

    expect(result.refused).toBe('no-tenant-column')
    expect(records.map((record) => record.message)).toContain(GUARD_WARNING)
  })
})

describe('the tenant-global allowlist', () => {
  afterEach(() => {
    resetTenantGlobalEntityTypes()
  })

  it('admits this package\'s own catalogue and nothing else by default', () => {
    expect(listTenantGlobalEntityTypes()).toEqual(['feature_toggles:feature_toggle'])
  })

  it.each([
    'directory:tenant',
    'directory:organization',
    'auth:user_role',
    'auth:session',
    'messages:message_recipient',
  ])('leaves %s out — every one of these is private data', (entityType) => {
    expect(isTenantGlobalEntityType(entityType)).toBe(false)
  })

  it('accepts registrations from modules this package cannot see', () => {
    expect(isTenantGlobalEntityType('billing:plan')).toBe(false)
    registerTenantGlobalEntityTypes('billing:plan', ' catalog:price_book ')
    expect(isTenantGlobalEntityType('billing:plan')).toBe(true)
    expect(isTenantGlobalEntityType('catalog:price_book')).toBe(true)
  })

  it.each([['', 'empty'], ['   ', 'blank']])('ignores an %s registration (%s)', (entityType) => {
    registerTenantGlobalEntityTypes(entityType)
    expect(listTenantGlobalEntityTypes()).toEqual(['feature_toggles:feature_toggle'])
    expect(isTenantGlobalEntityType(entityType)).toBe(false)
  })
})
