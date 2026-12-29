import fs from 'node:fs'
import path from 'node:path'
import {
  collectDataExitDeclarations,
  projectGdprReturnRecord,
  validateDataExitDeclaration,
} from '@open-mercato/shared/modules/data-exit'
import exampleDataExit from '../data-exit'
import examplePrivacy from '../privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const TODO_ID = '44444444-4444-4444-8444-444444444444'
const CUSTOMER_ID = '55555555-5555-4555-8555-555555555555'
const PROGRESS_JOB_ID = '66666666-6666-4666-8666-666666666666'
const SECRET_COLUMN_PATTERN = /(password|secret|token|hash|private_key|credential|salt)/
const ALLOWED_PRIMITIVE_ARRAY_JSONB_COLUMNS = new Set(['todo_ids'])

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

function loadExampleOrmAndSnapshot() {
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
      entityId: `example:${toSnake(className)}`,
      className,
      tableName,
      table,
    })
  }
  return { entities, snapshotTables: snapshot.tables }
}

function collectRuntimeSourceFiles(dir: string): string[] {
  const results: string[] = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '__tests__' || entry.name === '__integration__' || entry.name === 'migrations') continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      results.push(...collectRuntimeSourceFiles(full))
    } else if (/\.(ts|tsx)$/.test(entry.name)) {
      results.push(full)
    }
  }
  return results
}

