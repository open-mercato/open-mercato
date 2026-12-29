import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test as base } from '@playwright/test'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { QueuedJob } from '@open-mercato/queue'
import { importFromAppRuntime } from '@open-mercato/core/helpers/integration/appRuntime'
import type { createRequestContainer as CreateRequestContainerFn } from '@open-mercato/shared/lib/di/container'
import { stableScheduleUuid } from '@open-mercato/shared/lib/retention/schedule'
import { DAY_MS } from '@open-mercato/shared/lib/retention/windows'
import type { FormsRetentionPurgePayload } from '../lib/retention'
import type { AnonymizeService } from '../services/anonymize-service'
import type { AttachmentService } from '../services/attachment-service'
import type { EncryptionService } from '../services/encryption-service'
import type { PdfSnapshotService } from '../services/pdf-snapshot-service'
import type { SubmissionService } from '../services/submission-service'

export const integrationMeta = {
  dependsOnModules: ['forms'],
}

const currentDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(currentDir, '..', '..', '..', '..', '..', '..')
const appDir = path.join(repoRoot, 'apps', 'mercato')
const runtimeAppRoot = process.env.OM_TEST_APP_ROOT?.trim()
  ? path.resolve(process.env.OM_TEST_APP_ROOT.trim())
  : appDir

const HOUR_MS = 3_600_000

const test = base.extend<object, { appRuntime: typeof CreateRequestContainerFn }>({
  appRuntime: [
    async ({}, use) => {
      const [{ bootstrapFromAppRoot }, { createRequestContainer }] = await Promise.all([
        importFromAppRuntime<typeof import('@open-mercato/shared/lib/bootstrap/dynamicLoader')>(
          '@open-mercato/shared/lib/bootstrap/dynamicLoader',
        ),
        importFromAppRuntime<typeof import('@open-mercato/shared/lib/di/container')>(
          '@open-mercato/shared/lib/di/container',
        ),
      ])
      await bootstrapFromAppRoot(runtimeAppRoot)
      await use(createRequestContainer)
    },
    { scope: 'worker', timeout: 150_000 },
  ],
})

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
  },
}

function makeJob(payload: unknown): QueuedJob<FormsRetentionPurgePayload> {
  return {
    id: `tc-forms-ret-${randomUUID()}`,
    payload,
    createdAt: new Date().toISOString(),
  } as QueuedJob<FormsRetentionPurgePayload>
}

