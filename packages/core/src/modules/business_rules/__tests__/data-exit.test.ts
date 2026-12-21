import fs from 'node:fs'
import path from 'node:path'
import {
  collectDataExitDeclarations,
  projectGdprReturnRecord,
  validateDataExitDeclaration,
} from '@open-mercato/shared/modules/data-exit'
import businessRulesDataExit from '../data-exit'
import businessRulesPrivacy from '../privacy'
import {
  DEFAULT_RULE_EXECUTION_LOGS_RETENTION_DAYS,
  RULE_EXECUTION_LOGS_TABLE,
} from '../lib/retention'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const RULE_UUID = '33333333-3333-4333-8333-333333333333'
const RULE_SET_UUID = '44444444-4444-4444-8444-444444444444'
const SECRET_COLUMN_PATTERN = /(password|secret|token|hash|private_key|credential|salt)/

const EXPECTED_ENTITIES = [
  'business_rules:business_rule',
  'business_rules:rule_execution_log',
  'business_rules:rule_set',
  'business_rules:rule_set_member',
]

const NULLABLE_ORG_TABLES = new Set(['rule_execution_logs'])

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

function loadBusinessRulesOrmAndSnapshot() {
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
      entityId: `business_rules:${toSnake(className)}`,
      className,
      tableName,
      table,
    })
  }
  return { entities, snapshotTables: snapshot.tables }
}

