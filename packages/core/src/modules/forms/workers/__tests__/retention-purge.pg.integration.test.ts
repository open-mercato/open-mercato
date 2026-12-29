/** @jest-environment node */

import { randomUUID } from 'node:crypto'
import { MikroORM, PostgreSqlDriver, ReflectMetadataProvider, type EntityManager } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import type { QueuedJob } from '@open-mercato/queue'
import { stableScheduleUuid } from '@open-mercato/shared/lib/retention/schedule'
import { DAY_MS } from '@open-mercato/shared/lib/retention/windows'
import {
  Form,
  FormAccessAudit,
  FormAttachment,
  FormConsentRecord,
  FormDistribution,
  FormInvitation,
  FormsEncryptionKey,
  FormSubmission,
  FormSubmissionActor,
  FormSubmissionRevision,
  FormVersion,
} from '../../data/entities'
import {
  DEFAULT_FORMS_ACCESS_AUDIT_RETENTION_DAYS,
  FORMS_ACCESS_AUDIT_RETENTION_ENV_VAR,
  FORMS_MODULE_ID,
  FORMS_RETENTION_PURGE_QUEUE,
  FORMS_RETENTION_SCHEDULE_KEY,
  FORMS_SUBMISSION_RETENTION_ENABLED_ENV_VAR,
  type FormsRetentionPurgePayload,
} from '../../lib/retention'
import { Migration20261215000000_forms_erased_at } from '../../migrations/Migration20261215000000_forms_erased_at'
import {
  FORMS_RETENTION_INDEXES,
  Migration20261215000100_forms_retention_indexes,
} from '../../migrations/Migration20261215000100_forms_retention_indexes'
import { defaultFieldTypeRegistry } from '../../schema/field-type-registry'
import { ANONYMIZED_FIELD_TOKEN, AnonymizeService } from '../../services/anonymize-service'
import { AttachmentService, isAttachmentServiceError } from '../../services/attachment-service'
import { DevDeterministicKmsAdapter, FormsEncryptionService } from '../../services/encryption-service'
import { FormVersionCompiler } from '../../services/form-version-compiler'
import { PdfSnapshotService, isPdfSnapshotServiceError } from '../../services/pdf-snapshot-service'
import { RolePolicyService } from '../../services/role-policy-service'
import { SubmissionService, isSubmissionServiceError } from '../../services/submission-service'
import { NoopUploadScanner } from '../../services/upload-scanner'
import { setup as formsSetup } from '../../setup'
import { handleFormsRetentionPurgeJob } from '../retention-purge'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const HOUR_MS = 3_600_000
const AUDIT_WINDOW_MS = DEFAULT_FORMS_ACCESS_AUDIT_RETENTION_DAYS * DAY_MS

function collectMigrationSql(
  migrationClass: { prototype: { up: () => void; down: () => void } },
  direction: 'up' | 'down',
): string[] {
  const instance = Object.create(migrationClass.prototype) as {
    up: () => void
    down: () => void
  }
  const statements: string[] = []
  Object.defineProperty(instance, 'addSql', {
    value: (sql: string) => statements.push(sql),
  })
  instance[direction]()
  return statements
}

function makeJob(payload: unknown): QueuedJob<FormsRetentionPurgePayload> {
  return {
    id: `pg-forms-ret-${randomUUID()}`,
    payload,
    createdAt: new Date().toISOString(),
  } as QueuedJob<FormsRetentionPurgePayload>
}

const TEST_SCHEMA = {
  type: 'object',
  'x-om-roles': ['patient'],
  'x-om-default-actor-role': 'patient',
  properties: {
    ssn: {
      type: 'string',
      'x-om-type': 'text',
      'x-om-sensitive': true,
      'x-om-editable-by': ['patient'],
      'x-om-visible-to': ['patient', 'admin'],
    },
    fullName: {
      type: 'string',
      'x-om-type': 'text',
      'x-om-editable-by': ['patient'],
      'x-om-visible-to': ['patient', 'admin'],
    },
    notes: {
      type: 'string',
      'x-om-type': 'text',
      'x-om-editable-by': ['patient'],
      'x-om-visible-to': ['patient', 'admin'],
    },
  },
}

