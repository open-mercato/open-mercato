import fs from 'node:fs'
import path from 'node:path'
import {
  collectDataExitDeclarations,
  projectGdprReturnRecord,
  validateDataExitDeclaration,
} from '@open-mercato/shared/modules/data-exit'
import { collectPrivacyDeclarations, validatePrivacyDeclaration } from '@open-mercato/shared/modules/privacy'
import auditLogsDataExit from '../data-exit'
import auditLogsEncryptionMaps from '../encryption'
import auditLogsPrivacy from '../privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const ACTOR_ID = '33333333-3333-4333-8333-333333333333'
const OBO_USER_ID = '44444444-4444-4444-8444-444444444444'
const SECRET_COLUMN_PATTERN = /(password|secret|token|hash|private_key|credential|salt)/
const RECOVERY_RETENTION_REASON = 'Recovery evidence and no-reuse tombstones follow the operator-controlled namespace lifecycle. Unresolved work is retained; payload erasure requires R1 admission fencing, R2 verified quiescence and applicable controller/privacy approval. Result expiry does not remove replay fences or authorize deletion; no automatic age-based pruning is configured.'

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

function loadAuditLogsOrmAndSnapshot() {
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
      entityId: `audit_logs:${toSnake(className)}`,
      className,
      tableName,
      table,
    })
  }
  return { entities, snapshotTables: snapshot.tables }
}

