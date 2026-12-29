import type { DataExitStrategy } from '@open-mercato/shared/modules/data-exit'
import { buildDataExitPlan, tableFileName } from '../lib/planner'
import { estimatePartCount, estimatePlan } from '../lib/estimator'
import { buildManifest, buildReadme, chunkPath } from '../lib/manifest'
import type { TableDescriptor } from '../lib/scope'
import type { SqlExecutor } from '../lib/tableJsonExporter'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

function table(moduleId: string, name: string, columns: string[], entityId: string | null = `${moduleId}:${name}`): TableDescriptor {
  return { entityId, moduleId, tableName: `${name}s`, columns: ['id', ...columns], primaryKey: ['id'], relations: [] }
}

const tables: TableDescriptor[] = [
  table('customers', 'customer_person', ['tenant_id', 'organization_id', 'email', 'email_lookup', 'password_hash']),
  table('customers', 'customer_setting', ['tenant_id', 'value']),
  table('sales', 'sales_order', ['tenant_id', 'organization_id']),
  table('sales', 'sales_cache', ['tenant_id', 'organization_id']),
  table('auth', 'session', ['tenant_id', 'token']),
  { ...table('auth', 'session', ['tenant_id', 'token']), tableName: 'sessions' },
  table('data_exit', 'data_exit_run', ['tenant_id', 'organization_id']),
  table('catalog', 'catalog_global', ['code']),
  table('backups', 'backup_run', ['storage_prefix', 'recovery_workspace']),
  table('onboarding', 'onboarding_existing_account_notice', ['email_hash', 'last_notice_sent_at']),
]

const strategy: DataExitStrategy = {
  id: 'sales.documents',
  entities: ['sales:sales_order'],
  format: 'documents',
  estimate: async () => ({ records: 3, exact: true }),
  export: async function* () {},
}

describe('buildDataExitPlan', () => {
  const plan = buildDataExitPlan({
    tables,
    declarations: [
      { moduleId: 'sales', strategies: [strategy], exclude: { 'sales:sales_cache': { reason: 'derived cache' } } },
      { moduleId: 'customers', denyFields: { 'customers:customer_person': ['email_lookup'] } },
    ],
    scope: { tenantId: TENANT, organizationId: ORG },
    hashFieldsByEntity: { 'customers:customer_person': ['email_hash'] },
  })

  it('replaces claimed entities with the module strategy', () => {
    expect(plan.items.find((item) => item.strategyId === 'sales.documents')).toMatchObject({ kind: 'strategy', format: 'documents' })
    expect(plan.items.some((item) => item.kind === 'table' && item.entityId === 'sales:sales_order')).toBe(false)
  })

  it('keeps claimed entities readable for their strategy with the same scope rule and denylist', () => {
    expect(plan.readable?.['sales:sales_order']).toMatchObject({ table: expect.objectContaining({ entityId: 'sales:sales_order' }) })
    expect(plan.readable?.['auth:session']).toBeUndefined()
  })

  it('applies declared exclusions, credential tables and global tables', () => {
    const reasons = Object.fromEntries(plan.skipped.map((skip) => [skip.table, skip.reason]))
    expect(reasons.sales_caches).toBe('declared_exclusion')
    expect(reasons.sessions).toBe('credential_table')
    expect(reasons.backup_runs).toBe('global_table')
    expect(plan.readable?.['backups:backup_run']).toBeUndefined()
    expect(reasons.catalog_globals).toBe('no_tenant_rule')
    expect(reasons.customer_settings).toBe('tenant_only_in_organization_scope')
  })

  it('applies the secrets denylist to the global onboarding notice ledger', () => {
    expect(plan.skipped).toContainEqual(expect.objectContaining({
      table: 'onboarding_existing_account_notices',
      reason: 'credential_table',
    }))
    expect(plan.readable?.['onboarding:onboarding_existing_account_notice']).toBeUndefined()
  })

  it('never plans the data_exit module itself', () => {
    expect(plan.items.some((item) => item.moduleId === 'data_exit')).toBe(false)
  })

  it('omits denied columns and lists their names', () => {
    const people = plan.items.find((item) => item.kind === 'table' && item.entityId === 'customers:customer_person')
    expect(people?.kind === 'table' && people.plan.exportedColumns).toEqual(['id', 'tenant_id', 'organization_id', 'email'])
    expect(plan.omittedColumns['customers:customer_person']).toEqual(['email_lookup', 'password_hash'])
  })

  it('filters by module ids', () => {
    const filtered = buildDataExitPlan({ tables, declarations: [], scope: { tenantId: TENANT, organizationId: null }, moduleIds: ['customers'] })
    expect(new Set(filtered.items.map((item) => item.moduleId))).toEqual(new Set(['customers']))
    expect(filtered.items).toHaveLength(2)
  })

  it('keeps unmapped tables out of a module selection unless _unmapped is picked', () => {
    const unmapped = { ...tables[0], entityId: null, moduleId: '_unmapped', tableName: 'legacy_rows' }
    const withUnmapped = [...tables, unmapped]
    const scope = { tenantId: TENANT, organizationId: null }
    const picked = buildDataExitPlan({ tables: withUnmapped, declarations: [], scope, moduleIds: ['customers'] })
    expect(picked.items.some((item) => item.moduleId === '_unmapped')).toBe(false)
    const explicit = buildDataExitPlan({ tables: withUnmapped, declarations: [], scope, moduleIds: ['_unmapped'] })
    expect(explicit.items.map((item) => item.moduleId)).toEqual(['_unmapped'])
    const all = buildDataExitPlan({ tables: withUnmapped, declarations: [], scope })
    expect(all.items.some((item) => item.moduleId === '_unmapped')).toBe(true)
  })

  it('derives file names from entity ids', () => {
    expect(tableFileName(tables[0])).toBe('customer_person.jsonl')
    expect(tableFileName({ ...tables[0], entityId: null })).toBe('customer_persons.jsonl')
  })
})

