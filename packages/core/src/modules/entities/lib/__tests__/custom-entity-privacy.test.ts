import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { encryptWithAesGcm } from '@open-mercato/shared/lib/encryption/aes'
import type { CustomEntityPrivacyPolicy } from '@open-mercato/shared/modules/entities'
import { CustomEntity, CustomEntityStorage, CustomFieldDef } from '../../data/entities'
import {
  loadScopedActiveCustomFieldDefs,
  resolveCustomEntityStorageGdprReturnDynamicPaths,
  validateCustomEntityPrivacyPolicyAgainstDefs,
  type CustomFieldDefLike,
} from '../custom-entity-privacy'
import { createEntitiesCustomRecordsPrivacyHandler } from '../custom-entity-privacy-handler'
import { createQueryIndexPrivacyHandler } from '../../../query_index/lib/privacy'

const TENANT_A = '11111111-1111-4111-8111-111111111111'
const TENANT_B = '22222222-2222-4222-8222-222222222222'
const ORG_A = '33333333-3333-4333-8333-333333333333'
const ORG_B = '44444444-4444-4444-8444-444444444444'
const TARGET_PERSON = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
const CONTROL_PERSON = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2'
const OTHER_USER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1'
const ATTACHMENT_ID = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1'

const FAKE_DEK = Buffer.alloc(32, 33).toString('base64')
const encryptionService = {
  isEnabled: () => true,
  getDek: async (tenantId: string) => (tenantId === TENANT_A ? { key: FAKE_DEK, fetchedAt: Date.now() } : null),
  getReadDeks: async (tenantId: string) => (tenantId === TENANT_A ? [{ key: FAKE_DEK, fetchedAt: Date.now() }] : []),
} as any

type MockFixtureState = {
  entities: Array<{
    entityId: string
    tenantId: string | null
    organizationId: string | null
    privacyPolicyJson: unknown
    deletedAt?: Date | null
  }>
  defs: Array<{
    entityId: string
    key: string
    kind: string
    tenantId: string | null
    organizationId: string | null
    isActive: boolean
    deletedAt: Date | null
    configJson: Record<string, unknown>
    updatedAt: Date
  }>
  storage: Array<{
    id: string
    entityType: string
    entityId: string
    tenantId: string | null
    organizationId: string | null
    doc: Record<string, unknown>
    anonymizedAt: Date | null
    createdAt: Date
    updatedAt: Date
    deletedAt: Date | null
  }>
}

function createMockEm(state: MockFixtureState) {
  const deletedIds: string[] = []
  const updatedRows: Array<{ id: string; patch: Record<string, unknown> }> = []
  const storageFindOptions: Array<Record<string, unknown> | undefined> = []

  const matchesScope = (
    row: { tenantId?: string | null; organizationId?: string | null },
    where: Record<string, unknown>,
  ): boolean => {
    if ('tenantId' in where && where.tenantId !== undefined && row.tenantId !== where.tenantId) return false
    if ('organizationId' in where && where.organizationId !== undefined && row.organizationId !== where.organizationId) return false
    if (Array.isArray(where.$or)) {
      const anyMatch = (where.$or as Array<Record<string, unknown>>).some((clause) => matchesScope(row, clause))
      if (!anyMatch) return false
    }
    if (Array.isArray(where.$and)) {
      const allMatch = (where.$and as Array<Record<string, unknown>>).every((clause) => matchesScope(row, clause))
      if (!allMatch) return false
    }
    return true
  }

  const em = {
    findOne: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
      if (entity === CustomEntity) {
        return (
          state.entities.find(
            (row) =>
              row.entityId === where.entityId &&
              (row.tenantId ?? null) === (where.tenantId ?? null) &&
              (row.organizationId ?? null) === (where.organizationId ?? null) &&
              (where.deletedAt === null ? (row.deletedAt ?? null) === null : true),
          ) ?? null
        )
      }
      return null
    }),
    find: jest.fn(async (entity: unknown, where: Record<string, unknown>, opts?: Record<string, unknown>) => {
      if (entity === CustomFieldDef) {
        return state.defs.filter(
          (row) =>
            row.entityId === where.entityId &&
            (where.isActive === undefined || row.isActive === where.isActive) &&
            (where.deletedAt === null ? row.deletedAt === null : true) &&
            matchesScope(row, where),
        )
      }
      if (entity === CustomEntityStorage) {
        storageFindOptions.push(opts)
        return state.storage
          .filter((row) => {
            if (where.entityType && row.entityType !== where.entityType) return false
            if (where.id && typeof where.id === 'object' && '$gt' in (where.id as any)) {
              if (row.id <= (where.id as any).$gt) return false
            }
            return matchesScope(row, where)
          })
          .sort((a, b) => a.id.localeCompare(b.id))
      }
      return []
    }),
    nativeDelete: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
      if (entity !== CustomEntityStorage) return 0
      const ids: string[] = typeof where.id === 'string' ? [where.id] : ((where.id as any)?.$in ?? [])
      let removed = 0
      for (const id of ids) {
        const idx = state.storage.findIndex(
          (row) =>
            row.id === id &&
            row.tenantId === where.tenantId &&
            (!('organizationId' in where) || (row.organizationId ?? null) === (where.organizationId ?? null)),
        )
        if (idx >= 0) {
          state.storage.splice(idx, 1)
          deletedIds.push(id)
          removed += 1
        }
      }
      return removed
    }),
    nativeUpdate: jest.fn(async (entity: unknown, where: Record<string, unknown>, patch: Record<string, unknown>) => {
      if (entity !== CustomEntityStorage) return 0
      const row = state.storage.find(
        (r) =>
          r.id === where.id &&
          r.tenantId === where.tenantId &&
          (!('organizationId' in where) || (r.organizationId ?? null) === (where.organizationId ?? null)),
      )
      if (!row) return 0
      Object.assign(row, patch)
      updatedRows.push({ id: row.id, patch })
      return 1
    }),
  }

  return { em: em as unknown as EntityManager, deletedIds, updatedRows, storageFindOptions }
}

