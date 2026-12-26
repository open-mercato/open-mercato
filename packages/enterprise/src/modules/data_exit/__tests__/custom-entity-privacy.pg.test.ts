import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { asValue, createContainer } from 'awilix'
import { MikroORM } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { encryptWithAesGcm } from '@open-mercato/shared/lib/encryption/aes'
import { registerEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import { DefaultDataEngine } from '@open-mercato/shared/lib/data/engine'
import { registerModules, tryGetModules } from '@open-mercato/shared/lib/modules/registry'
import type { Module } from '@open-mercato/shared/modules/registry'
import {
  AiAgentRun,
  AiAgentRunStep,
  AiAgentRunToolCall,
  AiChatConversation,
  AiChatConversationParticipant,
  AiChatMessage,
  AiModerationFlag,
  AiPendingAction,
  AiTokenUsageEvent,
} from '@open-mercato/ai-assistant/modules/ai_assistant/data/entities'
import { createAiAssistantPrivacyHandler } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/privacy'
import aiAssistantPrivacy from '@open-mercato/ai-assistant/modules/ai_assistant/privacy'
import {
  Attachment,
  AttachmentDocumentExtraction,
  AttachmentDocumentSection,
  AttachmentPartition,
  AttachmentPrivacyCleanup,
} from '@open-mercato/core/modules/attachments/data/entities'
import attachmentsPrivacy from '@open-mercato/core/modules/attachments/privacy'
import { withUploadProvenance } from '@open-mercato/core/modules/attachments/lib/uploadProvenance'
import { DefaultAttachmentService } from '@open-mercato/core/modules/attachments/lib/attachment-service'
import { createAttachmentsPrivacyHandler } from '@open-mercato/core/modules/attachments/lib/privacy'
import { createQueryIndexPrivacyHandler } from '@open-mercato/core/modules/query_index/lib/privacy'
import queryIndexPrivacy from '@open-mercato/core/modules/query_index/privacy'
import {
  CustomEntity,
  CustomEntityStorage,
  CustomFieldDef,
  CustomFieldValue,
} from '@open-mercato/core/modules/entities/data/entities'
import entitiesDataExit from '@open-mercato/core/modules/entities/data-exit'
import entitiesPrivacy from '@open-mercato/core/modules/entities/privacy'
import { createEntitiesCustomRecordsPrivacyHandler } from '@open-mercato/core/modules/entities/lib/custom-entity-privacy-handler'
import { createEntitiesPrivacyHandler, createEntitiesPrivacyService } from '@open-mercato/core/modules/entities/lib/privacy'
import { installCustomEntitiesFromModules } from '@open-mercato/core/modules/entities/lib/install-from-ce'
import { Migration20261215120000_custom_entity_privacy_policy } from '@open-mercato/core/modules/entities/migrations/Migration20261215120000_custom_entity_privacy_policy'
import { Tenant } from '@open-mercato/core/modules/directory/data/entities'
import { DataExitRun, DataExitRunItem, type DataExitErasureCheckpoint } from '../data/entities'
import { createCustomFieldDecryptor } from '../lib/customFieldDecryptor'
import { buildDataExitPlan } from '../lib/planner'
import { executeDataExit } from '../lib/runExecutor'
import { beginErasureEffects, erasureOwnerReceiptTransaction } from '../lib/runStore'
import type { TableDescriptor } from '../lib/scope'
import { createEmSqlExecutor } from '../lib/sql'
import { executeSubjectErasure } from '../lib/subjectErasureExecutor'
import { previewSubjectErasure } from '../lib/subjectErasurePlanner'
import { buildSubjectPrivacyRegistry } from '../lib/subjectRegistry'
import type { SealedPart } from '../lib/zipPartWriter'
import { readZip } from './helpers/zip-reader'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

function readArchiveEntries(parts: readonly SealedPart[]): Map<string, Buffer> {
  const entries = new Map<string, Buffer>()
  for (const part of parts) {
    for (const entry of readZip(part.filePath)) {
      if (entry.name === 'README.txt') continue
      entries.set(entry.name, entry.data)
    }
  }
  return entries
}

describeWithPostgres('custom entity GDPR privacy classification and ownership (real PostgreSQL)', () => {
  let postgres: StartedTestContainer | undefined
  let orm: Awaited<ReturnType<typeof MikroORM.init>>
  const previousModules = tryGetModules()
  const tenantADek = Buffer.alloc(32, 41).toString('base64')
  const tenantBDek = Buffer.alloc(32, 42).toString('base64')
  let tenantA = ''
  let tenantB = ''

  const makeEncryptionService = () => ({
    isEnabled: () => true,
    getDek: async (tid: string) => {
      if (tid === tenantA) return { key: tenantADek, fetchedAt: Date.now() }
      if (tid === tenantB) return { key: tenantBDek, fetchedAt: Date.now() }
      return null
    },
    getReadDeks: async (tid: string) => {
      if (tid === tenantA) return [{ key: tenantADek, fetchedAt: Date.now() }]
      if (tid === tenantB) return [{ key: tenantBDek, fetchedAt: Date.now() }]
      return []
    },
    getWriteDek: async (tid: string) => {
      if (tid === tenantA) return { key: tenantADek, fetchedAt: Date.now() }
      if (tid === tenantB) return { key: tenantBDek, fetchedAt: Date.now() }
      return null
    },
    decryptEntityPayload: async (_entityId: string, row: Record<string, unknown>) => row,
  })

  beforeAll(async () => {
    registerEntityIds({})
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({
        POSTGRES_DB: 'custom_entity_privacy_pg_test',
        POSTGRES_USER: 'custom_entity_privacy_pg_test',
        POSTGRES_PASSWORD: 'custom_entity_privacy_pg_test',
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start()

    orm = await MikroORM.init({
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'custom_entity_privacy_pg_test',
      user: 'custom_entity_privacy_pg_test',
      password: 'custom_entity_privacy_pg_test',
      entities: [
        Tenant,
        AiChatConversation,
        AiChatMessage,
        AiChatConversationParticipant,
        AiPendingAction,
        AiTokenUsageEvent,
        AiModerationFlag,
        AiAgentRun,
        AiAgentRunStep,
        AiAgentRunToolCall,
        AttachmentPartition,
        Attachment,
        AttachmentPrivacyCleanup,
        AttachmentDocumentExtraction,
        AttachmentDocumentSection,
        CustomEntity,
        CustomEntityStorage,
        CustomFieldDef,
        CustomFieldValue,
        DataExitRun,
        DataExitRunItem,
      ],
    })
    await orm.schema.create()

    // Verify additive migration runs cleanly and idempotently (down -> up) on real Postgres
    const driver = orm.em.getDriver()
    const conn = orm.em.getConnection()
    const migration = new Migration20261215120000_custom_entity_privacy_policy(driver, orm.config)
    migration.reset()
    await migration.down()
    for (const stmt of migration.getQueries()) {
      if (typeof stmt === 'string') await conn.execute(stmt)
    }
    migration.reset()
    await migration.up()
    for (const stmt of migration.getQueries()) {
      if (typeof stmt === 'string') await conn.execute(stmt)
    }
  }, 120_000)

  afterAll(async () => {
    if (previousModules) {
      registerModules(previousModules)
    }
    await orm?.close(true)
    await postgres?.stop()
  })

  beforeEach(async () => {
    const em = orm.em.fork()
    await em.execute('truncate table ai_agent_run_tool_calls, ai_agent_run_steps, ai_agent_runs, ai_moderation_flags, ai_token_usage_events, ai_pending_actions, ai_chat_conversation_participants, ai_chat_messages, ai_chat_conversations, attachment_document_sections, attachment_document_extractions, attachment_privacy_cleanups, attachments, attachment_partitions, custom_entities_storage, custom_field_values, custom_field_defs, custom_entities, data_exit_run_items, data_exit_runs, tenants cascade')
    tenantA = randomUUID()
    tenantB = randomUUID()
    await em.execute(
      `insert into tenants (id, name, is_active, created_at, updated_at) values (?, 'Tenant A', true, now(), now()), (?, 'Tenant B', true, now(), now())`,
      [tenantA, tenantB],
    )
  })

  function buildRuntime(
    em: ReturnType<typeof orm.em.fork>,
    extraModules: Module[] = [],
    opts: {
      cache?: { deleteByTags: jest.Mock }
      includeAttachments?: boolean
    } = {},
  ) {
    const encryptionService = makeEncryptionService()
    const deletedStoragePaths: Array<{ partitionCode: string; storagePath: string }> = []
    const storageDriver = {
      key: 'local',
      store: async () => ({ storagePath: 'unused' }),
      read: async () => ({ buffer: Buffer.from('bytes'), contentType: 'application/octet-stream' }),
      delete: async (partitionCode: string, storagePath: string) => {
        deletedStoragePaths.push({ partitionCode, storagePath })
      },
      deleteStrict: async (partitionCode: string, storagePath: string) => {
        deletedStoragePaths.push({ partitionCode, storagePath })
      },
    }
    const attachmentService = new DefaultAttachmentService(em, {
      resolveForPartition: async () => storageDriver,
      resolveForAttachment: () => storageDriver,
    } as any)
    const attachmentsPrivacyHandler = createAttachmentsPrivacyHandler(attachmentService)
    const entitiesPrivacyService = createEntitiesPrivacyService(em, encryptionService as any)
    const entitiesPrivacyHandler = createEntitiesPrivacyHandler(em, entitiesPrivacyService, encryptionService as any)
    const entitiesCustomRecordsPrivacyHandler = createEntitiesCustomRecordsPrivacyHandler(em, encryptionService as any, {
      cache: opts.cache as any,
      attachmentService,
    })
    const container = createContainer()
    container.register({
      em: asValue(em),
      tenantEncryptionService: asValue(encryptionService),
      attachmentService: asValue(attachmentService),
      attachmentsPrivacyHandler: asValue(attachmentsPrivacyHandler),
      entitiesPrivacyService: asValue(entitiesPrivacyService),
      entitiesPrivacyHandler: asValue(entitiesPrivacyHandler),
      entitiesCustomRecordsPrivacyHandler: asValue(entitiesCustomRecordsPrivacyHandler),
    })
    const modules: Module[] = [
      { id: 'entities', privacy: entitiesPrivacy, dataExit: entitiesDataExit },
      ...(opts.includeAttachments ? [{ id: 'attachments', privacy: attachmentsPrivacy }] : []),
      ...extraModules,
    ]
    const registry = buildSubjectPrivacyRegistry(modules, undefined, {
      activeTables: [
        { tableName: 'custom_entities', moduleId: 'entities' },
        { tableName: 'custom_entities_storage', moduleId: 'entities' },
        { tableName: 'custom_field_defs', moduleId: 'entities' },
        { tableName: 'custom_field_values', moduleId: 'entities' },
        ...(opts.includeAttachments
          ? [
              { tableName: 'attachments', moduleId: 'attachments' },
              { tableName: 'attachment_document_extractions', moduleId: 'attachments' },
              { tableName: 'attachment_document_sections', moduleId: 'attachments' },
              { tableName: 'attachment_privacy_cleanups', moduleId: 'attachments' },
            ]
          : []),
      ],
    })
    return {
      container,
      registry,
      encryptionService,
      entitiesCustomRecordsPrivacyHandler,
      attachmentService,
      attachmentsPrivacyHandler,
      deletedStoragePaths,
    }
  }

  async function createErasureRun(
    em: ReturnType<typeof orm.em.fork>,
    params: {
      tenantId: string
      organizationId: string | null
      kind: 'subject_anonymize' | 'subject_delete'
      policy: 'strict' | 'fallback_anonymize'
      planDigest: string
      subject: { kind: string; id: string }
    },
  ) {
    const leaseId = randomUUID()
    const run = em.create(DataExitRun, {
      tenantId: params.tenantId,
      organizationId: params.organizationId,
      leaseId,
      kind: params.kind,
      status: 'running',
      erasurePolicy: params.policy,
      planHash: params.planDigest,
      mode: 'plain',
      partSizeBytes: '1048576',
      requestedByUserId: randomUUID(),
    })
    await em.flush()
    const checkpoint: DataExitErasureCheckpoint = {
      version: 1,
      via: 'api',
      domainEffectsCommitted: false,
      lockedSubjects: [],
      escalatedSubjects: [],
      touchedRefs: [],
      deletedRefs: [],
      anonymizedRefs: [],
      filesToDelete: [],
      receiptWatermark: 0,
      cleanupWatermark: 0,
    }
    return { run, leaseId, checkpoint }
  }

  it('covers target/control erasure, EAV post_erase cleanup, receipt replay, and normal DataEngine CRUD preservation', async () => {
    const em = orm.em.fork()
    const orgA = randomUUID()
    const orgB = randomUUID()
    const targetPerson = randomUUID()
    const controlPerson = randomUUID()
    const attachmentId = randomUUID()
    const { container, registry, encryptionService, entitiesCustomRecordsPrivacyHandler } = buildRuntime(em)

    // Register two subject_owned entities (hard_delete + anonymize) and their field definitions
    const prefEntity = em.create(CustomEntity, {
      entityId: 'custom:member_pref',
      label: 'Member Pref',
      tenantId: tenantA,
      organizationId: orgA,
      isActive: true,
      showInSidebar: false,
      accessRestricted: false,
      privacyPolicyJson: {
        classification: 'subject_owned',
        ownerSubjectKind: 'customers:person',
        ownerFieldKey: 'person_id',
        eraseMode: 'hard_delete',
        exportFieldKeys: ['pref_note'],
        gdprReturnFieldKeys: ['pref_note'],
      },
    })
    const surveyEntity = em.create(CustomEntity, {
      entityId: 'custom:member_survey',
      label: 'Member Survey',
      tenantId: tenantA,
      organizationId: orgA,
      isActive: true,
      showInSidebar: false,
      accessRestricted: false,
      privacyPolicyJson: {
        classification: 'subject_owned',
        ownerSubjectKind: 'customers:person',
        ownerFieldKey: 'person_id',
        eraseMode: 'anonymize',
        exportFieldKeys: ['feedback', 'bucket'],
        retainedFieldKeys: ['bucket'],
      },
    })
    em.persist([
      prefEntity,
      surveyEntity,
      em.create(CustomFieldDef, {
        entityId: 'custom:member_pref',
        key: 'person_id',
        kind: 'relation',
        tenantId: tenantA,
        organizationId: orgA,
        configJson: { relatedEntityId: 'customers:customer_entity', multi: false },
        isActive: true,
      }),
      em.create(CustomFieldDef, {
        entityId: 'custom:member_pref',
        key: 'pref_note',
        kind: 'text',
        tenantId: tenantA,
        organizationId: orgA,
        configJson: { encrypted: true },
        isActive: true,
      }),
      em.create(CustomFieldDef, {
        entityId: 'custom:member_pref',
        key: 'attachment_ref',
        kind: 'attachment',
        tenantId: tenantA,
        organizationId: orgA,
        configJson: {},
        isActive: true,
      }),
      em.create(CustomFieldDef, {
        entityId: 'custom:member_survey',
        key: 'person_id',
        kind: 'relation',
        tenantId: tenantA,
        organizationId: orgA,
        configJson: { relatedEntityId: 'customers:customer_entity', multi: false },
        isActive: true,
      }),
      em.create(CustomFieldDef, {
        entityId: 'custom:member_survey',
        key: 'feedback',
        kind: 'multiline',
        tenantId: tenantA,
        organizationId: orgA,
        configJson: {},
        isActive: true,
      }),
      em.create(CustomFieldDef, {
        entityId: 'custom:member_survey',
        key: 'bucket',
        kind: 'text',
        tenantId: tenantA,
        organizationId: orgA,
        configJson: {},
        isActive: true,
      }),
    ])
    await em.flush()

    // Normal CRUD via DefaultDataEngine must continue working seamlessly
    const dataEngine = new DefaultDataEngine(em, container as any)
    const createdPref = await dataEngine.createCustomEntityRecord({
      entityId: 'custom:member_pref',
      tenantId: tenantA,
      organizationId: orgA,
      values: {
        person_id: targetPerson,
        pref_note: encryptWithAesGcm('Encrypted target pref', tenantADek).value,
        attachment_ref: attachmentId,
      },
      notify: false,
    })
    await dataEngine.updateCustomEntityRecord({
      entityId: 'custom:member_pref',
      recordId: createdPref.id,
      tenantId: tenantA,
      organizationId: orgA,
      values: { pref_note: encryptWithAesGcm('Updated target pref', tenantADek).value },
      notify: false,
    })
    const createdControlPref = await dataEngine.createCustomEntityRecord({
      entityId: 'custom:member_pref',
      tenantId: tenantA,
      organizationId: orgA,
      values: { person_id: controlPerson, pref_note: 'Control pref stays' },
      notify: false,
    })
    const createdSurvey = await dataEngine.createCustomEntityRecord({
      entityId: 'custom:member_survey',
      tenantId: tenantA,
      organizationId: orgA,
      values: { person_id: targetPerson, feedback: 'Sensitive target feedback', bucket: 'q4' },
      notify: false,
    })
    // Cross-org row for the SAME targetPerson in orgB must stay untouched by orgA run
    const orgBPref = em.create(CustomEntityStorage, {
      entityType: 'custom:member_pref',
      entityId: randomUUID(),
      tenantId: tenantA,
      organizationId: orgB,
      doc: { id: 'org-b', person_id: targetPerson, pref_note: 'Org B record stays' },
    })
    // Authoritatively owned attachment bound to createdPref
    const ownedAttachment = em.create(Attachment, {
      id: attachmentId,
      entityId: 'custom:member_pref',
      recordId: createdPref.id,
      tenantId: tenantA,
      organizationId: orgA,
      partitionCode: 'privateAttachments',
      fileName: 'pref-doc.pdf',
      mimeType: 'application/pdf',
      fileSize: 128,
      storagePath: `tenant_${tenantA}/org_${orgA}/pref-doc.pdf`,
      url: `/api/attachments/file/${attachmentId}`,
      storageMetadata: { assignments: [{ type: 'custom:member_pref', id: createdPref.id }] },
    })
    // Backcompat EAV value row for target's custom entity record must be purged by post_erase
    const targetEav = em.create(CustomFieldValue, {
      entityId: 'custom:member_pref',
      recordId: createdPref.id,
      tenantId: tenantA,
      organizationId: orgA,
      fieldKey: 'pref_note',
      valueText: 'EAV backcompat copy',
    })
    em.persist([orgBPref, ownedAttachment, targetEav])
    await em.flush()

    // Verify subject count & export before erasure
    const counted = await entitiesCustomRecordsPrivacyHandler.countSubject!({
      scope: { tenantId: tenantA, organizationId: orgA },
      subject: { kind: 'customers:person', id: targetPerson },
      lookup: {},
    })
    expect(counted.sections).toEqual([{ key: 'custom_entity_records', records: 2 }])

    const exported = await entitiesCustomRecordsPrivacyHandler.exportSubject({
      scope: { tenantId: tenantA, organizationId: orgA },
      subject: { kind: 'customers:person', id: targetPerson },
      lookup: {},
    })
    expect(exported.sections[0].records).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: createdPref.id, fields: { pref_note: 'Updated target pref' } }),
        expect.objectContaining({ id: createdSurvey.id, fields: { feedback: 'Sensitive target feedback', bucket: 'q4' } }),
      ]),
    )
    expect(JSON.stringify(exported)).not.toContain('Control pref stays')
    expect(JSON.stringify(exported)).not.toContain('Org B record stays')

    // Preview + Execute fallback_anonymize with real transactional receipts
    const preview = await previewSubjectErasure(
      { container, registry },
      {
        scope: { tenantId: tenantA, organizationId: orgA },
        actorUserId: randomUUID(),
        mode: 'hard_delete',
        hardDeletePolicy: 'fallback_anonymize',
        target: { subjects: [{ kind: 'customers:person', id: targetPerson }] },
      },
    )
    expect(preview.canApply).toBe(true)
    expect(preview.blockers).toEqual([])

    const { run, leaseId } = await createErasureRun(em, {
      tenantId: tenantA,
      organizationId: orgA,
      kind: 'subject_delete',
      policy: 'fallback_anonymize',
      planDigest: preview.planDigest,
      subject: { kind: 'customers:person', id: targetPerson },
    })

    const execution = await executeSubjectErasure(
      {
        run,
        subjectRequest: {
          identifiers: [],
          subjects: [{ kind: 'customers:person', id: targetPerson, maskedLabel: 'Target' }],
        },
        registry,
      },
      {
        container,
        beginEffects: (cp) => beginErasureEffects(em, run.id, cp, leaseId),
        ownerReceiptTransaction: (receiptId) => erasureOwnerReceiptTransaction(em, run.id, leaseId, receiptId),
      },
    )
    expect(execution.status).toBe('completed')
    expect(execution.totals.deleted).toBe(2) // 1 custom_entities_storage + 1 EAV custom_field_value
    expect(execution.totals.anonymized).toBe(1) // 1 survey anonymized in place
    expect(execution.checkpoint.filesToDelete).toEqual([attachmentId])

    // Verify DB state directly
    const freshEm = orm.em.fork()
    expect(await freshEm.findOne(CustomEntityStorage, { entityId: createdPref.id, tenantId: tenantA })).toBeNull()
    expect(await freshEm.findOne(CustomFieldValue, { recordId: createdPref.id, tenantId: tenantA })).toBeNull()
    const anonSurvey = await freshEm.findOne(CustomEntityStorage, { entityId: createdSurvey.id, tenantId: tenantA })
    expect(anonSurvey?.doc).toEqual({ id: createdSurvey.id, bucket: 'q4' })
    expect(anonSurvey?.anonymizedAt).toBeInstanceOf(Date)
    expect(await freshEm.findOne(CustomEntityStorage, { entityId: createdControlPref.id, tenantId: tenantA })).not.toBeNull()
    expect(await freshEm.findOne(CustomEntityStorage, { id: orgBPref.id })).not.toBeNull()

    // Verify receipt replay (calling the same receiptId again returns cached result without re-mutating)
    const replay = await entitiesCustomRecordsPrivacyHandler.eraseSubject!(
      {
        scope: { tenantId: tenantA, organizationId: orgA },
        subject: { kind: 'customers:person', id: targetPerson },
        lookup: {},
      },
      {
        dryRun: false,
        mode: 'hard_delete',
        fallbackToAnonymize: true,
        execution: {
          runId: run.id,
          receiptId: `${run.id}:entities.custom_entity_records:customers:person:${targetPerson}`,
          leaseToken: leaseId,
          withReceipt: erasureOwnerReceiptTransaction(
            freshEm,
            run.id,
            leaseId,
            `${run.id}:entities.custom_entity_records:customers:person:${targetPerson}`,
          ),
        },
      },
    )
    expect(replay.deleted).toBe(1)
    expect(replay.anonymized).toBe(1)
    expect(encryptionService).toBeDefined()
  })

  it('blocks existing unclassified rows, handles stale TOCTOU drift, and recovers cleanly on retry after classification', async () => {
    const em = orm.em.fork()
    const orgA = randomUUID()
    const targetPerson = randomUUID()
    const { container, registry } = buildRuntime(em)

    // 1. Clean preview passes when storage is empty
    const initialPreview = await previewSubjectErasure(
      { container, registry },
      {
        scope: { tenantId: tenantA, organizationId: orgA },
        actorUserId: randomUUID(),
        mode: 'hard_delete',
        hardDeletePolicy: 'strict',
        target: { subjects: [{ kind: 'customers:person', id: targetPerson }] },
      },
    )
    expect(initialPreview.canApply).toBe(true)

    // 2. TOCTOU drift: an unclassified custom entity row is inserted AFTER preview, BEFORE worker execution
    const stray = em.create(CustomEntityStorage, {
      entityType: 'custom:unclassified_legacy',
      entityId: randomUUID(),
      tenantId: tenantA,
      organizationId: orgA,
      doc: { id: 'legacy-1', note: 'Unknown ownership' },
    })
    em.persist(stray)
    await em.flush()

    const { run, leaseId } = await createErasureRun(em, {
      tenantId: tenantA,
      organizationId: orgA,
      kind: 'subject_delete',
      policy: 'strict',
      planDigest: initialPreview.planDigest,
      subject: { kind: 'customers:person', id: targetPerson },
    })

    const refused = await executeSubjectErasure(
      {
        run,
        subjectRequest: {
          identifiers: [],
          subjects: [{ kind: 'customers:person', id: targetPerson, maskedLabel: 'Target' }],
        },
        registry,
      },
      {
        container,
        beginEffects: (cp) => beginErasureEffects(em, run.id, cp, leaseId),
        ownerReceiptTransaction: (receiptId) => erasureOwnerReceiptTransaction(em, run.id, leaseId, receiptId),
      },
    )
    expect(refused.status).toBe('refused')
    expect(refused.errorCode).toBe('coverage_unknown')
    expect(refused.blockers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          table: 'custom_entities_storage',
          reason: 'coverage_unknown',
          canFallbackAnonymize: false,
        }),
      ]),
    )

    // 3. Operator classifies the custom entity as no_personal_data -> fresh preview & execution succeed
    em.persist(
      em.create(CustomEntity, {
        entityId: 'custom:unclassified_legacy',
        label: 'Classified Reference',
        tenantId: tenantA,
        organizationId: orgA,
        isActive: true,
        showInSidebar: false,
        accessRestricted: false,
        privacyPolicyJson: {
          classification: 'no_personal_data',
          reason: 'Confirmed reference fixture',
        },
      }),
    )
    await em.flush()

    const retryPreview = await previewSubjectErasure(
      { container, registry },
      {
        scope: { tenantId: tenantA, organizationId: orgA },
        actorUserId: randomUUID(),
        mode: 'hard_delete',
        hardDeletePolicy: 'strict',
        target: { subjects: [{ kind: 'customers:person', id: targetPerson }] },
      },
    )
    expect(retryPreview.canApply).toBe(true)

    const { run: retryRun, leaseId: retryLease } = await createErasureRun(em, {
      tenantId: tenantA,
      organizationId: orgA,
      kind: 'subject_delete',
      policy: 'strict',
      planDigest: retryPreview.planDigest,
      subject: { kind: 'customers:person', id: targetPerson },
    })
    const completed = await executeSubjectErasure(
      {
        run: retryRun,
        subjectRequest: {
          identifiers: [],
          subjects: [{ kind: 'customers:person', id: targetPerson, maskedLabel: 'Target' }],
        },
        registry,
      },
      {
        container,
        beginEffects: (cp) => beginErasureEffects(em, retryRun.id, cp, retryLease),
        ownerReceiptTransaction: (receiptId) => erasureOwnerReceiptTransaction(em, retryRun.id, retryLease, receiptId),
      },
    )
    expect(completed.status).toBe('completed')
  })

  it('installs example:calendar_entity no_personal_data classification from ce.ts and verifies gdpr_return vs standard export parity', async () => {
    const em = orm.em.fork()
    const orgA = randomUUID()
    const orgB = randomUUID()
    const targetPerson = randomUUID()

    const exampleCeModule = {
      id: 'example',
      customEntities: [
        {
          id: 'example:calendar_entity',
          label: 'Calendar Entity',
          showInSidebar: true,
          privacy: {
            classification: 'no_personal_data',
            reason: 'Seeded example calendar reference fixtures with no personal data',
            gdprReturnFieldKeys: ['title', 'when'],
          },
        },
      ],
      customFieldSets: [
        {
          entity: 'example:calendar_entity',
          fields: [
            { key: 'title', kind: 'text' },
            { key: 'when', kind: 'text' },
            { key: 'notes', kind: 'multiline' },
          ],
        },
      ],
    } as unknown as Module

    registerModules([exampleCeModule])
    const installed = await installCustomEntitiesFromModules(em, null, {
      tenantIds: [tenantA],
      entityIds: ['example:calendar_entity'],
      includeGlobal: false,
    })
    expect(installed.synchronized).toBe(1)

    // Seed classified calendar fixture in orgA, plus an unclassified custom entity in orgA, plus foreign orgB row
    const calId = randomUUID()
    const legacyId = randomUUID()
    const foreignCalId = randomUUID()
    em.persist([
      em.create(CustomEntityStorage, {
        entityType: 'example:calendar_entity',
        entityId: calId,
        tenantId: tenantA,
        organizationId: orgA,
        doc: { id: calId, title: 'Quarterly Sync', when: '2026-12-20', notes: 'OMIT_UNDECLARED_NOTE' },
      }),
      em.create(CustomEntityStorage, {
        entityType: 'example:calendar_entity',
        entityId: foreignCalId,
        tenantId: tenantA,
        organizationId: orgB,
        doc: { id: foreignCalId, title: 'ORG_B_SECRET_MEETING', when: '2026-12-21' },
      }),
    ])
    await em.flush()

    // Erasure preview passes cleanly with seeded example:calendar_entity rows!
    const { container, registry, encryptionService } = buildRuntime(em)
    const preview = await previewSubjectErasure(
      { container, registry },
      {
        scope: { tenantId: tenantA, organizationId: orgA },
        actorUserId: randomUUID(),
        mode: 'hard_delete',
        hardDeletePolicy: 'strict',
        target: { subjects: [{ kind: 'customers:person', id: targetPerson }] },
      },
    )
    expect(preview.canApply).toBe(true)

    const storageTable: TableDescriptor = {
      entityId: 'entities:custom_entity_storage',
      moduleId: 'entities',
      tableName: 'custom_entities_storage',
      columns: ['id', 'entity_type', 'entity_id', 'organization_id', 'tenant_id', 'doc', 'anonymized_at', 'created_at', 'updated_at', 'deleted_at'],
      primaryKey: ['id'],
      relations: [],
    }
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ce-privacy-pg-ws-'))
    try {
      const exec = createEmSqlExecutor(em)
      const decrypt = createCustomFieldDecryptor(em, encryptionService as any)

      // 1. Standard export preserves full doc export parity (isolated to orgA)
      const standardPlan = buildDataExitPlan({
        tables: [storageTable],
        declarations: [{ moduleId: 'entities', ...entitiesDataExit }],
        scope: { tenantId: tenantA, organizationId: orgA },
        profile: 'standard',
      })
      const standardParts: SealedPart[] = []
      const standardRes = await executeDataExit(
        {
          runId: randomUUID(),
          scope: { tenantId: tenantA, organizationId: orgA },
          mode: 'plain',
          profile: 'standard',
          includeFiles: false,
          partSizeBytes: 1024 * 1024,
          plan: standardPlan,
          workspaceDir: workspace,
        },
        {
          em,
          exec,
          decrypt,
          strategyContext: () => ({} as any),
          onSeal: async (part) => {
            const copy = path.join(workspace, `std-${part.fileName}`)
            fs.copyFileSync(part.filePath, copy)
            standardParts.push({ ...part, filePath: copy })
          },
        },
      )
      expect(standardRes.status).toBe('completed')
      const stdEntries = readArchiveEntries(standardParts)
      const stdJsonl = stdEntries.get('modules/entities/custom_entity_storage.jsonl')?.toString('utf8') ?? ''
      expect(stdJsonl).toContain('Quarterly Sync')
      expect(stdJsonl).toContain('OMIT_UNDECLARED_NOTE')
      expect(stdJsonl).not.toContain('ORG_B_SECRET_MEETING')

      // 2. GDPR return with ONLY classified example:calendar_entity projects declared fields cleanly (status='completed', 0 unresolved)
      const gdprPlan = buildDataExitPlan({
        tables: [storageTable],
        declarations: [{ moduleId: 'entities', ...entitiesDataExit }],
        scope: { tenantId: tenantA, organizationId: orgA },
        profile: 'gdpr_return',
      })
      const cleanParts: SealedPart[] = []
      const cleanRes = await executeDataExit(
        {
          runId: randomUUID(),
          scope: { tenantId: tenantA, organizationId: orgA },
          mode: 'plain',
          profile: 'gdpr_return',
          includeFiles: false,
          partSizeBytes: 1024 * 1024,
          plan: gdprPlan,
          workspaceDir: workspace,
        },
        {
          em,
          exec,
          decrypt,
          strategyContext: () => ({} as any),
          onSeal: async (part) => {
            const copy = path.join(workspace, `gdpr-clean-${part.fileName}`)
            fs.copyFileSync(part.filePath, copy)
            cleanParts.push({ ...part, filePath: copy })
          },
        },
      )
      expect(cleanRes.status).toBe('completed')
      expect(cleanRes.manifest?.unresolvedSources).toEqual([])
      const cleanEntries = readArchiveEntries(cleanParts)
      const cleanJsonl = cleanEntries.get('modules/entities/custom_entity_storage.jsonl')?.toString('utf8') ?? ''
      expect(cleanJsonl).toContain('Quarterly Sync')
      expect(cleanJsonl).toContain('2026-12-20')
      expect(cleanJsonl).not.toContain('OMIT_UNDECLARED_NOTE')
      expect(cleanJsonl).not.toContain('ORG_B_SECRET_MEETING')

      // 3. Adding an unclassified custom entity row causes gdpr_return to omit its doc AND report unresolved (incomplete)
      em.persist(
        em.create(CustomEntityStorage, {
          entityType: 'custom:unclassified_doc',
          entityId: legacyId,
          tenantId: tenantA,
          organizationId: orgA,
          doc: { id: legacyId, secretField: 'MUST_NOT_LEAK_UNCLASSIFIED' },
        }),
      )
      await em.flush()

      const unresolvedParts: SealedPart[] = []
      const unresolvedRes = await executeDataExit(
        {
          runId: randomUUID(),
          scope: { tenantId: tenantA, organizationId: orgA },
          mode: 'plain',
          profile: 'gdpr_return',
          includeFiles: false,
          partSizeBytes: 1024 * 1024,
          plan: gdprPlan,
          workspaceDir: workspace,
        },
        {
          em,
          exec,
          decrypt,
          strategyContext: () => ({} as any),
          onSeal: async (part) => {
            const copy = path.join(workspace, `gdpr-unres-${part.fileName}`)
            fs.copyFileSync(part.filePath, copy)
            unresolvedParts.push({ ...part, filePath: copy })
          },
        },
      )
      expect(unresolvedRes.status).toBe('incomplete')
      expect(unresolvedRes.manifest?.unresolvedSources).toEqual([
        {
          kind: 'entity_projection',
          moduleId: 'entities',
          target: 'entities:custom_entity_storage:custom:unclassified_doc',
          reason: 'unclassified_custom_entity_doc',
        },
      ])
      const unresEntries = readArchiveEntries(unresolvedParts)
      const unresJsonl = unresEntries.get('modules/entities/custom_entity_storage.jsonl')?.toString('utf8') ?? ''
      expect(unresJsonl).not.toContain('MUST_NOT_LEAK_UNCLASSIFIED')
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true })
    }
  })

  it('enforces shared/legal_retention/mixed-party/undecryptable refusals and cross-tenant isolation on real PostgreSQL', async () => {
    const em = orm.em.fork()
    const orgA = randomUUID()
    const orgTenantB = randomUUID()
    const targetPerson = randomUUID()
    const otherUser = randomUUID()
    const wrongKey = Buffer.alloc(32, 99).toString('base64')
    const { container, registry } = buildRuntime(em)

    // Seed Tenant B unclassified row and Tenant B subject_owned row for the same UUID -> must NEVER affect Tenant A!
    em.persist([
      em.create(CustomEntityStorage, {
        entityType: 'custom:tenant_b_unclassified',
        entityId: randomUUID(),
        tenantId: tenantB,
        organizationId: orgTenantB,
        doc: { id: 'tb-1', note: 'Tenant B secret' },
      }),
      // Shared work product (linked) + legal_retention (linked) in Tenant A
      em.create(CustomEntity, {
        entityId: 'custom:shared_case',
        label: 'Shared Case',
        tenantId: tenantA,
        organizationId: orgA,
        isActive: true,
        showInSidebar: false,
        accessRestricted: false,
        privacyPolicyJson: {
          classification: 'shared_or_work_product',
          reason: 'Shared case file',
          ownerSubjectKind: 'customers:person',
          ownerFieldKey: 'contact_id',
        },
      }),
      em.create(CustomFieldDef, {
        entityId: 'custom:shared_case',
        key: 'contact_id',
        kind: 'relation',
        tenantId: tenantA,
        organizationId: orgA,
        configJson: { relatedEntityId: 'customers:customer_entity', multi: false },
        isActive: true,
      }),
      em.create(CustomEntity, {
        entityId: 'custom:statutory_contract',
        label: 'Statutory Contract',
        tenantId: tenantA,
        organizationId: orgA,
        isActive: true,
        showInSidebar: false,
        accessRestricted: false,
        privacyPolicyJson: {
          classification: 'legal_retention',
          reason: 'Statutory tax retention',
          ownerSubjectKind: 'customers:person',
          ownerFieldKey: 'buyer_id',
          retentionDays: 365,
          retainedFieldKeys: ['contract_no'],
        },
      }),
      em.create(CustomFieldDef, {
        entityId: 'custom:statutory_contract',
        key: 'buyer_id',
        kind: 'relation',
        tenantId: tenantA,
        organizationId: orgA,
        configJson: { relatedEntityId: 'customers:customer_entity', multi: false },
        isActive: true,
      }),
      em.create(CustomFieldDef, {
        entityId: 'custom:statutory_contract',
        key: 'contract_no',
        kind: 'text',
        tenantId: tenantA,
        organizationId: orgA,
        configJson: {},
        isActive: true,
      }),
      em.create(CustomFieldDef, {
        entityId: 'custom:statutory_contract',
        key: 'buyer_notes',
        kind: 'multiline',
        tenantId: tenantA,
        organizationId: orgA,
        configJson: {},
        isActive: true,
      }),
      em.create(CustomEntityStorage, {
        entityType: 'custom:shared_case',
        entityId: 'shared-1',
        tenantId: tenantA,
        organizationId: orgA,
        doc: { id: 'shared-1', contact_id: targetPerson, title: 'Joint Review' },
      }),
      em.create(CustomEntityStorage, {
        entityType: 'custom:statutory_contract',
        entityId: 'contract-1',
        tenantId: tenantA,
        organizationId: orgA,
        doc: { id: 'contract-1', buyer_id: targetPerson, contract_no: 'CTR-2026', buyer_notes: 'Personal notes' },
      }),
    ])
    await em.flush()

    // Strict hard_delete blocks with other_party + legal_retention (both canFallbackAnonymize: true) and ZERO Tenant B interference
    const strictPreview = await previewSubjectErasure(
      { container, registry },
      {
        scope: { tenantId: tenantA, organizationId: orgA },
        actorUserId: randomUUID(),
        mode: 'hard_delete',
        hardDeletePolicy: 'strict',
        target: { subjects: [{ kind: 'customers:person', id: targetPerson }] },
      },
    )
    expect(strictPreview.canApply).toBe(false)
    expect(strictPreview.blockers.some((b) => b.reason === 'coverage_unknown')).toBe(false)
    expect(strictPreview.blockers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ reason: 'other_party', canFallbackAnonymize: true }),
        expect.objectContaining({ reason: 'legal_retention', canFallbackAnonymize: true }),
      ]),
    )

    // Fallback anonymize succeeds: shared_case intact, statutory_contract reduced to allowlist
    const fallbackPreview = await previewSubjectErasure(
      { container, registry },
      {
        scope: { tenantId: tenantA, organizationId: orgA },
        actorUserId: randomUUID(),
        mode: 'hard_delete',
        hardDeletePolicy: 'fallback_anonymize',
        target: { subjects: [{ kind: 'customers:person', id: targetPerson }] },
      },
    )
    expect(fallbackPreview.canApply).toBe(true)

    const { run, leaseId } = await createErasureRun(em, {
      tenantId: tenantA,
      organizationId: orgA,
      kind: 'subject_delete',
      policy: 'fallback_anonymize',
      planDigest: fallbackPreview.planDigest,
      subject: { kind: 'customers:person', id: targetPerson },
    })
    const fallbackRes = await executeSubjectErasure(
      {
        run,
        subjectRequest: {
          identifiers: [],
          subjects: [{ kind: 'customers:person', id: targetPerson, maskedLabel: 'Target' }],
        },
        registry,
      },
      {
        container,
        beginEffects: (cp) => beginErasureEffects(em, run.id, cp, leaseId),
        ownerReceiptTransaction: (receiptId) => erasureOwnerReceiptTransaction(em, run.id, leaseId, receiptId),
      },
    )
    expect(fallbackRes.status).toBe('completed')

    const freshEm = orm.em.fork()
    const reducedContract = await freshEm.findOne(CustomEntityStorage, { entityType: 'custom:statutory_contract', entityId: 'contract-1', tenantId: tenantA })
    expect(reducedContract?.doc).toEqual({ id: 'contract-1', buyer_id: targetPerson, contract_no: 'CTR-2026' })
    expect(reducedContract?.anonymizedAt).toBeInstanceOf(Date)
    const untouchedShared = await freshEm.findOne(CustomEntityStorage, { entityType: 'custom:shared_case', entityId: 'shared-1', tenantId: tenantA })
    expect(untouchedShared?.doc).toEqual({ id: 'shared-1', contact_id: targetPerson, title: 'Joint Review' })

    // Now add a subject_owned entity with a mixed-party row AND an undecryptable row -> MUST refuse even in fallback_anonymize
    freshEm.persist([
      freshEm.create(CustomEntity, {
        entityId: 'custom:mixed_owned',
        label: 'Mixed Owned',
        tenantId: tenantA,
        organizationId: orgA,
        isActive: true,
        showInSidebar: false,
        accessRestricted: false,
        privacyPolicyJson: {
          classification: 'subject_owned',
          ownerSubjectKind: 'customers:person',
          ownerFieldKey: 'person_id',
          eraseMode: 'hard_delete',
          exportFieldKeys: ['encrypted_note'],
        },
      }),
      freshEm.create(CustomFieldDef, {
        entityId: 'custom:mixed_owned',
        key: 'person_id',
        kind: 'relation',
        tenantId: tenantA,
        organizationId: orgA,
        configJson: { relatedEntityId: 'customers:customer_entity', multi: false },
        isActive: true,
      }),
      freshEm.create(CustomFieldDef, {
        entityId: 'custom:mixed_owned',
        key: 'co_owner_id',
        kind: 'relation',
        tenantId: tenantA,
        organizationId: orgA,
        configJson: { relatedEntityId: 'auth:user', multi: false },
        isActive: true,
      }),
      freshEm.create(CustomFieldDef, {
        entityId: 'custom:mixed_owned',
        key: 'encrypted_note',
        kind: 'text',
        tenantId: tenantA,
        organizationId: orgA,
        configJson: { encrypted: true },
        isActive: true,
      }),
      freshEm.create(CustomEntityStorage, {
        entityType: 'custom:mixed_owned',
        entityId: 'mixed-1',
        tenantId: tenantA,
        organizationId: orgA,
        doc: { id: 'mixed-1', person_id: targetPerson, co_owner_id: otherUser, encrypted_note: 'Mixed' },
      }),
      freshEm.create(CustomEntityStorage, {
        entityType: 'custom:mixed_owned',
        entityId: 'cipher-1',
        tenantId: tenantA,
        organizationId: orgA,
        doc: { id: 'cipher-1', person_id: targetPerson, encrypted_note: encryptWithAesGcm('wrong-key-secret', wrongKey).value },
      }),
    ])
    await freshEm.flush()

    const blockedRuntime = buildRuntime(freshEm)
    const blockedPreview = await previewSubjectErasure(
      { container: blockedRuntime.container, registry: blockedRuntime.registry },
      {
        scope: { tenantId: tenantA, organizationId: orgA },
        actorUserId: randomUUID(),
        mode: 'hard_delete',
        hardDeletePolicy: 'fallback_anonymize',
        target: { subjects: [{ kind: 'customers:person', id: targetPerson }] },
      },
    )
    expect(blockedPreview.canApply).toBe(false)
    expect(blockedPreview.blockers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ reason: 'other_party', canFallbackAnonymize: false }),
        expect.objectContaining({ reason: 'coverage_unknown', canFallbackAnonymize: false }),
      ]),
    )
  })

  it('enforces authoritative attachment ownership, shared/cross-org preservation, legal_retention cleanup, tombstones, cf: gdpr_return, row locks, identifier coverage, and per-org cache invalidation on real PostgreSQL', async () => {
    const em = orm.em.fork()
    const orgA = randomUUID()
    const orgB = randomUUID()
    const targetPerson = randomUUID()
    const victimPerson = randomUUID()
    const ownedAttId = randomUUID()
    const foreignAttId = randomUUID()
    const crossOrgAttId = randomUUID()
    const sharedAttId = randomUUID()
    const legalOwnedAttId = randomUUID()
    const deleteByTags = jest.fn(async () => undefined)
    const now = new Date()

    const customersStubModule: Module = {
      id: 'customers',
      privacy: {
        dataClasses: [
          {
            id: 'customers.people',
            subjectKinds: ['customers:person'],
            tables: ['customer_entities'],
            handler: 'customersStubHandler',
            eraseMode: 'delete',
            erasePhase: 'root',
            capabilities: ['export', 'erase'],
            identifierKinds: ['email', 'person_id'],
          },
        ],
      },
    }
    const runtime = buildRuntime(em, [customersStubModule], {
      cache: { deleteByTags },
      includeAttachments: true,
    })
    runtime.container.register({
      customersStubHandler: asValue({
        findSubjects: async () => [],
        exportSubject: async () => ({ sections: [] }),
        eraseSubject: async () => ({ deleted: 0, anonymized: 0, retained: [], touched: [], filesToDelete: [], blockers: [] }),
      }),
    })

    // 1. Seed entities: subject_owned (hard_delete), legal_retention (with reduction allowlist), and a cf: gdpr_return entity
    em.persist([
      em.create(CustomEntity, {
        entityId: 'custom:secure_note',
        label: 'Secure Note',
        tenantId: tenantA,
        organizationId: null,
        isActive: true,
        showInSidebar: false,
        accessRestricted: false,
        privacyPolicyJson: {
          classification: 'subject_owned',
          ownerSubjectKind: 'customers:person',
          ownerFieldKey: 'person_id',
          eraseMode: 'hard_delete',
        },
      }),
      em.create(CustomFieldDef, {
        entityId: 'custom:secure_note',
        key: 'person_id',
        kind: 'relation',
        tenantId: tenantA,
        organizationId: null,
        configJson: { relatedEntityId: 'customers:customer_entity', multi: false },
        isActive: true,
        updatedAt: now,
      }),
      em.create(CustomFieldDef, {
        entityId: 'custom:secure_note',
        key: 'file_ref',
        kind: 'attachment',
        tenantId: tenantA,
        organizationId: null,
        configJson: {},
        isActive: true,
        updatedAt: now,
      }),
      em.create(CustomEntity, {
        entityId: 'custom:legal_dossier',
        label: 'Legal Dossier',
        tenantId: tenantA,
        organizationId: null,
        isActive: true,
        showInSidebar: false,
        accessRestricted: false,
        privacyPolicyJson: {
          classification: 'legal_retention',
          reason: 'Statutory archive',
          ownerSubjectKind: 'customers:person',
          ownerFieldKey: 'person_id',
          retentionDays: 365,
          retainedFieldKeys: ['dossier_code'],
        },
      }),
      em.create(CustomFieldDef, {
        entityId: 'custom:legal_dossier',
        key: 'person_id',
        kind: 'relation',
        tenantId: tenantA,
        organizationId: null,
        configJson: { relatedEntityId: 'customers:customer_entity', multi: false },
        isActive: true,
        updatedAt: now,
      }),
      em.create(CustomFieldDef, {
        entityId: 'custom:legal_dossier',
        key: 'dossier_code',
        kind: 'text',
        tenantId: tenantA,
        organizationId: null,
        configJson: {},
        isActive: true,
        updatedAt: now,
      }),
      em.create(CustomFieldDef, {
        entityId: 'custom:legal_dossier',
        key: 'receipt_file',
        kind: 'attachment',
        tenantId: tenantA,
        organizationId: null,
        configJson: {},
        isActive: true,
        updatedAt: now,
      }),
      // Record in orgA with FORGED foreignAttId & crossOrgAttId in doc
      em.create(CustomEntityStorage, {
        entityType: 'custom:secure_note',
        entityId: 'note-rec-a',
        tenantId: tenantA,
        organizationId: orgA,
        doc: { id: 'note-rec-a', person_id: targetPerson, file_ref: [foreignAttId, crossOrgAttId, ownedAttId, sharedAttId] },
      }),
      // Legal-retention record in orgB with reduction allowlist & owned attachment
      em.create(CustomEntityStorage, {
        entityType: 'custom:legal_dossier',
        entityId: 'dossier-rec-b',
        tenantId: tenantA,
        organizationId: orgB,
        doc: { id: 'dossier-rec-b', person_id: targetPerson, dossier_code: 'DOS-1', receipt_file: legalOwnedAttId },
      }),
      // Real Attachment rows:
      // (a) legitimately owned by note-rec-a in orgA -> MUST be deleted
      em.create(Attachment, {
        id: ownedAttId,
        entityId: 'custom:secure_note',
        recordId: 'note-rec-a',
        tenantId: tenantA,
        organizationId: orgA,
        partitionCode: 'privateAttachments',
        fileName: 'owned.pdf',
        mimeType: 'application/pdf',
        fileSize: 64,
        storagePath: `tenant_${tenantA}/org_${orgA}/owned.pdf`,
        url: `/api/attachments/file/${ownedAttId}`,
        storageMetadata: { assignments: [{ type: 'custom:secure_note', id: 'note-rec-a' }] },
      }),
      // (b) foreign victim attachment owned by another subject -> MUST be preserved
      em.create(Attachment, {
        id: foreignAttId,
        entityId: 'customers:customer_entity',
        recordId: victimPerson,
        tenantId: tenantA,
        organizationId: orgA,
        partitionCode: 'privateAttachments',
        fileName: 'victim.pdf',
        mimeType: 'application/pdf',
        fileSize: 64,
        storagePath: `tenant_${tenantA}/org_${orgA}/victim.pdf`,
        url: `/api/attachments/file/${foreignAttId}`,
        storageMetadata: { assignments: [{ type: 'customers:customer_entity', id: victimPerson }] },
      }),
      // (c) cross-org attachment with same entityId/recordId in orgB -> MUST be preserved
      em.create(Attachment, {
        id: crossOrgAttId,
        entityId: 'custom:secure_note',
        recordId: 'note-rec-a',
        tenantId: tenantA,
        organizationId: orgB,
        partitionCode: 'privateAttachments',
        fileName: 'cross-org.pdf',
        mimeType: 'application/pdf',
        fileSize: 64,
        storagePath: `tenant_${tenantA}/org_${orgB}/cross-org.pdf`,
        url: `/api/attachments/file/${crossOrgAttId}`,
        storageMetadata: { assignments: [{ type: 'custom:secure_note', id: 'note-rec-a' }] },
      }),
      // (d) demonstrably shared attachment (owned by note-rec-a + assigned to untouched sales order) -> MUST be preserved
      em.create(Attachment, {
        id: sharedAttId,
        entityId: 'custom:secure_note',
        recordId: 'note-rec-a',
        tenantId: tenantA,
        organizationId: orgA,
        partitionCode: 'privateAttachments',
        fileName: 'shared.pdf',
        mimeType: 'application/pdf',
        fileSize: 64,
        storagePath: `tenant_${tenantA}/org_${orgA}/shared.pdf`,
        url: `/api/attachments/file/${sharedAttId}`,
        storageMetadata: {
          assignments: [
            { type: 'custom:secure_note', id: 'note-rec-a' },
            { type: 'sales:sales_order', id: randomUUID() },
          ],
        },
      }),
      // (e) owned attachment on legal_retention record reduced in orgB -> MUST be deleted
      em.create(Attachment, {
        id: legalOwnedAttId,
        entityId: 'custom:legal_dossier',
        recordId: 'dossier-rec-b',
        tenantId: tenantA,
        organizationId: orgB,
        partitionCode: 'privateAttachments',
        fileName: 'legal-receipt.pdf',
        mimeType: 'application/pdf',
        fileSize: 64,
        storagePath: `tenant_${tenantA}/org_${orgB}/legal-receipt.pdf`,
        url: `/api/attachments/file/${legalOwnedAttId}`,
        storageMetadata: { assignments: [{ type: 'custom:legal_dossier', id: 'dossier-rec-b' }] },
      }),
    ])
    await em.flush()

    // Execute TENANT-WIDE fallback_anonymize erasure across orgA and orgB
    const preview = await previewSubjectErasure(
      { container: runtime.container, registry: runtime.registry },
      {
        scope: { tenantId: tenantA },
        actorUserId: randomUUID(),
        mode: 'hard_delete',
        hardDeletePolicy: 'fallback_anonymize',
        target: { subjects: [{ kind: 'customers:person', id: targetPerson }] },
      },
    )
    expect(preview.canApply).toBe(true)

    const { run, leaseId } = await createErasureRun(em, {
      tenantId: tenantA,
      organizationId: null,
      kind: 'subject_delete',
      policy: 'fallback_anonymize',
      planDigest: preview.planDigest,
      subject: { kind: 'customers:person', id: targetPerson },
    })

    const execution = await executeSubjectErasure(
      {
        run,
        subjectRequest: {
          identifiers: [],
          subjects: [{ kind: 'customers:person', id: targetPerson, maskedLabel: 'Target' }],
        },
        registry: runtime.registry,
      },
      {
        container: runtime.container,
        beginEffects: (cp) => beginErasureEffects(em, run.id, cp, leaseId),
        ownerReceiptTransaction: (receiptId) => erasureOwnerReceiptTransaction(em, run.id, leaseId, receiptId),
      },
    )
    expect(execution.status).toBe('completed')

    // Verify Attachment rows & storage deletions:
    // ONLY ownedAttId and legalOwnedAttId deleted; foreignAttId, crossOrgAttId, sharedAttId ALL preserved!
    const verifyEm = orm.em.fork()
    expect(await verifyEm.findOne(Attachment, { id: ownedAttId })).toBeNull()
    expect(await verifyEm.findOne(Attachment, { id: legalOwnedAttId })).toBeNull()
    expect(await verifyEm.findOne(Attachment, { id: foreignAttId })).not.toBeNull()
    expect(await verifyEm.findOne(Attachment, { id: crossOrgAttId })).not.toBeNull()
    expect(await verifyEm.findOne(Attachment, { id: sharedAttId })).not.toBeNull()
    expect(runtime.deletedStoragePaths.map((p) => p.storagePath).sort()).toEqual([
      `tenant_${tenantA}/org_${orgA}/owned.pdf`,
      `tenant_${tenantA}/org_${orgB}/legal-receipt.pdf`,
    ].sort())

    // Per-org collection cache tags invalidated for BOTH orgA and orgB on tenant-wide run!
    expect(deleteByTags).toHaveBeenCalledTimes(1)
    const tags = deleteByTags.mock.calls[0][0] as string[]
    expect(tags.some((t) => t.includes(orgA))).toBe(true)
    expect(tags.some((t) => t.includes(orgB))).toBe(true)

    // 2. Test gdpr_return with cf:-prefixed key + non-allowlisted removed ciphertext + org tombstone on real PG16
    const wrongDek = Buffer.alloc(32, 77).toString('base64')
    const legacyRemovedCipher = encryptWithAesGcm('legacy-removed-secret', wrongDek).value
    verifyEm.persist([
      verifyEm.create(CustomEntity, {
        entityId: 'custom:cf_return_pg',
        label: 'CF Return PG',
        tenantId: tenantA,
        organizationId: null,
        isActive: true,
        showInSidebar: false,
        accessRestricted: false,
        privacyPolicyJson: {
          classification: 'no_personal_data',
          reason: 'Reference catalog',
          gdprReturnFieldKeys: ['title', 'tombstoned_col'],
        },
      }),
      verifyEm.create(CustomFieldDef, {
        entityId: 'custom:cf_return_pg',
        key: 'title',
        kind: 'text',
        tenantId: tenantA,
        organizationId: null,
        configJson: { encrypted: true },
        isActive: true,
        updatedAt: now,
      }),
      verifyEm.create(CustomFieldDef, {
        entityId: 'custom:cf_return_pg',
        key: 'tombstoned_col',
        kind: 'text',
        tenantId: tenantA,
        organizationId: null,
        configJson: {},
        isActive: true,
        updatedAt: now,
      }),
      // Org A tombstones tombstoned_col
      verifyEm.create(CustomFieldDef, {
        entityId: 'custom:cf_return_pg',
        key: 'tombstoned_col',
        kind: 'text',
        tenantId: tenantA,
        organizationId: orgA,
        configJson: {},
        isActive: false,
        deletedAt: now,
        updatedAt: now,
      }),
      verifyEm.create(CustomEntityStorage, {
        entityType: 'custom:cf_return_pg',
        entityId: 'cf-rec-1',
        tenantId: tenantA,
        organizationId: orgA,
        doc: {
          id: 'cf-rec-1',
          'cf:title': encryptWithAesGcm('Decrypted PG CF Title', tenantADek).value,
          tombstoned_col: 'MUST_OMIT_TOMBSTONED',
          removed_legacy_cipher: legacyRemovedCipher,
        },
      }),
    ])
    await verifyEm.flush()

    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'custom-entity-pg-cf-'))
    try {
      const storageTable: TableDescriptor = {
        entityId: 'entities:custom_entity_storage',
        moduleId: 'entities',
        tableName: 'custom_entities_storage',
        columns: ['id', 'entity_type', 'entity_id', 'organization_id', 'tenant_id', 'doc', 'anonymized_at', 'created_at', 'updated_at', 'deleted_at'],
        primaryKey: ['id'],
        relations: [],
      }
      const plan = buildDataExitPlan({
        tables: [storageTable],
        declarations: [{ moduleId: 'entities', ...entitiesDataExit }],
        scope: { tenantId: tenantA, organizationId: orgA },
        profile: 'gdpr_return',
        includeFiles: false,
      })
      const parts: SealedPart[] = []
      const exec = createEmSqlExecutor(verifyEm)
      const decrypt = createCustomFieldDecryptor(verifyEm, runtime.encryptionService as any)
      const gdprOut = await executeDataExit(
        {
          runId: randomUUID(),
          scope: { tenantId: tenantA, organizationId: orgA },
          mode: 'plain',
          profile: 'gdpr_return',
          includeFiles: false,
          partSizeBytes: 1024 * 1024,
          plan,
          workspaceDir: workspace,
        },
        {
          exec,
          decrypt,
          em: verifyEm,
          strategyContext: () => ({ scope: { tenantId: tenantA, organizationId: orgA }, mode: 'plain' }) as any,
          onSeal: async (part) => {
            const copy = path.join(workspace, `sealed-${part.fileName}`)
            fs.copyFileSync(part.filePath, copy)
            parts.push({ ...part, filePath: copy })
          },
        },
      )
      expect(gdprOut.status).toBe('completed')
      const entries = readArchiveEntries(parts)
      const jsonl = entries.get('modules/entities/custom_entity_storage.jsonl')!.toString('utf8')
      const exportedCfRow = jsonl
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
        .find((row) => row.entity_id === 'cf-rec-1')
      expect(exportedCfRow?.doc).toEqual({ 'cf:title': 'Decrypted PG CF Title' })
      expect(jsonl).not.toContain('MUST_OMIT_TOMBSTONED')
      expect(jsonl).not.toContain(legacyRemovedCipher)
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true })
    }

    // 3. Real PG16 row-locking concurrency test (SELECT ... FOR UPDATE):
    // A concurrent writer that commits a mixed-party update BEFORE our erasure acquires FOR UPDATE
    // is observed inside the erasure transaction and blocks with other_party instead of deleting!
    const raceRowId = randomUUID()
    const raceEntityId = 'custom:race_owned'
    const otherUserId = randomUUID()
    const lockEm = orm.em.fork()
    lockEm.persist([
      lockEm.create(CustomEntity, {
        entityId: raceEntityId,
        label: 'Race Owned',
        tenantId: tenantA,
        organizationId: orgA,
        isActive: true,
        showInSidebar: false,
        accessRestricted: false,
        privacyPolicyJson: {
          classification: 'subject_owned',
          ownerSubjectKind: 'customers:person',
          ownerFieldKey: 'person_id',
          eraseMode: 'hard_delete',
        },
      }),
      lockEm.create(CustomFieldDef, {
        entityId: raceEntityId,
        key: 'person_id',
        kind: 'relation',
        tenantId: tenantA,
        organizationId: orgA,
        configJson: { relatedEntityId: 'customers:customer_entity', multi: false },
        isActive: true,
      }),
      lockEm.create(CustomFieldDef, {
        entityId: raceEntityId,
        key: 'co_owner_user_id',
        kind: 'relation',
        tenantId: tenantA,
        organizationId: orgA,
        configJson: { relatedEntityId: 'auth:user', multi: false },
        isActive: true,
      }),
      lockEm.create(CustomEntityStorage, {
        id: raceRowId,
        entityType: raceEntityId,
        entityId: 'race-rec-1',
        tenantId: tenantA,
        organizationId: orgA,
        doc: { id: 'race-rec-1', person_id: targetPerson },
      }),
    ])
    await lockEm.flush()

    // Writer TX locks raceRowId first, updates it to mixed-party; erasure TX blocks on FOR UPDATE until writer commits,
    // then reads the committed mixed-party doc and refuses deletion!
    let writerLocked!: () => void
    const writerLockedPromise = new Promise<void>((resolve) => { writerLocked = resolve })
    let releaseWriter!: () => void
    const releaseWriterPromise = new Promise<void>((resolve) => { releaseWriter = resolve })

    const writerPromise = orm.em.fork().transactional(async (writerTx) => {
      await writerTx.execute('select id from custom_entities_storage where id = ? for update', [raceRowId])
      writerLocked()
      await releaseWriterPromise
      await writerTx.nativeUpdate(
        CustomEntityStorage,
        { id: raceRowId },
        { doc: { id: 'race-rec-1', person_id: targetPerson, co_owner_user_id: otherUserId }, updatedAt: new Date() },
      )
    })

    await writerLockedPromise
    const raceHandler = createEntitiesCustomRecordsPrivacyHandler(orm.em.fork(), runtime.encryptionService as any)
    const erasePromise = raceHandler.eraseSubject!(
      {
        scope: { tenantId: tenantA, organizationId: orgA },
        subject: { kind: 'customers:person', id: targetPerson },
        lookup: {},
      },
      { dryRun: false, mode: 'hard_delete' },
    )
    // Give erasure tx a brief moment to block on FOR UPDATE, then commit writer's mixed-party update
    await new Promise((resolve) => setTimeout(resolve, 150))
    releaseWriter()
    await writerPromise
    const raceResult = await erasePromise

    expect(raceResult.deleted).toBe(0)
    expect(raceResult.blockers).toEqual(
      expect.arrayContaining([expect.objectContaining({ reason: 'other_party', canFallbackAnonymize: false })]),
    )
    // Row MUST survive intact with co_owner_user_id!
    const survivingRaceRow = await orm.em.fork().findOne(CustomEntityStorage, { id: raceRowId })
    expect(survivingRaceRow?.doc).toMatchObject({ person_id: targetPerson, co_owner_user_id: otherUserId })

    // 4. Identifier-only erasure with `email` (NOT in entities.custom_entity_records.identifierKinds)
    // STILL blocks fail-closed when an unclassified custom entity row exists!
    const unclassEm = orm.em.fork()
    unclassEm.persist(
      unclassEm.create(CustomEntityStorage, {
        entityType: 'custom:unclassified_id_only',
        entityId: 'unclass-id-1',
        tenantId: tenantA,
        organizationId: orgB,
        doc: { id: 'unclass-id-1', email: 'guest@example.com' },
      }),
    )
    await unclassEm.flush()

    const emailOnlyPreview = await previewSubjectErasure(
      { container: runtime.container, registry: runtime.registry },
      {
        scope: { tenantId: tenantA, organizationId: orgB },
        actorUserId: randomUUID(),
        mode: 'hard_delete',
        hardDeletePolicy: 'strict',
        target: { verifiedIdentifiers: [{ kind: 'email', value: 'guest@example.com' }] },
      },
    )
    expect(emailOnlyPreview.canApply).toBe(false)
    expect(emailOnlyPreview.blockers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          classId: 'entities.custom_entity_records',
          reason: 'coverage_unknown',
          detailKey: 'entities.privacy.customEntities.unclassified',
        }),
      ]),
    )
  })

  it('preserves real ai_assistant ai-chat-draft attachment erasure and keeps surviving legal_retention attachment-cleanup rows indexed on real PostgreSQL', async () => {
    const em = orm.em.fork()
    const orgA = randomUUID()
    const orgB = randomUUID()
    const targetUser = randomUUID()
    const otherUser = randomUUID()
    const targetPerson = randomUUID()

    // Part A: Real ai_assistant eraseSubject -> attachments.files postErase -> DefaultAttachmentService.deleteByIds on PG16
    const aiUploader = { sub: targetUser, tenantId: tenantA, orgId: orgA }
    const unverifiedAiAttId = randomUUID()
    const targetAiAttId = randomUUID()
    const targetAiBatchId = randomUUID()
    const sharedAiAttId = randomUUID()
    const otherUserAiAttId = randomUUID()
    const convTargetId = `conv-target-${randomUUID()}`
    const convOtherId = `conv-other-${randomUUID()}`

    em.persist([
      em.create(AttachmentPartition, {
        code: 'privateAttachments',
        title: 'Private',
        storageDriver: 'local',
        configJson: {},
        isPublic: false,
        requiresOcr: false,
        tenantId: tenantA,
        organizationId: null,
      }),
      em.create(AiChatConversation, {
        tenantId: tenantA,
        organizationId: orgA,
        conversationId: convTargetId,
        agentId: 'crm',
        ownerUserId: targetUser,
      }),
      em.create(AiChatMessage, {
        tenantId: tenantA,
        organizationId: orgA,
        conversationId: convTargetId,
        role: 'user',
        content: 'Target AI chat message with attachments',
        attachmentIds: [targetAiAttId, sharedAiAttId, unverifiedAiAttId],
        createdByUserId: targetUser,
      }),
      em.create(AiChatConversation, {
        tenantId: tenantA,
        organizationId: orgA,
        conversationId: convOtherId,
        agentId: 'crm',
        ownerUserId: otherUser,
      }),
      em.create(AiChatMessage, {
        tenantId: tenantA,
        organizationId: orgA,
        conversationId: convOtherId,
        role: 'user',
        content: 'Control AI chat message',
        attachmentIds: [otherUserAiAttId],
        createdByUserId: otherUser,
      }),
      em.create(Attachment, {
        id: targetAiAttId,
        entityId: 'ai-chat-draft',
        recordId: targetAiBatchId,
        tenantId: tenantA,
        organizationId: orgA,
        partitionCode: 'privateAttachments',
        fileName: 'target-ai.png',
        mimeType: 'image/png',
        fileSize: 120,
        storagePath: `tenant_${tenantA}/ai/target-ai.png`,
        url: `/api/attachments/file/${targetAiAttId}`,
        storageMetadata: withUploadProvenance({
          assignments: [{ type: 'ai-chat-draft', id: targetAiBatchId }],
        }, aiUploader),
      }),
      // A reference in a message alone does not establish who uploaded the file.
      em.create(Attachment, {
        id: unverifiedAiAttId,
        entityId: 'ai-chat-draft',
        recordId: targetAiBatchId,
        tenantId: tenantA,
        organizationId: orgA,
        partitionCode: 'privateAttachments',
        fileName: 'unverified-ai.png',
        mimeType: 'image/png',
        fileSize: 120,
        storagePath: `tenant_${tenantA}/ai/unverified-ai.png`,
        url: `/api/attachments/file/${unverifiedAiAttId}`,
        storageMetadata: { assignments: [{ type: 'ai-chat-draft', id: targetAiBatchId }] },
      }),
      em.create(Attachment, {
        id: sharedAiAttId,
        entityId: 'ai-chat-draft',
        recordId: 'batch-shared',
        tenantId: tenantA,
        organizationId: orgA,
        partitionCode: 'privateAttachments',
        fileName: 'shared-ai.pdf',
        mimeType: 'application/pdf',
        fileSize: 240,
        storagePath: `tenant_${tenantA}/ai/shared-ai.pdf`,
        url: `/api/attachments/file/${sharedAiAttId}`,
        storageMetadata: withUploadProvenance({
          assignments: [
            { type: 'ai-chat-draft', id: 'batch-shared' },
            { type: 'sales:sales_order', id: randomUUID() },
          ],
        }, aiUploader),
      }),
      em.create(Attachment, {
        id: otherUserAiAttId,
        entityId: 'ai-chat-draft',
        recordId: randomUUID(),
        tenantId: tenantA,
        organizationId: orgA,
        partitionCode: 'privateAttachments',
        fileName: 'other-user-ai.png',
        mimeType: 'image/png',
        fileSize: 90,
        storagePath: `tenant_${tenantA}/ai/other-user-ai.png`,
        url: `/api/attachments/file/${otherUserAiAttId}`,
        storageMetadata: withUploadProvenance({}, { ...aiUploader, sub: otherUser }),
      }),
    ])
    await em.flush()

    const aiRuntime = buildRuntime(
      em,
      [{ id: 'ai_assistant', privacy: aiAssistantPrivacy }],
      { includeAttachments: true },
    )
    aiRuntime.container.register({
      aiAssistantPrivacyHandler: asValue(createAiAssistantPrivacyHandler(em)),
    })

    const aiPreview = await previewSubjectErasure(
      { container: aiRuntime.container, registry: aiRuntime.registry },
      {
        scope: { tenantId: tenantA, organizationId: orgA },
        actorUserId: randomUUID(),
        mode: 'hard_delete',
        hardDeletePolicy: 'strict',
        target: { subjects: [{ kind: 'auth:user', id: targetUser }] },
      },
    )
    expect(aiPreview.canApply).toBe(true)

    const { run: aiRun, leaseId: aiLeaseId } = await createErasureRun(em, {
      tenantId: tenantA,
      organizationId: orgA,
      kind: 'subject_delete',
      policy: 'strict',
      planDigest: aiPreview.planDigest,
      subject: { kind: 'auth:user', id: targetUser },
    })

    const aiExecution = await executeSubjectErasure(
      {
        run: aiRun,
        subjectRequest: {
          identifiers: [],
          subjects: [{ kind: 'auth:user', id: targetUser, maskedLabel: 'Target AI User' }],
        },
        registry: aiRuntime.registry,
      },
      {
        container: aiRuntime.container,
        beginEffects: (cp) => beginErasureEffects(em, aiRun.id, cp, aiLeaseId),
        ownerReceiptTransaction: (receiptId) => erasureOwnerReceiptTransaction(em, aiRun.id, aiLeaseId, receiptId),
      },
    )
    expect(aiExecution.status).toBe('completed')

    const verifyAiEm = orm.em.fork()
    expect(await verifyAiEm.findOne(Attachment, { id: targetAiAttId })).toBeNull()
    expect(await verifyAiEm.findOne(Attachment, { id: unverifiedAiAttId })).not.toBeNull()
    expect(await verifyAiEm.findOne(Attachment, { id: sharedAiAttId })).not.toBeNull()
    expect(await verifyAiEm.findOne(Attachment, { id: otherUserAiAttId })).not.toBeNull()
    expect(aiRuntime.deletedStoragePaths.map((p) => p.storagePath)).toEqual([
      `tenant_${tenantA}/ai/target-ai.png`,
    ])

    // Part B: Surviving legal_retention row with reduced.changed === false + owned attachment stays indexed via query_index/search postErase
    const legalOwnedAttId = randomUUID()
    const hardDelAttId = randomUUID()
    const fullLegalAttId = randomUUID()
    const legalEm = orm.em.fork()
    legalEm.persist([
      legalEm.create(CustomEntity, {
        entityId: 'custom:legal_unchanged_pg',
        label: 'Legal Unchanged PG',
        tenantId: tenantA,
        organizationId: null,
        isActive: true,
        showInSidebar: false,
        accessRestricted: false,
        privacyPolicyJson: {
          classification: 'legal_retention',
          reason: 'Statutory filing',
          ownerSubjectKind: 'customers:person',
          ownerFieldKey: 'person_id',
          retentionDays: 365,
          retainedFieldKeys: ['filing_ref'],
        },
      }),
      legalEm.create(CustomEntity, {
        entityId: 'custom:legal_full_pg',
        label: 'Legal Full PG',
        tenantId: tenantA,
        organizationId: null,
        isActive: true,
        showInSidebar: false,
        accessRestricted: false,
        privacyPolicyJson: {
          classification: 'legal_retention',
          reason: 'Full statutory archive',
          ownerSubjectKind: 'customers:person',
          ownerFieldKey: 'person_id',
          retentionDays: 365,
        },
      }),
      legalEm.create(CustomEntity, {
        entityId: 'custom:temp_note_pg',
        label: 'Temp Note PG',
        tenantId: tenantA,
        organizationId: null,
        isActive: true,
        showInSidebar: false,
        accessRestricted: false,
        privacyPolicyJson: {
          classification: 'subject_owned',
          ownerSubjectKind: 'customers:person',
          ownerFieldKey: 'person_id',
          eraseMode: 'hard_delete',
        },
      }),
      legalEm.create(CustomFieldDef, {
        entityId: 'custom:legal_unchanged_pg',
        key: 'person_id',
        kind: 'relation',
        tenantId: tenantA,
        organizationId: null,
        configJson: { relatedEntityId: 'customers:customer_entity', multi: false },
        isActive: true,
      }),
      legalEm.create(CustomFieldDef, {
        entityId: 'custom:legal_unchanged_pg',
        key: 'filing_ref',
        kind: 'text',
        tenantId: tenantA,
        organizationId: null,
        configJson: {},
        isActive: true,
      }),
      legalEm.create(CustomFieldDef, {
        entityId: 'custom:legal_full_pg',
        key: 'person_id',
        kind: 'relation',
        tenantId: tenantA,
        organizationId: null,
        configJson: { relatedEntityId: 'customers:customer_entity', multi: false },
        isActive: true,
      }),
      legalEm.create(CustomFieldDef, {
        entityId: 'custom:temp_note_pg',
        key: 'person_id',
        kind: 'relation',
        tenantId: tenantA,
        organizationId: null,
        configJson: { relatedEntityId: 'customers:customer_entity', multi: false },
        isActive: true,
      }),
      // TARGET: doc already contains only retained fields (reduced.changed === false) in orgA, owns legalOwnedAttId
      legalEm.create(CustomEntityStorage, {
        entityType: 'custom:legal_unchanged_pg',
        entityId: 'legal-shared-rec',
        tenantId: tenantA,
        organizationId: orgA,
        doc: { id: 'legal-shared-rec', person_id: targetPerson, filing_ref: 'TAX-A' },
      }),
      // CONTROL 1: same recordId in orgB with reduced.changed === false and NO attachment -> must NOT be touched/reindexed
      legalEm.create(CustomEntityStorage, {
        entityType: 'custom:legal_unchanged_pg',
        entityId: 'legal-shared-rec',
        tenantId: tenantA,
        organizationId: orgB,
        doc: { id: 'legal-shared-rec', person_id: targetPerson, filing_ref: 'TAX-B' },
      }),
      // CONTROL 2: full legal_retention (no retainedFieldKeys) with owned attachment -> attachment preserved, not touched
      legalEm.create(CustomEntityStorage, {
        entityType: 'custom:legal_full_pg',
        entityId: 'legal-full-rec',
        tenantId: tenantA,
        organizationId: orgA,
        doc: { id: 'legal-full-rec', person_id: targetPerson },
      }),
      // CONTROL 3: hard-deleted subject_owned row with owned attachment -> deleted from index without re-upsert
      legalEm.create(CustomEntityStorage, {
        entityType: 'custom:temp_note_pg',
        entityId: 'temp-del-rec',
        tenantId: tenantA,
        organizationId: orgA,
        doc: { id: 'temp-del-rec', person_id: targetPerson },
      }),
      legalEm.create(Attachment, {
        id: legalOwnedAttId,
        entityId: 'custom:legal_unchanged_pg',
        recordId: 'legal-shared-rec',
        tenantId: tenantA,
        organizationId: orgA,
        partitionCode: 'privateAttachments',
        fileName: 'legal-unchanged.pdf',
        mimeType: 'application/pdf',
        fileSize: 88,
        storagePath: `tenant_${tenantA}/org_${orgA}/legal-unchanged.pdf`,
        url: `/api/attachments/file/${legalOwnedAttId}`,
        storageMetadata: { assignments: [{ type: 'custom:legal_unchanged_pg', id: 'legal-shared-rec' }] },
      }),
      legalEm.create(Attachment, {
        id: fullLegalAttId,
        entityId: 'custom:legal_full_pg',
        recordId: 'legal-full-rec',
        tenantId: tenantA,
        organizationId: orgA,
        partitionCode: 'privateAttachments',
        fileName: 'legal-full.pdf',
        mimeType: 'application/pdf',
        fileSize: 88,
        storagePath: `tenant_${tenantA}/org_${orgA}/legal-full.pdf`,
        url: `/api/attachments/file/${fullLegalAttId}`,
        storageMetadata: { assignments: [{ type: 'custom:legal_full_pg', id: 'legal-full-rec' }] },
      }),
      legalEm.create(Attachment, {
        id: hardDelAttId,
        entityId: 'custom:temp_note_pg',
        recordId: 'temp-del-rec',
        tenantId: tenantA,
        organizationId: orgA,
        partitionCode: 'privateAttachments',
        fileName: 'temp-del.pdf',
        mimeType: 'application/pdf',
        fileSize: 88,
        storagePath: `tenant_${tenantA}/org_${orgA}/temp-del.pdf`,
        url: `/api/attachments/file/${hardDelAttId}`,
        storageMetadata: { assignments: [{ type: 'custom:temp_note_pg', id: 'temp-del-rec' }] },
      }),
    ])
    await legalEm.flush()

    const markDeleted = jest.fn(async () => undefined)
    const upsertIndexRow = jest.fn(async () => undefined)
    const queryIndexPrivacyHandler = createQueryIndexPrivacyHandler(legalEm, { markDeleted, upsertIndexRow })
    const legalRuntime = buildRuntime(
      legalEm,
      [{ id: 'query_index', privacy: queryIndexPrivacy }],
      { includeAttachments: true },
    )
    legalRuntime.container.register({
      queryIndexPrivacyHandler: asValue(queryIndexPrivacyHandler),
    })

    const legalPreview = await previewSubjectErasure(
      { container: legalRuntime.container, registry: legalRuntime.registry },
      {
        scope: { tenantId: tenantA },
        actorUserId: randomUUID(),
        mode: 'hard_delete',
        hardDeletePolicy: 'fallback_anonymize',
        target: { subjects: [{ kind: 'customers:person', id: targetPerson }] },
      },
    )
    expect(legalPreview.canApply).toBe(true)

    const { run: legalRun, leaseId: legalLeaseId } = await createErasureRun(legalEm, {
      tenantId: tenantA,
      organizationId: null,
      kind: 'subject_delete',
      policy: 'fallback_anonymize',
      planDigest: legalPreview.planDigest,
      subject: { kind: 'customers:person', id: targetPerson },
    })

    const legalExecution = await executeSubjectErasure(
      {
        run: legalRun,
        subjectRequest: {
          identifiers: [],
          subjects: [{ kind: 'customers:person', id: targetPerson, maskedLabel: 'Target Legal Person' }],
        },
        registry: legalRuntime.registry,
      },
      {
        container: legalRuntime.container,
        beginEffects: (cp) => beginErasureEffects(legalEm, legalRun.id, cp, legalLeaseId),
        ownerReceiptTransaction: (receiptId) => erasureOwnerReceiptTransaction(legalEm, legalRun.id, legalLeaseId, receiptId),
      },
    )
    expect(legalExecution.status).toBe('completed')

    // Attachments: target legal-reduction attachment + hard-delete attachment deleted; full legal-retention attachment preserved
    const verifyLegalEm = orm.em.fork()
    expect(await verifyLegalEm.findOne(Attachment, { id: legalOwnedAttId })).toBeNull()
    expect(await verifyLegalEm.findOne(Attachment, { id: hardDelAttId })).toBeNull()
    expect(await verifyLegalEm.findOne(Attachment, { id: fullLegalAttId })).not.toBeNull()

    // Surviving legal_retention rows remain in DB; hard-deleted row is gone
    expect(
      await verifyLegalEm.findOne(CustomEntityStorage, {
        entityType: 'custom:legal_unchanged_pg',
        entityId: 'legal-shared-rec',
        organizationId: orgA,
      }),
    ).not.toBeNull()
    expect(
      await verifyLegalEm.findOne(CustomEntityStorage, {
        entityType: 'custom:legal_unchanged_pg',
        entityId: 'legal-shared-rec',
        organizationId: orgB,
      }),
    ).not.toBeNull()
    expect(
      await verifyLegalEm.findOne(CustomEntityStorage, {
        entityType: 'custom:temp_note_pg',
        entityId: 'temp-del-rec',
        organizationId: orgA,
      }),
    ).toBeNull()

    // query_index postErase re-upserted ONLY the surviving legal_retention orgA row (not orgB, not full-retain, not hard-deleted)
    expect(markDeleted).toHaveBeenCalledTimes(2)
    expect(upsertIndexRow).toHaveBeenCalledTimes(1)
    expect(upsertIndexRow).toHaveBeenCalledWith(
      legalEm,
      expect.objectContaining({
        entityType: 'custom:legal_unchanged_pg',
        recordId: 'legal-shared-rec',
        organizationId: orgA,
        tenantId: tenantA,
      }),
    )
  })
})
