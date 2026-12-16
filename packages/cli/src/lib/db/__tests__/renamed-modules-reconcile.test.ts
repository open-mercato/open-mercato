import type { RenamedModuleManifest } from '@open-mercato/shared/lib/modules/renamed-modules'
import {
  migrationTableName,
  reconcileRenamedModules,
  rewriteRoleFeaturesLedger,
  selectApplicableRenames,
  type ReconcileClient,
  type ReconcileQueryResult,
} from '../renamed-modules-reconcile'

const fixture: RenamedModuleManifest = [
  { from: 'rename_fixture_legacy', to: 'rename_fixture_items', package: '@open-mercato/rename-fixture', since: '0.11.0', earliestRemoval: '0.13.0' },
]

const LEGACY_TABLE = 'mikro_orm_migrations_rename_fixture_legacy'
const CURRENT_TABLE = 'mikro_orm_migrations_rename_fixture_items'

type Scenario = {
  relations: string[]
  missingMigrationRows?: number
  movableConfigs?: number
  conflictingConfigs?: number
  ledgerRows?: { id: string; value_json: unknown }[]
  roleAclRows?: { id: string; features: unknown }[]
  failOn?: RegExp
}

function createClient(scenario: Scenario): { client: ReconcileClient; statements: string[] } {
  const statements: string[] = []
  const relations = new Set(scenario.relations)
  const respond = (rows: Record<string, unknown>[]): ReconcileQueryResult => ({ rows, rowCount: rows.length })
  const client: ReconcileClient = {
    query: async (sql, params) => {
      statements.push(sql)
      if (scenario.failOn?.test(sql)) throw new Error('boom')
      if (sql.startsWith('select to_regclass')) return respond([{ exists: relations.has(String(params?.[0])) }])
      if (sql.includes('legacy where not exists')) return respond([{ count: scenario.missingMigrationRows ?? 0 }])
      if (sql.includes('as "movable"')) {
        return respond([{ movable: scenario.movableConfigs ?? 0, conflicting: scenario.conflictingConfigs ?? 0 }])
      }
      if (sql.startsWith('select id, value_json')) return respond(scenario.ledgerRows ?? [])
      if (sql.startsWith('select id, "features_json"') && sql.includes('"role_acls"')) return respond(scenario.roleAclRows ?? [])
      return respond([])
    },
  }
  return { client, statements }
}