describe('validateCustomEntityPrivacyPolicyAgainstDefs', () => {
  const defs = new Map<string, CustomFieldDefLike>([
    ['person_id', { key: 'person_id', kind: 'relation', configJson: { relatedEntityId: 'customers:customer_entity', multi: false } }],
    ['multi_person', { key: 'multi_person', kind: 'relation', configJson: { relatedEntityId: 'customers:customer_entity', multi: true } }],
    ['canonical_person_id', { key: 'canonical_person_id', kind: 'text', configJson: { privacyIdentifierKind: 'person_id' } }],
    ['free_name', { key: 'free_name', kind: 'text', configJson: {} }],
    ['email_hint', { key: 'email_hint', kind: 'text', configJson: { privacyIdentifierKind: 'email' } }],
    ['secret_note', { key: 'secret_note', kind: 'text', configJson: { encrypted: true } }],
    ['category', { key: 'category', kind: 'text', configJson: {} }],
    ['doc_file', { key: 'doc_file', kind: 'attachment', configJson: {} }],
  ])

  it('accepts validated single-value relation or canonical subject-ID text field and rejects free-text/email/multi', () => {
    expect(
      validateCustomEntityPrivacyPolicyAgainstDefs(
        {
          classification: 'subject_owned',
          ownerSubjectKind: 'customers:person',
          ownerFieldKey: 'person_id',
          eraseMode: 'hard_delete',
          exportFieldKeys: ['free_name'],
        },
        defs,
      ).ok,
    ).toBe(true)

    expect(
      validateCustomEntityPrivacyPolicyAgainstDefs(
        {
          classification: 'subject_owned',
          ownerSubjectKind: 'customers:person',
          ownerFieldKey: 'canonical_person_id',
          eraseMode: 'anonymize',
          exportFieldKeys: ['category'],
          retainedFieldKeys: ['category'],
        },
        defs,
      ).ok,
    ).toBe(true)

    // Reject multi-valued relation
    expect(
      validateCustomEntityPrivacyPolicyAgainstDefs(
        {
          classification: 'subject_owned',
          ownerSubjectKind: 'customers:person',
          ownerFieldKey: 'multi_person',
          eraseMode: 'hard_delete',
        },
        defs,
      ).ok,
    ).toBe(false)

    // Reject plain text / name field (never infer ownership)
    expect(
      validateCustomEntityPrivacyPolicyAgainstDefs(
        {
          classification: 'subject_owned',
          ownerSubjectKind: 'customers:person',
          ownerFieldKey: 'free_name',
          eraseMode: 'hard_delete',
        },
        defs,
      ).ok,
    ).toBe(false)

    // Reject email privacyIdentifierKind as ownerFieldKey
    expect(
      validateCustomEntityPrivacyPolicyAgainstDefs(
        {
          classification: 'subject_owned',
          ownerSubjectKind: 'customers:person',
          ownerFieldKey: 'email_hint',
          eraseMode: 'hard_delete',
        },
        defs,
      ).ok,
    ).toBe(false)

    // Reject wrong ownerSubjectKind for relation target
    expect(
      validateCustomEntityPrivacyPolicyAgainstDefs(
        {
          classification: 'subject_owned',
          ownerSubjectKind: 'auth:user',
          ownerFieldKey: 'person_id',
          eraseMode: 'hard_delete',
        },
        defs,
      ).ok,
    ).toBe(false)

    // Reject encrypted/secret/attachment fields in retainedFieldKeys
    expect(
      validateCustomEntityPrivacyPolicyAgainstDefs(
        {
          classification: 'subject_owned',
          ownerSubjectKind: 'customers:person',
          ownerFieldKey: 'person_id',
          eraseMode: 'anonymize',
          retainedFieldKeys: ['secret_note'],
        },
        defs,
      ).ok,
    ).toBe(false)

    // Reject no_personal_data when a field declares privacyIdentifierKind
    expect(
      validateCustomEntityPrivacyPolicyAgainstDefs(
        { classification: 'no_personal_data', reason: 'Claimed non-personal' },
        defs,
      ).ok,
    ).toBe(false)
  })
})

