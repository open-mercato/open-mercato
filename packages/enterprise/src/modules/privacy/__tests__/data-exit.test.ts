import fs from 'node:fs'
import path from 'node:path'
import {
  collectDataExitDeclarations,
  projectGdprReturnRecord,
  validateDataExitDeclaration,
} from '@open-mercato/shared/modules/data-exit'
import {
  parseDecryptedGdprNestedPaths,
  projectGdprReturnRow,
} from '../../data_exit/lib/gdprReturn'
import { buildDataExitPlan } from '../../data_exit/lib/planner'
import { buildScopeFilter, type TableDescriptor } from '../../data_exit/lib/scope'
import { DENIED_COLUMNS, SECRET_COLUMN_PATTERN } from '../../data_exit/lib/secretsDenylist'
import privacyDataExit from '../data-exit'
import privacyEncryptionMaps from '../encryption'
import privacyDeclaration from '../privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const REQUEST_ID = '33333333-3333-4333-8333-333333333333'
const STAFF_USER_ID = '44444444-4444-4444-8444-444444444444'
const OPERATOR_USER_ID = '55555555-5555-4555-8555-555555555555'
const SUBJECT_ID = '66666666-6666-4666-8666-666666666666'
const RUN_ID = '77777777-7777-4777-8777-777777777777'

const EXPECTED_PROJECTED_ENTITIES = [
  'privacy:privacy_governance_operation',
  'privacy:privacy_governance_plan',
  'privacy:privacy_request',
  'privacy:privacy_request_action',
  'privacy:privacy_request_event',
]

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

function loadPrivacyOrmAndSnapshot() {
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
      entityId: `privacy:${toSnake(className)}`,
      className,
      tableName,
      table,
    })
  }
  return { entities, snapshotTables: snapshot.tables }
}

function toTableDescriptors(): TableDescriptor[] {
  const { entities } = loadPrivacyOrmAndSnapshot()
  return entities.map((entry) => ({
    entityId: entry.entityId,
    moduleId: 'privacy',
    tableName: entry.tableName,
    columns: Object.keys(entry.table.columns),
    primaryKey: ['id'],
    relations: [],
  }))
}

