import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  collectDataExitDeclarations,
  projectGdprReturnRecord,
  validateDataExitDeclaration,
} from '@open-mercato/shared/modules/data-exit'
import { isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import {
  parseDecryptedFieldValue,
  TenantDataEncryptionService,
} from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import type { KmsService } from '@open-mercato/shared/lib/encryption/kms'
import staffDataExit from '../data-exit'
import staffEncryptionMaps from '../encryption'
import staffPrivacy from '../privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const SECRET_COLUMN_PATTERN = /(password|secret|token|hash|private_key|credential|salt)/

// Primitive string[] JSONB columns on staff_team_members.
const ALLOWED_PRIMITIVE_ARRAY_JSONB_COLUMNS = new Set(['role_ids', 'tags'])

type SnapshotColumn = {
  type: string
  nullable?: boolean
}

type SnapshotTable = {
  name: string
  columns: Record<string, SnapshotColumn>
  foreignKeys?: Record<string, { columnNames: string[]; referencedTableName: string; referencedColumnNames: string[] }>
}

function toSnake(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[\s-]+/g, '_')
    .replace(/__+/g, '_')
    .toLowerCase()
}

function loadStaffOrmAndSnapshot() {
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
      entityId: `staff:${toSnake(className)}`,
      className,
      tableName,
      table,
    })
  }
  return { entities, snapshotTables: snapshot.tables }
}

function createEncryptionService() {
  const key = crypto.randomBytes(32).toString('base64')
  const em = {
    execute: jest.fn(async (sql: string, params: unknown[] = []) => {
      const entityId = /entity_id = \?/.test(sql) ? params[0] : null
      return staffEncryptionMaps
        .filter((entry) => entityId === null || entry.entityId === entityId)
        .map((entry) => ({ entity_id: entry.entityId, fields_json: entry.fields }))
    }),
  }
  const kms: KmsService = {
    isHealthy: () => true,
    getTenantDek: async (tenantId) => ({ tenantId, key, fetchedAt: Date.now() }),
    createTenantDek: async (tenantId) => ({ tenantId, key, fetchedAt: Date.now() }),
  }
  return new TenantDataEncryptionService(em as never, { kms })
}

