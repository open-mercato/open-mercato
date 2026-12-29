import fs from 'node:fs'
import path from 'node:path'
import {
  collectDataExitDeclarations,
  projectGdprReturnRecord,
  validateDataExitDeclaration,
} from '@open-mercato/shared/modules/data-exit'
import { projectGdprReturnRow } from '../../data_exit/lib/gdprReturn'
import { buildDataExitPlan } from '../../data_exit/lib/planner'
import { buildScopeFilter, type TableDescriptor } from '../../data_exit/lib/scope'
import { DENIED_TABLES, SECRET_COLUMN_PATTERN } from '../../data_exit/lib/secretsDenylist'
import recordLocksDataExit from '../data-exit'
import recordLocksPrivacy from '../privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const USER_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
const USER_B = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2'

const EXPECTED_EXCLUDED_ENTITIES = ['record_locks:record_lock']
const EXPECTED_PROJECTED_ENTITIES = ['record_locks:record_lock_conflict']

type SnapshotTable = {
  name: string
  columns: Record<string, { type: string }>
}

function toSnake(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[\s-]+/g, '_')
    .replace(/__+/g, '_')
    .toLowerCase()
}

function loadRecordLocksOrmAndSnapshot() {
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
      entityId: `record_locks:${toSnake(className)}`,
      className,
      tableName,
      table,
    })
  }
  return { entities, snapshotTables: snapshot.tables }
}

function toTableDescriptors(): TableDescriptor[] {
  const { entities } = loadRecordLocksOrmAndSnapshot()
  return entities.map((entry) => ({
    entityId: entry.entityId,
    moduleId: 'record_locks',
    tableName: entry.tableName,
    columns: Object.keys(entry.table.columns),
    primaryKey: ['id'],
    relations: [],
  }))
}