describe('estimatePlan', () => {
  it('counts rows per item and estimates parts', async () => {
    const plan = buildDataExitPlan({ tables: tables.slice(0, 1), declarations: [], scope: { tenantId: TENANT, organizationId: null } })
    const exec: SqlExecutor = jest.fn(async (sql: string) => {
      if (sql.includes('pg_class')) return [{ reltuples: '1000', bytes: '512000' }]
      return [{ count: '42' }]
    })
    const result = await estimatePlan({ exec, plan, scope: { tenantId: TENANT, organizationId: null }, includeFiles: false, partSizeBytes: 1024 })
    expect(result.modules[0]).toMatchObject({ records: 42, exact: true, bytes: 42 * 512 })
    expect(result.totals.records).toBe(42)
    expect(result.estimatedParts).toBeGreaterThanOrEqual(1)
  })

  it('never reports whole-table statistics when the scoped count times out', async () => {
    const plan = buildDataExitPlan({ tables: tables.slice(0, 1), declarations: [], scope: { tenantId: TENANT, organizationId: null } })
    const exec: SqlExecutor = jest.fn(async (sql: string) => {
      if (sql.includes('pg_class')) return [{ reltuples: '1000', bytes: '512000' }]
      throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' })
    })
    const result = await estimatePlan({ exec, plan, scope: { tenantId: TENANT, organizationId: null }, includeFiles: false, partSizeBytes: 1024 })
    expect(result.modules[0]).toMatchObject({ records: 0, exact: false })
  })

  it('computes part counts from compressed JSON plus file bytes', () => {
    expect(estimatePartCount([{ moduleId: 'a', strategyId: 's', format: 'json', records: 1, files: 1, fileBytes: 100, bytes: 1100, exact: true }], 100, 100)).toBe(4)
  })
})

describe('manifest helpers', () => {
  it('marks a run incomplete when an item or file failed', () => {
    const manifest = buildManifest({
      runId: 'r',
      scope: { tenantId: TENANT, organizationId: null },
      mode: 'encrypted',
      includeFiles: true,
      generatedAt: { startedAt: 'a', finishedAt: 'b' },
      modules: [{ moduleId: 'm', strategyId: 's', format: 'json', status: 'done', rows: 1, files: [] }],
      omittedColumns: {},
      excludedTables: [],
      excludedTenantShared: {},
      files: { ok: 0, failed: [{ attachmentId: 'x', reason: 'missing' }] },
      oversizeParts: [],
      restartedItems: [],
      parts: [],
    })
    expect(manifest).toMatchObject({ status: 'incomplete', consistency: 'per-batch', scope: { kind: 'tenant' }, schemaVersion: 1 })
  })

  it('names JSONL continuation chunks', () => {
    expect(chunkPath('sales', 'orders.jsonl', 1)).toBe('modules/sales/orders.jsonl')
    expect(chunkPath('sales', 'orders.jsonl', 2)).toBe('modules/sales/orders.0002.jsonl')
  })

  it('describes the mode in the README', () => {
    expect(buildReadme({ runId: 'r', scope: { tenantId: TENANT, organizationId: ORG }, mode: 'plain', seq: 2 })).toMatch(/decrypted/)
  })
})
