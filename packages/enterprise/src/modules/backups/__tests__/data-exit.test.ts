import fs from 'node:fs'
import path from 'node:path'
import {
  collectDataExitDeclarations,
  validateDataExitDeclaration,
} from '@open-mercato/shared/modules/data-exit'
import { GLOBAL_TABLES } from '../../data_exit/lib/parentRules'
import { buildDataExitPlan } from '../../data_exit/lib/planner'
import type { TableDescriptor } from '../../data_exit/lib/scope'
import backupsDataExit from '../data-exit'
import backupsPrivacy from '../privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'

type SnapshotColumn = {
  type: string
  nullable?: boolean
}

type SnapshotTable = {
  name: string
  columns: Record<string, SnapshotColumn>
}

function toSnake(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[\s-]+/g, '_')
    .replace(/__+/g, '_')
    .toLowerCase()
}

function loadBackupsOrmAndSnapshot() {
  const entitiesPath = path.resolve(__dirname, '../data/entities.ts')
  const snapshotPath = path.resolve(__dirname, '../migrations/.snapshot-open-mercato.json')
  const src = fs.readFileSync(entitiesPath, 'utf8')
  const snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf8')) as { tables: SnapshotTable[] }
  const snapshotByTable = new Map(snapshot.tables.map((table) => [table.name, table]))

  const entityRe = /@Entity\(\{\s*tableName:\s*['"]([^'"]+)['"]\s*\}\)[\s\S]*?export class (\w+)/g
  const entities: Array<{ entityId: string; className: string; tableName: string; table: SnapshotTable }> = []
  let match: RegExpExecArray | null
  while ((match = entityRe.exec(src)) !== null) {
    const [, tableName, className] = match
    const table = snapshotByTable.get(tableName)
    if (!table) {
      throw new Error(`Missing migration snapshot table for ${className} (${tableName})`)
    }
    entities.push({
      entityId: `backups:${toSnake(className)}`,
      className,
      tableName,
      table,
    })
  }
  return { entities, snapshotTables: snapshot.tables }
}

function toTableDescriptors(): TableDescriptor[] {
  const { entities } = loadBackupsOrmAndSnapshot()
  return entities.map((entry) => ({
    entityId: entry.entityId,
    moduleId: 'backups',
    tableName: entry.tableName,
    columns: Object.keys(entry.table.columns),
    primaryKey: ['id'],
    relations: [],
  }))
}

describe('backups data-exit GDPR return declaration', () => {
  it('validates against the shared contract, stays strictly declarative, and preserves privacy registration', () => {
    const validated = validateDataExitDeclaration('backups', backupsDataExit)
    const collected = collectDataExitDeclarations([
      { moduleId: 'backups', declaration: backupsDataExit },
    ])
    expect(collected).toHaveLength(1)
    expect(collected[0].moduleId).toBe('backups')

    expect(validated.strategies).toBeUndefined()
    expect(validated.denyFields).toBeUndefined()
    expect(validated.includeTenantSharedRowsInOrgScope).toBeUndefined()
    expect(validated.gdprReturn).toBeUndefined()
    expect(Object.keys(validated.exclude ?? {})).toEqual(['backups:backup_run'])
    expect(validated.exclude!['backups:backup_run'].reason.length).toBeGreaterThan(10)

    const declarationSrc = fs.readFileSync(path.resolve(__dirname, '../data-exit.ts'), 'utf8')
    expect(declarationSrc).not.toMatch(/modules\/data_exit/)
    expect(declarationSrc).not.toMatch(/from\s+['"]\.\./)

    // Preserve existing privacy exemption unchanged.
    expect(backupsPrivacy.dataClasses).toEqual([])
    expect(Object.keys(backupsPrivacy.exemptTables ?? {})).toEqual(['backup_runs'])
  })

  it('classifies 100% of backups ORM entities and snapshot tables as cluster-wide operational artifacts excluded from tenant return', () => {
    const { entities, snapshotTables } = loadBackupsOrmAndSnapshot()
    expect(entities).toHaveLength(snapshotTables.length)
    expect(entities).toHaveLength(1)

    const [backupRun] = entities
    expect(backupRun.entityId).toBe('backups:backup_run')
    expect(backupRun.tableName).toBe('backup_runs')
    expect(backupRun.tableName in GLOBAL_TABLES).toBe(true)
    expect(backupsDataExit.exclude?.[backupRun.entityId]).toBeDefined()

    // Instance-scoped whole-DB ledger intentionally carries no tenant/org scope columns.
    expect(backupRun.table.columns.tenant_id).toBeUndefined()
    expect(backupRun.table.columns.organization_id).toBeUndefined()

    // Confirm operational backup internal columns live in the excluded table and none are allowlisted.
    for (const internalCol of [
      'storage_prefix',
      'storage_target_fingerprint',
      'storage_provider_id',
      'manifest_sha256',
      'recipient_set_fingerprint',
      'recovery_workspace',
      'deletion_claim',
      'run_attempt_id',
      'verify_attempt_id',
      'progress',
      'schedule_delivery_key',
      'triggered_by_user_id',
    ]) {
      expect(backupRun.table.columns[internalCol]).toBeDefined()
    }
  })

  it('plans zero unresolved sources, zero exported items/external objects, and preserves exact standard Data Exit parity', () => {
    const tables = toTableDescriptors()
    const declarations = [{ moduleId: 'backups', ...backupsDataExit }]

    for (const scope of [
      { tenantId: TENANT_ID, organizationId: null },
      { tenantId: TENANT_ID, organizationId: ORG_ID },
    ]) {
      const gdprPlan = buildDataExitPlan({
        tables,
        declarations,
        scope,
        profile: 'gdpr_return',
      })
      expect(gdprPlan.unresolvedSources).toEqual([])
      expect(gdprPlan.items).toEqual([])
      expect(gdprPlan.externalObjectSources).toEqual([])
      expect(
        gdprPlan.policyExemptions.map((entry) => `${entry.entityId}:${entry.reason}`),
      ).toEqual(['backups:backup_run:global_table'])

      const standardWithDecl = buildDataExitPlan({
        tables,
        declarations,
        scope,
        profile: 'standard',
      })
      const standardWithoutDecl = buildDataExitPlan({
        tables,
        declarations: [],
        scope,
        profile: 'standard',
      })
      expect(standardWithDecl.items).toEqual(standardWithoutDecl.items)
      expect(standardWithDecl.skipped).toEqual(standardWithoutDecl.skipped)
      expect(standardWithDecl.policyExemptions).toEqual(standardWithoutDecl.policyExemptions)
    }
  })
})