describe('entitiesCustomRecordsPrivacyHandler', () => {
  const now = new Date('2026-12-15T10:00:00.000Z')

  it('blocks destructive apply with coverage_unknown when nonempty unclassified rows exist even with zero matches', async () => {
    const state: MockFixtureState = {
      entities: [],
      defs: [],
      storage: [
        {
          id: 'row-unclassified',
          entityType: 'custom:legacy_notes',
          entityId: 'rec-legacy-1',
          tenantId: TENANT_A,
          organizationId: ORG_A,
          doc: { id: 'rec-legacy-1', title: 'Unclassified historical row' },
          anonymizedAt: null,
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
        },
      ],
    }
    const { em, deletedIds } = createMockEm(state)
    const handler = createEntitiesCustomRecordsPrivacyHandler(em, encryptionService, { now: () => now })

    const preview = await handler.eraseSubject!(
      {
        scope: { tenantId: TENANT_A, organizationId: ORG_A },
        subject: { kind: 'customers:person', id: TARGET_PERSON },
        lookup: {},
      },
      { dryRun: true, mode: 'hard_delete' },
    )
    expect(preview.blockers).toEqual([
      expect.objectContaining({
        table: 'custom_entities_storage',
        reason: 'coverage_unknown',
        count: 1,
        canFallbackAnonymize: false,
      }),
    ])

    // Even fallback_anonymize and identifier-only requests are blocked fail-closed
    const applied = await handler.eraseSubject!(
      {
        scope: { tenantId: TENANT_A, organizationId: ORG_A },
        lookup: { emails: ['guest@example.com'] },
      },
      { dryRun: false, mode: 'anonymize', fallbackToAnonymize: true },
    )
    expect(applied.blockers).toEqual([
      expect.objectContaining({ reason: 'coverage_unknown', canFallbackAnonymize: false }),
    ])
    expect(deletedIds).toEqual([])
    expect(state.storage).toHaveLength(1)
  })

  it('skips no_personal_data fixtures cleanly and isolates cross-org/cross-tenant unclassified rows', async () => {
    const state: MockFixtureState = {
      entities: [
        {
          entityId: 'example:calendar_entity',
          tenantId: TENANT_A,
          organizationId: null,
          privacyPolicyJson: {
            classification: 'no_personal_data',
            reason: 'Reference calendar fixtures',
            gdprReturnFieldKeys: ['title'],
          },
        },
      ],
      defs: [
        {
          entityId: 'example:calendar_entity',
          key: 'title',
          kind: 'text',
          tenantId: TENANT_A,
          organizationId: null,
          isActive: true,
          deletedAt: null,
          configJson: {},
          updatedAt: now,
        },
      ],
      storage: [
        {
          id: 'row-cal-1',
          entityType: 'example:calendar_entity',
          entityId: 'cal-1',
          tenantId: TENANT_A,
          organizationId: ORG_A,
          doc: { id: 'cal-1', title: 'Company All-Hands' },
          anonymizedAt: null,
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
        },
        // Unclassified row in ORG_B must NOT block ORG_A
        {
          id: 'row-org-b',
          entityType: 'custom:org_b_unclassified',
          entityId: 'rec-b',
          tenantId: TENANT_A,
          organizationId: ORG_B,
          doc: { id: 'rec-b', secret: 'Org B only' },
          anonymizedAt: null,
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
        },
        // Unclassified row in TENANT_B must NOT block TENANT_A
        {
          id: 'row-tenant-b',
          entityType: 'custom:tenant_b_unclassified',
          entityId: 'rec-tb',
          tenantId: TENANT_B,
          organizationId: ORG_A,
          doc: { id: 'rec-tb', secret: 'Tenant B only' },
          anonymizedAt: null,
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
        },
      ],
    }

    const { em } = createMockEm(state)
    const handler = createEntitiesCustomRecordsPrivacyHandler(em, encryptionService, { now: () => now })

    const result = await handler.eraseSubject!(
      {
        scope: { tenantId: TENANT_A, organizationId: ORG_A },
        subject: { kind: 'customers:person', id: TARGET_PERSON },
        lookup: {},
      },
      { dryRun: true, mode: 'hard_delete' },
    )
    expect(result.blockers).toEqual([])
    expect(result.deleted).toBe(0)
    expect(result.anonymized).toBe(0)

    // Tenant-wide run on TENANT_A MUST see ORG_B's unclassified row and block
    const tenantWide = await handler.eraseSubject!(
      {
        scope: { tenantId: TENANT_A },
        subject: { kind: 'customers:person', id: TARGET_PERSON },
        lookup: {},
      },
      { dryRun: true, mode: 'hard_delete' },
    )
    expect(tenantWide.blockers).toEqual([
      expect.objectContaining({ reason: 'coverage_unknown', canFallbackAnonymize: false }),
    ])
  })

  it('exports, counts, and erases subject_owned hard_delete and anonymize records while leaving control untouched and using withReceipt', async () => {
    const encryptedNote = encryptWithAesGcm('Private customer preference', FAKE_DEK).value
    const state: MockFixtureState = {
      entities: [
        {
          entityId: 'custom:member_pref',
          tenantId: TENANT_A,
          organizationId: ORG_A,
          privacyPolicyJson: {
            classification: 'subject_owned',
            ownerSubjectKind: 'customers:person',
            ownerFieldKey: 'person_id',
            eraseMode: 'hard_delete',
            exportFieldKeys: ['pref_note'],
          } satisfies CustomEntityPrivacyPolicy,
        },
        {
          entityId: 'custom:survey_score',
          tenantId: TENANT_A,
          organizationId: ORG_A,
          privacyPolicyJson: {
            classification: 'subject_owned',
            ownerSubjectKind: 'customers:person',
            ownerFieldKey: 'person_id',
            eraseMode: 'anonymize',
            exportFieldKeys: ['comment', 'category'],
            retainedFieldKeys: ['category'],
          } satisfies CustomEntityPrivacyPolicy,
        },
      ],
      defs: [
        {
          entityId: 'custom:member_pref',
          key: 'person_id',
          kind: 'relation',
          tenantId: TENANT_A,
          organizationId: ORG_A,
          isActive: true,
          deletedAt: null,
          configJson: { relatedEntityId: 'customers:customer_entity', multi: false },
          updatedAt: now,
        },
        {
          entityId: 'custom:member_pref',
          key: 'pref_note',
          kind: 'text',
          tenantId: TENANT_A,
          organizationId: ORG_A,
          isActive: true,
          deletedAt: null,
          configJson: { encrypted: true },
          updatedAt: now,
        },
        {
          entityId: 'custom:member_pref',
          key: 'file_ref',
          kind: 'attachment',
          tenantId: TENANT_A,
          organizationId: ORG_A,
          isActive: true,
          deletedAt: null,
          configJson: {},
          updatedAt: now,
        },
        {
          entityId: 'custom:survey_score',
          key: 'person_id',
          kind: 'relation',
          tenantId: TENANT_A,
          organizationId: ORG_A,
          isActive: true,
          deletedAt: null,
          configJson: { relatedEntityId: 'customers:customer_entity', multi: false },
          updatedAt: now,
        },
        {
          entityId: 'custom:survey_score',
          key: 'comment',
          kind: 'multiline',
          tenantId: TENANT_A,
          organizationId: ORG_A,
          isActive: true,
          deletedAt: null,
          configJson: {},
          updatedAt: now,
        },
        {
          entityId: 'custom:survey_score',
          key: 'category',
          kind: 'text',
          tenantId: TENANT_A,
          organizationId: ORG_A,
          isActive: true,
          deletedAt: null,
          configJson: {},
          updatedAt: now,
        },
      ],
      storage: [
        {
          id: 'row-pref-target',
          entityType: 'custom:member_pref',
          entityId: 'pref-target-1',
          tenantId: TENANT_A,
          organizationId: ORG_A,
          doc: {
            id: 'pref-target-1',
            person_id: TARGET_PERSON,
            pref_note: encryptedNote,
            internal_unexported: 'DO_NOT_EXPORT',
            file_ref: ATTACHMENT_ID,
          },
          anonymizedAt: null,
          createdAt: now,
          updatedAt: now,
          deletedAt: now, // soft-deleted row must STILL be exported and hard-deleted
        },
        {
          id: 'row-pref-control',
          entityType: 'custom:member_pref',
          entityId: 'pref-control-1',
          tenantId: TENANT_A,
          organizationId: ORG_A,
          doc: { id: 'pref-control-1', person_id: CONTROL_PERSON, pref_note: 'Control keeps this' },
          anonymizedAt: null,
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
        },
        {
          id: 'row-survey-target',
          entityType: 'custom:survey_score',
          entityId: 'survey-target-1',
          tenantId: TENANT_A,
          organizationId: ORG_A,
          doc: { id: 'survey-target-1', person_id: TARGET_PERSON, comment: 'My private feedback', category: 'nps' },
          anonymizedAt: null,
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
        },
      ],
    }

    const { em, deletedIds, updatedRows, storageFindOptions } = createMockEm(state)
    const listByRecordRefs = jest.fn(async () => [
      { attachmentId: ATTACHMENT_ID, entityId: 'custom:member_pref', recordId: 'pref-target-1' },
    ])
    const handler = createEntitiesCustomRecordsPrivacyHandler(em, encryptionService, {
      now: () => now,
      attachmentService: { listByRecordRefs },
    })

    const count = await handler.countSubject!({
      scope: { tenantId: TENANT_A, organizationId: ORG_A },
      subject: { kind: 'customers:person', id: TARGET_PERSON },
      lookup: {},
    })
    expect(count).toEqual({ sections: [{ key: 'custom_entity_records', records: 2 }], files: 0 })

    const exported = await handler.exportSubject({
      scope: { tenantId: TENANT_A, organizationId: ORG_A },
      subject: { kind: 'customers:person', id: TARGET_PERSON },
      lookup: {},
    })
    expect(exported.sections).toHaveLength(1)
    expect(exported.sections[0].records).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'pref-target-1',
          entityType: 'custom:member_pref',
          fields: { pref_note: 'Private customer preference' },
        }),
        expect.objectContaining({
          id: 'survey-target-1',
          entityType: 'custom:survey_score',
          fields: { comment: 'My private feedback', category: 'nps' },
        }),
      ]),
    )
    expect(JSON.stringify(exported)).not.toContain('DO_NOT_EXPORT')
    expect(JSON.stringify(exported)).not.toContain('Control keeps this')

    // Strict hard_delete blocks because custom:survey_score is eraseMode='anonymize'
    const strictPreview = await handler.eraseSubject!(
      {
        scope: { tenantId: TENANT_A, organizationId: ORG_A },
        subject: { kind: 'customers:person', id: TARGET_PERSON },
        lookup: {},
      },
      { dryRun: true, mode: 'hard_delete', fallbackToAnonymize: false },
    )
    expect(strictPreview.blockers).toEqual([
      expect.objectContaining({
        reason: 'handler_unsupported',
        canFallbackAnonymize: true,
      }),
    ])

    // Fallback anonymize executes inside withReceipt: hard-deletes member_pref, anonymizes survey_score
    const withReceipt = jest.fn(async (_kind: 'lock' | 'erase', mutate: (tx: EntityManager) => Promise<any>) => mutate(em))
    const applied = await handler.eraseSubject!(
      {
        scope: { tenantId: TENANT_A, organizationId: ORG_A },
        subject: { kind: 'customers:person', id: TARGET_PERSON },
        lookup: {},
      },
      {
        dryRun: false,
        mode: 'hard_delete',
        fallbackToAnonymize: true,
        execution: { runId: 'run-1', receiptId: 'rcpt-1', leaseToken: 'lease-1', withReceipt },
      },
    )
    expect(withReceipt).toHaveBeenCalledWith('erase', expect.any(Function))
    expect(storageFindOptions.some((opts) => opts?.lockMode === LockMode.PESSIMISTIC_WRITE)).toBe(true)
    expect(listByRecordRefs).toHaveBeenCalledWith(
      { tenantId: TENANT_A, organizationId: ORG_A },
      expect.arrayContaining([
        { entityType: 'custom:member_pref', recordId: 'pref-target-1', organizationId: ORG_A },
        { entityType: 'custom:survey_score', recordId: 'survey-target-1', organizationId: ORG_A },
      ]),
    )
    expect(applied.blockers).toEqual([])
    expect(applied.deleted).toBe(1)
    expect(applied.anonymized).toBe(1)
    expect(applied.filesToDelete).toEqual([ATTACHMENT_ID])
    expect(applied.deletedRefs).toEqual([
      { entityType: 'custom:member_pref', recordId: 'pref-target-1', organizationId: ORG_A },
    ])
    expect(applied.anonymizedRefs).toEqual([
      { entityType: 'custom:survey_score', recordId: 'survey-target-1', organizationId: ORG_A },
    ])
    expect(deletedIds).toEqual(['row-pref-target'])
    expect(updatedRows).toEqual([
      {
        id: 'row-survey-target',
        patch: expect.objectContaining({
          doc: { id: 'survey-target-1', category: 'nps' },
          anonymizedAt: now,
        }),
      },
    ])
    // Control record remains intact
    expect(state.storage.find((row) => row.id === 'row-pref-control')).toBeDefined()

    // Second run is idempotent (0 changes)
    const secondRun = await handler.eraseSubject!(
      {
        scope: { tenantId: TENANT_A, organizationId: ORG_A },
        subject: { kind: 'customers:person', id: TARGET_PERSON },
        lookup: {},
      },
      { dryRun: false, mode: 'hard_delete', fallbackToAnonymize: true },
    )
    expect(secondRun.deleted).toBe(0)
    expect(secondRun.anonymized).toBe(0)
    expect(secondRun.blockers).toEqual([])
  })

  it('refuses mixed-party rows (second subject relation / extra identifier / multi-valued owner) and undecryptable ciphertext fail-closed', async () => {
    const undecryptable = encryptWithAesGcm('locked-secret', Buffer.alloc(32, 99).toString('base64')).value
    const state: MockFixtureState = {
      entities: [
        {
          entityId: 'custom:case_record',
          tenantId: TENANT_A,
          organizationId: ORG_A,
          privacyPolicyJson: {
            classification: 'subject_owned',
            ownerSubjectKind: 'customers:person',
            ownerFieldKey: 'person_id',
            eraseMode: 'hard_delete',
            exportFieldKeys: ['summary'],
          },
        },
      ],
      defs: [
        {
          entityId: 'custom:case_record',
          key: 'person_id',
          kind: 'relation',
          tenantId: TENANT_A,
          organizationId: ORG_A,
          isActive: true,
          deletedAt: null,
          configJson: { relatedEntityId: 'customers:customer_entity', multi: false },
          updatedAt: now,
        },
        {
          entityId: 'custom:case_record',
          key: 'co_owner_user_id',
          kind: 'relation',
          tenantId: TENANT_A,
          organizationId: ORG_A,
          isActive: true,
          deletedAt: null,
          configJson: { relatedEntityId: 'auth:user', multi: false },
          updatedAt: now,
        },
        {
          entityId: 'custom:case_record',
          key: 'summary',
          kind: 'text',
          tenantId: TENANT_A,
          organizationId: ORG_A,
          isActive: true,
          deletedAt: null,
          configJson: { encrypted: true },
          updatedAt: now,
        },
      ],
      storage: [
        {
          id: 'row-mixed-1',
          entityType: 'custom:case_record',
          entityId: 'case-mixed-1',
          tenantId: TENANT_A,
          organizationId: ORG_A,
          doc: { id: 'case-mixed-1', person_id: TARGET_PERSON, co_owner_user_id: OTHER_USER, summary: 'Shared' },
          anonymizedAt: null,
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
        },
        {
          id: 'row-undecryptable-1',
          entityType: 'custom:case_record',
          entityId: 'case-cipher-1',
          tenantId: TENANT_A,
          organizationId: ORG_A,
          doc: { id: 'case-cipher-1', person_id: TARGET_PERSON, summary: undecryptable },
          anonymizedAt: null,
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
        },
      ],
    }

    const { em, deletedIds } = createMockEm(state)
    const handler = createEntitiesCustomRecordsPrivacyHandler(em, encryptionService, { now: () => now })

    const res = await handler.eraseSubject!(
      {
        scope: { tenantId: TENANT_A, organizationId: ORG_A },
        subject: { kind: 'customers:person', id: TARGET_PERSON },
        lookup: {},
      },
      { dryRun: false, mode: 'hard_delete', fallbackToAnonymize: true },
    )
    expect(res.blockers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ reason: 'other_party', canFallbackAnonymize: false }),
        expect.objectContaining({ reason: 'coverage_unknown', canFallbackAnonymize: false }),
      ]),
    )
    expect(deletedIds).toEqual([])
    expect(state.storage).toHaveLength(2)
  })

  it('handles shared_or_work_product and legal_retention explicitly in strict and fallback modes', async () => {
    const state: MockFixtureState = {
      entities: [
        {
          entityId: 'custom:shared_project',
          tenantId: TENANT_A,
          organizationId: ORG_A,
          privacyPolicyJson: {
            classification: 'shared_or_work_product',
            reason: 'Multi-party project brief',
            ownerSubjectKind: 'customers:person',
            ownerFieldKey: 'contact_id',
          },
        },
        {
          entityId: 'custom:tax_filing',
          tenantId: TENANT_A,
          organizationId: ORG_A,
          privacyPolicyJson: {
            classification: 'legal_retention',
            reason: 'Statutory VAT archive',
            ownerSubjectKind: 'customers:person',
            ownerFieldKey: 'buyer_id',
            retentionDays: 365,
            exportFieldKeys: ['filing_ref'],
            retainedFieldKeys: ['filing_ref'],
          },
        },
      ],
      defs: [
        {
          entityId: 'custom:shared_project',
          key: 'contact_id',
          kind: 'relation',
          tenantId: TENANT_A,
          organizationId: ORG_A,
          isActive: true,
          deletedAt: null,
          configJson: { relatedEntityId: 'customers:customer_entity', multi: false },
          updatedAt: now,
        },
        {
          entityId: 'custom:tax_filing',
          key: 'buyer_id',
          kind: 'relation',
          tenantId: TENANT_A,
          organizationId: ORG_A,
          isActive: true,
          deletedAt: null,
          configJson: { relatedEntityId: 'customers:customer_entity', multi: false },
          updatedAt: now,
        },
        {
          entityId: 'custom:tax_filing',
          key: 'filing_ref',
          kind: 'text',
          tenantId: TENANT_A,
          organizationId: ORG_A,
          isActive: true,
          deletedAt: null,
          configJson: {},
          updatedAt: now,
        },
        {
          entityId: 'custom:tax_filing',
          key: 'buyer_phone',
          kind: 'text',
          tenantId: TENANT_A,
          organizationId: ORG_A,
          isActive: true,
          deletedAt: null,
          configJson: {},
          updatedAt: now,
        },
      ],
      storage: [
        {
          id: 'row-shared-1',
          entityType: 'custom:shared_project',
          entityId: 'proj-1',
          tenantId: TENANT_A,
          organizationId: ORG_A,
          doc: { id: 'proj-1', contact_id: TARGET_PERSON, title: 'Joint Plan' },
          anonymizedAt: null,
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
        },
        {
          id: 'row-tax-1',
          entityType: 'custom:tax_filing',
          entityId: 'tax-1',
          tenantId: TENANT_A,
          organizationId: ORG_A,
          doc: { id: 'tax-1', buyer_id: TARGET_PERSON, filing_ref: 'VAT-2026-01', buyer_phone: '+48123123123' },
          anonymizedAt: null,
          createdAt: new Date('2026-01-01T00:00:00.000Z'),
          updatedAt: now,
          deletedAt: null,
        },
      ],
    }

    const { em } = createMockEm(state)
    const handler = createEntitiesCustomRecordsPrivacyHandler(em, encryptionService, { now: () => now })

    // Export includes tax_filing (declared exportFieldKeys) but NEVER shared_project
    const exported = await handler.exportSubject({
      scope: { tenantId: TENANT_A, organizationId: ORG_A },
      subject: { kind: 'customers:person', id: TARGET_PERSON },
      lookup: {},
    })
    expect(exported.sections[0].records).toHaveLength(1)
    expect(exported.sections[0].records[0]).toMatchObject({
      entityType: 'custom:tax_filing',
      fields: { filing_ref: 'VAT-2026-01' },
    })

    // Strict hard_delete blocks with both other_party and legal_retention (canFallbackAnonymize: true)
    const strictRes = await handler.eraseSubject!(
      {
        scope: { tenantId: TENANT_A, organizationId: ORG_A },
        subject: { kind: 'customers:person', id: TARGET_PERSON },
        lookup: {},
      },
      { dryRun: true, mode: 'hard_delete', fallbackToAnonymize: false },
    )
    expect(strictRes.blockers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ reason: 'other_party', canFallbackAnonymize: true }),
        expect.objectContaining({ reason: 'legal_retention', retainedUntil: '2027-01-01', canFallbackAnonymize: true }),
      ]),
    )

    // Fallback anonymize leaves shared_project untouched and reduces tax_filing to allowlist
    const fallbackRes = await handler.eraseSubject!(
      {
        scope: { tenantId: TENANT_A, organizationId: ORG_A },
        subject: { kind: 'customers:person', id: TARGET_PERSON },
        lookup: {},
      },
      { dryRun: false, mode: 'hard_delete', fallbackToAnonymize: true },
    )
    expect(fallbackRes.blockers).toEqual([])
    expect(fallbackRes.retained).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ reason: 'other_party', requiresRootRef: { kind: 'customers:person', id: TARGET_PERSON } }),
        expect.objectContaining({ reason: 'legal_retention', retainedUntil: '2027-01-01', requiresRootRef: { kind: 'customers:person', id: TARGET_PERSON } }),
      ]),
    )
    expect(state.storage.find((r) => r.id === 'row-shared-1')?.doc).toEqual({
      id: 'proj-1',
      contact_id: TARGET_PERSON,
      title: 'Joint Plan',
    })
    expect(state.storage.find((r) => r.id === 'row-tax-1')?.doc).toEqual({
      id: 'tax-1',
      buyer_id: TARGET_PERSON,
      filing_ref: 'VAT-2026-01',
    })
    expect(state.storage.find((r) => r.id === 'row-tax-1')?.anonymizedAt).toEqual(now)
  })
})

