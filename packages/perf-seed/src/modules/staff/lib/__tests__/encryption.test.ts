import {
  createRowEncryptor,
  createSeedNamespace,
  parseAnchorDate,
  type CustomFieldDefIndex,
  type TableSchemaInfo,
} from '@open-mercato/shared/lib/perfSeed'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { E } from '@open-mercato/core/generated/entities.ids.generated'
import { buildMemberBatch, buildTaskBatch, customFieldRowId } from '../generator'
import { resolveScaledCounts, STAFF_PERF_PROFILE_V1, STAFF_PERF_SUITE } from '../profile'
import { buildStaffSetupBundle, defaultStaffSeedDictionaries } from '../setup'
import { ENCRYPTION_ENTITY_BY_TABLE, STAFF_JSONB_COLUMNS, type StaffGeneratorContext } from '../types'

const SCOPE = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  organizationId: '22222222-2222-4222-8222-222222222222',
}

function makeContext(): StaffGeneratorContext {
  const anchor = parseAnchorDate('2026-11-26')
  const namespace = createSeedNamespace({
    suite: STAFF_PERF_SUITE,
    profile: STAFF_PERF_PROFILE_V1.id,
    seed: 42,
    scope: SCOPE,
  })
  const scaled = resolveScaledCounts(STAFF_PERF_PROFILE_V1, 'XS', 0.1)
  const setup = buildStaffSetupBundle({
    profile: STAFF_PERF_PROFILE_V1,
    tier: 'XS',
    scope: SCOPE,
    namespace,
    anchor,
    teamCount: scaled.teamCount,
    projectCount: scaled.projectCount,
    owners: [],
    dictionaries: defaultStaffSeedDictionaries(),
  })
  return {
    profile: STAFF_PERF_PROFILE_V1,
    tier: 'XS',
    seed: 42,
    anchor,
    scale: 0.1,
    scope: SCOPE,
    namespace,
    ...scaled,
    refs: setup.refs,
  }
}

function makeSchema(): TableSchemaInfo {
  return {
    columns: new Map(),
    jsonbColumns: new Map(
      Object.entries(STAFF_JSONB_COLUMNS).map(([table, cols]) => [table, new Set(cols)]),
    ),
    softDeleteTables: new Set(['staff_leave_requests', 'staff_support_tickets']),
  }
}