async function withEnvVars<T>(
  overrides: Record<string, string | undefined>,
  run: () => Promise<T>,
): Promise<T> {
  const previous = new Map<string, string | undefined>()
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, process.env[key])
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  try {
    return await run()
  } finally {
    for (const [key, value] of previous.entries()) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

test.describe('TC-FORMS-RET-001: Forms operational retention', () => {
  test('erases expired submissions across two tenants, upgrades sensitive-only rows, isolates row failures, prunes aged audits, enforces write barriers, and respects switches', async ({
    appRuntime,
  }) => {
    const [
      entitiesMod,
      retentionMod,
      anonymizeMod,
      attachmentMod,
      pdfSnapshotMod,
      submissionMod,
      workerMod,
      setupMod,
    ] = await Promise.all([
      importFromAppRuntime<typeof import('../data/entities')>(
        '@open-mercato/core/modules/forms/data/entities',
      ),
      importFromAppRuntime<typeof import('../lib/retention')>(
        '@open-mercato/core/modules/forms/lib/retention',
      ),
      importFromAppRuntime<typeof import('../services/anonymize-service')>(
        '@open-mercato/core/modules/forms/services/anonymize-service',
      ),
      importFromAppRuntime<typeof import('../services/attachment-service')>(
        '@open-mercato/core/modules/forms/services/attachment-service',
      ),
      importFromAppRuntime<typeof import('../services/pdf-snapshot-service')>(
        '@open-mercato/core/modules/forms/services/pdf-snapshot-service',
      ),
      importFromAppRuntime<typeof import('../services/submission-service')>(
        '@open-mercato/core/modules/forms/services/submission-service',
      ),
      importFromAppRuntime<typeof import('../workers/retention-purge')>(
        '@open-mercato/core/modules/forms/workers/retention-purge',
      ),
      importFromAppRuntime<typeof import('../setup')>(
        '@open-mercato/core/modules/forms/setup',
      ),
    ])

    const {
      Form,
      FormAccessAudit,
      FormAttachment,
      FormConsentRecord,
      FormDistribution,
      FormInvitation,
      FormSubmission,
      FormSubmissionActor,
      FormSubmissionRevision,
      FormVersion,
    } = entitiesMod
    const {
      DEFAULT_FORMS_ACCESS_AUDIT_RETENTION_DAYS,
      FORMS_ACCESS_AUDIT_RETENTION_ENV_VAR,
      FORMS_MODULE_ID,
      FORMS_RETENTION_PURGE_QUEUE,
      FORMS_RETENTION_SCHEDULE_KEY,
      FORMS_SUBMISSION_RETENTION_ENABLED_ENV_VAR,
    } = retentionMod
    const { ANONYMIZED_FIELD_TOKEN } = anonymizeMod
    const { isAttachmentServiceError } = attachmentMod
    const { isPdfSnapshotServiceError } = pdfSnapshotMod
    const { isSubmissionServiceError } = submissionMod
    const AUDIT_WINDOW_MS = DEFAULT_FORMS_ACCESS_AUDIT_RETENTION_DAYS * DAY_MS

    const container = await appRuntime()
    const baseEm = container.resolve<EntityManager>('em')
    const fork = () => baseEm.fork()
    const encryption = container.resolve<EncryptionService>('formsEncryptionService')
    const anonymizeService = container.resolve<AnonymizeService>('formsAnonymizeService')
    const submissionService = container.resolve<SubmissionService>('formsSubmissionService')
    const attachmentService = container.resolve<AttachmentService>('formsAttachmentService')
    const pdfSnapshotService = container.resolve<PdfSnapshotService>('formsPdfSnapshotService')

    const now = new Date()
    const daysAgo = (days: number) => new Date(now.getTime() - days * DAY_MS)
    const tenantA = { tenantId: randomUUID(), organizationId: randomUUID() }
    const tenantB = { tenantId: randomUUID(), organizationId: randomUUID() }
    const orgIds = [tenantA.organizationId, tenantB.organizationId]
    const tenantIds = [tenantA.tenantId, tenantB.tenantId]

    const makeCtx = () => ({
      jobId: `tc-forms-ret-${randomUUID()}`,
      attemptNumber: 1,
      queueName: FORMS_RETENTION_PURGE_QUEUE,
      hasRegistration: (name: string) =>
        typeof container.hasRegistration === 'function' ? container.hasRegistration(name) : true,
      resolve: <T = unknown>(name: string) => container.resolve<T>(name),
    })

    const seedForm = async (args: {
      tenantId: string
      organizationId: string
      key: string
      retentionDays: number | null
      deletedAt?: Date | null
    }) => {
      const f = fork()
      const formId = randomUUID()
      const versionId = randomUUID()
      f.persist([
        f.create(Form, {
          id: formId,
          organizationId: args.organizationId,
          tenantId: args.tenantId,
          key: args.key,
          name: args.key,
          status: 'active',
          currentPublishedVersionId: versionId,
          defaultLocale: 'en',
          supportedLocales: ['en'],
          createdBy: randomUUID(),
          retentionDays: args.retentionDays,
          deletedAt: args.deletedAt ?? null,
          createdAt: now,
          updatedAt: now,
        }),
        f.create(FormVersion, {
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
          registryVersion: '1',
          publishedAt: now,
          createdAt: now,
          updatedAt: now,
        }),
      ])
      await f.flush()
      return { formId, versionId }
    }

    const seedSub = async (args: {
      id?: string
      tenantId: string
      organizationId: string
      formId: string
      formVersionId: string
      submittedAt: Date | null
      updatedAt: Date
      deletedAt?: Date | null
      answers: Record<string, unknown>
      corrupt?: boolean
      withArtifacts?: boolean
      oldAuditAt?: Date
      youngAuditAt?: Date
    }) => {
      const f = fork()
      const submissionId = args.id ?? randomUUID()
      const revisionId = randomUUID()
      const userId = randomUUID()
      const data = args.corrupt
        ? Buffer.from('corrupt-ciphertext', 'utf-8')
        : await encryption.encrypt(args.organizationId, Buffer.from(JSON.stringify(args.answers), 'utf-8'))
      const keyVersion = args.corrupt ? 1 : await encryption.currentKeyVersion(args.organizationId)

      let snapshotId: string | null = null
      if (args.withArtifacts) {
        snapshotId = randomUUID()
        f.persist([
          f.create(FormAttachment, {
            id: snapshotId,
            submissionId,
            organizationId: args.organizationId,
            fieldKey: '__snapshot__',
            kind: 'snapshot',
            payloadInline: await encryption.encrypt(args.organizationId, Buffer.from('%PDF-1.4', 'utf-8')),
            contentType: 'application/pdf',
            filename: 'snap.pdf',
            sizeBytes: 8,
            uploadedAt: args.updatedAt,
          }),
          f.create(FormAttachment, {
            id: randomUUID(),
            submissionId,
            organizationId: args.organizationId,
            fieldKey: 'doc',
            kind: 'user_upload',
            payloadInline: await encryption.encrypt(args.organizationId, Buffer.from('upload-bytes', 'utf-8')),
            contentType: 'application/pdf',
            filename: 'doc.pdf',
            sizeBytes: 12,
            uploadedBy: userId,
            uploadedAt: args.updatedAt,
          }),
        ])
        const distId = randomUUID()
        f.persist([
          f.create(FormDistribution, {
            id: distId,
            organizationId: args.organizationId,
            tenantId: args.tenantId,
            formId: args.formId,
            mode: 'personal',
            status: 'active',
            defaultLocale: 'en',
            requireCustomerAuth: false,
            allowMultipleSubmissions: false,
            responseCount: 0,
            createdBy: userId,
            createdAt: args.updatedAt,
            updatedAt: args.updatedAt,
          }),
          f.create(FormInvitation, {
            id: randomUUID(),
            distributionId: distId,
            organizationId: args.organizationId,
            tenantId: args.tenantId,
            recipientEmail: 'respondent@example.test',
            recipientName: 'Respondent Name',
            recipientRef: userId,
            tokenHash: `tok-${randomUUID()}`,
            status: 'submitted',
            sendCount: 0,
            submissionId,
            createdAt: args.updatedAt,
            updatedAt: args.updatedAt,
          }),
          f.create(FormConsentRecord, {
            id: randomUUID(),
            organizationId: args.organizationId,
            tenantId: args.tenantId,
            subjectType: 'customer',
            subjectId: userId,
            formId: args.formId,
            formVersionId: args.formVersionId,
            versionNumber: 1,
            submissionId,
            consentFieldKey: 'consent',
            clauseSha256: 'sha256-proof',
            signedAt: args.submittedAt ?? args.updatedAt,
            status: 'active',
            createdAt: args.updatedAt,
            updatedAt: args.updatedAt,
          }),
        ])
      }

      f.persist([
        f.create(FormSubmission, {
          id: submissionId,
          organizationId: args.organizationId,
          tenantId: args.tenantId,
          formVersionId: args.formVersionId,
          subjectType: 'customer',
          subjectId: userId,
          status: args.submittedAt ? 'submitted' : 'draft',
          currentRevisionId: revisionId,
          startedBy: userId,
          submittedBy: args.submittedAt ? userId : null,
          firstSavedAt: args.updatedAt,
          submittedAt: args.submittedAt,
          submitMetadata: { ip: '198.51.100.1', userAgent: 'Agent/1' },
          pdfSnapshotAttachmentId: snapshotId,
          anonymizedAt: null,
          erasedAt: null,
          createdAt: args.updatedAt,
          updatedAt: args.updatedAt,
          deletedAt: args.deletedAt ?? null,
        }),
        f.create(FormSubmissionActor, {
          submissionId,
          organizationId: args.organizationId,
          userId,
          role: 'patient',
          assignedAt: args.updatedAt,
          createdAt: args.updatedAt,
          updatedAt: args.updatedAt,
        }),
        f.create(FormSubmissionRevision, {
          id: revisionId,
          submissionId,
          organizationId: args.organizationId,
          revisionNumber: 1,
          data,
          encryptionKeyVersion: keyVersion,
          savedAt: args.updatedAt,
          savedBy: userId,
          savedByRole: 'patient',
          changeSource: 'user',
          changedFieldKeys: Object.keys(args.answers),
          changeSummary: 'Submitted answers',
          anonymizedAt: null,
        }),
      ])

      let oldAuditId: string | null = null
      if (args.oldAuditAt) {
        oldAuditId = randomUUID()
        f.persist(
          f.create(FormAccessAudit, {
            id: oldAuditId,
            organizationId: args.organizationId,
            submissionId,
            accessedBy: randomUUID(),
            accessedAt: args.oldAuditAt,
            accessPurpose: 'view',
            ip: '198.51.100.9',
            ua: 'OldUA',
          }),
        )
      }
      let youngAuditId: string | null = null
      if (args.youngAuditAt) {
        youngAuditId = randomUUID()
        f.persist(
          f.create(FormAccessAudit, {
            id: youngAuditId,
            organizationId: args.organizationId,
            submissionId,
            accessedBy: randomUUID(),
            accessedAt: args.youngAuditAt,
            accessPurpose: 'view',
            ip: '198.51.100.10',
            ua: 'YoungUA',
          }),
        )
      }

      await f.flush()
      await f.execute(`update "forms_form_submission" set "updated_at" = ? where "id" = ?`, [
        args.updatedAt,
        submissionId,
      ])
      return { submissionId, revisionId, userId, oldAuditId, youngAuditId }
    }

    try {
      const formA = await seedForm({ ...tenantA, key: `tc-ret-a-${randomUUID().slice(0, 6)}`, retentionDays: 30 })
      const formADeleted = await seedForm({
        ...tenantA,
        key: `tc-ret-adel-${randomUUID().slice(0, 6)}`,
        retentionDays: 30,
        deletedAt: daysAgo(5),
      })
      const formAForever = await seedForm({
        ...tenantA,
        key: `tc-ret-anull-${randomUUID().slice(0, 6)}`,
        retentionDays: null,
      })
      const formBShort = await seedForm({ ...tenantB, key: `tc-ret-b30-${randomUUID().slice(0, 6)}`, retentionDays: 30 })
      const formBLong = await seedForm({ ...tenantB, key: `tc-ret-b180-${randomUUID().slice(0, 6)}`, retentionDays: 180 })

      const subAExpired = await seedSub({
        ...tenantA,
        formId: formA.formId,
        formVersionId: formA.versionId,
        submittedAt: daysAgo(45),
        updatedAt: daysAgo(45),
        answers: { ssn: '123-45-6789', fullName: 'Expired A' },
        withArtifacts: true,
        oldAuditAt: new Date(now.getTime() - AUDIT_WINDOW_MS - 2 * HOUR_MS),
        youngAuditAt: new Date(now.getTime() - AUDIT_WINDOW_MS + 2 * HOUR_MS),
      })
      const subADeleted = await seedSub({
        ...tenantA,
        formId: formADeleted.formId,
        formVersionId: formADeleted.versionId,
        submittedAt: null,
        updatedAt: daysAgo(40),
        deletedAt: daysAgo(10),
        answers: { ssn: '222-33-4444', fullName: 'Deleted Form Sub' },
      })
      const subASensitive = await seedSub({
        ...tenantA,
        formId: formA.formId,
        formVersionId: formA.versionId,
        submittedAt: daysAgo(50),
        updatedAt: daysAgo(50),
        answers: { ssn: '333-44-5555', fullName: 'Prior Sensitive' },
      })
      await anonymizeService.anonymize(subASensitive.submissionId, tenantA, { mode: 'sensitive' })

      const subAFailing = await seedSub({
        id: '00000000-0000-4000-8000-000000000001',
        ...tenantA,
        formId: formA.formId,
        formVersionId: formA.versionId,
        submittedAt: daysAgo(45),
        updatedAt: daysAgo(45),
        answers: { fullName: 'Failing' },
        corrupt: true,
      })
      const subAAfterFail = await seedSub({
        id: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
        ...tenantA,
        formId: formA.formId,
        formVersionId: formA.versionId,
        submittedAt: daysAgo(45),
        updatedAt: daysAgo(45),
        answers: { ssn: '444-55-6666', fullName: 'After Failing' },
      })
      const subAYoung = await seedSub({
        ...tenantA,
        formId: formA.formId,
        formVersionId: formA.versionId,
        submittedAt: daysAgo(10),
        updatedAt: daysAgo(10),
        answers: { ssn: '555-66-7777', fullName: 'Young A' },
      })
      const subAForever = await seedSub({
        ...tenantA,
        formId: formAForever.formId,
        formVersionId: formAForever.versionId,
        submittedAt: daysAgo(500),
        updatedAt: daysAgo(500),
        answers: { ssn: '666-77-8888', fullName: 'Forever A' },
      })
      const subBExpired = await seedSub({
        ...tenantB,
        formId: formBShort.formId,
        formVersionId: formBShort.versionId,
        submittedAt: daysAgo(35),
        updatedAt: daysAgo(35),
        answers: { ssn: '777-88-9999', fullName: 'Expired B' },
        oldAuditAt: new Date(now.getTime() - AUDIT_WINDOW_MS - 3 * HOUR_MS),
      })
      const subBLongControl = await seedSub({
        ...tenantB,
        formId: formBLong.formId,
        formVersionId: formBLong.versionId,
        submittedAt: daysAgo(60),
        updatedAt: daysAgo(60),
        answers: { ssn: '888-99-0000', fullName: 'Long Window B' },
      })

      // Bad scope rejected
      await expect(
        workerMod.handleFormsRetentionPurgeJob(
          makeJob({ scope: { organizationId: tenantA.organizationId } }),
          makeCtx(),
          { now, continuationQueue: null, logReport: false },
        ),
      ).rejects.toThrow()

      // Switch off changes nothing
      await withEnvVars(
        {
          [FORMS_SUBMISSION_RETENTION_ENABLED_ENV_VAR]: 'false',
          [FORMS_ACCESS_AUDIT_RETENTION_ENV_VAR]: '0',
        },
        async () => {
          const res = await workerMod.handleFormsRetentionPurgeJob(makeJob({}), makeCtx(), {
            now,
            continuationQueue: null,
            logReport: false,
          })
          expect(res.submissionsDisabled).toBe(true)
          expect(res.purged).toBe(0)
          expect(res.accessAudit?.disabled).toBe(true)
        },
      )

      // System tick runs across both tenants
      const run1 = await withEnvVars(
        {
          [FORMS_SUBMISSION_RETENTION_ENABLED_ENV_VAR]: undefined,
          [FORMS_ACCESS_AUDIT_RETENTION_ENV_VAR]: undefined,
        },
        () =>
          workerMod.handleFormsRetentionPurgeJob(makeJob({}), makeCtx(), {
            now,
            batchSize: 2,
            continuationQueue: null,
            logReport: false,
          }),
      )
      expect(run1.purged).toBeGreaterThanOrEqual(5)
      expect(run1.failed).toBeGreaterThanOrEqual(1)

      // Verify full erasure on eligible rows (including soft-deleted, sensitive-only upgrade, post-failure row, tenant B)
      for (const item of [
        { orgId: tenantA.organizationId, sub: subAExpired },
        { orgId: tenantA.organizationId, sub: subADeleted },
        { orgId: tenantA.organizationId, sub: subASensitive },
        { orgId: tenantA.organizationId, sub: subAAfterFail },
        { orgId: tenantB.organizationId, sub: subBExpired },
      ]) {
        const sub = await fork().findOneOrFail(FormSubmission, { id: item.sub.submissionId })
        expect(sub.erasedAt).toBeInstanceOf(Date)
        const rev = await fork().findOneOrFail(FormSubmissionRevision, { id: item.sub.revisionId })
        expect(rev.changeSummary).toBeNull()
        const decoded = JSON.parse(
          (await encryption.decrypt(item.orgId, rev.data)).toString('utf-8'),
        ) as Record<string, unknown>
        expect(decoded.fullName).toBe(ANONYMIZED_FIELD_TOKEN)
        expect(decoded.ssn).toBe(ANONYMIZED_FIELD_TOKEN)
      }

      // Controls stay intact
      for (const control of [subAYoung, subAForever, subBLongControl]) {
        const sub = await fork().findOneOrFail(FormSubmission, { id: control.submissionId })
        expect(sub.erasedAt).toBeNull()
      }

      // Old audits gone, young audit on erased submission scrubbed, consent proof kept
      expect(await fork().findOne(FormAccessAudit, { id: subAExpired.oldAuditId! })).toBeNull()
      expect(await fork().findOne(FormAccessAudit, { id: subBExpired.oldAuditId! })).toBeNull()
      const youngAudit = await fork().findOne(FormAccessAudit, { id: subAExpired.youngAuditId! })
      expect(youngAudit?.ip).toBeNull()
      expect(youngAudit?.ua).toBeNull()
      const consents = await fork().find(FormConsentRecord, { submissionId: subAExpired.submissionId })
      expect(consents).toHaveLength(1)

      // Post-erasure write refusal
      await expect(
        submissionService.reopen({
          ...tenantA,
          submissionId: subAExpired.submissionId,
          reopenedBy: subAExpired.userId,
        }),
      ).rejects.toThrow()
      try {
        await attachmentService.storeUpload({
          ...tenantA,
          submissionId: subAExpired.submissionId,
          fieldKey: 'doc',
          filename: 'x.pdf',
          contentType: 'application/pdf',
          bytes: Buffer.from('%PDF-1.4'),
          uploadedBy: subAExpired.userId,
        })
        throw new Error('Expected storeUpload to refuse erased submission')
      } catch (error) {
        expect(isAttachmentServiceError(error) && error.code === 'SUBMISSION_ERASED').toBe(true)
      }
      try {
        await pdfSnapshotService.ensureSnapshot({
          ...tenantA,
          submissionId: subAExpired.submissionId,
        })
        throw new Error('Expected ensureSnapshot to refuse erased submission')
      } catch (error) {
        expect(isPdfSnapshotServiceError(error) && error.code === 'SUBMISSION_ERASED').toBe(true)
      }
      try {
        await submissionService.save({
          ...tenantA,
          submissionId: subAExpired.submissionId,
          baseRevisionId: subAExpired.revisionId,
          patch: { fullName: 'Refill' },
          savedBy: subAExpired.userId,
        })
        throw new Error('Expected save to refuse erased submission')
      } catch (error) {
        expect(isSubmissionServiceError(error) && error.code === 'SUBMISSION_ERASED').toBe(true)
      }

      // Idempotency on second run (remove failing fixture first)
      await fork().nativeDelete(FormSubmission, { id: subAFailing.submissionId })
      const run2 = await workerMod.handleFormsRetentionPurgeJob(makeJob({}), makeCtx(), {
        now,
        continuationQueue: null,
        logReport: false,
      })
      expect(run2.purged).toBe(0)
      expect(run2.accessAudit?.affected).toBe(0)

      // Schedule registration check
      let capturedReg: Record<string, unknown> | null = null
      await setupMod.setup.seedDefaults!({
        em: fork(),
        container: {
          hasRegistration: (name: string) => name === 'schedulerService',
          resolve: <T,>() =>
            ({
              register: async (reg: Record<string, unknown>) => {
                capturedReg = reg
              },
            }) as unknown as T,
        } as never,
        tenantId: tenantA.tenantId,
        organizationId: tenantA.organizationId,
      })
      expect(capturedReg).toMatchObject({
        id: stableScheduleUuid(FORMS_RETENTION_SCHEDULE_KEY),
        targetQueue: FORMS_RETENTION_PURGE_QUEUE,
        sourceModule: FORMS_MODULE_ID,
      })
    } finally {
      const clean = fork()
      await clean.nativeDelete(FormAccessAudit, { organizationId: { $in: orgIds } })
      await clean.nativeDelete(FormAttachment, { organizationId: { $in: orgIds } })
      await clean.nativeDelete(FormConsentRecord, { tenantId: { $in: tenantIds } })
      await clean.nativeDelete(FormInvitation, { tenantId: { $in: tenantIds } })
      await clean.nativeDelete(FormDistribution, { tenantId: { $in: tenantIds } })
      await clean.nativeDelete(FormSubmissionRevision, { organizationId: { $in: orgIds } })
      await clean.nativeDelete(FormSubmissionActor, { organizationId: { $in: orgIds } })
      await clean.nativeDelete(FormSubmission, { tenantId: { $in: tenantIds } })
      await clean.nativeDelete(FormVersion, { tenantId: { $in: tenantIds } })
      await clean.nativeDelete(Form, { tenantId: { $in: tenantIds } })
    }
  })
})