describe('resolveCustomEntityStorageGdprReturnDynamicPaths', () => {
  const now = new Date('2026-12-15T10:00:00.000Z')

  it('projects declared gdprReturnFieldKeys, omits undeclared classified entities, and flags unclassified rows unresolved', async () => {
    const state: MockFixtureState = {
      entities: [
        {
          entityId: 'custom:classified_return',
          tenantId: TENANT_A,
          organizationId: ORG_A,
          privacyPolicyJson: {
            classification: 'no_personal_data',
            reason: 'Reference catalog',
            gdprReturnFieldKeys: ['title', 'api_secret_token'],
          },
        },
        {
          entityId: 'custom:classified_omit',
          tenantId: TENANT_A,
          organizationId: ORG_A,
          privacyPolicyJson: {
            classification: 'no_personal_data',
            reason: 'Explicitly omit doc',
          },
        },
      ],
      defs: [
        {
          entityId: 'custom:classified_return',
          key: 'title',
          kind: 'text',
          tenantId: TENANT_A,
          organizationId: ORG_A,
          isActive: true,
          deletedAt: null,
          configJson: {},
          updatedAt: now,
        },
        {
          entityId: 'custom:classified_return',
          key: 'api_secret_token',
          kind: 'text',
          tenantId: TENANT_A,
          organizationId: ORG_A,
          isActive: true,
          deletedAt: null,
          configJson: {},
          updatedAt: now,
        },
      ],
      storage: [],
    }
    const { em } = createMockEm(state)

    const projected = await resolveCustomEntityStorageGdprReturnDynamicPaths({
      em,
      scope: { tenantId: TENANT_A, organizationId: ORG_A },
      row: { entity_type: 'custom:classified_return', organization_id: ORG_A },
    })
    expect(projected).toEqual({ allowNestedPaths: { doc: ['title'] } })

    const omitted = await resolveCustomEntityStorageGdprReturnDynamicPaths({
      em,
      scope: { tenantId: TENANT_A, organizationId: ORG_A },
      row: { entity_type: 'custom:classified_omit', organization_id: ORG_A },
    })
    expect(omitted).toBeNull()

    const unresolved = await resolveCustomEntityStorageGdprReturnDynamicPaths({
      em,
      scope: { tenantId: TENANT_A, organizationId: ORG_A },
      row: { entity_type: 'custom:unclassified_legacy', organization_id: ORG_A },
    })
    expect(unresolved).toEqual({
      unresolved: {
        target: 'entities:custom_entity_storage:custom:unclassified_legacy',
        reason: 'unclassified_custom_entity_doc',
      },
    })
  })

  it('resolves legacy cf: and cf_ keys when present in doc and honors org-level field tombstones', async () => {
    const state: MockFixtureState = {
      entities: [
        {
          entityId: 'custom:cf_prefixed',
          tenantId: TENANT_A,
          organizationId: null,
          privacyPolicyJson: {
            classification: 'no_personal_data',
            reason: 'Reference catalog',
            gdprReturnFieldKeys: ['title', 'summary', 'tombstoned_field'],
          },
        },
      ],
      defs: [
        {
          entityId: 'custom:cf_prefixed',
          key: 'title',
          kind: 'text',
          tenantId: TENANT_A,
          organizationId: null,
          isActive: true,
          deletedAt: null,
          configJson: {},
          updatedAt: now,
        },
        {
          entityId: 'custom:cf_prefixed',
          key: 'summary',
          kind: 'text',
          tenantId: TENANT_A,
          organizationId: null,
          isActive: true,
          deletedAt: null,
          configJson: {},
          updatedAt: now,
        },
        // Active at tenant scope, tombstoned in ORG_A
        {
          entityId: 'custom:cf_prefixed',
          key: 'tombstoned_field',
          kind: 'text',
          tenantId: TENANT_A,
          organizationId: null,
          isActive: true,
          deletedAt: null,
          configJson: {},
          updatedAt: now,
        },
        {
          entityId: 'custom:cf_prefixed',
          key: 'tombstoned_field',
          kind: 'text',
          tenantId: TENANT_A,
          organizationId: ORG_A,
          isActive: false,
          deletedAt: now,
          configJson: {},
          updatedAt: now,
        },
      ],
      storage: [],
    }
    const { em } = createMockEm(state)

    const orgAPaths = await resolveCustomEntityStorageGdprReturnDynamicPaths({
      em,
      scope: { tenantId: TENANT_A, organizationId: ORG_A },
      row: {
        entity_type: 'custom:cf_prefixed',
        organization_id: ORG_A,
        doc: { 'cf:title': 'DataEngine normalized', cf_summary: 'Legacy', tombstoned_field: 'Should omit in ORG_A' },
      },
    })
    expect(orgAPaths).toEqual({ allowNestedPaths: { doc: ['cf:title', 'cf_summary'] } })

    const orgBPaths = await resolveCustomEntityStorageGdprReturnDynamicPaths({
      em,
      scope: { tenantId: TENANT_A, organizationId: ORG_B },
      row: {
        entity_type: 'custom:cf_prefixed',
        organization_id: ORG_B,
        doc: { 'cf:title': 'Hello', tombstoned_field: 'Active in ORG_B' },
      },
    })
    expect(orgBPaths).toEqual({ allowNestedPaths: { doc: ['cf:title', 'summary', 'tombstoned_field'] } })
  })
})

