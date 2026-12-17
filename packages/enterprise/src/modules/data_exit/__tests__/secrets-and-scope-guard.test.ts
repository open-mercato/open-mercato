import fs from 'node:fs'
import path from 'node:path'
import {
  isSecretLikeColumnAccountedFor,
  isTableDenied,
  partitionColumns,
  SECRET_COLUMN_PATTERN,
} from '../lib/secretsDenylist'
import { EXPLICIT_PARENT_RULES, GLOBAL_TABLES, SELF_EXCLUDED_MODULES } from '../lib/parentRules'
import { hasOrganizationRule, resolveScopeRules, type TableDescriptor } from '../lib/scope'

type SnapshotTable = {
  name: string
  columns: Record<string, unknown>
  foreignKeys?: Record<string, { columnNames: string[]; referencedTableName: string; referencedColumnNames: string[] }>
}

const PACKAGES_ROOT = path.resolve(__dirname, '../../../../..')

function loadSnapshotTables(): TableDescriptor[] {
  const descriptors = new Map<string, TableDescriptor>()
  for (const packageName of fs.readdirSync(PACKAGES_ROOT)) {
    const modulesDir = path.join(PACKAGES_ROOT, packageName, 'src', 'modules')
    if (!fs.existsSync(modulesDir)) continue
    for (const moduleId of fs.readdirSync(modulesDir)) {
      const snapshotPath = path.join(modulesDir, moduleId, 'migrations', '.snapshot-open-mercato.json')
      if (!fs.existsSync(snapshotPath)) continue
      const snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf8')) as { tables?: SnapshotTable[] }
      for (const table of snapshot.tables ?? []) {
        descriptors.set(table.name, {
          entityId: null,
          moduleId,
          tableName: table.name,
          columns: Object.keys(table.columns),
          primaryKey: ['id'],
          relations: Object.values(table.foreignKeys ?? {}).map((foreignKey) => ({
            fkColumns: foreignKey.columnNames,
            targetTable: foreignKey.referencedTableName.split('.').pop() ?? foreignKey.referencedTableName,
            targetColumns: foreignKey.referencedColumnNames,
          })),
        })
      }
    }
  }
  return Array.from(descriptors.values())
}

const tables = loadSnapshotTables()
const exportable = tables.filter(
  (table) => !isTableDenied(table.tableName) && !SELF_EXCLUDED_MODULES.has(table.moduleId) && !(table.tableName in GLOBAL_TABLES),
)

describe('data exit secrets guard', () => {
  it('finds the migration snapshots', () => {
    expect(tables.length).toBeGreaterThan(100)
  })

  it('every secret-looking column of an exported table is denied or explicitly allowed with a reason', () => {
    const unaccounted = exportable.flatMap((table) =>
      table.columns
        .filter((column) => SECRET_COLUMN_PATTERN.test(column) && !isSecretLikeColumnAccountedFor(column))
        .map((column) => `${table.tableName}.${column}`),
    )
    expect(unaccounted).toEqual([])
  })

  it('omits denied columns and keeps the rest', () => {
    expect(partitionColumns(['id', 'password_hash', 'email', 'email_hash', 'ip_hash', 'value_hash'], new Set(['email_lookup']))).toEqual({
      exported: ['id', 'email'],
      omitted: ['password_hash', 'email_hash', 'ip_hash', 'value_hash'],
    })
    expect(partitionColumns(['email_lookup'], new Set(['email_lookup'])).omitted).toEqual(['email_lookup'])
    expect(partitionColumns(['id', 'oauth_refresh_token', 'smtp_password', 'api_secret', 'input_tokens'])).toEqual({
      exported: ['id', 'input_tokens'],
      omitted: ['oauth_refresh_token', 'smtp_password', 'api_secret'],
    })
  })

  it('denies whole credential tables', () => {
    for (const table of ['api_keys', 'integration_credentials', 'sessions', 'user_mfa_methods', 'scim_tokens']) {
      expect(isTableDenied(table)).toBe(true)
    }
  })

  it('excludes translation reindex replay state while keeping translations exportable', () => {
    expect(isTableDenied('entity_translation_reindex_outbox')).toBe(true)
    expect(isTableDenied('entity_translations')).toBe(false)
  })

  it('excludes global account notice throttling data from tenant exports', () => {
    expect(isTableDenied('onboarding_existing_account_notices')).toBe(true)
  })

  it('excludes deployment-wide scheduler heartbeats from tenant exports', () => {
    expect(isTableDenied('scheduler_trigger_heartbeats')).toBe(true)
    expect(isTableDenied('scheduled_job_occurrences')).toBe(false)
  })
})

describe('data exit scope guard', () => {
  const resolved = resolveScopeRules(exportable, EXPLICIT_PARENT_RULES)

  it('every exported snapshot table resolves to a tenant rule', () => {
    const unscoped = resolved.filter((entry) => entry.rule === null).map((entry) => entry.table.tableName)
    expect(unscoped).toEqual([])
  })

  it('every exported table resolves to an organization rule or is a known tenant-only table', () => {
    const tenantOnly = resolved
      .filter((entry) => entry.rule !== null && !hasOrganizationRule(entry.rule))
      .map((entry) => entry.table.tableName)
    for (const tableName of tenantOnly) {
      const table = tables.find((candidate) => candidate.tableName === tableName)
      expect(table?.columns.includes('organization_id')).toBe(false)
    }
  })
})