describe('staff perfSeed encryption', () => {
  const previousFlag = process.env.TENANT_DATA_ENCRYPTION

  beforeEach(() => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
  })

  afterEach(() => {
    if (previousFlag === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = previousFlag
  })

  it('encrypts staff_leave_requests text fields and JSON-encodes staff_support_tickets encrypted jsonb ciphertext', async () => {
    const ctx = makeContext()
    const memberBatch = buildMemberBatch(ctx, 0, 3)
    const taskBatch = buildTaskBatch(ctx, 0, ctx.taskCount)

    const fakeService = {
      getEncryptedFieldNames: jest.fn(async (entityId: string) => {
        if (entityId === 'staff:staff_leave_request') {
          return ['note', 'decision_comment', 'unavailability_reason_value']
        }
        if (entityId === 'staff:staff_support_ticket') {
          return ['customer_request_snapshot']
        }
        return []
      }),
      encryptEntityPayload: jest.fn(async (entityId: string, payload: Record<string, unknown>) => {
        const next = { ...payload }
        if (entityId === 'staff:staff_leave_request') {
          for (const field of ['note', 'decision_comment', 'unavailability_reason_value']) {
            if (typeof next[field] === 'string' && next[field]) {
              next[field] = `iv:ct_${field}:tag:v1`
            }
          }
        }
        if (entityId === 'staff:staff_support_ticket' && next.customer_request_snapshot) {
          next.customer_request_snapshot = 'iv:ct_snapshot_jsonb:tag:v1'
        }
        return next
      }),
    } as unknown as TenantDataEncryptionService

    const encryptor = createRowEncryptor({
      service: fakeService,
      scope: SCOPE,
      schema: makeSchema(),
      fallbackJsonbColumns: STAFF_JSONB_COLUMNS,
    })

    const encryptedLeaves = await encryptor.encryptRows(
      ENCRYPTION_ENTITY_BY_TABLE.staff_leave_requests,
      'staff_leave_requests',
      memberBatch.rows.staff_leave_requests,
    )
    expect(encryptedLeaves.length).toBeGreaterThan(0)
    for (const row of encryptedLeaves) {
      expect(row.note).toBe('iv:ct_note:tag:v1')
      expect(row.unavailability_reason_value).toBe('iv:ct_unavailability_reason_value:tag:v1')
    }

    const encryptedTickets = await encryptor.encryptRows(
      ENCRYPTION_ENTITY_BY_TABLE.staff_support_tickets,
      'staff_support_tickets',
      taskBatch.rows.staff_support_tickets,
    )
    expect(encryptedTickets.length).toBeGreaterThan(0)
    for (const row of encryptedTickets) {
      // Encrypted JSONB column MUST be JSON-encoded string literal for direct Kysely insert into PostgreSQL jsonb
      expect(row.customer_request_snapshot).toBe('"iv:ct_snapshot_jsonb:tag:v1"')
      expect(JSON.parse(String(row.customer_request_snapshot))).toBe('iv:ct_snapshot_jsonb:tag:v1')
    }
  })

  it('fails closed when encryption is enabled and service is missing or KMS fails to seal', async () => {
    const ctx = makeContext()
    const taskBatch = buildTaskBatch(ctx, 0, ctx.taskCount)

    const missingServiceEncryptor = createRowEncryptor({
      service: null,
      scope: SCOPE,
      schema: makeSchema(),
      fallbackJsonbColumns: STAFF_JSONB_COLUMNS,
    })

    await expect(
      missingServiceEncryptor.encryptRows(
        ENCRYPTION_ENTITY_BY_TABLE.staff_support_tickets,
        'staff_support_tickets',
        taskBatch.rows.staff_support_tickets,
      ),
    ).rejects.toThrow(/TenantDataEncryptionService is unavailable/i)

    const noopService = {
      getEncryptedFieldNames: jest.fn(async () => ['customer_request_snapshot']),
      encryptEntityPayload: jest.fn(async (_entityId: string, payload: Record<string, unknown>) => payload),
    } as unknown as TenantDataEncryptionService

    const unsealedEncryptor = createRowEncryptor({
      service: noopService,
      scope: SCOPE,
      schema: makeSchema(),
      fallbackJsonbColumns: STAFF_JSONB_COLUMNS,
    })

    await expect(
      unsealedEncryptor.encryptRows(
        ENCRYPTION_ENTITY_BY_TABLE.staff_support_tickets,
        'staff_support_tickets',
        taskBatch.rows.staff_support_tickets,
      ),
    ).rejects.toThrow(/did not seal staff_support_tickets\.customer_request_snapshot/i)
  })

  it('encrypts custom fields marked encrypted and fails closed if unsealed', async () => {
    const ctx = makeContext()
    const memberBatch = buildMemberBatch(ctx, 0, 1)
    const defs: CustomFieldDefIndex = new Map([
      [
        E.staff.staff_team_member,
        new Map([
          ['bio', { kind: 'multiline', encrypted: true }],
          ['years_of_experience', { kind: 'integer', encrypted: false }],
          ['onboarded', { kind: 'boolean', encrypted: false }],
        ]),
      ],
    ])

    const encryptor = createRowEncryptor({
      service: {} as TenantDataEncryptionService,
      scope: SCOPE,
      schema: makeSchema(),
      customFields: {
        definitions: defs,
        rowId: (draft) => customFieldRowId(ctx.namespace, draft),
        createdAt: ctx.anchor,
        encryptValue: async ({ draft }) => `iv:sealed_${draft.fieldKey}:tag:v1`,
      },
    })

    const rows = await encryptor.buildCustomFieldRows(memberBatch.customFields)
    const bioRow = rows.find((row) => row.field_key === 'bio')
    expect(bioRow?.value_text).toBe('iv:sealed_bio:tag:v1')
    expect(bioRow?.value_multiline).toBeNull()

    const failingEncryptor = createRowEncryptor({
      service: {} as TenantDataEncryptionService,
      scope: SCOPE,
      schema: makeSchema(),
      customFields: {
        definitions: defs,
        rowId: (draft) => customFieldRowId(ctx.namespace, draft),
        createdAt: ctx.anchor,
        encryptValue: async ({ draft }) => draft.value,
      },
    })

    await expect(failingEncryptor.buildCustomFieldRows(memberBatch.customFields)).rejects.toThrow(
      /did not seal generated custom field/i,
    )
  })
})