describe('custom entity privacy review-finding regressions', () => {
  const now = new Date('2026-12-15T10:00:00.000Z')

  it('never deletes foreign UUIDs from doc, queues authoritative legal_retention reduction attachments, and invalidates per-org cache tags', async () => {
    const foreignAttId = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1'
    const legalOwnedAttId = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd2'
    const state: MockFixtureState = {
      entities: [
        {
          entityId: 'custom:user_note',
          tenantId: TENANT_A,
          organizationId: null,
          privacyPolicyJson: {
            classification: 'subject_owned',
            ownerSubjectKind: 'customers:person',
            ownerFieldKey: 'person_id',
            eraseMode: 'hard_delete',
          },
        },
        {
          entityId: 'custom:tax_archive',
          tenantId: TENANT_A,
          organizationId: null,
          privacyPolicyJson: {
            classification: 'legal_retention',
            reason: 'Statutory archive',
            ownerSubjectKind: 'customers:person',
            ownerFieldKey: 'person_id',
            retentionDays: 365,
            retainedFieldKeys: ['filing_ref'],
          },
        },
      ],
      defs: [
        {
          entityId: 'custom:user_note',
          key: 'person_id',
          kind: 'relation',
          tenantId: TENANT_A,
          organizationId: null,
          isActive: true,
          deletedAt: null,
          configJson: { relatedEntityId: 'customers:customer_entity', multi: false },
          updatedAt: now,
        },
        {
          entityId: 'custom:user_note',
          key: 'file_ref',
          kind: 'attachment',
          tenantId: TENANT_A,
          organizationId: null,
          isActive: true,
          deletedAt: null,
          configJson: {},
          updatedAt: now,
        },
        {
          entityId: 'custom:tax_archive',
          key: 'person_id',
          kind: 'relation',
          tenantId: TENANT_A,
          organizationId: null,
          isActive: true,
          deletedAt: null,
          configJson: { relatedEntityId: 'customers:customer_entity', multi: false },
          updatedAt: now,
        },
        {
          entityId: 'custom:tax_archive',
          key: 'filing_ref',
          kind: 'text',
          tenantId: TENANT_A,
          organizationId: null,
          isActive: true,
          deletedAt: null,
          configJson: {},
          updatedAt: now,
        },
        {
          entityId: 'custom:tax_archive',
          key: 'receipt_file',
          kind: 'attachment',
          tenantId: TENANT_A,
          organizationId: null,
          isActive: true,
          deletedAt: null,
          configJson: {},
          updatedAt: now,
        },
      ],
      storage: [
        {
          id: 'row-note-org-a',
          entityType: 'custom:user_note',
          entityId: 'note-a',
          tenantId: TENANT_A,
          organizationId: ORG_A,
          // Forged foreign attachment UUID in doc MUST NOT be deleted
          doc: { id: 'note-a', person_id: TARGET_PERSON, file_ref: foreignAttId },
          anonymizedAt: null,
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
        },
        {
          id: 'row-tax-org-b',
          entityType: 'custom:tax_archive',
          entityId: 'tax-b',
          tenantId: TENANT_A,
          organizationId: ORG_B,
          doc: { id: 'tax-b', person_id: TARGET_PERSON, filing_ref: 'VAT-1', receipt_file: legalOwnedAttId },
          anonymizedAt: null,
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
        },
      ],
    }

    const { em } = createMockEm(state)
    const deleteByTags = jest.fn(async () => undefined)
    // Authoritative attachment lookup returns ONLY the attachment actually owned by tax-b (NOT foreignAttId!)
    const listByRecordRefs = jest.fn(async () => [
      { attachmentId: legalOwnedAttId, entityId: 'custom:tax_archive', recordId: 'tax-b' },
      { attachmentId: foreignAttId, entityId: 'customers:customer_entity', recordId: CONTROL_PERSON },
    ])
    const handler = createEntitiesCustomRecordsPrivacyHandler(em, encryptionService, {
      now: () => now,
      cache: { deleteByTags } as any,
      attachmentService: { listByRecordRefs },
    })

    // Tenant-wide erasure (no organizationId in scope)
    const res = await handler.eraseSubject!(
      {
        scope: { tenantId: TENANT_A },
        subject: { kind: 'customers:person', id: TARGET_PERSON },
        lookup: {},
      },
      { dryRun: false, mode: 'hard_delete', fallbackToAnonymize: true },
    )

    expect(res.blockers).toEqual([])
    expect(res.deleted).toBe(1)
    expect(res.filesToDelete).toEqual([legalOwnedAttId])
    expect(res.filesToDelete).not.toContain(foreignAttId)

    // Tenant-wide erasure MUST invalidate collection tags for BOTH ORG_A and ORG_B (not just org=null!)
    expect(deleteByTags).toHaveBeenCalledTimes(1)
    const invalidatedTags = deleteByTags.mock.calls[0][0] as string[]
    expect(invalidatedTags.some((tag) => tag.includes(ORG_A))).toBe(true)
    expect(invalidatedTags.some((tag) => tag.includes(ORG_B))).toBe(true)
  })

  it('respects org-level tombstones and inactive overrides in loadScopedActiveCustomFieldDefs and blocks erasure', async () => {
    const state: MockFixtureState = {
      entities: [
        {
          entityId: 'custom:tenant_profile',
          tenantId: TENANT_A,
          organizationId: null,
          privacyPolicyJson: {
            classification: 'subject_owned',
            ownerSubjectKind: 'customers:person',
            ownerFieldKey: 'person_id',
            eraseMode: 'hard_delete',
          },
        },
      ],
      defs: [
        {
          entityId: 'custom:tenant_profile',
          key: 'person_id',
          kind: 'relation',
          tenantId: TENANT_A,
          organizationId: null,
          isActive: true,
          deletedAt: null,
          configJson: { relatedEntityId: 'customers:customer_entity', multi: false },
          updatedAt: now,
        },
        // Org A tombstones person_id
        {
          entityId: 'custom:tenant_profile',
          key: 'person_id',
          kind: 'relation',
          tenantId: TENANT_A,
          organizationId: ORG_A,
          isActive: false,
          deletedAt: now,
          configJson: { relatedEntityId: 'customers:customer_entity', multi: false },
          updatedAt: now,
        },
        // Org B marks person_id inactive (without deletedAt)
        {
          entityId: 'custom:tenant_profile',
          key: 'person_id',
          kind: 'relation',
          tenantId: TENANT_A,
          organizationId: ORG_B,
          isActive: false,
          deletedAt: null,
          configJson: { relatedEntityId: 'customers:customer_entity', multi: false },
          updatedAt: now,
        },
      ],
      storage: [
        {
          id: 'row-tombstoned-a',
          entityType: 'custom:tenant_profile',
          entityId: 'tp-a',
          tenantId: TENANT_A,
          organizationId: ORG_A,
          doc: { id: 'tp-a', person_id: TARGET_PERSON },
          anonymizedAt: null,
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
        },
      ],
    }

    const { em } = createMockEm(state)
    expect((await loadScopedActiveCustomFieldDefs(em, 'custom:tenant_profile', { tenantId: TENANT_A, organizationId: ORG_A })).has('person_id')).toBe(false)
    expect((await loadScopedActiveCustomFieldDefs(em, 'custom:tenant_profile', { tenantId: TENANT_A, organizationId: ORG_B })).has('person_id')).toBe(false)
    expect((await loadScopedActiveCustomFieldDefs(em, 'custom:tenant_profile', { tenantId: TENANT_A, organizationId: null })).has('person_id')).toBe(true)

    const handler = createEntitiesCustomRecordsPrivacyHandler(em, encryptionService, { now: () => now })
    const res = await handler.eraseSubject!(
      {
        scope: { tenantId: TENANT_A, organizationId: ORG_A },
        subject: { kind: 'customers:person', id: TARGET_PERSON },
        lookup: {},
      },
      { dryRun: true, mode: 'hard_delete' },
    )
    expect(res.blockers).toEqual([
      expect.objectContaining({
        reason: 'coverage_unknown',
        detailKey: 'entities.privacy.customEntities.invalidFieldRule',
      }),
    ])
  })

  it('consumes canonical subject-ID lookup on identifier-only calls and aborts on concurrent row disappearance', async () => {
    const state: MockFixtureState = {
      entities: [
        {
          entityId: 'custom:id_lookup_note',
          tenantId: TENANT_A,
          organizationId: ORG_A,
          privacyPolicyJson: {
            classification: 'subject_owned',
            ownerSubjectKind: 'customers:person',
            ownerFieldKey: 'person_id',
            eraseMode: 'hard_delete',
            exportFieldKeys: ['note'],
          },
        },
      ],
      defs: [
        {
          entityId: 'custom:id_lookup_note',
          key: 'person_id',
          kind: 'relation',
          tenantId: TENANT_A,
          organizationId: ORG_A,
          isActive: true,
          deletedAt: null,
          configJson: { relatedEntityId: 'customers:customer_entity', multi: false },
          updatedAt: now,
        },
        {
          entityId: 'custom:id_lookup_note',
          key: 'note',
          kind: 'text',
          tenantId: TENANT_A,
          organizationId: ORG_A,
          isActive: true,
          deletedAt: null,
          configJson: {},
          updatedAt: now,
        },
      ],
      storage: [
        {
          id: 'row-id-lookup',
          entityType: 'custom:id_lookup_note',
          entityId: 'id-note-1',
          tenantId: TENANT_A,
          organizationId: ORG_A,
          doc: { id: 'id-note-1', person_id: TARGET_PERSON, note: 'Matched by person_id' },
          anonymizedAt: null,
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
        },
      ],
    }

    const { em } = createMockEm(state)
    const handler = createEntitiesCustomRecordsPrivacyHandler(em, encryptionService, { now: () => now })

    // Identifier-only call with person_id matches and plans deletion
    const idPreview = await handler.eraseSubject!(
      {
        scope: { tenantId: TENANT_A, organizationId: ORG_A },
        lookup: { identifiers: [{ kind: 'person_id', value: TARGET_PERSON }] },
      },
      { dryRun: true, mode: 'hard_delete' },
    )
    expect(idPreview.deleted).toBe(1)

    // Simulate a concurrent writer deleting/moving the row between scan and nativeDelete
    ;(em.nativeDelete as jest.Mock).mockResolvedValueOnce(0)
    await expect(
      handler.eraseSubject!(
        {
          scope: { tenantId: TENANT_A, organizationId: ORG_A },
          lookup: { identifiers: [{ kind: 'person_id', value: TARGET_PERSON }] },
        },
        { dryRun: false, mode: 'hard_delete' },
      ),
    ).rejects.toThrow('changed concurrently during privacy erasure')
  })

  it('keeps surviving legal_retention rows with reduced.changed=false and owned attachment cleanup in anonymizedRefs so query_index re-indexes them, with org-scoped controls', async () => {
    const targetLegalAttId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1'
    const fullLegalAttId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee2'
    const hardDeleteAttId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee3'
    const crossOrgAttId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee4'
    const state: MockFixtureState = {
      entities: [
        {
          entityId: 'custom:tax_reduced',
          tenantId: TENANT_A,
          organizationId: null,
          privacyPolicyJson: {
            classification: 'legal_retention',
            reason: 'Statutory filing archive',
            ownerSubjectKind: 'customers:person',
            ownerFieldKey: 'person_id',
            retentionDays: 365,
            retainedFieldKeys: ['filing_ref'],
          },
        },
        {
          entityId: 'custom:tax_full_retain',
          tenantId: TENANT_A,
          organizationId: null,
          privacyPolicyJson: {
            classification: 'legal_retention',
            reason: 'Full statutory archive',
            ownerSubjectKind: 'customers:person',
            ownerFieldKey: 'person_id',
            retentionDays: 365,
          },
        },
        {
          entityId: 'custom:temp_note',
          tenantId: TENANT_A,
          organizationId: null,
          privacyPolicyJson: {
            classification: 'subject_owned',
            ownerSubjectKind: 'customers:person',
            ownerFieldKey: 'person_id',
            eraseMode: 'hard_delete',
          },
        },
      ],
      defs: [
        {
          entityId: 'custom:tax_reduced',
          key: 'person_id',
          kind: 'relation',
          tenantId: TENANT_A,
          organizationId: null,
          isActive: true,
          deletedAt: null,
          configJson: { relatedEntityId: 'customers:customer_entity', multi: false },
          updatedAt: now,
        },
        {
          entityId: 'custom:tax_reduced',
          key: 'filing_ref',
          kind: 'text',
          tenantId: TENANT_A,
          organizationId: null,
          isActive: true,
          deletedAt: null,
          configJson: {},
          updatedAt: now,
        },
        {
          entityId: 'custom:tax_full_retain',
          key: 'person_id',
          kind: 'relation',
          tenantId: TENANT_A,
          organizationId: null,
          isActive: true,
          deletedAt: null,
          configJson: { relatedEntityId: 'customers:customer_entity', multi: false },
          updatedAt: now,
        },
        {
          entityId: 'custom:temp_note',
          key: 'person_id',
          kind: 'relation',
          tenantId: TENANT_A,
          organizationId: null,
          isActive: true,
          deletedAt: null,
          configJson: { relatedEntityId: 'customers:customer_entity', multi: false },
          updatedAt: now,
        },
      ],
      storage: [
        // TARGET: legal_retention with retainedFieldKeys where doc already has ONLY retained fields (reduced.changed === false),
        // yet owns targetLegalAttId in ORG_A
        {
          id: 'row-legal-org-a',
          entityType: 'custom:tax_reduced',
          entityId: 'tax-shared-id',
          tenantId: TENANT_A,
          organizationId: ORG_A,
          doc: { id: 'tax-shared-id', person_id: TARGET_PERSON, filing_ref: 'VAT-A' },
          anonymizedAt: null,
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
        },
        // CONTROL 1: same entityType + recordId in ORG_B with reduced.changed === false and NO attachment -> must NOT be touched/reindexed
        {
          id: 'row-legal-org-b',
          entityType: 'custom:tax_reduced',
          entityId: 'tax-shared-id',
          tenantId: TENANT_A,
          organizationId: ORG_B,
          doc: { id: 'tax-shared-id', person_id: TARGET_PERSON, filing_ref: 'VAT-B' },
          anonymizedAt: null,
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
        },
        // CONTROL 2: full legal_retention (no retainedFieldKeys) with attachment -> attachment preserved, not touched
        {
          id: 'row-full-legal',
          entityType: 'custom:tax_full_retain',
          entityId: 'tax-full-1',
          tenantId: TENANT_A,
          organizationId: ORG_A,
          doc: { id: 'tax-full-1', person_id: TARGET_PERSON },
          anonymizedAt: null,
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
        },
        // CONTROL 3: subject_owned hard_delete row with owned attachment -> deleted without re-indexing
        {
          id: 'row-hard-delete',
          entityType: 'custom:temp_note',
          entityId: 'note-del-1',
          tenantId: TENANT_A,
          organizationId: ORG_A,
          doc: { id: 'note-del-1', person_id: TARGET_PERSON },
          anonymizedAt: null,
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
        },
      ],
    }

    const { em } = createMockEm(state)
    const listByRecordRefs = jest.fn(async () => [
      { attachmentId: targetLegalAttId, entityId: 'custom:tax_reduced', recordId: 'tax-shared-id', organizationId: ORG_A },
      // Cross-org attachment for note-del-1 (ORG_B) must be rejected because note-del-1 candidate is in ORG_A
      { attachmentId: crossOrgAttId, entityId: 'custom:temp_note', recordId: 'note-del-1', organizationId: ORG_B },
      { attachmentId: hardDeleteAttId, entityId: 'custom:temp_note', recordId: 'note-del-1', organizationId: ORG_A },
      // Unrequested attachment for full legal_retention must be rejected because tax-full-1 is not a candidate
      { attachmentId: fullLegalAttId, entityId: 'custom:tax_full_retain', recordId: 'tax-full-1', organizationId: ORG_A },
    ])
    const handler = createEntitiesCustomRecordsPrivacyHandler(em, encryptionService, {
      now: () => now,
      attachmentService: { listByRecordRefs },
    })

    const res = await handler.eraseSubject!(
      {
        scope: { tenantId: TENANT_A },
        subject: { kind: 'customers:person', id: TARGET_PERSON },
        lookup: {},
      },
      { dryRun: false, mode: 'hard_delete', fallbackToAnonymize: true },
    )

    // Only verified owned attachments for ORG_A legal-reduction + hard-delete rows are queued; cross-org and full-retention are excluded
    expect(res.filesToDelete).toEqual([targetLegalAttId, hardDeleteAttId].sort())
    expect(res.deletedRefs).toEqual([
      { entityType: 'custom:temp_note', recordId: 'note-del-1', organizationId: ORG_A },
    ])
    // Target surviving legal_retention row MUST be in BOTH touched and anonymizedRefs; sibling ORG_B row with no attachment MUST NOT
    expect(res.anonymizedRefs).toEqual([
      { entityType: 'custom:tax_reduced', recordId: 'tax-shared-id', organizationId: ORG_A },
    ])
    expect(res.touched).toEqual(
      expect.arrayContaining([
        { entityType: 'custom:temp_note', recordId: 'note-del-1', organizationId: ORG_A },
        { entityType: 'custom:tax_reduced', recordId: 'tax-shared-id', organizationId: ORG_A },
      ]),
    )
    expect(res.touched).toHaveLength(2)

    // Feed real eraseSubject output into query_index postErase -> surviving legal_retention row is re-upserted, hard-deleted row is NOT
    const markDeleted = jest.fn(async () => undefined)
    const upsertIndexRow = jest.fn(async () => undefined)
    const queryIndexHandler = createQueryIndexPrivacyHandler(em, { markDeleted, upsertIndexRow })
    const qiResult = await queryIndexHandler.postErase(
      {
        scope: { tenantId: TENANT_A },
        mode: 'hard_delete',
        subjects: [{ kind: 'customers:person', id: TARGET_PERSON }],
        touchedRefs: res.touched.map((r) => ({ ...r, organizationId: r.organizationId ?? null })),
        deletedRefs: (res.deletedRefs ?? []).map((r) => ({ ...r, organizationId: r.organizationId ?? null })),
        anonymizedRefs: (res.anonymizedRefs ?? []).map((r) => ({ ...r, organizationId: r.organizationId ?? null })),
        filesToDelete: res.filesToDelete,
      },
      { dryRun: false, mode: 'hard_delete' },
    )

    expect(qiResult.deleted).toBe(1)
    expect(qiResult.anonymized).toBe(1)
    expect(markDeleted).toHaveBeenCalledTimes(2)
    expect(upsertIndexRow).toHaveBeenCalledTimes(1)
    expect(upsertIndexRow).toHaveBeenCalledWith(
      em,
      expect.objectContaining({
        entityType: 'custom:tax_reduced',
        recordId: 'tax-shared-id',
        organizationId: ORG_A,
        tenantId: TENANT_A,
      }),
    )
  })
})