describe('example data-exit GDPR return declaration', () => {
  it('validates against the shared contract, stays inert, and preserves standard export parity and privacy registration', () => {
    const validated = validateDataExitDeclaration('example', exampleDataExit)
    const collected = collectDataExitDeclarations([
      { moduleId: 'example', declaration: exampleDataExit },
    ])
    expect(collected).toHaveLength(1)
    expect(collected[0].moduleId).toBe('example')

    expect(validated.strategies).toBeUndefined()
    expect(validated.denyFields).toBeUndefined()
    expect(validated.includeTenantSharedRowsInOrgScope).toBeUndefined()
    expect(validated.gdprReturn?.externalObjects).toBeUndefined()
    expect(Object.keys(validated.exclude ?? {})).toEqual(['example:example_item'])
    expect(validated.exclude?.['example:example_item']?.reason.length).toBeGreaterThan(20)

    const declarationSrc = fs.readFileSync(path.resolve(__dirname, '../data-exit.ts'), 'utf8')
    expect(declarationSrc).not.toMatch(/modules\/data_exit/)
    expect(declarationSrc).not.toMatch(/@open-mercato\/enterprise/)
    expect(declarationSrc).not.toMatch(/from\s+['"]\.\./)

    expect(examplePrivacy.dataClasses.map((entry) => entry.id)).toEqual([
      'example.customer_priorities',
      'example.todo_bulk_operations',
    ])
    expect(Object.keys(examplePrivacy.exemptTables ?? {}).sort()).toEqual([
      'example_items',
      'example_todo_brands',
      'example_todo_erp_links',
      'todos',
    ])
  })

  it('classifies 100% of example ORM entities and snapshot tables with disjoint policies and safe column allowlists', () => {
    const { entities, snapshotTables } = loadExampleOrmAndSnapshot()
    expect(entities).toHaveLength(snapshotTables.length)
    expect(entities).toHaveLength(6)

    const declaredEntities = exampleDataExit.gdprReturn?.entities ?? {}
    const excludedEntities = exampleDataExit.exclude ?? {}
    const declaredIds = Object.keys(declaredEntities)
    const excludedIds = Object.keys(excludedEntities)

    expect(declaredIds.filter((id) => id in excludedEntities)).toEqual([])
    expect([...declaredIds, ...excludedIds].sort()).toEqual(
      entities.map((entry) => entry.entityId).sort(),
    )
    expect(excludedIds).toEqual(['example:example_item'])

    const exampleItem = entities.find((entry) => entry.tableName === 'example_items')!
    expect('tenant_id' in exampleItem.table.columns).toBe(false)
    expect('organization_id' in exampleItem.table.columns).toBe(false)

    for (const entry of entities) {
      if (entry.entityId in excludedEntities) continue
      const cols = new Set(Object.keys(entry.table.columns))
      expect(cols.has('tenant_id')).toBe(true)
      expect(cols.has('organization_id')).toBe(true)

      const policy = declaredEntities[entry.entityId]
      for (const field of policy.allowFields) {
        expect(cols.has(field)).toBe(true)
        expect(field).not.toBe('tenant_id')
        expect(SECRET_COLUMN_PATTERN.test(field)).toBe(false)
        expect(entry.table.columns[field].type).not.toBe('bytea')
        if (/^jsonb?$/.test(entry.table.columns[field].type)) {
          expect(ALLOWED_PRIMITIVE_ARRAY_JSONB_COLUMNS.has(field)).toBe(true)
        }
      }
      for (const [nestedCol, paths] of Object.entries(policy.allowNestedPaths ?? {})) {
        expect(cols.has(nestedCol)).toBe(true)
        expect(entry.table.columns[nestedCol].type).toMatch(/^jsonb?$/)
        expect(paths.length).toBeGreaterThan(0)
      }
    }

    // Explicit fail-closed omissions for worker leases and object arrays
    expect(declaredEntities['example:example_todo_bulk_operation'].allowFields).not.toContain('lease_owner')
    expect(declaredEntities['example:example_todo_bulk_operation'].allowFields).not.toContain('lease_expires_at')
    expect(declaredEntities['example:example_todo_bulk_operation'].allowFields).not.toContain('failed_items')
    expect(declaredEntities['example:todo_erp_link'].allowFields).not.toContain('failure_reports')
  })

  it('projects todos, customer priorities, and todo brands while omitting tenant_id', () => {
    const todoResult = projectGdprReturnRecord(
      {
        id: TODO_ID,
        title: 'Synthetic follow-up',
        notes: 'Decrypted synthetic note',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        is_done: false,
        created_at: '2026-11-01T08:00:00.000Z',
        updated_at: '2026-12-01T09:00:00.000Z',
        deleted_at: null,
        unexpected_field: 'OMIT_TODO_EXTRA',
      },
      exampleDataExit.gdprReturn!.entities!['example:todo'],
    )

    expect(todoResult.projected).toEqual({
      id: TODO_ID,
      title: 'Synthetic follow-up',
      notes: 'Decrypted synthetic note',
      organization_id: ORG_ID,
      is_done: false,
      created_at: '2026-11-01T08:00:00.000Z',
      updated_at: '2026-12-01T09:00:00.000Z',
      deleted_at: null,
    })
    expect(todoResult.omittedFields).toEqual(['tenant_id', 'unexpected_field'])

    const priorityResult = projectGdprReturnRecord(
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        customer_id: CUSTOMER_ID,
        priority: 'high',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        created_at: '2026-11-01T08:00:00.000Z',
        updated_at: '2026-12-01T09:00:00.000Z',
        deleted_at: null,
      },
      exampleDataExit.gdprReturn!.entities!['example:example_customer_priority'],
    )
    expect(priorityResult.projected).toEqual({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      customer_id: CUSTOMER_ID,
      priority: 'high',
      organization_id: ORG_ID,
      created_at: '2026-11-01T08:00:00.000Z',
      updated_at: '2026-12-01T09:00:00.000Z',
      deleted_at: null,
    })
    expect(priorityResult.omittedFields).toEqual(['tenant_id'])

    const brandResult = projectGdprReturnRecord(
      {
        id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        host_id: TODO_ID,
        brand: 'Synthetic Brand',
        updated_at: '2026-12-01T09:00:00.000Z',
      },
      exampleDataExit.gdprReturn!.entities!['example:todo_brand'],
    )
    expect(brandResult.projected).toEqual({
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      organization_id: ORG_ID,
      host_id: TODO_ID,
      brand: 'Synthetic Brand',
      updated_at: '2026-12-01T09:00:00.000Z',
    })
    expect(brandResult.omittedFields).toEqual(['tenant_id'])
  })

  it('projects bulk operations and ERP outbox links while omitting leases, object arrays, and unreviewed values', () => {
    const bulkResult = projectGdprReturnRecord(
      {
        id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        user_id: USER_ID,
        idempotency_key: 'bulk-op-1',
        todo_ids: [TODO_ID],
        progress_job_id: PROGRESS_JOB_ID,
        status: 'completed',
        published_at: '2026-12-01T09:00:00.000Z',
        publish_attempts: 1,
        last_publish_attempt_at: '2026-12-01T09:00:00.000Z',
        lease_owner: 'worker-pod-1',
        lease_expires_at: '2026-12-01T09:05:00.000Z',
        next_item_index: 1,
        succeeded_count: 1,
        failed_count: 0,
        failed_items: [{ id: TODO_ID, code: 'not_found' }],
        created_at: '2026-12-01T08:59:00.000Z',
        updated_at: '2026-12-01T09:00:01.000Z',
      },
      exampleDataExit.gdprReturn!.entities!['example:example_todo_bulk_operation'],
    )

    expect(bulkResult.projected).toEqual({
      id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      organization_id: ORG_ID,
      user_id: USER_ID,
      idempotency_key: 'bulk-op-1',
      todo_ids: [TODO_ID],
      progress_job_id: PROGRESS_JOB_ID,
      status: 'completed',
      published_at: '2026-12-01T09:00:00.000Z',
      publish_attempts: 1,
      last_publish_attempt_at: '2026-12-01T09:00:00.000Z',
      next_item_index: 1,
      succeeded_count: 1,
      failed_count: 0,
      created_at: '2026-12-01T08:59:00.000Z',
      updated_at: '2026-12-01T09:00:01.000Z',
    })
    expect(bulkResult.omittedFields).toEqual([
      'failed_items',
      'lease_expires_at',
      'lease_owner',
      'tenant_id',
    ])

    const opaqueTodoIdsResult = projectGdprReturnRecord(
      {
        id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        user_id: USER_ID,
        idempotency_key: 'bulk-op-2',
        todo_ids: { unexpected: 'OMIT_OBJECT' },
        progress_job_id: PROGRESS_JOB_ID,
        status: 'pending',
        published_at: null,
        publish_attempts: 0,
        last_publish_attempt_at: null,
        next_item_index: 0,
        succeeded_count: 0,
        failed_count: 0,
        created_at: '2026-12-01T08:59:00.000Z',
        updated_at: '2026-12-01T09:00:01.000Z',
      },
      exampleDataExit.gdprReturn!.entities!['example:example_todo_bulk_operation'],
    )
    expect(opaqueTodoIdsResult.projected).not.toHaveProperty('todo_ids')
    expect(opaqueTodoIdsResult.omittedFields).toEqual(['tenant_id', 'todo_ids'])

    const erpResult = projectGdprReturnRecord(
      {
        id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        host_id: TODO_ID,
        values: {
          erpSupplierRef: 'SUP-001',
          erpCostCenter: 'CC-42',
          unreviewedKey: 'OMIT_ERP_EXTRA',
        },
        sync_status: 'synced',
        sync_attempts: 1,
        next_attempt_at: null,
        last_attempt_at: '2026-12-01T09:00:00.000Z',
        last_error_code: null,
        external_id: 'erp-ext-001',
        delivery_revision: '2',
        delivery_integration_id: 'example_todo_erp',
        delivery_contract_id: 'example:todo_erp_link@v1',
        idempotency_key: 'erp-key-1',
        pending_operation: 'upsert',
        delivery_actor_id: USER_ID,
        failure_reports: [{ id: 'fr-1', code: 'temporary_failure' }],
        next_failure_report_at: null,
        updated_at: '2026-12-01T09:00:00.000Z',
      },
      exampleDataExit.gdprReturn!.entities!['example:todo_erp_link'],
    )

    expect(erpResult.projected).toEqual({
      id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      organization_id: ORG_ID,
      host_id: TODO_ID,
      values: {
        erpSupplierRef: 'SUP-001',
        erpCostCenter: 'CC-42',
      },
      sync_status: 'synced',
      sync_attempts: 1,
      next_attempt_at: null,
      last_attempt_at: '2026-12-01T09:00:00.000Z',
      last_error_code: null,
      external_id: 'erp-ext-001',
      delivery_revision: '2',
      delivery_integration_id: 'example_todo_erp',
      delivery_contract_id: 'example:todo_erp_link@v1',
      idempotency_key: 'erp-key-1',
      pending_operation: 'upsert',
      delivery_actor_id: USER_ID,
      next_failure_report_at: null,
      updated_at: '2026-12-01T09:00:00.000Z',
    })
    expect(erpResult.omittedFields).toEqual(['failure_reports', 'tenant_id'])
    expect(erpResult.omittedNestedPaths).toEqual(['values.unreviewedKey'])
    expect(JSON.stringify(erpResult.projected)).not.toContain('OMIT_ERP_EXTRA')
  })

  it('verifies example owns no out-of-database storage-driver files requiring externalObjects', () => {
    expect(exampleDataExit.gdprReturn?.externalObjects).toBeUndefined()

    const moduleRoot = path.resolve(__dirname, '..')
    const qaEventsRoute = path.resolve(moduleRoot, 'api/qa-events/route.ts')
    const runtimeFiles = collectRuntimeSourceFiles(moduleRoot)
    expect(runtimeFiles.length).toBeGreaterThan(0)

    for (const file of runtimeFiles) {
      const src = fs.readFileSync(file, 'utf8')
      expect(src).not.toMatch(/\bStorageDriver\b|\bstorageDriverFactory\b|\battachmentService\b/)
      if (file !== qaEventsRoute) {
        expect(src).not.toMatch(/\bwriteFile(?:Sync)?\b|\bcreateWriteStream\b/)
      }
    }
  })
})