describe('audit_logs data-exit GDPR return declaration', () => {
  it('validates against the shared contract, stays strictly declarative, and preserves privacy and encryption maps', () => {
    const validated = validateDataExitDeclaration('audit_logs', auditLogsDataExit)
    const collected = collectDataExitDeclarations([
      { moduleId: 'audit_logs', declaration: auditLogsDataExit },
    ])
    expect(collected).toHaveLength(1)
    expect(collected[0].moduleId).toBe('audit_logs')

    expect(validated.strategies).toBeUndefined()
    expect(validated.exclude).toBeUndefined()
    expect(validated.denyFields).toEqual({
      'audit_logs:action_log': ['undo_token'],
    })
    expect(validated.includeTenantSharedRowsInOrgScope).toBeUndefined()
    expect(validated.gdprReturn?.externalObjects).toBeUndefined()

    const declarationSrc = fs.readFileSync(path.resolve(__dirname, '../data-exit.ts'), 'utf8')
    expect(declarationSrc).not.toMatch(/modules\/data_exit/)
    expect(declarationSrc).not.toMatch(/from\s+['"]\.\./)

    expect(auditLogsPrivacy.dataClasses).toEqual([
      {
        id: 'audit_logs.command_recovery', subjectKinds: [], tables: ['audit_log_recovery_operations'],
        handler: 'commandRecoveryPrivacyHandler', eraseMode: 'anonymize', erasePhase: 'post_erase',
        eraseOrder: 31, supportedEraseModes: ['anonymize', 'hard_delete'], capabilities: ['post_erase'],
        alwaysEvaluateOnErasure: true, labelKey: 'audit_logs.privacy.classes.command_recovery',
        retentionPolicy: { mode: 'controller_managed', reason: RECOVERY_RETENTION_REASON },
      },
      expect.objectContaining({
        id: 'audit_logs.action_logs',
        tables: ['action_logs'],
        handler: 'auditLogsPrivacyHandler',
        eraseMode: 'anonymize',
        erasePhase: 'post_erase',
        capabilities: ['post_erase', 'retention'],
        retentionSetting: 'audit_logs.retention.actionLogDays',
      }),
    ])
    expect(auditLogsPrivacy.exemptTables).toEqual({
      audit_log_recovery_namespaces: { reason: 'Scoped admission and permanent retirement configuration; no command inputs, results, principal identities or payloads' },
      access_logs: expect.objectContaining({ reason: expect.any(String) }),
    })
    expect(auditLogsEncryptionMaps.map((entry) => entry.entityId).sort()).toEqual([
      'audit_logs:access_log',
      'audit_logs:action_log',
      'audit_logs:command_recovery_operation',
    ])
  })

  it('covers 100% of audit_logs ORM entities and snapshot tables with safe scoping and strict JSONB rules', () => {
    const { entities, snapshotTables } = loadAuditLogsOrmAndSnapshot()
    expect(entities).toHaveLength(snapshotTables.length)
    expect(entities).toHaveLength(4)

    const declaredEntities = auditLogsDataExit.gdprReturn?.entities ?? {}
    expect(Object.keys(declaredEntities).sort()).toEqual([
      'audit_logs:access_log',
      'audit_logs:action_log',
      'audit_logs:command_recovery_namespace',
      'audit_logs:command_recovery_operation',
    ])

    const allowedPrimitiveArrayJsonb = new Set(['fields_json'])
    const forbiddenSnapshotOrTokenColumns = new Set([
      'tenant_id',
      'undo_token',
      'command_payload',
      'snapshot_before',
      'snapshot_after',
      'changes_json',
      'context_json',
    ])

    for (const entry of entities) {
      const policy = declaredEntities[entry.entityId]
      expect(policy).toBeDefined()
      const physicalColumns = new Set(Object.keys(entry.table.columns))

      // Nullable tenant_id / organization_id: platform operator rows (tenant_id IS NULL)
      // are never selected, and org-scoped runs stay strictly isolated to organization_id = ?.
      expect(physicalColumns.has('tenant_id')).toBe(true)
      expect(physicalColumns.has('organization_id')).toBe(true)
      expect(entry.table.columns.tenant_id.nullable).toBe(!entry.entityId.startsWith('audit_logs:command_recovery_'))
      expect(entry.table.columns.organization_id.nullable).toBe(true)

      for (const field of policy.allowFields) {
        expect(physicalColumns.has(field)).toBe(true)
        expect(forbiddenSnapshotOrTokenColumns.has(field)).toBe(false)
        expect(SECRET_COLUMN_PATTERN.test(field)).toBe(false)
        if (/^jsonb?$/.test(entry.table.columns[field].type)) {
          expect(allowedPrimitiveArrayJsonb.has(field)).toBe(true)
        }
      }

      for (const [col, paths] of Object.entries(policy.allowNestedPaths ?? {})) {
        expect(physicalColumns.has(col)).toBe(true)
        expect(paths.length).toBeGreaterThan(0)
        for (const leafPath of paths) {
          expect(SECRET_COLUMN_PATTERN.test(leafPath)).toBe(false)
          expect(leafPath).not.toBe('sessionKeyId')
        }
      }
    }
  })

  it('projects no recovery row values including every physical column and unknown future fields', () => {
    const validated = validateDataExitDeclaration('audit_logs', auditLogsDataExit)
    const { entities } = loadAuditLogsOrmAndSnapshot()
    const recoveryEntities = entities.filter((entry) => entry.entityId.startsWith('audit_logs:command_recovery_'))
    expect(recoveryEntities).toHaveLength(2)
    for (const entry of recoveryEntities) {
      const policy = validated.gdprReturn!.entities![entry.entityId]
      expect(policy).toEqual({ allowFields: [] })
      const row = {
        ...Object.fromEntries(Object.keys(entry.table.columns).map((column) => [column, `OMIT_${column}`])),
        evidence_json: { input: 'OMIT_PLAINTEXT', ciphertext: 'OMIT_CIPHERTEXT', receipt: { owner: 'OMIT_OWNER' } },
        unknown_future_column: { principal: 'OMIT_PRINCIPAL', key: 'OMIT_KEY' },
      }
      expect(projectGdprReturnRecord(row, policy).projected).toEqual({})
    }
  })

  it('validates controller-managed recovery retention without creating a configurable pruning class', () => {
    const validated = validatePrivacyDeclaration('audit_logs', auditLogsPrivacy)
    const collected = collectPrivacyDeclarations([{ moduleId: 'audit_logs', declaration: auditLogsPrivacy }])
    expect(collected).toHaveLength(1)
    const recovery = validated.dataClasses.find((entry) => entry.id === 'audit_logs.command_recovery')
    expect(recovery?.retentionPolicy).toEqual({ mode: 'controller_managed', reason: RECOVERY_RETENTION_REASON })
    expect(recovery?.retentionSetting).toBeUndefined()
    expect(recovery?.retentionMinDays).toBeUndefined()
    expect(recovery?.retentionRecommendedDays).toBeUndefined()
    expect(recovery?.capabilities).toEqual(['post_erase'])
    expect(validated.operationalRetention).toEqual([
      expect.objectContaining({
        key: 'audit_logs:retention-prune',
        tables: ['action_logs'],
        envVars: ['OM_AUDIT_LOGS_ACTION_LOGS_RETENTION_DAYS'],
      }),
    ])
    expect(
      validated.operationalRetention?.some((entry) => entry.tables.includes('audit_log_recovery_operations')),
    ).toBe(false)
    const actionLogs = validated.dataClasses.find((entry) => entry.id === 'audit_logs.action_logs')
    expect(actionLogs?.retentionInstallationDefault).toEqual({
      envVar: 'OM_AUDIT_LOGS_ACTION_LOGS_RETENTION_DAYS',
      defaultDays: 365,
    })
  })

  it('projects statutory action_logs evidence while omitting undo_token, unreviewed snapshots, changes_json, and arbitrary context', () => {
    const result = projectGdprReturnRecord(
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        actor_user_id: ACTOR_ID,
        on_behalf_of_user_id: OBO_USER_ID,
        command_id: 'privacy.requests.close',
        action_label: 'Close privacy request',
        action_type: 'edit',
        resource_kind: 'privacy.request',
        resource_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
        parent_resource_kind: null,
        parent_resource_id: null,
        execution_state: 'done',
        undo_token: 'OMIT_UNDO_TOKEN_SECRET',
        command_payload: { email: 'OMIT_COMMAND_PAYLOAD_PII', token: 'OMIT_PAYLOAD_TOKEN' },
        snapshot_before: { displayName: 'OMIT_SNAPSHOT_BEFORE' },
        snapshot_after: { displayName: 'OMIT_SNAPSHOT_AFTER' },
        changes_json: { displayName: { from: 'OMIT_CHANGE_FROM', to: 'OMIT_CHANGE_TO' } },
        changed_fields: ['disposition', 'state'],
        primary_changed_field: 'disposition',
        context_json: {
          source: 'api',
          systemActor: 'system:privacy:retention',
          actorSubject: `api_key:${ACTOR_ID}`,
          correlation: { runId: 'OMIT_CORRELATION_OBJECT' },
          extensions: { operatorNote: 'OMIT_EXTENSION_SECRET' },
          ipAddress: '198.51.100.42',
        },
        correlation_keys: ['requestId:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1'],
        source_key: 'api',
        related_resource_kind: 'data_exit.subject_export',
        related_resource_id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-01T10:05:00.000Z',
        deleted_at: null,
        stripped_at: '2026-12-05T00:00:00.000Z',
        extra_column: 'OMIT_EXTRA_COL',
      },
      auditLogsDataExit.gdprReturn!.entities!['audit_logs:action_log'],
    )

    expect(result.projected).toEqual({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
      organization_id: ORG_ID,
      actor_user_id: ACTOR_ID,
      on_behalf_of_user_id: OBO_USER_ID,
      command_id: 'privacy.requests.close',
      action_label: 'Close privacy request',
      action_type: 'edit',
      resource_kind: 'privacy.request',
      resource_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
      parent_resource_kind: null,
      parent_resource_id: null,
      execution_state: 'done',
      changed_fields: ['disposition', 'state'],
      primary_changed_field: 'disposition',
      context_json: {
        source: 'api',
        systemActor: 'system:privacy:retention',
        actorSubject: `api_key:${ACTOR_ID}`,
      },
      correlation_keys: ['requestId:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1'],
      source_key: 'api',
      related_resource_kind: 'data_exit.subject_export',
      related_resource_id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
      created_at: '2026-12-01T10:00:00.000Z',
      updated_at: '2026-12-01T10:05:00.000Z',
      deleted_at: null,
      stripped_at: '2026-12-05T00:00:00.000Z',
    })
    expect(result.omittedFields).toEqual([
      'changes_json',
      'command_payload',
      'extra_column',
      'snapshot_after',
      'snapshot_before',
      'tenant_id',
      'undo_token',
    ])
    expect(result.omittedNestedPaths).toEqual([
      'context_json.correlation.runId',
      'context_json.extensions.operatorNote',
      'context_json.ipAddress',
    ])
    const serialized = JSON.stringify(result.projected)
    expect(serialized).not.toContain('OMIT_')
    expect(serialized).not.toContain('198.51.100.42')
    expect(serialized).not.toContain(TENANT_ID)
  })

  it('projects safe access_logs metadata and field names while omitting sessionKeyId and unreviewed context', () => {
    const result = projectGdprReturnRecord(
      {
        id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        actor_user_id: ACTOR_ID,
        resource_kind: 'customers.person',
        resource_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1',
        access_type: 'read:item',
        fields_json: ['displayName', 'primaryEmail'],
        context_json: {
          outcome: 'ok',
          durationMs: 14,
          principal: 'staff',
          channel: 'api',
          mcpServer: null,
          apiKeyId: 'ffffffff-ffff-4fff-8fff-fffffffffff1',
          sessionKeyId: 'OMIT_SESSION_KEY_ID',
          correlationId: 'corr-123',
          errorCode: null,
          isMutation: false,
          agentId: 'crm-assistant',
          agentRunId: 'run-1',
          aiAgentRunId: 'ai-run-1',
          pendingActionIds: ['act-1'],
          argKeys: ['id', 'fields'],
          remoteIp: '203.0.113.10',
          rawArgs: { secret: 'OMIT_RAW_ARG' },
        },
        created_at: '2026-12-10T09:00:00.000Z',
        deleted_at: null,
      },
      auditLogsDataExit.gdprReturn!.entities!['audit_logs:access_log'],
    )

    expect(result.projected).toEqual({
      id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1',
      organization_id: ORG_ID,
      actor_user_id: ACTOR_ID,
      resource_kind: 'customers.person',
      resource_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1',
      access_type: 'read:item',
      fields_json: ['displayName', 'primaryEmail'],
      context_json: {
        outcome: 'ok',
        durationMs: 14,
        principal: 'staff',
        channel: 'api',
        mcpServer: null,
        apiKeyId: 'ffffffff-ffff-4fff-8fff-fffffffffff1',
        correlationId: 'corr-123',
        errorCode: null,
        isMutation: false,
        agentId: 'crm-assistant',
        agentRunId: 'run-1',
        aiAgentRunId: 'ai-run-1',
        pendingActionIds: ['act-1'],
        argKeys: ['id', 'fields'],
      },
      created_at: '2026-12-10T09:00:00.000Z',
      deleted_at: null,
    })
    expect(result.omittedFields).toEqual(['tenant_id'])
    expect(result.omittedNestedPaths).toEqual([
      'context_json.rawArgs.secret',
      'context_json.remoteIp',
      'context_json.sessionKeyId',
    ])
    const serialized = JSON.stringify(result.projected)
    expect(serialized).not.toContain('OMIT_')
    expect(serialized).not.toContain('203.0.113.10')
    expect(serialized).not.toContain('sessionKeyId')
  })
})