describe('record_locks data-exit GDPR return declaration', () => {
  it('validates against the shared contract, stays inert for optional activation, and preserves privacy registration', () => {
    const validated = validateDataExitDeclaration('record_locks', recordLocksDataExit)
    const collected = collectDataExitDeclarations([{ moduleId: 'record_locks', declaration: recordLocksDataExit }])
    expect(collected).toHaveLength(1)
    expect(collected[0].moduleId).toBe('record_locks')

    expect(validated.strategies).toBeUndefined()
    expect(validated.includeTenantSharedRowsInOrgScope).toBeUndefined()
    expect(Object.keys(validated.exclude ?? {}).sort()).toEqual(EXPECTED_EXCLUDED_ENTITIES)
    expect(Object.keys(validated.gdprReturn?.entities ?? {}).sort()).toEqual(EXPECTED_PROJECTED_ENTITIES)

    // Keep data-exit.ts strictly declarative with zero runtime imports from data_exit or peers.
    const declarationSrc = fs.readFileSync(path.resolve(__dirname, '../data-exit.ts'), 'utf8')
    expect(declarationSrc).not.toMatch(/modules\/data_exit/)
    expect(declarationSrc).not.toMatch(/from\s+['"]\.\./)

    // Preserve existing privacy/erasure declaration unchanged.
    expect(recordLocksPrivacy.dataClasses).toEqual([
      expect.objectContaining({
        id: 'record_locks.locks',
        subjectKinds: ['auth:user'],
        handler: 'recordLocksPrivacyHandler',
        eraseMode: 'delete',
        capabilities: ['export', 'erase'],
      }),
    ])
  })

  it('covers 100% of record_locks ORM entities and snapshot tables with disjoint policies and safe columns', () => {
    const { entities, snapshotTables } = loadRecordLocksOrmAndSnapshot()
    expect(entities).toHaveLength(snapshotTables.length)
    expect(entities).toHaveLength(2)

    const declaredEntities = recordLocksDataExit.gdprReturn?.entities ?? {}
    const excludedEntities = recordLocksDataExit.exclude ?? {}
    const declaredIds = Object.keys(declaredEntities)
    const excludedIds = Object.keys(excludedEntities)

    expect(declaredIds.filter((id) => id in excludedEntities)).toEqual([])
    expect([...declaredIds, ...excludedIds].sort()).toEqual(entities.map((entry) => entry.entityId).sort())

    for (const entry of entities) {
      const physicalColumns = new Set(Object.keys(entry.table.columns))

      if (entry.entityId in excludedEntities) {
        expect(entry.tableName in DENIED_TABLES).toBe(true)
        expect(excludedEntities[entry.entityId].reason.length).toBeGreaterThan(10)
        continue
      }

      const policy = declaredEntities[entry.entityId]
      expect(policy).toBeDefined()

      for (const field of policy.allowFields) {
        expect(physicalColumns.has(field)).toBe(true)
        expect(field).not.toBe('tenant_id')
        expect(SECRET_COLUMN_PATTERN.test(field)).toBe(false)
        expect(entry.table.columns[field].type).not.toMatch(/^jsonb?$/)
      }
    }
  })

  it('projects record_lock_conflict safely while omitting tenant_id and any unreviewed or opaque fields', () => {
    const projected = projectGdprReturnRecord(
      {
        id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1',
        resource_kind: 'customers:customer_person',
        resource_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1',
        status: 'resolved_merged',
        resolution: 'merged',
        base_action_log_id: 'ffffffff-ffff-4fff-8fff-fffffffffff1',
        incoming_action_log_id: 'ffffffff-ffff-4fff-8fff-fffffffffff2',
        conflict_actor_user_id: USER_A,
        incoming_actor_user_id: USER_B,
        resolved_by_user_id: USER_A,
        resolved_at: '2026-12-10T11:00:00.000Z',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        created_at: '2026-12-10T10:55:00.000Z',
        updated_at: '2026-12-10T11:00:00.000Z',
        deleted_at: null,
        token: 'SECRET_LOCK_TOKEN_NEVER_EXPORT',
        opaque_diff: { secretField: 'OMIT_CONFLICT_PAYLOAD' },
      },
      recordLocksDataExit.gdprReturn!.entities!['record_locks:record_lock_conflict'],
    )

    expect(projected.projected).toEqual({
      id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1',
      resource_kind: 'customers:customer_person',
      resource_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1',
      status: 'resolved_merged',
      resolution: 'merged',
      base_action_log_id: 'ffffffff-ffff-4fff-8fff-fffffffffff1',
      incoming_action_log_id: 'ffffffff-ffff-4fff-8fff-fffffffffff2',
      conflict_actor_user_id: USER_A,
      incoming_actor_user_id: USER_B,
      resolved_by_user_id: USER_A,
      resolved_at: '2026-12-10T11:00:00.000Z',
      organization_id: ORG_ID,
      created_at: '2026-12-10T10:55:00.000Z',
      updated_at: '2026-12-10T11:00:00.000Z',
      deleted_at: null,
    })
    expect(projected.omittedFields).toEqual(['opaque_diff', 'tenant_id', 'token'])
    const serialized = JSON.stringify(projected.projected)
    expect(serialized).not.toContain('SECRET_LOCK_TOKEN_NEVER_EXPORT')
    expect(serialized).not.toContain('OMIT_CONFLICT_PAYLOAD')
    expect(serialized).not.toContain(TENANT_ID)

    // Fail-closed check via projectGdprReturnRow for unexpected object payload in an allowlisted field.
    const rowProjected = projectGdprReturnRow(
      {
        id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd2',
        resource_kind: 'customers:customer_person',
        resource_id: { nested: 'OMIT_UNEXPECTED_OBJECT' },
        status: 'pending',
        organization_id: ORG_ID,
        conflict_actor_user_id: USER_A,
        created_at: '2026-12-10T10:55:00.000Z',
        updated_at: '2026-12-10T10:55:00.000Z',
      },
      recordLocksDataExit.gdprReturn!.entities!['record_locks:record_lock_conflict'],
    )
    expect(rowProjected.omittedFields).toEqual(['resource_id'])
    expect(JSON.stringify(rowProjected.projected)).not.toContain('OMIT_UNEXPECTED_OBJECT')
  })

  it('plans zero unresolved sources in tenant and org scopes and preserves standard Data Exit parity', () => {
    const tables = toTableDescriptors()
    const declarations = [{ moduleId: 'record_locks', ...recordLocksDataExit }]

    for (const scope of [
      { tenantId: TENANT_ID, organizationId: null },
      { tenantId: TENANT_ID, organizationId: ORG_ID },
    ]) {
      const gdprPlan = buildDataExitPlan({ tables, declarations, scope, profile: 'gdpr_return' })
      expect(gdprPlan.unresolvedSources).toEqual([])
      expect(gdprPlan.items.map((item) => item.kind === 'table' && item.entityId)).toEqual(
        EXPECTED_PROJECTED_ENTITIES,
      )
      expect(gdprPlan.policyExemptions.map((entry) => `${entry.entityId}:${entry.reason}`)).toEqual([
        'record_locks:record_lock:credential_table',
      ])
      expect(gdprPlan.omittedColumns).toEqual({
        'record_locks:record_lock_conflict': ['tenant_id'],
      })

      for (const item of gdprPlan.items) {
        expect(item.kind).toBe('table')
        if (item.kind !== 'table') continue
        expect(item.plan.includeTenantSharedRows).toBe(false)
        const filter = buildScopeFilter('t', item.plan.rule, scope, {
          includeTenantSharedRows: item.plan.includeTenantSharedRows,
        })
        if (scope.organizationId) {
          expect(filter.conditions).toEqual(['"t"."tenant_id" = ?', '"t"."organization_id" = ?'])
          expect(filter.params).toEqual([TENANT_ID, ORG_ID])
        } else {
          expect(filter.conditions).toEqual(['"t"."tenant_id" = ?'])
          expect(filter.params).toEqual([TENANT_ID])
        }
      }

      // Standard profile parity: adding record_locks/data-exit.ts does not alter standard-profile tables or columns.
      const standardWithDecl = buildDataExitPlan({ tables, declarations, scope, profile: 'standard' })
      const standardWithoutDecl = buildDataExitPlan({ tables, declarations: [], scope, profile: 'standard' })
      expect(
        standardWithDecl.items.map((item) => (item.kind === 'table' ? [item.entityId, item.plan.exportedColumns] : item.strategyId)),
      ).toEqual(
        standardWithoutDecl.items.map((item) => (item.kind === 'table' ? [item.entityId, item.plan.exportedColumns] : item.strategyId)),
      )
      expect(standardWithDecl.skipped).toEqual(standardWithoutDecl.skipped)
    }
  })
})