describe('privacy data-exit GDPR return declaration', () => {
  it('validates against the shared contract, stays strictly declarative, and preserves privacy and encryption maps', () => {
    const validated = validateDataExitDeclaration('privacy', privacyDataExit)
    const collected = collectDataExitDeclarations([
      { moduleId: 'privacy', declaration: privacyDataExit },
    ])
    expect(collected).toHaveLength(1)
    expect(collected[0].moduleId).toBe('privacy')

    expect(validated.strategies).toBeUndefined()
    expect(validated.exclude).toBeUndefined()
    expect(validated.includeTenantSharedRowsInOrgScope).toBeUndefined()
    expect(validated.gdprReturn?.externalObjects).toBeUndefined()
    expect(validated.denyFields).toEqual({
      'privacy:privacy_request': ['intake_payload_hash'],
      'privacy:privacy_request_action': ['review_token_hash', 'plan_reference'],
      'privacy:privacy_governance_plan': ['token_hash'],
    })
    for (const cols of Object.values(validated.denyFields ?? {})) {
      for (const col of cols) {
        expect(DENIED_COLUMNS.has(col)).toBe(true)
      }
    }

    const declarationSrc = fs.readFileSync(path.resolve(__dirname, '../data-exit.ts'), 'utf8')
    expect(declarationSrc).not.toMatch(/modules\/data_exit/)
    expect(declarationSrc).not.toMatch(/from\s+['"]\.\./)

    // Preserve existing privacy & encryption registrations unchanged.
    expect(privacyDeclaration.dataClasses).toEqual([
      expect.objectContaining({
        id: 'privacy.requests',
        tables: ['privacy_requests'],
        handler: 'privacyRequestsPrivacyHandler',
        eraseMode: 'anonymize',
      }),
    ])
    expect(Object.keys(privacyDeclaration.exemptTables ?? {}).sort()).toEqual([
      'privacy_governance_operations',
      'privacy_governance_plans',
      'privacy_request_actions',
      'privacy_request_events',
    ])
    expect(privacyEncryptionMaps.map((entry) => entry.entityId).sort()).toEqual([
      'privacy:privacy_request',
      'privacy:privacy_request_action',
    ])
  })

  it('covers 100% of privacy ORM entities and snapshot tables with safe columns and allowNestedPaths-only JSONB', () => {
    const { entities, snapshotTables } = loadPrivacyOrmAndSnapshot()
    expect(entities).toHaveLength(snapshotTables.length)
    expect(entities).toHaveLength(5)

    const declaredEntities = privacyDataExit.gdprReturn?.entities ?? {}
    expect(Object.keys(declaredEntities).sort()).toEqual(EXPECTED_PROJECTED_ENTITIES)

    const forbiddenColumns = new Set([
      'tenant_id',
      'source_ip',
      'intake_idempotency_key',
      'idempotency_actor_key',
      'intake_payload_hash',
      'plan_reference',
      'plan_digest',
      'review_token_hash',
      'token_hash',
      'confirmation_phrase',
      'dispatch_origin_key',
      'lease_id',
      'lease_expires_at',
      'dispatch_attempts',
      'policy_snapshot_json',
      'unresolved_stores_json',
    ])

    for (const entry of entities) {
      const policy = declaredEntities[entry.entityId]
      expect(policy).toBeDefined()
      const physicalColumns = new Set(Object.keys(entry.table.columns))

      for (const field of policy.allowFields) {
        expect(physicalColumns.has(field)).toBe(true)
        expect(forbiddenColumns.has(field)).toBe(false)
        expect(SECRET_COLUMN_PATTERN.test(field)).toBe(false)
        expect(entry.table.columns[field].type).not.toBe('bytea')
        expect(/^jsonb?$/.test(entry.table.columns[field].type)).toBe(false)
      }

      if (
        entry.entityId === 'privacy:privacy_governance_plan'
        || entry.entityId === 'privacy:privacy_governance_operation'
      ) {
        expect(policy.allowFields).not.toContain('actor_user_id')
        expect(policy.allowFields).not.toContain('actor_is_api_key')
      }

      for (const [col, paths] of Object.entries(policy.allowNestedPaths ?? {})) {
        expect(physicalColumns.has(col)).toBe(true)
        expect(paths.length).toBeGreaterThan(0)
        for (const leafPath of paths) {
          expect(SECRET_COLUMN_PATTERN.test(leafPath)).toBe(false)
        }
      }
    }
  })

  it('projects decrypted DSR requests, actions, and events while omitting source_ip, tokens, hashes, phrases, and worker leases', () => {
    const requestPolicy = privacyDataExit.gdprReturn!.entities!['privacy:privacy_request']
    const rawRequest = {
      id: REQUEST_ID,
      receipt: 'PRV-ABCD-EFGH-JKLM',
      tenant_id: TENANT_ID,
      organization_id: ORG_ID,
      requested_right: 'removal',
      source: 'portal',
      requester_actor_kind: 'customer',
      requester_actor_id: SUBJECT_ID,
      recorder_actor_kind: 'customer',
      recorded_by_user_id: null,
      approved_by_user_id: STAFF_USER_ID,
      identity_assurance_state: 'portal_authenticated',
      candidate_subject: 'iv1:tag1:cipher1:v1',
      verified_subject: 'iv2:tag2:cipher2:v1',
      controller_reference: 'iv3:tag3:cipher3:v1',
      verification_method: 'portal_session_recheck',
      verified_by_user_id: STAFF_USER_ID,
      verified_at: '2026-12-01T11:00:00.000Z',
      source_ip: 'iv4:tag4:cipher4:v1',
      source_ip_attribution: 'portal_transport',
      source_ip_expires_at: '2027-03-01T10:00:00.000Z',
      source_ip_scrubbed_at: null,
      intake_idempotency_key: 'OMIT_IDEMPOTENCY_KEY',
      idempotency_actor_key: 'OMIT_IDEMPOTENCY_ACTOR',
      intake_payload_hash: 'OMIT_PAYLOAD_HASH_HEX',
      state: 'closed',
      active_action_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
      linked_run_id: RUN_ID,
      linked_run_status: 'completed',
      linked_run_action: 'anonymize',
      applied_destructive_effect: true,
      disposition: 'response_sent',
      closed_by_user_id: STAFF_USER_ID,
      closed_at: '2026-12-02T12:00:00.000Z',
      response_recorded_at: '2026-12-02T12:00:00.000Z',
      evidence_scrubbed_at: null,
      retention_expires_at: '2027-12-02T12:00:00.000Z',
      received_at: '2026-12-01T10:00:00.000Z',
      review_target_at: '2026-12-31T10:00:00.000Z',
      created_at: '2026-12-01T10:00:00.000Z',
      updated_at: '2026-12-02T12:00:00.000Z',
      deleted_at: null,
    }
    const decryptedRequest = {
      ...rawRequest,
      candidate_subject: JSON.stringify({
        kind: 'customer_accounts:user',
        id: SUBJECT_ID,
        maskedLabel: 'j***@example.com',
        rawEmail: 'OMIT_RAW_CANDIDATE_EMAIL',
      }),
      verified_subject: JSON.stringify({
        kind: 'customer_accounts:user',
        id: SUBJECT_ID,
        maskedLabel: 'j***@example.com',
        internalNotes: 'OMIT_VERIFIED_EXTRA',
      }),
      controller_reference: 'CASE-2026-0042',
      source_ip: '198.51.100.77',
    }
    const preparedRequest = parseDecryptedGdprNestedPaths(rawRequest, decryptedRequest, requestPolicy)
    const requestProjection = projectGdprReturnRow(preparedRequest, requestPolicy)

    expect(requestProjection.projected).toMatchObject({
      id: REQUEST_ID,
      receipt: 'PRV-ABCD-EFGH-JKLM',
      organization_id: ORG_ID,
      requested_right: 'removal',
      controller_reference: 'CASE-2026-0042',
      source_ip_attribution: 'portal_transport',
      candidate_subject: {
        kind: 'customer_accounts:user',
        id: SUBJECT_ID,
        maskedLabel: 'j***@example.com',
      },
      verified_subject: {
        kind: 'customer_accounts:user',
        id: SUBJECT_ID,
        maskedLabel: 'j***@example.com',
      },
      applied_destructive_effect: true,
      disposition: 'response_sent',
    })
    expect(requestProjection.omittedFields).toEqual([
      'idempotency_actor_key',
      'intake_idempotency_key',
      'intake_payload_hash',
      'source_ip',
      'tenant_id',
    ])
    expect(requestProjection.omittedNestedPaths).toEqual([
      'candidate_subject.rawEmail',
      'verified_subject.internalNotes',
    ])
    const serializedRequest = JSON.stringify(requestProjection.projected)
    expect(serializedRequest).not.toContain('OMIT_')
    expect(serializedRequest).not.toContain('198.51.100.77')
    expect(serializedRequest).not.toContain(TENANT_ID)

    const actionPolicy = privacyDataExit.gdprReturn!.entities!['privacy:privacy_request_action']
    const rawAction = {
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
      request_id: REQUEST_ID,
      attempt_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
      tenant_id: TENANT_ID,
      organization_id: ORG_ID,
      actor_user_id: STAFF_USER_ID,
      actor_is_api_key: false,
      action: 'anonymize',
      target_subject: 'iv5:tag5:cipher5:v1',
      request_version: '2026-12-01T11:00:00.000Z',
      plan_reference: 'OMIT_PLAN_REF_TOKEN',
      plan_digest: 'OMIT_PLAN_DIGEST_SHA256',
      review_token_hash: 'OMIT_REVIEW_TOKEN_HASH',
      confirmation_phrase: 'OMIT_CONFIRMATION_PHRASE',
      requires_independent_approval: true,
      confirmation_state: 'completed',
      expires_at: '2026-12-01T11:15:00.000Z',
      confirmed_at: '2026-12-01T11:05:00.000Z',
      consumed_at: '2026-12-01T11:06:00.000Z',
      dispatch_origin_key: 'OMIT_DISPATCH_ORIGIN',
      linked_run_id: RUN_ID,
      linked_run_status: 'completed',
      applied_effects: true,
      delivery_expired_at: null,
      lease_id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
      lease_expires_at: '2026-12-01T11:07:00.000Z',
      dispatch_attempts: 2,
      last_error_code: null,
      created_at: '2026-12-01T11:01:00.000Z',
      updated_at: '2026-12-02T12:00:00.000Z',
    }
    const decryptedAction = {
      ...rawAction,
      target_subject: JSON.stringify({
        kind: 'customer_accounts:user',
        id: SUBJECT_ID,
        maskedLabel: 'j***@example.com',
        secretLookup: 'OMIT_TARGET_EXTRA',
      }),
    }
    const preparedAction = parseDecryptedGdprNestedPaths(rawAction, decryptedAction, actionPolicy)
    const actionProjection = projectGdprReturnRow(preparedAction, actionPolicy)

    expect(actionProjection.projected).toMatchObject({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
      request_id: REQUEST_ID,
      action: 'anonymize',
      confirmation_state: 'completed',
      applied_effects: true,
      target_subject: {
        kind: 'customer_accounts:user',
        id: SUBJECT_ID,
        maskedLabel: 'j***@example.com',
      },
    })
    expect(actionProjection.omittedFields).toEqual([
      'confirmation_phrase',
      'dispatch_attempts',
      'dispatch_origin_key',
      'lease_expires_at',
      'lease_id',
      'plan_digest',
      'plan_reference',
      'review_token_hash',
      'tenant_id',
    ])
    expect(actionProjection.omittedNestedPaths).toEqual(['target_subject.secretLookup'])
    expect(JSON.stringify(actionProjection.projected)).not.toContain('OMIT_')

    const eventProjection = projectGdprReturnRecord(
      {
        id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1',
        request_id: REQUEST_ID,
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        transition_id: 'tr-1',
        actor_user_id: STAFF_USER_ID,
        actor_kind: 'staff',
        decision_code: 'request_closed',
        action: 'anonymize',
        attempt_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
        linked_run_id: RUN_ID,
        disposition: 'response_sent',
        created_at: '2026-12-02T12:00:00.000Z',
      },
      privacyDataExit.gdprReturn!.entities!['privacy:privacy_request_event'],
    )
    expect(eventProjection.omittedFields).toEqual(['tenant_id'])
    expect(eventProjection.projected).toMatchObject({
      id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1',
      request_id: REQUEST_ID,
      decision_code: 'request_closed',
      disposition: 'response_sent',
    })
  })

  it('projects minimized governance plans and operations while omitting operator IDs, tokens, digests, snapshots, and internal inventories', () => {
    const planProjection = projectGdprReturnRecord(
      {
        id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1',
        token_hash: 'OMIT_PLAN_TOKEN_HASH',
        plan_digest: 'OMIT_PLAN_DIGEST',
        kind: 'retention',
        tenant_id: TENANT_ID,
        actor_user_id: OPERATOR_USER_ID,
        actor_is_api_key: false,
        policy_snapshot_json: {
          tenantId: TENANT_ID,
          tableNames: ['OMIT_INTERNAL_TABLE_NAME'],
          classes: [{ classId: 'audit_logs.action_logs', days: 365 }],
        },
        target_deleted_at: '2026-12-01T00:00:00.000Z',
        confirmation_phrase: 'PURGE TENANT OMIT_PHRASE',
        can_apply: true,
        status: 'consumed',
        expires_at: '2026-12-10T03:32:00.000Z',
        consumed_at: '2026-12-10T03:18:00.000Z',
        consumed_operation_id: 'ffffffff-ffff-4fff-8fff-fffffffffff1',
        created_at: '2026-12-10T03:17:00.000Z',
        updated_at: '2026-12-10T03:18:00.000Z',
      },
      privacyDataExit.gdprReturn!.entities!['privacy:privacy_governance_plan'],
    )

    expect(planProjection.projected).toEqual({
      id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1',
      kind: 'retention',
      can_apply: true,
      status: 'consumed',
      expires_at: '2026-12-10T03:32:00.000Z',
      consumed_at: '2026-12-10T03:18:00.000Z',
      consumed_operation_id: 'ffffffff-ffff-4fff-8fff-fffffffffff1',
      created_at: '2026-12-10T03:17:00.000Z',
      updated_at: '2026-12-10T03:18:00.000Z',
    })
    expect(planProjection.omittedFields).toEqual([
      'actor_is_api_key',
      'actor_user_id',
      'confirmation_phrase',
      'plan_digest',
      'policy_snapshot_json',
      'target_deleted_at',
      'tenant_id',
      'token_hash',
    ])
    const serializedPlan = JSON.stringify(planProjection.projected)
    expect(serializedPlan).not.toContain('OMIT_')
    expect(serializedPlan).not.toContain(OPERATOR_USER_ID)
    expect(serializedPlan).not.toContain(TENANT_ID)

    const opProjection = projectGdprReturnRow(
      {
        id: 'ffffffff-ffff-4fff-8fff-fffffffffff1',
        kind: 'retention',
        trigger_source: 'scheduled',
        tenant_id: TENANT_ID,
        actor_user_id: OPERATOR_USER_ID,
        actor_is_api_key: false,
        plan_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1',
        plan_digest: 'OMIT_OP_DIGEST',
        status: 'completed',
        lease_id: '99999999-9999-4999-8999-999999999991',
        lease_expires_at: '2026-12-10T03:25:00.000Z',
        attempt_count: 1,
        counts_json: {
          classes: {
            'audit_logs.action_logs': { deleted: 12, anonymized: 0 },
          },
          tables: { secret_internal_table: 42 },
          outsideInventory: { custom_unmapped_table: 3 },
          totals: {
            deleted: 12,
            anonymized: 4,
            classesProcessed: 3,
            classesSkipped: 1,
            classesIncomplete: 0,
            rowsDeleted: 99,
            outsideInventoryRowsDeleted: 3,
            filesDeleted: 5,
            filesFailed: 0,
          },
        },
        unresolved_stores_json: [{ code: 'OMIT_INTERNAL_STORE_CODE', moduleId: 'search' }],
        policy_snapshot_json: { tableNames: ['OMIT_SNAPSHOT_TABLE'] },
        last_error_code: null,
        started_at: '2026-12-10T03:17:01.000Z',
        completed_at: '2026-12-10T03:17:09.000Z',
        created_at: '2026-12-10T03:17:00.000Z',
        updated_at: '2026-12-10T03:17:09.000Z',
      },
      privacyDataExit.gdprReturn!.entities!['privacy:privacy_governance_operation'],
    )

    expect(opProjection.projected).toEqual({
      id: 'ffffffff-ffff-4fff-8fff-fffffffffff1',
      kind: 'retention',
      trigger_source: 'scheduled',
      status: 'completed',
      attempt_count: 1,
      counts_json: {
        totals: {
          deleted: 12,
          anonymized: 4,
          classesProcessed: 3,
          classesSkipped: 1,
          classesIncomplete: 0,
        },
      },
      last_error_code: null,
      started_at: '2026-12-10T03:17:01.000Z',
      completed_at: '2026-12-10T03:17:09.000Z',
      created_at: '2026-12-10T03:17:00.000Z',
      updated_at: '2026-12-10T03:17:09.000Z',
    })
    expect(opProjection.omittedFields).toEqual([
      'actor_is_api_key',
      'actor_user_id',
      'lease_expires_at',
      'lease_id',
      'plan_digest',
      'plan_id',
      'policy_snapshot_json',
      'tenant_id',
      'unresolved_stores_json',
    ])
    expect(opProjection.omittedNestedPaths).toEqual(
      expect.arrayContaining([
        'counts_json.classes.audit_logs.action_logs.deleted',
        'counts_json.tables.secret_internal_table',
        'counts_json.outsideInventory.custom_unmapped_table',
        'counts_json.totals.rowsDeleted',
        'counts_json.totals.outsideInventoryRowsDeleted',
        'counts_json.totals.filesDeleted',
        'counts_json.totals.filesFailed',
      ]),
    )
    const serializedOp = JSON.stringify(opProjection.projected)
    expect(serializedOp).not.toContain('OMIT_')
    expect(serializedOp).not.toContain(OPERATOR_USER_ID)
    expect(serializedOp).not.toContain('outsideInventory')
    expect(serializedOp).not.toContain('secret_internal_table')
  })

  it('plans zero unresolved sources in tenant and org scopes and preserves standard Data Exit profile parity', () => {
    const tables = toTableDescriptors()
    const declarations = [{ moduleId: 'privacy', ...privacyDataExit }]

    const tenantGdprPlan = buildDataExitPlan({
      tables,
      declarations,
      scope: { tenantId: TENANT_ID, organizationId: null },
      profile: 'gdpr_return',
    })
    expect(tenantGdprPlan.unresolvedSources).toEqual([])
    expect(tenantGdprPlan.policyExemptions).toEqual([])
    expect(tenantGdprPlan.items.map((item) => item.kind === 'table' && item.entityId).sort()).toEqual(
      EXPECTED_PROJECTED_ENTITIES,
    )

    const orgGdprPlan = buildDataExitPlan({
      tables,
      declarations,
      scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
      profile: 'gdpr_return',
    })
    expect(orgGdprPlan.unresolvedSources).toEqual([])
    expect(orgGdprPlan.items.map((item) => item.kind === 'table' && item.entityId).sort()).toEqual([
      'privacy:privacy_request',
      'privacy:privacy_request_action',
      'privacy:privacy_request_event',
    ])
    expect(
      orgGdprPlan.policyExemptions.map((entry) => `${entry.entityId}:${entry.reason}`).sort(),
    ).toEqual([
      'privacy:privacy_governance_operation:tenant_only_in_organization_scope',
      'privacy:privacy_governance_plan:tenant_only_in_organization_scope',
    ])

    // Strict org scoping excludes tenant-shared (organization_id IS NULL) rows.
    for (const item of orgGdprPlan.items) {
      expect(item.kind).toBe('table')
      if (item.kind !== 'table') continue
      expect(item.plan.includeTenantSharedRows).toBe(false)
      const filter = buildScopeFilter('t', item.plan.rule, { tenantId: TENANT_ID, organizationId: ORG_ID }, {
        includeTenantSharedRows: item.plan.includeTenantSharedRows,
      })
      expect(filter.conditions).toEqual(['"t"."tenant_id" = ?', '"t"."organization_id" = ?'])
      expect(filter.params).toEqual([TENANT_ID, ORG_ID])
    }

    // Standard profile parity: adding privacy/data-exit.ts does not alter standard-profile tables or columns.
    for (const scope of [
      { tenantId: TENANT_ID, organizationId: null },
      { tenantId: TENANT_ID, organizationId: ORG_ID },
    ]) {
      const standardWithDecl = buildDataExitPlan({ tables, declarations, scope, profile: 'standard' })
      const standardWithoutDecl = buildDataExitPlan({ tables, declarations: [], scope, profile: 'standard' })
      expect(
        standardWithDecl.items.map((item) =>
          item.kind === 'table' ? [item.entityId, item.plan.exportedColumns] : item.strategyId,
        ),
      ).toEqual(
        standardWithoutDecl.items.map((item) =>
          item.kind === 'table' ? [item.entityId, item.plan.exportedColumns] : item.strategyId,
        ),
      )
      expect(standardWithDecl.skipped).toEqual(standardWithoutDecl.skipped)
    }
  })
})