describeWithPostgres('TC-FORMS-RET-001 against disposable real PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM<PostgreSqlDriver, EntityManager<PostgreSqlDriver>> | undefined

  const savedEnv = {
    enabled: process.env[FORMS_SUBMISSION_RETENTION_ENABLED_ENV_VAR],
    auditDays: process.env[FORMS_ACCESS_AUDIT_RETENTION_ENV_VAR],
  }

  function em(): EntityManager {
    if (!orm) throw new Error('[internal] PostgreSQL test ORM not initialized')
    return orm.em
  }

  function fork(): EntityManager {
    return em().fork()
  }

  function createEncryptionService(): FormsEncryptionService {
    return new FormsEncryptionService({
      emFactory: () => fork(),
      kmsAdapter: new DevDeterministicKmsAdapter('forms-ret-pg-test-kms'),
    })
  }

  function createCompiler(): FormVersionCompiler {
    return new FormVersionCompiler({ registry: defaultFieldTypeRegistry })
  }

  function createAnonymizeService(): AnonymizeService {
    return new AnonymizeService({
      em: fork(),
      compiler: createCompiler(),
      encryption: createEncryptionService(),
    })
  }

  function createSubmissionService(): SubmissionService {
    return new SubmissionService({
      emFactory: () => fork(),
      formVersionCompiler: createCompiler(),
      encryptionService: createEncryptionService(),
      rolePolicyService: new RolePolicyService(),
      emitEvent: async () => undefined,
      autosaveIntervalMs: 0,
    })
  }

  function createAttachmentService(): AttachmentService {
    return new AttachmentService({
      emFactory: () => fork(),
      encryptionService: createEncryptionService(),
      scanner: new NoopUploadScanner(),
    })
  }

  function createPdfSnapshotService(): PdfSnapshotService {
    return new PdfSnapshotService({
      emFactory: () => fork(),
      encryptionService: createEncryptionService(),
      formVersionCompiler: createCompiler(),
    })
  }

  function makeContext() {
    return {
      jobId: `pg-forms-ret-${randomUUID()}`,
      attemptNumber: 1,
      queueName: FORMS_RETENTION_PURGE_QUEUE,
      hasRegistration: (name: string) => name === 'em' || name === 'formsAnonymizeService',
      resolve: <T = unknown>(name: string) => {
        if (name === 'em') return em() as unknown as T
        if (name === 'formsAnonymizeService') return createAnonymizeService() as unknown as T
        throw new Error(`[internal] unexpected resolve(${name})`)
      },
    }
  }

  async function seedFormAndVersion(args: {
    tenantId: string
    organizationId: string
    key: string
    retentionDays: number | null
    deletedAt?: Date | null
  }) {
    const f = fork()
    const formId = randomUUID()
    const versionId = randomUUID()
    const now = new Date()
    const form = f.create(Form, {
      id: formId,
      organizationId: args.organizationId,
      tenantId: args.tenantId,
      key: args.key,
      name: `Form ${args.key}`,
      status: 'active',
      currentPublishedVersionId: versionId,
      defaultLocale: 'en',
      supportedLocales: ['en'],
      createdBy: randomUUID(),
      retentionDays: args.retentionDays,
      deletedAt: args.deletedAt ?? null,
      createdAt: now,
      updatedAt: now,
    })
    const version = f.create(FormVersion, {
      id: versionId,
      formId,
      organizationId: args.organizationId,
      tenantId: args.tenantId,
      versionNumber: 1,
      status: 'published',
      schema: TEST_SCHEMA,
      uiSchema: {},
      roles: ['patient'],
      schemaHash: `hash-${args.key}`,
      registryVersion: defaultFieldTypeRegistry.getRegistryVersion(),
      publishedAt: now,
      createdAt: now,
      updatedAt: now,
    })
    f.persist([form, version])
    await f.flush()
    return { formId, versionId }
  }

  async function seedSubmissionGraph(args: {
    id?: string
    tenantId: string
    organizationId: string
    formId: string
    formVersionId: string
    status?: 'draft' | 'submitted'
    submittedAt: Date | null
    updatedAt: Date
    deletedAt?: Date | null
    answers: Record<string, unknown>
    changeSummary?: string
    corruptCiphertext?: boolean
    withAttachment?: boolean
    withPdfSnapshot?: boolean
    withInvitation?: boolean
    withConsentRecord?: boolean
    withYoungAudit?: boolean
    youngAuditAt?: Date
    withOldAudit?: boolean
    oldAuditAt?: Date
  }) {
    const f = fork()
    const encryption = createEncryptionService()
    const submissionId = args.id ?? randomUUID()
    const revisionId = randomUUID()
    const userId = randomUUID()
    const status = args.status ?? 'submitted'

    const encryptedRevision = args.corruptCiphertext
      ? Buffer.from('not-a-valid-envelope-ciphertext', 'utf-8')
      : await encryption.encrypt(
          args.organizationId,
          Buffer.from(JSON.stringify(args.answers), 'utf-8'),
        )
    const keyVersion = args.corruptCiphertext
      ? 1
      : await encryption.currentKeyVersion(args.organizationId)

    let snapshotAttachmentId: string | null = null
    if (args.withPdfSnapshot) {
      snapshotAttachmentId = randomUUID()
      const encryptedPdf = await encryption.encrypt(
        args.organizationId,
        Buffer.from('%PDF-1.4 secret-pdf-body', 'utf-8'),
      )
      f.persist(
        f.create(FormAttachment, {
          id: snapshotAttachmentId,
          submissionId,
          organizationId: args.organizationId,
          fieldKey: '__snapshot__',
          kind: 'snapshot',
          payloadInline: encryptedPdf,
          contentType: 'application/pdf',
          filename: 'snapshot.pdf',
          sizeBytes: 24,
          uploadedBy: userId,
          uploadedAt: args.updatedAt,
        }),
      )
    }

    let uploadAttachmentId: string | null = null
    if (args.withAttachment) {
      uploadAttachmentId = randomUUID()
      const encryptedUpload = await encryption.encrypt(
        args.organizationId,
        Buffer.from('sensitive-upload-bytes', 'utf-8'),
      )
      f.persist(
        f.create(FormAttachment, {
          id: uploadAttachmentId,
          submissionId,
          organizationId: args.organizationId,
          fieldKey: 'document',
          kind: 'user_upload',
          fileId: randomUUID(),
          payloadInline: encryptedUpload,
          contentType: 'application/pdf',
          filename: 'passport.pdf',
          sizeBytes: 22,
          uploadedBy: userId,
          uploadedAt: args.updatedAt,
        }),
      )
    }

    const submission = f.create(FormSubmission, {
      id: submissionId,
      organizationId: args.organizationId,
      tenantId: args.tenantId,
      formVersionId: args.formVersionId,
      subjectType: 'customer',
      subjectId: userId,
      status,
      currentRevisionId: revisionId,
      startedBy: userId,
      submittedBy: status === 'submitted' ? userId : null,
      firstSavedAt: args.updatedAt,
      submittedAt: args.submittedAt,
      submitMetadata: { ip: '203.0.113.10', userAgent: 'Mozilla/5.0', locale: 'en' },
      pdfSnapshotAttachmentId: snapshotAttachmentId,
      anonymizedAt: null,
      erasedAt: null,
      createdAt: args.updatedAt,
      updatedAt: args.updatedAt,
      deletedAt: args.deletedAt ?? null,
    })
    const actor = f.create(FormSubmissionActor, {
      submissionId,
      organizationId: args.organizationId,
      userId,
      role: 'patient',
      assignedAt: args.updatedAt,
      createdAt: args.updatedAt,
      updatedAt: args.updatedAt,
    })
    const revision = f.create(FormSubmissionRevision, {
      id: revisionId,
      submissionId,
      organizationId: args.organizationId,
      revisionNumber: 1,
      data: encryptedRevision,
      encryptionKeyVersion: keyVersion,
      savedAt: args.updatedAt,
      savedBy: userId,
      savedByRole: 'patient',
      changeSource: 'user',
      changedFieldKeys: Object.keys(args.answers),
      changeSummary: args.changeSummary ?? 'Submitted full intake details',
      anonymizedAt: null,
    })
    f.persist([submission, actor, revision])

    let invitationId: string | null = null
    if (args.withInvitation) {
      const distId = randomUUID()
      invitationId = randomUUID()
      f.persist(
        f.create(FormDistribution, {
          id: distId,
          organizationId: args.organizationId,
          tenantId: args.tenantId,
          formId: args.formId,
          mode: 'personal',
          status: 'active',
          defaultLocale: 'en',
          createdBy: userId,
          createdAt: args.updatedAt,
          updatedAt: args.updatedAt,
        }),
      )
      f.persist(
        f.create(FormInvitation, {
          id: invitationId,
          distributionId: distId,
          organizationId: args.organizationId,
          tenantId: args.tenantId,
          recipientEmail: 'patient@example.test',
          recipientName: 'Jan Kowalski',
          recipientRef: userId,
          tokenHash: `tok-${randomUUID()}`,
          lastError: 'Temporary SMTP error for patient@example.test',
          status: 'submitted',
          submissionId,
          createdAt: args.updatedAt,
          updatedAt: args.updatedAt,
        }),
      )
    }

    let consentId: string | null = null
    if (args.withConsentRecord) {
      consentId = randomUUID()
      f.persist(
        f.create(FormConsentRecord, {
          id: consentId,
          organizationId: args.organizationId,
          tenantId: args.tenantId,
          subjectType: 'customer',
          subjectId: userId,
          formId: args.formId,
          formVersionId: args.formVersionId,
          versionNumber: 1,
          submissionId,
          consentFieldKey: 'consent_sig',
          clauseSha256: 'abc123def456',
          signedAt: args.submittedAt ?? args.updatedAt,
          status: 'active',
          createdAt: args.updatedAt,
          updatedAt: args.updatedAt,
        }),
      )
    }

    let youngAuditId: string | null = null
    if (args.withYoungAudit) {
      youngAuditId = randomUUID()
      f.persist(
        f.create(FormAccessAudit, {
          id: youngAuditId,
          organizationId: args.organizationId,
          submissionId,
          accessedBy: randomUUID(),
          accessedAt: args.youngAuditAt ?? new Date(),
          accessPurpose: 'view',
          ip: '198.51.100.77',
          ua: 'StaffBrowser/1.0',
          revisionId,
        }),
      )
    }

    let oldAuditId: string | null = null
    if (args.withOldAudit) {
      oldAuditId = randomUUID()
      f.persist(
        f.create(FormAccessAudit, {
          id: oldAuditId,
          organizationId: args.organizationId,
          submissionId,
          accessedBy: randomUUID(),
          accessedAt: args.oldAuditAt ?? new Date(Date.now() - AUDIT_WINDOW_MS - 2 * DAY_MS),
          accessPurpose: 'export',
          ip: '198.51.100.88',
          ua: 'OldBrowser/1.0',
          revisionId,
        }),
      )
    }

    await f.flush()
    // Ensure updated_at reflects exact backdated value (bypassing onUpdate)
    await f.execute(
      `update "forms_form_submission" set "updated_at" = ? where "id" = ?`,
      [args.updatedAt, submissionId],
    )

    return {
      submissionId,
      revisionId,
      userId,
      uploadAttachmentId,
      snapshotAttachmentId,
      invitationId,
      consentId,
      youngAuditId,
      oldAuditId,
    }
  }

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({
        POSTGRES_DB: 'forms_retention_test',
        POSTGRES_USER: 'forms_retention_test',
        POSTGRES_PASSWORD: 'forms_retention_test',
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start()

    orm = await MikroORM.init({
      driver: PostgreSqlDriver,
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'forms_retention_test',
      user: 'forms_retention_test',
      password: 'forms_retention_test',
      metadataProvider: ReflectMetadataProvider,
      entities: [
        Form,
        FormVersion,
        FormDistribution,
        FormsEncryptionKey,
        FormAccessAudit,
        FormAttachment,
        FormConsentRecord,
        FormInvitation,
        FormSubmission,
        FormSubmissionActor,
        FormSubmissionRevision,
      ],
    })
    await orm.schema.create()

    // Verify our hand-written column migration + non-transactional CONCURRENT index migration
    // run cleanly against real PostgreSQL 16 and produce valid indexes.
    for (const sql of collectMigrationSql(Migration20261215000000_forms_erased_at, 'up')) {
      await orm.em.execute(sql)
    }
    for (const sql of collectMigrationSql(Migration20261215000100_forms_retention_indexes, 'up')) {
      await orm.em.execute(sql)
    }
  }, 120_000)

  afterEach(() => {
    if (savedEnv.enabled === undefined) delete process.env[FORMS_SUBMISSION_RETENTION_ENABLED_ENV_VAR]
    else process.env[FORMS_SUBMISSION_RETENTION_ENABLED_ENV_VAR] = savedEnv.enabled
    if (savedEnv.auditDays === undefined) delete process.env[FORMS_ACCESS_AUDIT_RETENTION_ENV_VAR]
    else process.env[FORMS_ACCESS_AUDIT_RETENTION_ENV_VAR] = savedEnv.auditDays
  })

  afterAll(async () => {
    await orm?.close(true)
    await postgres?.stop()
  })

  it('creates valid concurrent retention indexes and registers the daily system schedule', async () => {
    const names = FORMS_RETENTION_INDEXES.map((idx) => idx.name)
    const placeholders = names.map(() => '?').join(', ')
    const rows = (await fork().execute(
      `select c.relname as index_name, i.indisvalid as is_valid
       from pg_index i
       join pg_class c on c.oid = i.indexrelid
       where c.relname in (${placeholders})`,
      names,
      'all',
    )) as Array<{ index_name: string; is_valid: boolean }>

    expect(rows.map((r) => r.index_name).sort()).toEqual(
      FORMS_RETENTION_INDEXES.map((idx) => idx.name).sort(),
    )
    for (const row of rows) {
      expect(row.is_valid).toBe(true)
    }

    const register = jest.fn(async () => undefined)
    await formsSetup.seedDefaults!({
      em: fork(),
      container: {
        hasRegistration: (name: string) => name === 'schedulerService',
        resolve: <T,>() => ({ register }) as unknown as T,
      } as never,
      tenantId: randomUUID(),
      organizationId: randomUUID(),
    })
    expect(register).toHaveBeenCalledWith(
      expect.objectContaining({
        id: stableScheduleUuid(FORMS_RETENTION_SCHEDULE_KEY),
        scopeType: 'system',
        scheduleType: 'cron',
        scheduleValue: '0 3 * * *',
        targetQueue: FORMS_RETENTION_PURGE_QUEUE,
        targetPayload: {},
        sourceModule: FORMS_MODULE_ID,
      }),
    )
    expect('isEnabled' in (register.mock.calls[0][0] as Record<string, unknown>)).toBe(false)
  })

  it('erases expired submissions across two tenants, includes soft-deleted forms/submissions and sensitive-only upgrades, isolates row errors, prunes aged audits, enforces post-erasure write barriers, and is idempotent', async () => {
    const now = new Date('2026-12-15T12:00:00Z')
    const daysAgo = (days: number) => new Date(now.getTime() - days * DAY_MS)

    const tenantA = { tenantId: randomUUID(), organizationId: randomUUID() }
    const tenantB = { tenantId: randomUUID(), organizationId: randomUUID() }

    // Tenant A forms:
    // 1. Active form with 30-day retention
    const formA30 = await seedFormAndVersion({ ...tenantA, key: 'intake-a-30', retentionDays: 30 })
    // 2. Soft-deleted form with 30-day retention (MUST still be processed!)
    const formASoftDeleted = await seedFormAndVersion({
      ...tenantA,
      key: 'deleted-a-30',
      retentionDays: 30,
      deletedAt: daysAgo(15),
    })
    // 3. Disabled-by-default form (retention_days = null -> MUST keep forever!)
    const formADisabled = await seedFormAndVersion({
      ...tenantA,
      key: 'forever-a',
      retentionDays: null,
    })

    // Tenant B forms:
    // 1. Short-window form (30d) with an expired row
    const formB30 = await seedFormAndVersion({ ...tenantB, key: 'intake-b-30', retentionDays: 30 })
    // 2. Longer-window form (180d) whose 60-day-old submission MUST be kept
    const formB180 = await seedFormAndVersion({ ...tenantB, key: 'intake-b-180', retentionDays: 180 })

    // Seed Tenant A submissions:
    // A1: Expired active submitted row with encrypted revision, upload, PDF snapshot, invitation, consent proof, young & old audits
    const subAExpired = await seedSubmissionGraph({
      ...tenantA,
      formId: formA30.formId,
      formVersionId: formA30.versionId,
      submittedAt: daysAgo(45),
      updatedAt: daysAgo(45),
      answers: { ssn: '123-45-6789', fullName: 'Anna Nowak', notes: 'Follow up needed' },
      changeSummary: 'Patient Anna Nowak submitted form',
      withAttachment: true,
      withPdfSnapshot: true,
      withInvitation: true,
      withConsentRecord: true,
      withYoungAudit: true,
      youngAuditAt: new Date(now.getTime() - AUDIT_WINDOW_MS + 2 * HOUR_MS),
      withOldAudit: true,
      oldAuditAt: new Date(now.getTime() - AUDIT_WINDOW_MS - 2 * HOUR_MS),
    })

    // A2: Expired soft-deleted submission on soft-deleted form (draft using updatedAt anchor)
    const subASoftDeleted = await seedSubmissionGraph({
      ...tenantA,
      formId: formASoftDeleted.formId,
      formVersionId: formASoftDeleted.versionId,
      status: 'draft',
      submittedAt: null,
      updatedAt: daysAgo(40),
      deletedAt: daysAgo(20),
      answers: { ssn: '999-00-1111', fullName: 'Soft Deleted Draft' },
      withAttachment: true,
    })

    // A3: Previously sensitive-only anonymized submission (erased_at IS NULL, non-sensitive answer still plaintext)
    const subASensitiveOnly = await seedSubmissionGraph({
      ...tenantA,
      formId: formA30.formId,
      formVersionId: formA30.versionId,
      submittedAt: daysAgo(60),
      updatedAt: daysAgo(60),
      answers: { ssn: '555-12-3456', fullName: 'Prior Sensitive Only' },
      changeSummary: 'Legacy sensitive-only record',
    })
    await createAnonymizeService().anonymize(subASensitiveOnly.submissionId, tenantA, {
      mode: 'sensitive',
    })
    // Confirm sensitive-only kept fullName and left erased_at null before retention tick
    {
      const checkRow = await fork().findOneOrFail(FormSubmission, { id: subASensitiveOnly.submissionId })
      expect(checkRow.anonymizedAt).not.toBeNull()
      expect(checkRow.erasedAt).toBeNull()
      const checkRev = await fork().findOneOrFail(FormSubmissionRevision, { id: subASensitiveOnly.revisionId })
      const decodedBefore = JSON.parse(
        (await createEncryptionService().decrypt(tenantA.organizationId, checkRev.data)).toString('utf-8'),
      )
      expect(decodedBefore.ssn).toBe(ANONYMIZED_FIELD_TOKEN)
      expect(decodedBefore.fullName).toBe('Prior Sensitive Only')
    }

    // A4: Failing row (corrupt ciphertext) ordered BEFORE A5 in UUID order to prove per-row isolation
    const failingId = '00000000-0000-4000-8000-000000000001'
    const afterFailingId = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
    const subAFailing = await seedSubmissionGraph({
      id: failingId,
      ...tenantA,
      formId: formA30.formId,
      formVersionId: formA30.versionId,
      submittedAt: daysAgo(50),
      updatedAt: daysAgo(50),
      answers: { fullName: 'Corrupted Row' },
      corruptCiphertext: true,
    })
    const subAAfterFailing = await seedSubmissionGraph({
      id: afterFailingId,
      ...tenantA,
      formId: formA30.formId,
      formVersionId: formA30.versionId,
      submittedAt: daysAgo(50),
      updatedAt: daysAgo(50),
      answers: { ssn: '222-33-4444', fullName: 'Survived After Failing Row' },
    })

    // A6: Active young control (10 days old on 30-day form -> MUST stay intact)
    const subAYoung = await seedSubmissionGraph({
      ...tenantA,
      formId: formA30.formId,
      formVersionId: formA30.versionId,
      submittedAt: daysAgo(10),
      updatedAt: daysAgo(10),
      answers: { ssn: '111-22-3333', fullName: 'Young Control A' },
      withAttachment: true,
      withYoungAudit: true,
      youngAuditAt: daysAgo(5),
    })

    // A7: Disabled-by-default control (retention_days = null, 400 days old -> MUST stay intact)
    const subADisabledForm = await seedSubmissionGraph({
      ...tenantA,
      formId: formADisabled.formId,
      formVersionId: formADisabled.versionId,
      submittedAt: daysAgo(400),
      updatedAt: daysAgo(400),
      answers: { ssn: '777-88-9999', fullName: 'No Retention Policy' },
    })

    // Seed Tenant B submissions:
    // B1: Expired submission on 30d form (with old access audit > 365d)
    const subBExpired = await seedSubmissionGraph({
      ...tenantB,
      formId: formB30.formId,
      formVersionId: formB30.versionId,
      submittedAt: daysAgo(35),
      updatedAt: daysAgo(35),
      answers: { ssn: '444-55-6666', fullName: 'Tenant B Expired' },
      withOldAudit: true,
      oldAuditAt: new Date(now.getTime() - AUDIT_WINDOW_MS - 3 * DAY_MS),
    })
    // B2: Control on longer 180d window (60 days old -> MUST stay intact)
    const subBLongerWindow = await seedSubmissionGraph({
      ...tenantB,
      formId: formB180.formId,
      formVersionId: formB180.versionId,
      submittedAt: daysAgo(60),
      updatedAt: daysAgo(60),
      answers: { ssn: '888-99-0000', fullName: 'Tenant B Longer Period' },
    })

    // 1. Bad-scope validation: partial / invalid scopes MUST throw without touching DB
    for (const badPayload of [
      undefined,
      null,
      { scope: {} },
      { scope: { organizationId: tenantA.organizationId } },
      { scope: { tenantId: tenantA.tenantId } },
      { scope: { organizationId: 'not-a-uuid', tenantId: tenantA.tenantId } },
      { tenantId: tenantA.tenantId },
    ]) {
      await expect(
        handleFormsRetentionPurgeJob(makeJob(badPayload), makeContext(), {
          now,
          continuationQueue: null,
          logReport: false,
        }),
      ).rejects.toThrow()
    }

    // 2. Disabled switches: OM_FORMS_SUBMISSION_RETENTION_ENABLED=false and audit=0 MUST change nothing
    const disabledResult = await handleFormsRetentionPurgeJob(makeJob({}), makeContext(), {
      now,
      env: {
        [FORMS_SUBMISSION_RETENTION_ENABLED_ENV_VAR]: 'false',
        [FORMS_ACCESS_AUDIT_RETENTION_ENV_VAR]: '0',
      },
      continuationQueue: null,
      logReport: false,
    })
    expect(disabledResult.submissionsDisabled).toBe(true)
    expect(disabledResult.purged).toBe(0)
    expect(disabledResult.accessAudit?.disabled).toBe(true)
    expect((await fork().findOneOrFail(FormSubmission, { id: subAExpired.submissionId })).erasedAt).toBeNull()
    expect(await fork().findOne(FormAccessAudit, { id: subAExpired.oldAuditId! })).not.toBeNull()

    // 3. System tick `{}` with default enabled switches and bounded batchSize=2
    const errorLog = jest.fn()
    const run1 = await handleFormsRetentionPurgeJob(makeJob({}), makeContext(), {
      now,
      batchSize: 2,
      continuationQueue: null,
      logger: { info: jest.fn(), warn: jest.fn(), error: errorLog },
    })

    // Eligible rows across Tenant A (A1, A2, A3, A5) + Tenant B (B1) = 5 purged; A4 = 1 failed
    expect(run1.kind).toBe('system')
    expect(run1.scopesProcessed).toBe(2)
    expect(run1.purged).toBe(5)
    expect(run1.failed).toBe(1)
    expect(run1.accessAudit?.affected).toBe(2) // old audits in Tenant A and Tenant B
    expect(errorLog).toHaveBeenCalledWith(
      expect.stringContaining('Failed to erase expired form submission'),
      expect.objectContaining({
        submissionId: subAFailing.submissionId,
        code: 'REVISION_DECRYPT_FAILED',
      }),
    )

    // Verify A1 (full erasure + attachments + PDF + invitation + young audit scrubbed + old audit deleted + consent preserved)
    const verifyErasedSubmission = async (
      orgId: string,
      ids: { submissionId: string; revisionId: string },
      expectedKeys: string[],
    ) => {
      const f = fork()
      const sub = await f.findOneOrFail(FormSubmission, { id: ids.submissionId })
      expect(sub.erasedAt).toBeInstanceOf(Date)
      expect(sub.anonymizedAt).toBeInstanceOf(Date)
      expect(sub.pdfSnapshotAttachmentId).toBeNull()
      expect(sub.submitMetadata).toEqual({
        anonymized_at: expect.any(String),
        erasure_mode: 'erasure',
      })
      const rev = await f.findOneOrFail(FormSubmissionRevision, { id: ids.revisionId })
      expect(rev.changeSummary).toBeNull()
      expect(rev.anonymizedAt).toBeInstanceOf(Date)
      const decoded = JSON.parse(
        (await createEncryptionService().decrypt(orgId, rev.data)).toString('utf-8'),
      ) as Record<string, unknown>
      for (const key of expectedKeys) {
        expect(decoded[key]).toBe(ANONYMIZED_FIELD_TOKEN)
      }
      return sub
    }

    const erasedA1 = await verifyErasedSubmission(tenantA.organizationId, subAExpired, [
      'ssn',
      'fullName',
      'notes',
    ])
    await verifyErasedSubmission(tenantA.organizationId, subASoftDeleted, ['ssn', 'fullName'])
    await verifyErasedSubmission(tenantA.organizationId, subASensitiveOnly, ['ssn', 'fullName'])
    await verifyErasedSubmission(tenantA.organizationId, subAAfterFailing, ['ssn', 'fullName'])
    await verifyErasedSubmission(tenantB.organizationId, subBExpired, ['ssn', 'fullName'])

    // Attachments & snapshot cleared on A1
    const a1Attachments = await fork().find(FormAttachment, { submissionId: subAExpired.submissionId })
    expect(a1Attachments).toHaveLength(2)
    for (const att of a1Attachments) {
      expect(att.removedAt).toBeInstanceOf(Date)
      expect(att.payloadInline).toBeNull()
      expect(att.fileId).toBeNull()
      expect(att.filename).toBeNull()
      expect(att.contentType).toBeNull()
      expect(att.sizeBytes).toBeNull()
      expect(att.uploadedBy).toBeNull()
    }

    // Invitation PII, tokenHash, and lastError cleared on A1
    const a1Inv = await fork().findOneOrFail(FormInvitation, { id: subAExpired.invitationId! })
    expect(a1Inv.recipientEmail).toBeNull()
    expect(a1Inv.recipientName).toBeNull()
    expect(a1Inv.recipientRef).toBeNull()
    expect(a1Inv.tokenHash).toBeNull()
    expect(a1Inv.lastError).toBeNull()

    // Legal/evidence protection: forms_consent_record stays intact!
    const a1Consent = await fork().findOne(FormConsentRecord, { id: subAExpired.consentId! })
    expect(a1Consent).not.toBeNull()
    expect(a1Consent?.clauseSha256).toBe('abc123def456')
    expect(a1Consent?.status).toBe('active')

    // Access-audit exact age & IP/UA protection:
    // - Old audits (>365d) in both tenants deleted
    expect(await fork().findOne(FormAccessAudit, { id: subAExpired.oldAuditId! })).toBeNull()
    expect(await fork().findOne(FormAccessAudit, { id: subBExpired.oldAuditId! })).toBeNull()
    // - Young audit (<365d) on erased submission A1 survives as audit evidence, with IP/UA cleared
    const a1YoungAudit = await fork().findOne(FormAccessAudit, { id: subAExpired.youngAuditId! })
    expect(a1YoungAudit).not.toBeNull()
    expect(a1YoungAudit?.ip).toBeNull()
    expect(a1YoungAudit?.ua).toBeNull()
    // - Young audit on active young submission A6 survives WITH IP/UA intact
    const a6YoungAudit = await fork().findOne(FormAccessAudit, { id: subAYoung.youngAuditId! })
    expect(a6YoungAudit).not.toBeNull()
    expect(a6YoungAudit?.ip).toBe('198.51.100.77')
    expect(a6YoungAudit?.ua).toBe('StaffBrowser/1.0')

    // Verify failing row A4 remained un-erased (will retry next day)
    expect((await fork().findOneOrFail(FormSubmission, { id: subAFailing.submissionId })).erasedAt).toBeNull()

    // Verify controls stayed completely intact (A6 young, A7 disabled-by-default form, B2 longer 180d window)
    for (const control of [
      { scope: tenantA, sub: subAYoung, expectedName: 'Young Control A' },
      { scope: tenantA, sub: subADisabledForm, expectedName: 'No Retention Policy' },
      { scope: tenantB, sub: subBLongerWindow, expectedName: 'Tenant B Longer Period' },
    ]) {
      const f = fork()
      const row = await f.findOneOrFail(FormSubmission, { id: control.sub.submissionId })
      expect(row.erasedAt).toBeNull()
      expect(row.anonymizedAt).toBeNull()
      const rev = await f.findOneOrFail(FormSubmissionRevision, { id: control.sub.revisionId })
      const decoded = JSON.parse(
        (await createEncryptionService().decrypt(control.scope.organizationId, rev.data)).toString('utf-8'),
      ) as Record<string, unknown>
      expect(decoded.fullName).toBe(control.expectedName)
    }

    // 4. Post-erasure write refusal (erased_at write barriers against real PostgreSQL)
    const submissionService = createSubmissionService()
    const attachmentService = createAttachmentService()
    const pdfSnapshotService = createPdfSnapshotService()

    const expectCode = async (
      promise: Promise<unknown>,
      guard: (err: unknown) => boolean,
    ) => {
      let caught: unknown = null
      try {
        await promise
      } catch (err) {
        caught = err
      }
      expect(caught).not.toBeNull()
      expect(guard(caught)).toBe(true)
    }

    // Reopen refused on erased submitted submission A1
    await expectCode(
      submissionService.reopen({
        ...tenantA,
        submissionId: subAExpired.submissionId,
        reopenedBy: subAExpired.userId,
      }),
      (err) => isSubmissionServiceError(err) && err.code === 'SUBMISSION_ERASED' && err.httpStatus === 409,
    )

    // Save refused on erased submission A1
    await expectCode(
      submissionService.save({
        ...tenantA,
        submissionId: subAExpired.submissionId,
        baseRevisionId: subAExpired.revisionId,
        patch: { fullName: 'Refilled Name' },
        savedBy: subAExpired.userId,
      }),
      (err) => isSubmissionServiceError(err) && err.code === 'SUBMISSION_ERASED' && err.httpStatus === 409,
    )

    // Submit refused on erased submission A1
    await expectCode(
      submissionService.submit({
        ...tenantA,
        submissionId: subAExpired.submissionId,
        baseRevisionId: subAExpired.revisionId,
        submittedBy: subAExpired.userId,
      }),
      (err) => isSubmissionServiceError(err) && err.code === 'SUBMISSION_ERASED' && err.httpStatus === 409,
    )

    // Upload refused on erased submission A1
    await expectCode(
      attachmentService.storeUpload({
        ...tenantA,
        submissionId: subAExpired.submissionId,
        fieldKey: 'document',
        filename: 'new.pdf',
        contentType: 'application/pdf',
        bytes: Buffer.from('%PDF-1.4'),
        uploadedBy: subAExpired.userId,
      }),
      (err) => isAttachmentServiceError(err) && err.code === 'SUBMISSION_ERASED' && err.httpStatus === 409,
    )

    // PDF regeneration refused on erased submission A1 (both admin & viewer paths)
    await expectCode(
      pdfSnapshotService.ensureSnapshot({
        ...tenantA,
        submissionId: subAExpired.submissionId,
      }),
      (err) => isPdfSnapshotServiceError(err) && err.code === 'SUBMISSION_ERASED' && err.httpStatus === 409,
    )
    await expectCode(
      pdfSnapshotService.readSnapshotForViewer({
        ...tenantA,
        submissionId: subAExpired.submissionId,
        viewerRole: 'patient',
      }),
      (err) => isPdfSnapshotServiceError(err) && err.code === 'SUBMISSION_ERASED' && err.httpStatus === 409,
    )

    // 5. Idempotency: remove failing row so second run is clean and verify 0 changes
    await fork().nativeDelete(FormSubmission, { id: subAFailing.submissionId })
    const run2 = await handleFormsRetentionPurgeJob(makeJob({}), makeContext(), {
      now,
      batchSize: 2,
      continuationQueue: null,
      logReport: false,
    })
    expect(run2.purged).toBe(0)
    expect(run2.failed).toBe(0)
    expect(run2.accessAudit?.affected).toBe(0)
    const erasedA1After = await fork().findOneOrFail(FormSubmission, { id: subAExpired.submissionId })
    expect(erasedA1After.erasedAt?.toISOString()).toBe(erasedA1.erasedAt?.toISOString())
  }, 60_000)

  it('scoped payload erases only the requested tenant/organization and leaves other tenants and installation-wide access audits untouched', async () => {
    const now = new Date('2026-12-15T12:00:00Z')
    const daysAgo = (days: number) => new Date(now.getTime() - days * DAY_MS)

    const tenantA = { tenantId: randomUUID(), organizationId: randomUUID() }
    const tenantB = { tenantId: randomUUID(), organizationId: randomUUID() }

    const formA = await seedFormAndVersion({ ...tenantA, key: `scoped-a-${randomUUID().slice(0, 6)}`, retentionDays: 30 })
    const formB = await seedFormAndVersion({ ...tenantB, key: `scoped-b-${randomUUID().slice(0, 6)}`, retentionDays: 30 })

    const subA = await seedSubmissionGraph({
      ...tenantA,
      formId: formA.formId,
      formVersionId: formA.versionId,
      submittedAt: daysAgo(45),
      updatedAt: daysAgo(45),
      answers: { ssn: '111-11-1111', fullName: 'Scoped Target A' },
    })
    const subB = await seedSubmissionGraph({
      ...tenantB,
      formId: formB.formId,
      formVersionId: formB.versionId,
      submittedAt: daysAgo(45),
      updatedAt: daysAgo(45),
      answers: { ssn: '222-22-2222', fullName: 'Untouched Tenant B' },
      withOldAudit: true,
      oldAuditAt: new Date(now.getTime() - AUDIT_WINDOW_MS - 5 * DAY_MS),
    })

    const scopedResult = await handleFormsRetentionPurgeJob(
      makeJob({ scope: tenantA }),
      makeContext(),
      { now, continuationQueue: null, logReport: false },
    )
    expect(scopedResult.kind).toBe('scoped')
    expect(scopedResult.purged).toBe(1)
    expect(scopedResult.accessAudit).toBeNull()

    expect((await fork().findOneOrFail(FormSubmission, { id: subA.submissionId })).erasedAt).toBeInstanceOf(Date)
    expect((await fork().findOneOrFail(FormSubmission, { id: subB.submissionId })).erasedAt).toBeNull()
    expect(await fork().findOne(FormAccessAudit, { id: subB.oldAuditId! })).not.toBeNull()
  }, 60_000)
})