describe('module rename reconcile', () => {
  it('does nothing when no renamed module is enabled', async () => {
    const { client, statements } = createClient({ relations: [] })
    expect(await reconcileRenamedModules(client, { enabledModuleIds: ['customers'], manifest: fixture })).toEqual([])
    expect(statements).toEqual([])
    expect(selectApplicableRenames(['rename_fixture_legacy'], fixture)).toEqual([])
  })

  it('does nothing with the shipped manifest', async () => {
    const { client, statements } = createClient({ relations: [LEGACY_TABLE] })
    expect(await reconcileRenamedModules(client, { enabledModuleIds: ['rename_fixture_items'] })).toEqual([])
    expect(statements).toEqual([])
  })

  it('renames the legacy migration table inside one locked transaction', async () => {
    const { client, statements } = createClient({
      relations: [LEGACY_TABLE, `${LEGACY_TABLE}_id_seq`, 'module_configs'],
      movableConfigs: 2,
    })
    const [report] = await reconcileRenamedModules(client, { enabledModuleIds: ['rename_fixture_items'], manifest: fixture })
    expect(report.migrationTable).toBe('renamed')
    expect(report.moduleConfigsMoved).toBe(2)
    expect(statements[0]).toBe('begin')
    expect(statements[1]).toContain('pg_advisory_xact_lock')
    expect(statements).toContain(`alter table "${LEGACY_TABLE}" rename to "${CURRENT_TABLE}"`)
    expect(statements).toContain(`alter sequence "${LEGACY_TABLE}_id_seq" rename to "${CURRENT_TABLE}_id_seq"`)
    expect(statements.some((sql) => sql.startsWith('update "module_configs" legacy set module_id = $2'))).toBe(true)
    expect(statements[statements.length - 1]).toBe('commit')
    expect(statements.some((sql) => sql.startsWith('drop'))).toBe(false)
  })

  it('is a no-op once the table is already renamed', async () => {
    const { client, statements } = createClient({ relations: [CURRENT_TABLE] })
    const [report] = await reconcileRenamedModules(client, { enabledModuleIds: ['rename_fixture_items'], manifest: fixture })
    expect(report.migrationTable).toBe('current')
    expect(statements.some((sql) => sql.startsWith('alter') || sql.startsWith('update') || sql.startsWith('insert'))).toBe(false)
  })

  it('copies missing migration rows when both tables exist and keeps the legacy table', async () => {
    const warn = jest.fn()
    const { client, statements } = createClient({ relations: [LEGACY_TABLE, CURRENT_TABLE], missingMigrationRows: 1 })
    const [report] = await reconcileRenamedModules(client, {
      enabledModuleIds: ['rename_fixture_items'],
      manifest: fixture,
      warn,
    })
    expect(report.migrationTable).toBe('merged')
    expect(report.migrationRowsCopied).toBe(1)
    expect(statements.some((sql) => sql.startsWith(`insert into "${CURRENT_TABLE}"`))).toBe(true)
    expect(statements.some((sql) => sql.startsWith('alter table'))).toBe(false)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('kept the legacy table'))
  })

  it('reports conflicting module_configs rows and moves only the free ones', async () => {
    const warn = jest.fn()
    const { client } = createClient({ relations: ['module_configs'], movableConfigs: 1, conflictingConfigs: 1 })
    const [report] = await reconcileRenamedModules(client, {
      enabledModuleIds: ['rename_fixture_items'],
      manifest: fixture,
      warn,
    })
    expect(report.moduleConfigsConflicting).toBe(1)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('legacy rows left in place'))
  })

  it('rewrites stored role features and the default role feature ledger', async () => {
    const { client, statements } = createClient({
      relations: ['module_configs', 'role_acls'],
      ledgerRows: [{ id: 'ledger-1', value_json: { rename_fixture_legacy: { admin: ['rename_fixture_legacy.*'] } } }],
      roleAclRows: [{ id: 'acl-1', features: ['customers.view', 'rename_fixture_legacy.settings.manage'] }],
    })
    const [report] = await reconcileRenamedModules(client, { enabledModuleIds: ['rename_fixture_items'], manifest: fixture })
    expect(report.roleFeatureLedgerRows).toBe(1)
    expect(report.featureRows).toEqual({ 'role_acls.features_json': 1 })
    expect(statements).toContain('update "module_configs" set value_json = $2::json where id = $1')
    expect(statements).toContain('update "role_acls" set "features_json" = $2::json where id = $1')
  })

  it('rolls back everything when a step fails', async () => {
    const { client, statements } = createClient({
      relations: [LEGACY_TABLE, 'module_configs'],
      movableConfigs: 1,
      failOn: /^update "module_configs" legacy/,
    })
    await expect(
      reconcileRenamedModules(client, { enabledModuleIds: ['rename_fixture_items'], manifest: fixture }),
    ).rejects.toThrow('boom')
    expect(statements[statements.length - 1]).toBe('rollback')
    expect(statements).not.toContain('commit')
  })

  it('rolls back in dry-run mode without writing', async () => {
    const { client, statements } = createClient({ relations: [LEGACY_TABLE, 'module_configs'], movableConfigs: 3 })
    const [report] = await reconcileRenamedModules(client, {
      enabledModuleIds: ['rename_fixture_items'],
      manifest: fixture,
      dryRun: true,
    })
    expect(report.migrationTable).toBe('renamed')
    expect(report.moduleConfigsMoved).toBe(3)
    expect(statements.some((sql) => sql.startsWith('alter') || sql.startsWith('update') || sql.startsWith('insert'))).toBe(false)
    expect(statements[statements.length - 1]).toBe('rollback')
  })

  it('derives migration table names like the migrator', () => {
    expect(migrationTableName('rename_fixture_legacy')).toBe(LEGACY_TABLE)
  })
})

describe('rewriteRoleFeaturesLedger', () => {
  it('moves the legacy module key, maps its features and merges with an existing key', () => {
    expect(
      rewriteRoleFeaturesLedger(
        {
          auth: { admin: ['auth.users.view'] },
          rename_fixture_legacy: { admin: ['rename_fixture_legacy.view'] },
          rename_fixture_items: { admin: ['rename_fixture_items.manage'] },
        },
        fixture,
      ),
    ).toEqual({
      auth: { admin: ['auth.users.view'] },
      rename_fixture_items: { admin: ['rename_fixture_items.view', 'rename_fixture_items.manage'] },
    })
  })

  it('accepts a JSON string value', () => {
    expect(
      rewriteRoleFeaturesLedger(JSON.stringify({ rename_fixture_legacy: { admin: ['rename_fixture_legacy.view'] } }), fixture),
    ).toEqual({ rename_fixture_items: { admin: ['rename_fixture_items.view'] } })
  })

  it('returns null when nothing changes or the shape is unknown', () => {
    expect(rewriteRoleFeaturesLedger({ auth: { admin: ['auth.users.view'] } }, fixture)).toBeNull()
    expect(rewriteRoleFeaturesLedger(['unexpected'], fixture)).toBeNull()
    expect(rewriteRoleFeaturesLedger({ rename_fixture_legacy: { admin: 'not-a-list' } }, fixture)).toBeNull()
  })
})
