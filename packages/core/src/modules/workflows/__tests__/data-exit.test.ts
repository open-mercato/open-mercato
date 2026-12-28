import fs from 'node:fs'
import path from 'node:path'
import {
  collectDataExitDeclarations,
  projectGdprReturnRecord,
  validateDataExitDeclaration,
} from '@open-mercato/shared/modules/data-exit'
import { workflowDefinitionMetricsSchema } from '../data/metrics-validators'
import workflowsDataExit from '../data-exit'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const SECRET_COLUMN_PATTERN = /(password|secret|token|hash|private_key|credential)/

// Primitive string[] JSONB column storing audited least-privilege ACL feature names.
const ALLOWED_PRIMITIVE_ARRAY_JSONB_COLUMNS = new Set(['granted_features'])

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

function loadWorkflowsOrmAndSnapshot() {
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
      entityId: `workflows:${toSnake(className)}`,
      className,
      tableName,
      table,
    })
  }
  return { entities, snapshotTables: snapshot.tables }
}

describe('workflows data-exit GDPR return declaration', () => {
  it('validates against the shared Data Exit contract and preserves standard Data Exit behavior', () => {
    const validated = validateDataExitDeclaration('workflows', workflowsDataExit)
    const collected = collectDataExitDeclarations([{ moduleId: 'workflows', declaration: workflowsDataExit }])
    expect(collected).toHaveLength(1)
    expect(collected[0].moduleId).toBe('workflows')

    // Preserve standard table-json Data Exit behavior: no custom strategies, exclusions, or tenant-shared opt-in.
    expect(validated.strategies).toBeUndefined()
    expect(validated.exclude).toBeUndefined()
    expect(validated.denyFields).toBeUndefined()
    expect(validated.includeTenantSharedRowsInOrgScope).toBeUndefined()
  })

  it('covers 100% of workflows ORM entities and snapshot tables with exact column parity and org scope', () => {
    const { entities, snapshotTables } = loadWorkflowsOrmAndSnapshot()
    expect(entities).toHaveLength(snapshotTables.length)
    expect(entities).toHaveLength(9)

    const declaredEntities = workflowsDataExit.gdprReturn?.entities ?? {}
    const expectedIds = entities.map((entry) => entry.entityId).sort()
    expect(Object.keys(declaredEntities).sort()).toEqual(expectedIds)

    for (const entry of entities) {
      const policy = declaredEntities[entry.entityId]
      expect(policy).toBeDefined()
      const physicalColumns = new Set(Object.keys(entry.table.columns))

      // Every workflows table is strictly scoped by tenant_id + organization_id.
      expect(physicalColumns.has('tenant_id')).toBe(true)
      expect(physicalColumns.has('organization_id')).toBe(true)

      for (const field of policy.allowFields) {
        expect(physicalColumns.has(field)).toBe(true)
        expect(field).not.toBe('tenant_id')
        expect(SECRET_COLUMN_PATTERN.test(field)).toBe(false)
        expect(entry.table.columns[field].type).not.toBe('bytea')
        if (/^jsonb?$/.test(entry.table.columns[field].type)) {
          expect(ALLOWED_PRIMITIVE_ARRAY_JSONB_COLUMNS.has(field)).toBe(true)
        }
      }

      for (const [column, paths] of Object.entries(policy.allowNestedPaths ?? {})) {
        expect(physicalColumns.has(column)).toBe(true)
        expect(entry.table.columns[column].type).toMatch(/^jsonb?$/)
        expect(paths.length).toBeGreaterThan(0)
        for (const leafPath of paths) {
          for (const segment of leafPath.split('.')) {
            expect(SECRET_COLUMN_PATTERN.test(segment)).toBe(false)
          }
        }
      }
    }

    // Keep rollup metrics leaf allowlist in lockstep with workflowDefinitionMetricsSchema.
    const rollupPolicy = declaredEntities['workflows:workflow_definition_metric_rollup']
    expect([...(rollupPolicy.allowNestedPaths?.metrics ?? [])].sort()).toEqual(
      Object.keys(workflowDefinitionMetricsSchema.shape).sort(),
    )
  })

  it('omits opaque workflow definitions, editor samples, runtime contexts, inputs, outputs, and event payloads', () => {
    const defProjected = projectGdprReturnRecord(
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
        workflow_id: 'order_approval',
        code_workflow_id: null,
        workflow_name: 'Order Approval',
        description: 'Approves high-value orders',
        version: 2,
        definition: {
          steps: [{ stepId: 'call_api', config: { headers: { Authorization: 'Bearer SECRET_HEADER' } } }],
          transitions: [],
        },
        metadata: {
          tags: ['sales', 'approval'],
          category: 'orders',
          icon: 'check',
          generatedBy: { module: 'sales', ownerId: 'rule-1' },
          minEngineVersion: 2,
          editor: {
            samples: {
              start: { pinnedAt: '2026-12-01T10:00:00.000Z', source: 'manual', data: { apiKey: 'SECRET_SAMPLE' } },
            },
          },
        },
        enabled: true,
        kind: 'workflow',
        lifecycle: 'published',
        granted_features: ['sales.orders.view', 'sales.orders.approve'],
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        created_by: 'user-1',
        updated_by: 'user-2',
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
        deleted_at: null,
      },
      workflowsDataExit.gdprReturn!.entities!['workflows:workflow_definition'],
    )
    expect(defProjected.projected).toMatchObject({
      workflow_id: 'order_approval',
      workflow_name: 'Order Approval',
      granted_features: ['sales.orders.view', 'sales.orders.approve'],
      metadata: {
        tags: ['sales', 'approval'],
        category: 'orders',
        icon: 'check',
        generatedBy: { module: 'sales', ownerId: 'rule-1' },
        minEngineVersion: 2,
      },
    })
    expect(defProjected.omittedFields).toEqual(['definition', 'tenant_id'])
    expect(defProjected.omittedNestedPaths).toEqual(
      expect.arrayContaining(['metadata.editor.samples.start.data.apiKey']),
    )
    expect(JSON.stringify(defProjected.projected)).not.toContain('SECRET_HEADER')
    expect(JSON.stringify(defProjected.projected)).not.toContain('SECRET_SAMPLE')

    const instanceProjected = projectGdprReturnRecord(
      {
        id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
        definition_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
        workflow_id: 'order_approval',
        version: 2,
        status: 'PAUSED',
        outcome: null,
        current_step_id: 'review',
        context: { customerEmail: 'secret@example.com', paymentToken: 'tok_live_secret' },
        correlation_key: 'ord-100',
        business_key: 'bk-100',
        metadata: {
          entityType: 'sales:sales_order',
          entityId: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
          initiatedBy: 'user-1',
          labels: { internalTag: 'OMIT_LABEL' },
          attention: {
            reason: 'activity_failed',
            stepId: 'call_api',
            error: 'HTTP 500 with Authorization header dump',
            at: '2026-12-02T10:00:00.000Z',
          },
          errorHandler: { depth: 1, forInstanceId: 'inst-0', forStepId: 'step-0' },
          subWorkflowAncestors: ['parent-inst-1'],
          initialExecutionStarted: true,
          stepThrough: { enabled: true, releaseStepId: 'review' },
        },
        started_at: '2026-12-01T10:00:00.000Z',
        error_message: 'RAW_ACTIVITY_ERROR_MESSAGE',
        error_details: { stack: 'RAW_STACK_TRACE' },
        pending_transition: { toStepId: 'end', activityResults: [{ secret: 'OMIT_ACTIVITY_RES' }] },
        retry_count: 1,
        is_dry_run: false,
        wait_version: 4,
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
      },
      workflowsDataExit.gdprReturn!.entities!['workflows:workflow_instance'],
    )
    expect(instanceProjected.projected).toMatchObject({
      workflow_id: 'order_approval',
      status: 'PAUSED',
      business_key: 'bk-100',
      metadata: {
        entityType: 'sales:sales_order',
        entityId: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
        initiatedBy: 'user-1',
        attention: {
          reason: 'activity_failed',
          stepId: 'call_api',
          at: '2026-12-02T10:00:00.000Z',
        },
        errorHandler: { depth: 1, forInstanceId: 'inst-0', forStepId: 'step-0' },
        subWorkflowAncestors: ['parent-inst-1'],
      },
    })
    expect(instanceProjected.omittedFields).toEqual([
      'context',
      'error_details',
      'error_message',
      'pending_transition',
      'tenant_id',
      'wait_version',
    ])
    expect(instanceProjected.omittedNestedPaths).toEqual([
      'metadata.attention.error',
      'metadata.initialExecutionStarted',
      'metadata.labels.internalTag',
      'metadata.stepThrough.enabled',
      'metadata.stepThrough.releaseStepId',
    ])

    const branchProjected = projectGdprReturnRecord(
      {
        id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2',
        workflow_instance_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
        fork_step_id: 'fork_1',
        join_step_id: 'join_1',
        branch_key: 'branch_a',
        current_step_id: 'step_a',
        status: 'ACTIVE',
        context_namespace: { branchSecretInput: 'OMIT_BRANCH_INPUT' },
        pending_transition: { toStepId: 'join_1', activityResults: [] },
        error_message: 'OMIT_BRANCH_ERR',
        error_details: { code: 'ERR' },
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
      },
      workflowsDataExit.gdprReturn!.entities!['workflows:workflow_branch_instance'],
    )
    expect(branchProjected.omittedFields).toEqual([
      'context_namespace',
      'error_details',
      'error_message',
      'pending_transition',
      'tenant_id',
    ])

    const stepProjected = projectGdprReturnRecord(
      {
        id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb3',
        workflow_instance_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
        step_id: 'step_1',
        step_name: 'Evaluate Order',
        step_type: 'AUTOMATED',
        status: 'COMPLETED',
        input_data: { secretPayload: 'OMIT_STEP_INPUT' },
        output_data: { apiResponse: 'OMIT_STEP_OUTPUT' },
        error_data: { trace: 'OMIT_STEP_ERROR' },
        execution_time_ms: 42,
        retry_count: 0,
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
      },
      workflowsDataExit.gdprReturn!.entities!['workflows:step_instance'],
    )
    expect(stepProjected.omittedFields).toEqual([
      'error_data',
      'execution_time_ms',
      'input_data',
      'output_data',
      'tenant_id',
    ])

    const eventProjected = projectGdprReturnRecord(
      {
        id: '101',
        workflow_instance_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
        event_type: 'STEP_COMPLETED',
        event_data: { rawInput: 'OMIT_EVENT_DATA' },
        occurred_at: '2026-12-01T10:00:00.000Z',
        user_id: 'user-1',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
      },
      workflowsDataExit.gdprReturn!.entities!['workflows:workflow_event'],
    )
    expect(eventProjected.omittedFields).toEqual(['event_data', 'tenant_id'])
  })

  it('projects strict nested allowlists on user_tasks, triggers, and metric rollups while omitting opaque payloads', () => {
    const taskProjected = projectGdprReturnRecord(
      {
        id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1',
        workflow_instance_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
        step_instance_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb3',
        task_name: 'Approve invoice',
        status: 'PENDING',
        form_schema: { fields: [{ name: 'secretNote' }] },
        form_data: { secretNote: 'OMIT_TASK_FORM_DATA' },
        assigned_to: 'user-1',
        assignee_kind: 'user',
        assigned_to_roles: ['finance_approver'],
        entity_bindings: [{ entityType: 'sales:sales_order', entityId: 'ord-1' }],
        entity_types: ['sales:sales_order'],
        priority: 'high',
        completion: { surface: 'host', href: '/backend/orders/ord-1', internalExtra: 'OMIT_COMPLETION_EXTRA' },
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
      },
      workflowsDataExit.gdprReturn!.entities!['workflows:user_task'],
    )
    expect(taskProjected.projected).toMatchObject({
      task_name: 'Approve invoice',
      assigned_to_roles: ['finance_approver'],
      entity_types: ['sales:sales_order'],
      completion: { surface: 'host', href: '/backend/orders/ord-1' },
    })
    expect(taskProjected.omittedFields).toEqual(['entity_bindings', 'form_data', 'form_schema', 'tenant_id'])
    expect(taskProjected.omittedNestedPaths).toEqual(['completion.internalExtra'])

    const triggerProjected = projectGdprReturnRecord(
      {
        id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd2',
        name: 'Start on Order Created',
        workflow_definition_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
        event_pattern: 'sales.order.created',
        config: {
          debounceMs: 500,
          maxConcurrentInstances: 10,
          entityType: 'SalesOrder',
          filterConditions: [{ field: 'secret', operator: 'eq', value: 'OMIT_FILTER' }],
          contextMapping: [{ targetKey: 'email', sourceExpression: 'customer.email' }],
          extraKey: 'OMIT_TRIGGER_EXTRA',
        },
        enabled: true,
        priority: 1,
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
      },
      workflowsDataExit.gdprReturn!.entities!['workflows:workflow_event_trigger'],
    )
    expect(triggerProjected.projected.config).toEqual({
      debounceMs: 500,
      maxConcurrentInstances: 10,
      entityType: 'SalesOrder',
    })
    expect(triggerProjected.omittedFields).toEqual(['tenant_id'])
    expect(triggerProjected.omittedNestedPaths).toEqual([
      'config.contextMapping',
      'config.extraKey',
      'config.filterConditions',
    ])

    const rollupProjected = projectGdprReturnRecord(
      {
        id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd3',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        workflow_id: 'order_approval',
        window_key: '7d',
        window_start: '2026-12-01T00:00:00.000Z',
        window_end: '2026-12-08T00:00:00.000Z',
        computed_at: '2026-12-08T00:05:00.000Z',
        metrics: {
          runsStarted: 20,
          runsTerminal: 18,
          runsCompleted: 16,
          runsFailed: 1,
          runsCancelled: 1,
          runsPartialFailure: 0,
          runsCompensated: 0,
          successRate: 0.8889,
          durationSampleCount: 18,
          avgDurationMs: 1200,
          p50DurationMs: 900,
          p95DurationMs: 3100,
          tasksWithDeadline: 10,
          tasksMetDeadline: 9,
          taskSlaHitRate: 0.9,
          debugPayload: 'OMIT_METRIC_EXTRA',
        },
        created_at: '2026-12-08T00:05:00.000Z',
      },
      workflowsDataExit.gdprReturn!.entities!['workflows:workflow_definition_metric_rollup'],
    )
    expect(rollupProjected.projected.metrics).toMatchObject({
      runsStarted: 20,
      runsCompleted: 16,
      taskSlaHitRate: 0.9,
    })
    expect(rollupProjected.omittedFields).toEqual(['tenant_id'])
    expect(rollupProjected.omittedNestedPaths).toEqual(['metrics.debugPayload'])
  })
})