describe('business_rules data-exit GDPR return declaration', () => {
  it('validates against the shared Data Exit contract, preserves standard export parity, and keeps privacy and retention contracts intact', () => {
    const validated = validateDataExitDeclaration('business_rules', businessRulesDataExit)
    const collected = collectDataExitDeclarations([
      { moduleId: 'business_rules', declaration: businessRulesDataExit },
    ])
    expect(collected).toHaveLength(1)
    expect(collected[0].moduleId).toBe('business_rules')

    expect(validated.strategies).toBeUndefined()
    expect(validated.exclude).toBeUndefined()
    expect(validated.denyFields).toBeUndefined()
    expect(validated.includeTenantSharedRowsInOrgScope).toBeUndefined()
    expect(validated.gdprReturn?.externalObjects).toBeUndefined()

    const declarationSrc = fs.readFileSync(path.resolve(__dirname, '../data-exit.ts'), 'utf8')
    expect(declarationSrc).not.toMatch(/modules\/data_exit/)
    expect(declarationSrc).not.toMatch(/from\s+['"]\.\./)

    expect(businessRulesPrivacy.dataClasses).toEqual([])
    expect(Object.keys(businessRulesPrivacy.exemptTables ?? {}).sort()).toEqual([
      'business_rules',
      'rule_execution_logs',
      'rule_set_members',
      'rule_sets',
    ])
    expect(RULE_EXECUTION_LOGS_TABLE).toBe('rule_execution_logs')
    expect(DEFAULT_RULE_EXECUTION_LOGS_RETENTION_DAYS).toBe(30)
  })

  it('covers 100% of business_rules ORM entities and snapshot tables with strict scoping and default-deny opaque columns', () => {
    const { entities, snapshotTables } = loadBusinessRulesOrmAndSnapshot()
    expect(entities).toHaveLength(snapshotTables.length)
    expect(entities).toHaveLength(4)

    const declaredEntities = businessRulesDataExit.gdprReturn?.entities ?? {}
    expect(Object.keys(declaredEntities).sort()).toEqual(EXPECTED_ENTITIES)

    for (const entry of entities) {
      const policy = declaredEntities[entry.entityId]
      expect(policy).toBeDefined()
      const physicalColumns = new Set(Object.keys(entry.table.columns))

      expect(physicalColumns.has('tenant_id')).toBe(true)
      expect(physicalColumns.has('organization_id')).toBe(true)
      expect(entry.table.columns.tenant_id.nullable).toBeFalsy()
      if (NULLABLE_ORG_TABLES.has(entry.tableName)) {
        expect(entry.table.columns.organization_id.nullable).toBe(true)
      } else {
        expect(entry.table.columns.organization_id.nullable).toBeFalsy()
      }

      for (const field of policy.allowFields) {
        expect(physicalColumns.has(field)).toBe(true)
        expect(field).not.toBe('tenant_id')
        expect(SECRET_COLUMN_PATTERN.test(field)).toBe(false)
        expect(entry.table.columns[field].type).not.toBe('bytea')
        expect(/^jsonb?$/.test(entry.table.columns[field].type)).toBe(false)
      }

      expect(policy.allowNestedPaths).toBeUndefined()
    }
  })

  it('projects safe business_rule metadata and omits condition_expression, success_actions, and failure_actions', () => {
    const projection = projectGdprReturnRecord(
      {
        id: RULE_UUID,
        rule_id: 'ORDER_MIN_TOTAL',
        rule_name: 'Minimum Order Total Guard',
        description: 'Ensures orders exceed threshold',
        rule_type: 'GUARD',
        rule_category: 'sales',
        entity_type: 'sales.order',
        event_type: 'sales.order.created',
        condition_expression: {
          operator: 'AND',
          rules: [{ field: 'customer.email', operator: '=', value: 'OMIT_EXPR_VALUE' }],
        },
        success_actions: [
          { type: 'CALL_WEBHOOK', config: { url: 'https://hooks.example.test', headers: { Authorization: 'Bearer OMIT_ACTION_SECRET' } } },
        ],
        failure_actions: [
          { type: 'SHOW_ERROR', config: { message: 'OMIT_FAILURE_ACTION' } },
        ],
        enabled: true,
        priority: 100,
        version: 2,
        effective_from: '2026-01-01T00:00:00.000Z',
        effective_to: null,
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        created_by: 'staff-1',
        updated_by: 'staff-2',
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
        deleted_at: null,
        extra_column: 'OMIT_EXTRA',
      },
      businessRulesDataExit.gdprReturn!.entities!['business_rules:business_rule'],
    )

    expect(projection.projected).toEqual({
      id: RULE_UUID,
      rule_id: 'ORDER_MIN_TOTAL',
      rule_name: 'Minimum Order Total Guard',
      description: 'Ensures orders exceed threshold',
      rule_type: 'GUARD',
      rule_category: 'sales',
      entity_type: 'sales.order',
      event_type: 'sales.order.created',
      enabled: true,
      priority: 100,
      version: 2,
      effective_from: '2026-01-01T00:00:00.000Z',
      effective_to: null,
      organization_id: ORG_ID,
      created_by: 'staff-1',
      updated_by: 'staff-2',
      created_at: '2026-12-01T10:00:00.000Z',
      updated_at: '2026-12-02T10:00:00.000Z',
      deleted_at: null,
    })
    expect(projection.omittedFields).toEqual([
      'condition_expression',
      'extra_column',
      'failure_actions',
      'success_actions',
      'tenant_id',
    ])
    const serialized = JSON.stringify(projection.projected)
    expect(serialized).not.toContain('OMIT_EXPR_VALUE')
    expect(serialized).not.toContain('OMIT_ACTION_SECRET')
    expect(serialized).not.toContain('OMIT_FAILURE_ACTION')
  })

  it('projects safe rule_execution_log metadata and omits input_context, output_context, and error_message', () => {
    const projection = projectGdprReturnRecord(
      {
        id: '42',
        rule_id: RULE_UUID,
        entity_id: 'order-123',
        entity_type: 'sales.order',
        execution_result: 'ERROR',
        input_context: { customerEmail: 'OMIT_INPUT_PII@example.test', amount: 500 },
        output_context: { webhookBody: 'OMIT_OUTPUT_SECRET' },
        error_message: 'Webhook failed with Bearer OMIT_ERROR_TOKEN',
        execution_time_ms: 17,
        executed_at: '2026-12-10T12:00:00.000Z',
        tenant_id: TENANT_ID,
        organization_id: null,
        executed_by: 'staff-1',
      },
      businessRulesDataExit.gdprReturn!.entities!['business_rules:rule_execution_log'],
    )

    expect(projection.projected).toEqual({
      id: '42',
      rule_id: RULE_UUID,
      entity_id: 'order-123',
      entity_type: 'sales.order',
      execution_result: 'ERROR',
      execution_time_ms: 17,
      executed_at: '2026-12-10T12:00:00.000Z',
      organization_id: null,
      executed_by: 'staff-1',
    })
    expect(projection.omittedFields).toEqual([
      'error_message',
      'input_context',
      'output_context',
      'tenant_id',
    ])
    const serialized = JSON.stringify(projection.projected)
    expect(serialized).not.toContain('OMIT_INPUT_PII')
    expect(serialized).not.toContain('OMIT_OUTPUT_SECRET')
    expect(serialized).not.toContain('OMIT_ERROR_TOKEN')
  })

  it('projects rule_set and rule_set_member while omitting tenant_id', () => {
    const setProjection = projectGdprReturnRecord(
      {
        id: RULE_SET_UUID,
        set_id: 'CHECKOUT_GUARDS',
        set_name: 'Checkout Guards',
        description: 'Pre-checkout validation set',
        enabled: true,
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        created_by: 'staff-1',
        updated_by: null,
        created_at: '2026-12-01T00:00:00.000Z',
        updated_at: '2026-12-02T00:00:00.000Z',
        deleted_at: null,
      },
      businessRulesDataExit.gdprReturn!.entities!['business_rules:rule_set'],
    )

    expect(setProjection.projected).toEqual({
      id: RULE_SET_UUID,
      set_id: 'CHECKOUT_GUARDS',
      set_name: 'Checkout Guards',
      description: 'Pre-checkout validation set',
      enabled: true,
      organization_id: ORG_ID,
      created_by: 'staff-1',
      updated_by: null,
      created_at: '2026-12-01T00:00:00.000Z',
      updated_at: '2026-12-02T00:00:00.000Z',
      deleted_at: null,
    })
    expect(setProjection.omittedFields).toEqual(['tenant_id'])

    const memberProjection = projectGdprReturnRecord(
      {
        id: '55555555-5555-4555-8555-555555555555',
        rule_set_id: RULE_SET_UUID,
        rule_id: RULE_UUID,
        sequence: 10,
        enabled: true,
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        created_at: '2026-12-01T00:00:00.000Z',
      },
      businessRulesDataExit.gdprReturn!.entities!['business_rules:rule_set_member'],
    )

    expect(memberProjection.projected).toEqual({
      id: '55555555-5555-4555-8555-555555555555',
      rule_set_id: RULE_SET_UUID,
      rule_id: RULE_UUID,
      sequence: 10,
      enabled: true,
      organization_id: ORG_ID,
      created_at: '2026-12-01T00:00:00.000Z',
    })
    expect(memberProjection.omittedFields).toEqual(['tenant_id'])
  })
})
