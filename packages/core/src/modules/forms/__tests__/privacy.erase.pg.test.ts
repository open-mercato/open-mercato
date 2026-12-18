import { randomUUID } from 'node:crypto'
import { MikroORM, ReflectMetadataProvider } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import type { PrivacyEraseReceiptTransaction } from '@open-mercato/shared/modules/privacy'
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
} from '../data/entities'
import { createFormsPrivacyHandler } from '../lib/privacy'
import { ANONYMIZED_FIELD_TOKEN } from '../services/anonymize-service'
import { DevDeterministicKmsAdapter, FormsEncryptionService } from '../services/encryption-service'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

describeWithPostgres('forms subject hard deletion and safe fallback on PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({
        POSTGRES_DB: 'forms_privacy_test',
        POSTGRES_USER: 'forms_privacy_test',
        POSTGRES_PASSWORD: 'forms_privacy_test',
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start()
    orm = await MikroORM.init({
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'forms_privacy_test',
      user: 'forms_privacy_test',
      password: 'forms_privacy_test',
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
  }, 120_000)

  afterAll(async () => {
    await orm?.close(true)
    await postgres?.stop()
  })

  function createEncryptionService() {
    return new FormsEncryptionService({
      emFactory: () => orm.em.fork(),
      kmsAdapter: new DevDeterministicKmsAdapter('forms-privacy-pg-test-kms'),
    })
  }

  function createReceiptRecorder() {
    const receipts = new Map<string, unknown>()
    let executions = 0
    const forId = (receiptId: string): PrivacyEraseReceiptTransaction =>
      async (kind, mutate) => {
        const key = `${kind}:${receiptId}`
        if (receipts.has(key)) {
          return receipts.get(key) as never
        }
        return orm.em.fork().transactional(async (tx) => {
          executions += 1
          const result = await mutate(tx)
          receipts.set(key, result)
          return result
        })
      }
    return { forId, getExecutions: () => executions }
  }

  async function seed(shared = false) {
    const em = orm.em.fork()
    const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
    const subject = { kind: 'customers:person', id: randomUUID() }
    const submission = em.create(FormSubmission, {
      ...scope,
      subjectId: subject.id,
      subjectType: subject.kind,
      formVersionId: randomUUID(),
      startedBy: subject.id,
      deletedAt: new Date(),
    })
    await em.flush()
    const revision = em.create(FormSubmissionRevision, {
      submissionId: submission.id,
      organizationId: scope.organizationId,
      revisionNumber: 1,
      data: Buffer.from('opaque encrypted bytes'),
      savedBy: subject.id,
      savedByRole: 'respondent',
      encryptionKeyVersion: 1,
    })
    em.create(FormSubmissionActor, {
      submissionId: submission.id,
      organizationId: scope.organizationId,
      userId: shared ? randomUUID() : subject.id,
      role: 'respondent',
    })
    await em.flush()
    return { request: { scope, subject, lookup: {} }, submission, revision }
  }

  async function seedPublicStartSubmission(opts: {
    email: string
    answers?: Record<string, unknown>
    opaqueRevision?: boolean
    extraActorId?: string
    adminViewerId?: string
    withConsent?: boolean
    otherSubjectId?: string
    secondInvitationEmail?: string
  }) {
    const em = orm.em.fork()
    const enc = createEncryptionService()
    const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
    const subject = { kind: 'customers:person', id: randomUUID() }
    const formId = randomUUID()
    const formVersionId = randomUUID()
    const distributionId = randomUUID()
    const invitation = em.create(FormInvitation, {
      ...scope,
      distributionId,
      recipientEmail: opts.email,
      recipientName: `Respondent ${opts.email}`,
      recipientRef: 'ext-ref-1',
      status: 'submitted',
      tokenHash: `tok-${randomUUID()}`,
      lastError: `bounce ${opts.email}`,
    })
    await em.flush()

    const snapshotAttachmentId = randomUUID()
    const submission = em.create(FormSubmission, {
      ...scope,
      formVersionId,
      subjectType: opts.otherSubjectId ? 'customers:person' : 'forms_invitation',
      subjectId: opts.otherSubjectId ?? invitation.id,
      status: 'submitted',
      startedBy: opts.otherSubjectId ?? invitation.id,
      submittedBy: opts.otherSubjectId ?? invitation.id,
      pdfSnapshotAttachmentId: snapshotAttachmentId,
      submitMetadata: { ip: '198.51.100.42', ua: 'PublicStartAgent/1.0' },
    })
    await em.flush()

    invitation.submissionId = submission.id
    const encryptedData = opts.opaqueRevision
      ? Buffer.from('opaque-corrupt-ciphertext')
      : await enc.encrypt(
          scope.organizationId,
          Buffer.from(JSON.stringify(opts.answers ?? { full_name: 'Alice Public', notes: opts.email }), 'utf-8'),
        )
    const keyVersion = opts.opaqueRevision ? 1 : await enc.currentKeyVersion(scope.organizationId)
    const revision = em.create(FormSubmissionRevision, {
      submissionId: submission.id,
      organizationId: scope.organizationId,
      revisionNumber: 1,
      data: encryptedData,
      encryptionKeyVersion: keyVersion,
      savedBy: opts.otherSubjectId ?? invitation.id,
      savedByRole: 'participant',
      changeSummary: `Updated by ${opts.email}`,
    })
    const actor = em.create(FormSubmissionActor, {
      submissionId: submission.id,
      organizationId: scope.organizationId,
      userId: opts.otherSubjectId ?? invitation.id,
      role: 'participant',
    })
    const snapshotAttachment = em.create(FormAttachment, {
      id: snapshotAttachmentId,
      submissionId: submission.id,
      organizationId: scope.organizationId,
      fieldKey: '__snapshot__',
      kind: 'snapshot',
      fileId: null,
      filename: `submission-${submission.id}.pdf`,
      contentType: 'application/pdf',
      sizeBytes: 64,
      uploadedBy: opts.otherSubjectId ?? invitation.id,
      payloadInline: Buffer.from('%PDF-1.4 inline-snapshot-bytes'),
    })
    const attachment = em.create(FormAttachment, {
      id: randomUUID(),
      submissionId: submission.id,
      organizationId: scope.organizationId,
      fieldKey: 'id_scan',
      kind: 'user_upload',
      fileId: randomUUID(),
      filename: 'scan.png',
      contentType: 'image/png',
      sizeBytes: 128,
      uploadedBy: opts.otherSubjectId ?? invitation.id,
      payloadInline: Buffer.from('inline-secret-bytes'),
    })
    if (opts.extraActorId) {
      em.create(FormSubmissionActor, {
        submissionId: submission.id,
        organizationId: scope.organizationId,
        userId: opts.extraActorId,
        role: 'co_respondent',
      })
    }
    let adminAudit: FormAccessAudit | null = null
    if (opts.adminViewerId) {
      adminAudit = em.create(FormAccessAudit, {
        submissionId: submission.id,
        organizationId: scope.organizationId,
        accessedBy: opts.adminViewerId,
        accessPurpose: 'view',
        ip: '10.9.9.1',
        ua: 'AdminBrowser/2.0',
      })
    }
    let consent: FormConsentRecord | null = null
    if (opts.withConsent) {
      consent = em.create(FormConsentRecord, {
        ...scope,
        subjectType: submission.subjectType,
        subjectId: submission.subjectId,
        formId,
        formVersionId,
        versionNumber: 1,
        submissionId: submission.id,
        consentFieldKey: 'gdpr_consent',
        clauseSha256: 'deadbeef'.repeat(8),
        signedAt: new Date(),
        status: 'active',
      })
    }
    if (opts.secondInvitationEmail) {
      em.create(FormInvitation, {
        ...scope,
        distributionId,
        submissionId: submission.id,
        recipientEmail: opts.secondInvitationEmail,
        recipientName: 'Second Recipient',
        status: 'sent',
      })
    }
    await em.flush()

    return {
      scope,
      subject,
      request: { scope, subject, lookup: { emails: [opts.email] } },
      invitation,
      submission,
      revision,
      actor,
      snapshotAttachment,
      attachment,
      adminAudit,
      consent,
      enc,
    }
  }

  async function seedPortalSubmission(opts: {
    adminViewerId?: string
    extraActorId?: string
    answers?: Record<string, unknown>
    opaqueRevision?: boolean
  } = {}) {
    const em = orm.em.fork()
    const enc = createEncryptionService()
    const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
    const portalSubject = { kind: 'customer_accounts:user', id: randomUUID() }
    const submission = em.create(FormSubmission, {
      ...scope,
      formVersionId: randomUUID(),
      subjectType: 'customer',
      subjectId: portalSubject.id,
      status: 'submitted',
      startedBy: portalSubject.id,
      submittedBy: portalSubject.id,
      submitMetadata: { ip: '198.51.100.77', ua: 'PortalBrowser/1.0' },
    })
    await em.flush()

    const encryptedData = opts.opaqueRevision
      ? Buffer.from('opaque-portal-bytes')
      : await enc.encrypt(
          scope.organizationId,
          Buffer.from(JSON.stringify(opts.answers ?? { full_name: 'Portal Pat', notes: 'Portal note' }), 'utf-8'),
        )
    const keyVersion = opts.opaqueRevision ? 1 : await enc.currentKeyVersion(scope.organizationId)
    const revision = em.create(FormSubmissionRevision, {
      submissionId: submission.id,
      organizationId: scope.organizationId,
      revisionNumber: 1,
      data: encryptedData,
      encryptionKeyVersion: keyVersion,
      savedBy: portalSubject.id,
      savedByRole: 'participant',
      changeSummary: 'Portal submit',
    })
    const actor = em.create(FormSubmissionActor, {
      submissionId: submission.id,
      organizationId: scope.organizationId,
      userId: portalSubject.id,
      role: 'participant',
    })
    if (opts.extraActorId) {
      em.create(FormSubmissionActor, {
        submissionId: submission.id,
        organizationId: scope.organizationId,
        userId: opts.extraActorId,
        role: 'co_respondent',
      })
    }
    let adminAudit: FormAccessAudit | null = null
    if (opts.adminViewerId) {
      adminAudit = em.create(FormAccessAudit, {
        submissionId: submission.id,
        organizationId: scope.organizationId,
        accessedBy: opts.adminViewerId,
        accessPurpose: 'view',
        ip: '10.8.8.8',
        ua: 'AdminPortalReview/1.0',
      })
    }
    await em.flush()

    return {
      scope,
      subject: portalSubject,
      request: { scope, subject: portalSubject, lookup: {} },
      submission,
      revision,
      actor,
      adminAudit,
      enc,
    }
  }

  it('physically deletes scoped soft-deleted submissions and revisions and safely retries', async () => {
    const { request, submission, revision } = await seed()
    const unrelated = await seed()
    const handler = createFormsPrivacyHandler(orm.em.fork())
    const preview = await handler.eraseSubject!(request, { dryRun: true, mode: 'hard_delete' })
    expect(preview.deleted).toBe(3)
    expect(await orm.em.fork().count(FormSubmission, { id: submission.id })).toBe(1)
    const result = await handler.eraseSubject!(request, { dryRun: false, mode: 'hard_delete' })
    expect(result).toEqual(preview)
    const verification = orm.em.fork()
    expect(await verification.count(FormSubmission, { id: submission.id })).toBe(0)
    expect(await verification.count(FormSubmissionRevision, { id: revision.id })).toBe(0)
    expect(await verification.count(FormSubmissionActor, { submissionId: submission.id })).toBe(0)
    expect(await verification.count(FormSubmission, { id: unrelated.submission.id })).toBe(1)
    const replay = await handler.eraseSubject!(request, { dryRun: false, mode: 'hard_delete' })
    expect(replay).toMatchObject({ deleted: 0, anonymized: 0, blockers: [], filesToDelete: [] })
  })

  it('refuses deletion when a second respondent is linked and leaves the revision intact under strict and fallback', async () => {
    const { request, submission, revision } = await seed(true)
    const handler = createFormsPrivacyHandler(orm.em.fork(), createEncryptionService())
    const strictBlocked = await handler.eraseSubject!(request, { dryRun: false, mode: 'hard_delete' })
    expect(strictBlocked.blockers).toEqual([expect.objectContaining({
      reason: 'other_party',
      canFallbackAnonymize: false,
      requiresRootRef: request.subject,
    })])
    const fallbackPreview = await handler.eraseSubject!(request, {
      dryRun: true,
      mode: 'hard_delete',
      fallbackToAnonymize: true,
    })
    const fallbackApply = await handler.eraseSubject!(request, {
      dryRun: false,
      mode: 'hard_delete',
      fallbackToAnonymize: true,
    })
    expect(fallbackPreview.blockers).toEqual([expect.objectContaining({
      reason: 'other_party',
      canFallbackAnonymize: false,
      requiresRootRef: request.subject,
    })])
    expect(fallbackApply).toEqual(fallbackPreview)
    const verification = orm.em.fork()
    expect(await verification.count(FormSubmission, { id: submission.id })).toBe(1)
    expect(await verification.count(FormSubmissionRevision, { id: revision.id })).toBe(1)
  })

  it('public/start path: refuses strict hard_delete with canFallbackAnonymize=true, safely anonymizes on approved fallback with receipt, and preserves admin audit and consent proof', async () => {
    const adminViewerId = randomUUID()
    const target = await seedPublicStartSubmission({
      email: `public-target-${randomUUID().slice(0, 8)}@example.com`,
      answers: { full_name: 'Public Target', notes: 'Sensitive public notes' },
      adminViewerId,
      withConsent: true,
    })
    const control = await seedPublicStartSubmission({
      email: `public-control-${randomUUID().slice(0, 8)}@example.com`,
      answers: { full_name: 'Control Person', notes: 'Keep intact' },
    })

    const handler = createFormsPrivacyHandler(orm.em.fork(), () => target.enc)
    const receipts = createReceiptRecorder()

    const strictPreview = await handler.eraseSubject!(target.request, {
      dryRun: true,
      mode: 'hard_delete',
      fallbackToAnonymize: false,
    })
    const strictApply = await handler.eraseSubject!(target.request, {
      dryRun: false,
      mode: 'hard_delete',
      fallbackToAnonymize: false,
    })
    expect(strictApply).toEqual(strictPreview)
    expect(strictPreview.blockers).toEqual([expect.objectContaining({
      table: 'forms_form_submission',
      count: 1,
      reason: 'other_party',
      canFallbackAnonymize: true,
      subject: target.subject,
      requiresRootRef: target.subject,
    })])

    const counted = await handler.countSubject!(target.request)
    expect(counted.files).toBe(1) // only the linked platform upload fileId, never the inline PDF snapshot id

    const exported = await handler.exportSubject(target.request)
    expect(exported.files).toEqual([
      { attachmentId: target.attachment.fileId!, fileName: 'scan.png' },
    ])
    expect(exported.files?.some((f) => f.attachmentId === target.snapshotAttachment.id)).toBe(false)

    const fallbackPreview = await handler.eraseSubject!(target.request, {
      dryRun: true,
      mode: 'hard_delete',
      fallbackToAnonymize: true,
    })
    expect(fallbackPreview.blockers).toEqual([])
    expect(fallbackPreview.deleted).toBe(1) // invitation actor
    expect(fallbackPreview.anonymized).toBe(5) // submission + revision + inline snapshot + upload attachment + invitation
    expect(fallbackPreview.retained).toEqual([expect.objectContaining({
      table: 'forms_consent_record',
      count: 1,
      reason: 'legal_retention',
      disposition: 'independent_evidence',
    })])
    expect(fallbackPreview.filesToDelete).toEqual([target.attachment.fileId!])

    const execution = {
      runId: randomUUID(),
      receiptId: 'forms-public-fallback-1',
      leaseToken: randomUUID(),
      withReceipt: receipts.forId('forms-public-fallback-1'),
    }
    const fallbackApply = await handler.eraseSubject!(target.request, {
      dryRun: false,
      mode: 'hard_delete',
      fallbackToAnonymize: true,
      execution,
    })
    expect(fallbackApply).toEqual(fallbackPreview)
    expect(receipts.getExecutions()).toBe(1)

    // Replaying with the same receipt returns the cached result without re-executing
    const replayed = await handler.eraseSubject!(target.request, {
      dryRun: false,
      mode: 'hard_delete',
      fallbackToAnonymize: true,
      execution,
    })
    expect(replayed).toEqual(fallbackPreview)
    expect(receipts.getExecutions()).toBe(1)

    const verifyEm = orm.em.fork()
    const reloadedSub = await verifyEm.findOneOrFail(FormSubmission, { id: target.submission.id })
    expect(reloadedSub.anonymizedAt).not.toBeNull()
    expect(reloadedSub.pdfSnapshotAttachmentId).toBeNull()
    expect(reloadedSub.submitMetadata).toEqual(expect.objectContaining({ erasure_mode: 'erasure' }))

    const reloadedRev = await verifyEm.findOneOrFail(FormSubmissionRevision, { id: target.revision.id })
    const decrypted = JSON.parse((await target.enc.decrypt(target.scope.organizationId, reloadedRev.data)).toString('utf-8'))
    expect(decrypted).toEqual({
      full_name: ANONYMIZED_FIELD_TOKEN,
      notes: ANONYMIZED_FIELD_TOKEN,
    })
    expect(reloadedRev.changeSummary).toBeNull()
    expect(reloadedRev.anonymizedAt).not.toBeNull()

    const reloadedInv = await verifyEm.findOneOrFail(FormInvitation, { id: target.invitation.id })
    expect(reloadedInv.recipientEmail).toBeNull()
    expect(reloadedInv.recipientName).toBeNull()
    expect(reloadedInv.recipientRef).toBeNull()
    expect(reloadedInv.lastError).toBeNull()
    expect(reloadedInv.tokenHash).toBeNull()

    const reloadedAtt = await verifyEm.findOneOrFail(FormAttachment, { id: target.attachment.id })
    expect(reloadedAtt.fileId).toBeNull()
    expect(reloadedAtt.payloadInline).toBeNull()
    expect(reloadedAtt.filename).toBeNull()
    expect(reloadedAtt.uploadedBy).toBeNull()

    const reloadedSnap = await verifyEm.findOneOrFail(FormAttachment, { id: target.snapshotAttachment.id })
    expect(reloadedSnap.fileId).toBeNull()
    expect(reloadedSnap.payloadInline).toBeNull()
    expect(reloadedSnap.filename).toBeNull()
    expect(reloadedSnap.removedAt).not.toBeNull()

    expect(await verifyEm.count(FormSubmissionActor, { id: target.actor.id })).toBe(0)
    expect(await verifyEm.count(FormConsentRecord, { id: target.consent!.id })).toBe(1)

    const reloadedAdminAudit = await verifyEm.findOneOrFail(FormAccessAudit, { id: target.adminAudit!.id })
    expect(reloadedAdminAudit.accessedBy).toBe(adminViewerId)
    expect(reloadedAdminAudit.ip).toBe('10.9.9.1')
    expect(reloadedAdminAudit.ua).toBe('AdminBrowser/2.0')

    // Independent control submission remains completely intact
    const reloadedControlRev = await verifyEm.findOneOrFail(FormSubmissionRevision, { id: control.revision.id })
    const controlDecrypted = JSON.parse(
      (await control.enc.decrypt(control.scope.organizationId, reloadedControlRev.data)).toString('utf-8'),
    )
    expect(controlDecrypted).toEqual({ full_name: 'Control Person', notes: 'Keep intact' })
  })

  it('portal path: directly hard-deletes clean customer_accounts:user submissions and falls back safely when admin audit exists', async () => {
    // 1. Clean portal self-submission (subject_type = 'customer', subject_id = portalUserId)
    const cleanPortal = await seedPortalSubmission()
    const cleanHandler = createFormsPrivacyHandler(orm.em.fork(), () => cleanPortal.enc)
    const cleanPreview = await cleanHandler.eraseSubject!(cleanPortal.request, {
      dryRun: true,
      mode: 'hard_delete',
      fallbackToAnonymize: false,
    })
    expect(cleanPreview.blockers).toEqual([])
    expect(cleanPreview.deleted).toBe(3) // submission + revision + actor
    const cleanApply = await cleanHandler.eraseSubject!(cleanPortal.request, {
      dryRun: false,
      mode: 'hard_delete',
      fallbackToAnonymize: false,
    })
    expect(cleanApply).toEqual(cleanPreview)
    expect(await orm.em.fork().count(FormSubmission, { id: cleanPortal.submission.id })).toBe(0)

    // 2. Admin-viewed portal submission: strict refuses (canFallbackAnonymize=true), fallback anonymizes and keeps admin audit
    const adminViewerId = randomUUID()
    const auditedPortal = await seedPortalSubmission({
      adminViewerId,
      answers: { full_name: 'Audited Portal User', notes: 'Portal secret' },
    })
    const auditedHandler = createFormsPrivacyHandler(orm.em.fork(), () => auditedPortal.enc)

    const strictRes = await auditedHandler.eraseSubject!(auditedPortal.request, {
      dryRun: false,
      mode: 'hard_delete',
      fallbackToAnonymize: false,
    })
    expect(strictRes.blockers).toEqual([expect.objectContaining({
      table: 'forms_form_submission',
      count: 1,
      reason: 'other_party',
      canFallbackAnonymize: true,
    })])

    const fallbackPreview = await auditedHandler.eraseSubject!(auditedPortal.request, {
      dryRun: true,
      mode: 'hard_delete',
      fallbackToAnonymize: true,
    })
    const fallbackApply = await auditedHandler.eraseSubject!(auditedPortal.request, {
      dryRun: false,
      mode: 'hard_delete',
      fallbackToAnonymize: true,
    })
    expect(fallbackApply).toEqual(fallbackPreview)
    expect(fallbackApply.blockers).toEqual([])
    expect(fallbackApply.deleted).toBe(1) // portal actor
    expect(fallbackApply.anonymized).toBe(2) // submission + revision

    const verifyEm = orm.em.fork()
    const reloadedRev = await verifyEm.findOneOrFail(FormSubmissionRevision, { id: auditedPortal.revision.id })
    const decrypted = JSON.parse(
      (await auditedPortal.enc.decrypt(auditedPortal.scope.organizationId, reloadedRev.data)).toString('utf-8'),
    )
    expect(decrypted).toEqual({
      full_name: ANONYMIZED_FIELD_TOKEN,
      notes: ANONYMIZED_FIELD_TOKEN,
    })
    const reloadedAudit = await verifyEm.findOneOrFail(FormAccessAudit, { id: auditedPortal.adminAudit!.id })
    expect(reloadedAudit.accessedBy).toBe(adminViewerId)
    expect(reloadedAudit.ip).toBe('10.8.8.8')
  })

  it('fails closed on unsafe mixed-subject and opaque records (co-respondent, foreign subject, second invitation, opaque revision, missing KMS)', async () => {
    const coRespondent = await seedPublicStartSubmission({
      email: `coresp-${randomUUID().slice(0, 8)}@example.com`,
      extraActorId: randomUUID(),
    })
    const foreignOwner = await seedPublicStartSubmission({
      email: `foreign-${randomUUID().slice(0, 8)}@example.com`,
      otherSubjectId: randomUUID(),
    })
    const secondInvite = await seedPublicStartSubmission({
      email: `multi-inv-${randomUUID().slice(0, 8)}@example.com`,
      secondInvitationEmail: `other-inv-${randomUUID().slice(0, 8)}@example.com`,
    })
    const opaquePublic = await seedPublicStartSubmission({
      email: `opaque-${randomUUID().slice(0, 8)}@example.com`,
      opaqueRevision: true,
    })
    const portalCoRespondent = await seedPortalSubmission({
      extraActorId: randomUUID(),
    })

    const cases = [
      { label: 'public/start co-respondent', target: coRespondent, withEnc: true },
      { label: 'invitation linked to foreign subject', target: foreignOwner, withEnc: true },
      { label: 'second recipient invitation on same submission', target: secondInvite, withEnc: true },
      { label: 'opaque encrypted revision bytes', target: opaquePublic, withEnc: true },
      { label: 'portal co-respondent', target: portalCoRespondent, withEnc: true },
      { label: 'public/start without encryption service', target: await seedPublicStartSubmission({ email: `nokms-${randomUUID().slice(0, 8)}@example.com` }), withEnc: false },
    ] as const

    for (const item of cases) {
      const handler = createFormsPrivacyHandler(
        orm.em.fork(),
        item.withEnc ? () => item.target.enc : null,
      )
      const beforeRev = await orm.em.fork().findOneOrFail(FormSubmissionRevision, { id: item.target.revision.id })

      const preview = await handler.eraseSubject!(item.target.request, {
        dryRun: true,
        mode: 'hard_delete',
        fallbackToAnonymize: true,
      })
      const apply = await handler.eraseSubject!(item.target.request, {
        dryRun: false,
        mode: 'hard_delete',
        fallbackToAnonymize: true,
      })
      expect({ label: item.label, blockers: preview.blockers }).toEqual({
        label: item.label,
        blockers: [expect.objectContaining({
          table: 'forms_form_submission',
          reason: 'other_party',
          canFallbackAnonymize: false,
        })],
      })
      expect(apply).toEqual(preview)

      const afterRev = await orm.em.fork().findOneOrFail(FormSubmissionRevision, { id: item.target.revision.id })
      expect(afterRev.data.equals(beforeRev.data)).toBe(true)
      expect(afterRev.anonymizedAt).toBeNull()
    }
  })

  it('mixed batch (portal direct + public/start invitation): strict refuses with zero partial deletes; fallback hard-deletes portal and anonymizes public/start in one receipt', async () => {
    const em = orm.em.fork()
    const enc = createEncryptionService()
    const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
    const portalSubject = { kind: 'customer_accounts:user', id: randomUUID() }
    const email = `mixed-${randomUUID().slice(0, 8)}@example.com`

    // 1. Direct portal submission
    const portalSub = em.create(FormSubmission, {
      ...scope,
      formVersionId: randomUUID(),
      subjectType: 'customer',
      subjectId: portalSubject.id,
      status: 'submitted',
      startedBy: portalSubject.id,
      submittedBy: portalSubject.id,
    })
    await em.flush()
    const portalRev = em.create(FormSubmissionRevision, {
      submissionId: portalSub.id,
      organizationId: scope.organizationId,
      revisionNumber: 1,
      data: await enc.encrypt(scope.organizationId, Buffer.from(JSON.stringify({ full_name: 'Mixed Portal' }), 'utf-8')),
      encryptionKeyVersion: await enc.currentKeyVersion(scope.organizationId),
      savedBy: portalSubject.id,
      savedByRole: 'participant',
    })
    em.create(FormSubmissionActor, {
      submissionId: portalSub.id,
      organizationId: scope.organizationId,
      userId: portalSubject.id,
      role: 'participant',
    })

    // 2. Public/start invitation submission in same tenant/org
    const inv = em.create(FormInvitation, {
      ...scope,
      distributionId: randomUUID(),
      recipientEmail: email,
      recipientName: 'Mixed Public',
      status: 'submitted',
      tokenHash: `tok-${randomUUID()}`,
    })
    await em.flush()
    const pubSub = em.create(FormSubmission, {
      ...scope,
      formVersionId: randomUUID(),
      subjectType: 'forms_invitation',
      subjectId: inv.id,
      status: 'submitted',
      startedBy: inv.id,
      submittedBy: inv.id,
    })
    await em.flush()
    inv.submissionId = pubSub.id
    const pubRev = em.create(FormSubmissionRevision, {
      submissionId: pubSub.id,
      organizationId: scope.organizationId,
      revisionNumber: 1,
      data: await enc.encrypt(scope.organizationId, Buffer.from(JSON.stringify({ full_name: 'Mixed Public' }), 'utf-8')),
      encryptionKeyVersion: await enc.currentKeyVersion(scope.organizationId),
      savedBy: inv.id,
      savedByRole: 'participant',
    })
    em.create(FormSubmissionActor, {
      submissionId: pubSub.id,
      organizationId: scope.organizationId,
      userId: inv.id,
      role: 'participant',
    })
    await em.flush()

    const request = { scope, subject: portalSubject, lookup: { emails: [email] } }
    const handler = createFormsPrivacyHandler(orm.em.fork(), () => enc)

    const strict = await handler.eraseSubject!(request, { dryRun: false, mode: 'hard_delete', fallbackToAnonymize: false })
    expect(strict.blockers).toEqual([expect.objectContaining({
      table: 'forms_form_submission',
      count: 1,
      reason: 'other_party',
      canFallbackAnonymize: true,
    })])
    // Neither submission was partially deleted under strict refusal
    expect(await orm.em.fork().count(FormSubmission, { id: portalSub.id })).toBe(1)
    expect(await orm.em.fork().count(FormSubmission, { id: pubSub.id })).toBe(1)

    const preview = await handler.eraseSubject!(request, { dryRun: true, mode: 'hard_delete', fallbackToAnonymize: true })
    const receipts = createReceiptRecorder()
    const apply = await handler.eraseSubject!(request, {
      dryRun: false,
      mode: 'hard_delete',
      fallbackToAnonymize: true,
      execution: {
        runId: randomUUID(),
        receiptId: 'mixed-batch-1',
        leaseToken: randomUUID(),
        withReceipt: receipts.forId('mixed-batch-1'),
      },
    })
    expect(apply).toEqual(preview)
    expect(apply.blockers).toEqual([])
    expect(apply.deleted).toBe(4) // portal sub + portal rev + portal actor + public invitation actor
    expect(apply.anonymized).toBe(3) // public sub + public rev + public invitation

    const verifyEm = orm.em.fork()
    expect(await verifyEm.count(FormSubmission, { id: portalSub.id })).toBe(0)
    expect(await verifyEm.count(FormSubmissionRevision, { id: portalRev.id })).toBe(0)
    const reloadedPubSub = await verifyEm.findOneOrFail(FormSubmission, { id: pubSub.id })
    expect(reloadedPubSub.anonymizedAt).not.toBeNull()
    const reloadedPubRev = await verifyEm.findOneOrFail(FormSubmissionRevision, { id: pubRev.id })
    expect(JSON.parse((await enc.decrypt(scope.organizationId, reloadedPubRev.data)).toString('utf-8'))).toEqual({
      full_name: ANONYMIZED_FIELD_TOKEN,
    })
  })
})