describe('staff data-exit GDPR return declaration', () => {
  const previousEnabled = process.env.TENANT_DATA_ENCRYPTION

  beforeEach(() => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
  })

  afterEach(() => {
    if (previousEnabled === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = previousEnabled
  })

  it('validates against the shared Data Exit contract, preserves standard export parity, and keeps privacy registration intact', () => {
    const validated = validateDataExitDeclaration('staff', staffDataExit)
    const collected = collectDataExitDeclarations([{ moduleId: 'staff', declaration: staffDataExit }])
    expect(collected).toHaveLength(1)
    expect(collected[0].moduleId).toBe('staff')

    // Standard export parity: purely additive gdprReturn declaration without altering standard behavior.
    expect(validated.strategies).toBeUndefined()
    expect(validated.exclude).toBeUndefined()
    expect(validated.denyFields).toBeUndefined()
    expect(validated.includeTenantSharedRowsInOrgScope).toBeUndefined()

    // Keep data-exit.ts strictly declarative with zero runtime imports from peers or message boundaries.
    const declarationSrc = fs.readFileSync(path.resolve(__dirname, '../data-exit.ts'), 'utf8')
    expect(declarationSrc).not.toMatch(/modules\/data_exit/)
    expect(declarationSrc).not.toMatch(/from\s+['"]\.\./)

    // Preserve existing privacy/erasure registration unchanged.
    expect(staffPrivacy.dataClasses).toEqual([
      expect.objectContaining({
        id: 'staff.team_members',
        handler: 'staffPrivacyHandler',
        capabilities: ['export', 'erase'],
      }),
    ])
  })

  it('covers 100% of staff ORM entities and snapshot tables with strict tenant+org isolation and safe columns', () => {
    const { entities, snapshotTables } = loadStaffOrmAndSnapshot()
    expect(entities).toHaveLength(snapshotTables.length)
    expect(entities).toHaveLength(25)

    const declaredEntities = staffDataExit.gdprReturn?.entities ?? {}
    expect(Object.keys(declaredEntities).sort()).toEqual(entities.map((entry) => entry.entityId).sort())

    const knownTables = new Set(snapshotTables.map((table) => table.name))
    const hashFieldsByEntity = new Map<string, Set<string>>()
    for (const map of staffEncryptionMaps) {
      hashFieldsByEntity.set(
        map.entityId,
        new Set(map.fields.flatMap((field) => (field.hashField ? [field.hashField] : []))),
      )
    }

    for (const entry of entities) {
      const policy = declaredEntities[entry.entityId]
      expect(policy).toBeDefined()
      const physicalColumns = new Set(Object.keys(entry.table.columns))

      // Every staff table is strictly scoped by non-null tenant_id and non-null organization_id.
      expect(physicalColumns.has('tenant_id')).toBe(true)
      expect(Boolean(entry.table.columns.tenant_id.nullable)).toBe(false)
      expect(physicalColumns.has('organization_id')).toBe(true)
      expect(Boolean(entry.table.columns.organization_id.nullable)).toBe(false)

      for (const fk of Object.values(entry.table.foreignKeys ?? {})) {
        const refTable = fk.referencedTableName.split('.').pop() ?? fk.referencedTableName
        expect(knownTables.has(refTable)).toBe(true)
      }

      const entityHashes = hashFieldsByEntity.get(entry.entityId) ?? new Set<string>()
      for (const field of policy.allowFields) {
        expect(physicalColumns.has(field)).toBe(true)
        expect(field).not.toBe('tenant_id')
        expect(entityHashes.has(field)).toBe(false)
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
  })

  it('seals and restores employee and portal data with the active tenant map', async () => {
    const encryption = createEncryptionService()
    for (const map of staffEncryptionMaps) {
      const row = Object.fromEntries(map.fields.map(({ field }) => [field, field === 'coordinates'
        ? { latitude: 0, longitude: 13 }
        : field.endsWith('snapshot') ? { name: 'Private' } : 'Private']))
      const sealed = await encryption.encryptEntityPayload(map.entityId, row, TENANT_ID, ORG_ID)
      for (const { field } of map.fields) expect(isEncryptedPayloadShape(sealed[field])).toBe(true)
      const visible = await encryption.decryptEntityPayload(map.entityId, sealed, TENANT_ID, ORG_ID)
      for (const { field } of map.fields) {
        const value = visible[field]
        expect(typeof value === 'string' ? parseDecryptedFieldValue(value) : value).toEqual(row[field])
      }
    }
  })

  it('projects decrypted staff_leave_request and staff_support_ticket records while omitting tenant_id and unreviewed snapshot keys', async () => {
    const encryption = createEncryptionService()

    const encryptedLeave = await encryption.encryptEntityPayload(
      'staff:staff_leave_request',
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        member_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
        start_date: '2026-12-20T00:00:00.000Z',
        end_date: '2026-12-24T23:59:59.000Z',
        timezone: 'Europe/Warsaw',
        status: 'approved',
        unavailability_reason_entry_id: null,
        unavailability_reason_value: 'Annual vacation',
        note: 'Family holiday trip',
        decision_comment: 'Approved by team lead',
        submitted_by_user_id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
        decided_by_user_id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2',
        decided_at: '2026-12-10T10:00:00.000Z',
        created_at: '2026-12-09T09:00:00.000Z',
        updated_at: '2026-12-10T10:00:00.000Z',
        deleted_at: null,
      },
      TENANT_ID,
      ORG_ID,
    )
    expect(isEncryptedPayloadShape(encryptedLeave.note)).toBe(true)
    expect(isEncryptedPayloadShape(encryptedLeave.decision_comment)).toBe(true)
    expect(isEncryptedPayloadShape(encryptedLeave.unavailability_reason_value)).toBe(true)

    const decryptedLeave = await encryption.decryptEntityPayload('staff:staff_leave_request', encryptedLeave, TENANT_ID, ORG_ID)
    const leaveProjection = projectGdprReturnRecord(
      decryptedLeave,
      staffDataExit.gdprReturn!.entities!['staff:staff_leave_request'],
    )
    expect(leaveProjection.projected).toMatchObject({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
      organization_id: ORG_ID,
      unavailability_reason_value: 'Annual vacation',
      note: 'Family holiday trip',
      decision_comment: 'Approved by team lead',
    })
    expect(leaveProjection.omittedFields).toEqual(['tenant_id'])

    const encryptedTicket = await encryption.encryptEntityPayload(
      'staff:staff_support_ticket',
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        task_id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1',
        customer_snapshot: {
          displayName: 'Nordvik AS',
          kind: 'company',
          reporterDisplayName: 'Jan Kowalski',
          email: 'jan@nordvik.example',
          internalBillingToken: 'OMIT_TICKET_CUSTOMER_EXTRA',
        },
        reported_by_customer_user_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1',
        support_reference: 'SUP-001',
        support_sequence_number: 1,
        category_value: 'billing',
        category_snapshot: {
          value: 'billing',
          label: 'Billing',
          internalScore: 99,
        },
        routed_via: 'category',
        customer_request_snapshot: {
          subject: 'Invoice clarification',
          body: 'Please verify line item 3.',
          rawHeaders: 'OMIT_RAW_REQUEST_EXTRA',
        },
        unnotified_at: null,
        portal_status_published: 'received',
        created_at: '2026-12-10T10:00:00.000Z',
        updated_at: '2026-12-10T10:00:00.000Z',
        deleted_at: null,
      },
      TENANT_ID,
      ORG_ID,
    )
    expect(isEncryptedPayloadShape(encryptedTicket.customer_request_snapshot)).toBe(true)
    expect(isEncryptedPayloadShape(encryptedTicket.customer_snapshot)).toBe(true)

    const decryptedTicket = await encryption.decryptEntityPayload('staff:staff_support_ticket', encryptedTicket, TENANT_ID, ORG_ID)
    const normalizedTicket = {
      ...decryptedTicket,
      customer_snapshot:
        typeof decryptedTicket.customer_snapshot === 'string'
          ? parseDecryptedFieldValue(decryptedTicket.customer_snapshot)
          : decryptedTicket.customer_snapshot,
      customer_request_snapshot:
        typeof decryptedTicket.customer_request_snapshot === 'string'
          ? parseDecryptedFieldValue(decryptedTicket.customer_request_snapshot)
          : decryptedTicket.customer_request_snapshot,
    }
    const ticketProjection = projectGdprReturnRecord(
      normalizedTicket,
      staffDataExit.gdprReturn!.entities!['staff:staff_support_ticket'],
    )
    expect(ticketProjection.projected).toMatchObject({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
      organization_id: ORG_ID,
      support_reference: 'SUP-001',
      customer_snapshot: {
        displayName: 'Nordvik AS',
        kind: 'company',
        reporterDisplayName: 'Jan Kowalski',
        email: 'jan@nordvik.example',
      },
      category_snapshot: {
        value: 'billing',
        label: 'Billing',
      },
      customer_request_snapshot: {
        subject: 'Invoice clarification',
        body: 'Please verify line item 3.',
      },
    })
    expect(ticketProjection.omittedFields).toEqual(['tenant_id'])
    expect(ticketProjection.omittedNestedPaths).toEqual([
      'category_snapshot.internalScore',
      'customer_request_snapshot.rawHeaders',
      'customer_snapshot.internalBillingToken',
    ])
    expect(JSON.stringify(ticketProjection.projected)).not.toContain('OMIT_TICKET_CUSTOMER_EXTRA')
    expect(JSON.stringify(ticketProjection.projected)).not.toContain('OMIT_RAW_REQUEST_EXTRA')
  })

  it('projects reviewed JSONB snapshots, primitive arrays, and report event metadata while omitting unreviewed keys', () => {
    const memberProjection = projectGdprReturnRecord(
      {
        id: '10000000-0000-4000-8000-000000000001',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        team_id: '10000000-0000-4000-8000-000000000002',
        display_name: 'Anna Nowak',
        description: 'Senior Consultant',
        user_id: '10000000-0000-4000-8000-000000000003',
        role_ids: ['20000000-0000-4000-8000-000000000001'],
        tags: ['billing', 'consulting'],
        availability_rule_set_id: null,
        is_active: true,
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
        deleted_at: null,
        unreviewed_blob: { secret: 'OMIT_MEMBER_BLOB' },
      },
      staffDataExit.gdprReturn!.entities!['staff:staff_team_member'],
    )
    expect(memberProjection.projected).toMatchObject({
      display_name: 'Anna Nowak',
      role_ids: ['20000000-0000-4000-8000-000000000001'],
      tags: ['billing', 'consulting'],
    })
    expect(memberProjection.omittedFields).toEqual(['tenant_id', 'unreviewed_blob'])

    const projectProjection = projectGdprReturnRecord(
      {
        id: '10000000-0000-4000-8000-000000000010',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        name: 'ERP Rollout',
        customer_id: '10000000-0000-4000-8000-000000000011',
        customer_snapshot: {
          name: 'Nordvik AS',
          kind: 'company',
          taxId: 'NO-998877',
          email: 'billing@nordvik.example',
          secretWebhook: 'OMIT_PROJECT_SNAPSHOT_EXTRA',
        },
        code: 'ERP',
        status: 'active',
        billable_by_default: true,
        budget_kind: 'hours',
        budget_value: '120.00',
        budget_warn_at_percent: 80,
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-02T10:00:00.000Z',
        deleted_at: null,
      },
      staffDataExit.gdprReturn!.entities!['staff:staff_time_project'],
    )
    expect(projectProjection.projected.customer_snapshot).toEqual({
      name: 'Nordvik AS',
      kind: 'company',
      taxId: 'NO-998877',
      email: 'billing@nordvik.example',
    })
    expect(projectProjection.omittedFields).toEqual(['tenant_id'])
    expect(projectProjection.omittedNestedPaths).toEqual(['customer_snapshot.secretWebhook'])

    const commentProjection = projectGdprReturnRecord(
      {
        id: '10000000-0000-4000-8000-000000000020',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        task_id: '10000000-0000-4000-8000-000000000021',
        body: 'Thank you, we received the update.',
        author_user_id: null,
        visibility: 'customer',
        author_kind: 'customer',
        author_customer_user_id: '10000000-0000-4000-8000-000000000022',
        author_display_snapshot: { displayName: 'Jan Kowalski', internalIp: '10.0.0.1' },
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-01T10:00:00.000Z',
        deleted_at: null,
      },
      staffDataExit.gdprReturn!.entities!['staff:staff_time_task_comment'],
    )
    expect(commentProjection.projected.author_display_snapshot).toEqual({ displayName: 'Jan Kowalski' })
    expect(commentProjection.omittedNestedPaths).toEqual(['author_display_snapshot.internalIp'])

    const reportEventProjection = projectGdprReturnRecord(
      {
        id: '10000000-0000-4000-8000-000000000030',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        report_id: '10000000-0000-4000-8000-000000000031',
        event_type: 'closed',
        reason: null,
        actor_user_id: '10000000-0000-4000-8000-000000000032',
        metadata: {
          frozenEntryCount: 12,
          lockedEntryCount: 12,
          totalAmount: 4800,
          currencyCode: 'EUR',
          roundingUnitMinutes: 15,
          roundingDirection: 'up',
          debugDump: 'OMIT_EVENT_DEBUG',
        },
        created_at: '2026-12-01T10:00:00.000Z',
      },
      staffDataExit.gdprReturn!.entities!['staff:staff_time_report_event'],
    )
    expect(reportEventProjection.projected.metadata).toEqual({
      frozenEntryCount: 12,
      lockedEntryCount: 12,
      totalAmount: 4800,
      currencyCode: 'EUR',
      roundingUnitMinutes: 15,
      roundingDirection: 'up',
    })
    expect(reportEventProjection.omittedFields).toEqual(['tenant_id'])
    expect(reportEventProjection.omittedNestedPaths).toEqual(['metadata.debugDump'])
  })
})
