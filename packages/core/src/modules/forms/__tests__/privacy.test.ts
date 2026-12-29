import { validatePrivacyDeclaration } from '@open-mercato/shared/modules/privacy'
import {
  FormAccessAudit,
  FormAttachment,
  FormConsentRecord,
  FormInvitation,
  FormSubmission,
  FormSubmissionActor,
  FormSubmissionRevision,
} from '../data/entities'
import { createFormsPrivacyHandler } from '../lib/privacy'
import { ANONYMIZED_FIELD_TOKEN, AnonymizeService } from '../services/anonymize-service'
import type { EncryptionService } from '../services/encryption-service'
import { FormVersionCompiler } from '../services/form-version-compiler'
import { defaultFieldTypeRegistry } from '../schema/field-type-registry'
import privacy from '../privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const PERSON_ID = '33333333-3333-4333-8333-333333333333'
const SUB_ID = '44444444-4444-4444-8444-444444444444'
const REV_ID = '55555555-5555-4555-8555-555555555555'
const FILE_ID = '66666666-6666-4666-8666-666666666666'
const PDF_ID = '77777777-7777-4777-8777-777777777777'

function makePassThroughEncryption(): EncryptionService {
  return {
    encrypt: jest.fn(async (_orgId: string, plaintext: Buffer) => Buffer.from(plaintext)),
    decrypt: jest.fn(async (_orgId: string, ciphertext: Buffer) => Buffer.from(ciphertext)),
    currentKeyVersion: jest.fn(async () => 1),
  } as unknown as EncryptionService
}

describe('forms privacy', () => {
  it('validates privacy declaration', () => {
    const validated = validatePrivacyDeclaration('forms', privacy)
    expect(validated.dataClasses[0]?.id).toBe('forms.submissions')
    expect(validated.dataClasses[0]?.identifierKinds).toEqual([
      'portal_user_id',
      'user_id',
      'person_id',
      'email',
    ])
  })

  it('exports and erases submissions, tombstoning all revision answers and retaining consent proof', async () => {
    const submission = Object.assign(new FormSubmission(), {
      id: SUB_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      formVersionId: '88888888-8888-4888-8888-888888888888',
      subjectType: 'customers:person',
      subjectId: PERSON_ID,
      status: 'submitted',
      startedBy: PERSON_ID,
      pdfSnapshotAttachmentId: PDF_ID,
      submitMetadata: { ip: '1.2.3.4' },
    })
    const revision = Object.assign(new FormSubmissionRevision(), {
      id: REV_ID,
      submissionId: SUB_ID,
      organizationId: ORG_ID,
      revisionNumber: 1,
      data: Buffer.from(JSON.stringify({ full_name: 'Jan Kowalski', notes: 'Secret' }), 'utf-8'),
      encryptionKeyVersion: 1,
      savedBy: PERSON_ID,
      savedByRole: 'respondent',
      changeSummary: 'Updated full_name',
      anonymizedAt: new Date('2025-01-01T00:00:00.000Z'), // already sensitive-anonymized
    })
    const attachment = Object.assign(new FormAttachment(), {
      id: '99999999-9999-4999-8999-999999999991',
      submissionId: SUB_ID,
      organizationId: ORG_ID,
      fieldKey: 'cv',
      kind: 'user_upload',
      fileId: FILE_ID,
      filename: 'cv.pdf',
      payloadInline: Buffer.from('bytes'),
    })
    const inlineSnapshot = Object.assign(new FormAttachment(), {
      id: PDF_ID,
      submissionId: SUB_ID,
      organizationId: ORG_ID,
      fieldKey: '__snapshot__',
      kind: 'snapshot',
      fileId: null,
      filename: 'submission-snapshot.pdf',
      contentType: 'application/pdf',
      sizeBytes: 128,
      payloadInline: Buffer.from('%PDF-1.4 inline-encrypted'),
    })
    const audit = Object.assign(new FormAccessAudit(), {
      id: '99999999-9999-4999-8999-999999999992',
      submissionId: SUB_ID,
      organizationId: ORG_ID,
      accessedBy: PERSON_ID,
      accessPurpose: 'view',
      ip: '10.0.0.1',
      ua: 'Mozilla/5.0',
    })
    const invitation = Object.assign(new FormInvitation(), {
      id: '99999999-9999-4999-8999-999999999993',
      distributionId: '99999999-9999-4999-8999-999999999999',
      submissionId: SUB_ID,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      recipientEmail: 'jan@example.com',
      recipientName: 'Jan Kowalski',
      recipientRef: PERSON_ID,
    })
    const consent = Object.assign(new FormConsentRecord(), {
      id: '99999999-9999-4999-8999-999999999994',
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      subjectType: 'customers:person',
      subjectId: PERSON_ID,
      formId: '99999999-9999-4999-8999-999999999998',
      formVersionId: submission.formVersionId,
      versionNumber: 1,
      submissionId: SUB_ID,
      consentFieldKey: 'consent_sig',
      clauseSha256: 'abc123',
      signedAt: new Date('2025-01-01T00:00:00.000Z'),
      status: 'active',
    })

    const em = {
      find: jest.fn(async (entity: unknown) => {
        if (entity === FormSubmission) return [submission]
        if (entity === FormSubmissionRevision) return [revision]
        if (entity === FormAttachment) return [attachment, inlineSnapshot]
        if (entity === FormAccessAudit) return [audit]
        if (entity === FormInvitation) return [invitation]
        if (entity === FormConsentRecord) return [consent]
        if (entity === FormSubmissionActor) return []
        return []
      }),
      nativeDelete: jest.fn(async () => 0),
      flush: jest.fn(async () => undefined),
      transactional: jest.fn(async (run: (tx: unknown) => Promise<unknown>): Promise<unknown> => run(em)),
    }

    const encryption = makePassThroughEncryption()
    const handler = createFormsPrivacyHandler(em as never, encryption)
    const request = {
      scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
      subject: { kind: 'customers:person', id: PERSON_ID },
      lookup: { emails: ['jan@example.com'] },
    }

    const counted = await handler.countSubject!(request)
    expect(counted.files).toBe(1)

    const exported = await handler.exportSubject(request)
    expect(exported.sections.find((s) => s.key === 'submissions')?.records).toHaveLength(1)
    expect(exported.sections.find((s) => s.key === 'attachments')?.records).toHaveLength(2)
    expect(exported.sections.find((s) => s.key === 'consent_records')?.records).toHaveLength(1)
    expect(exported.files).toEqual([{ attachmentId: FILE_ID, fileName: 'cv.pdf' }])

    const dryRun = await handler.eraseSubject!(request, { dryRun: true, mode: 'anonymize' })
    expect(dryRun.filesToDelete).toEqual([FILE_ID])
    expect(dryRun.retained).toEqual([
      expect.objectContaining({
        table: 'forms_consent_record',
        count: 1,
        reason: 'legal_retention',
        disposition: 'independent_evidence',
      }),
    ])
    expect(em.flush).not.toHaveBeenCalled()

    const unavailable = new Error('test KMS outage')
    const unavailableHandler = createFormsPrivacyHandler(em as never, () => { throw unavailable })
    const originalData = Buffer.from(revision.data)
    await expect(unavailableHandler.eraseSubject!(request, { dryRun: false, mode: 'anonymize' })).rejects.toThrow(unavailable)
    expect(revision.data).toEqual(originalData)
    expect(em.flush).not.toHaveBeenCalled()

    jest.mocked(encryption.decrypt).mockRejectedValueOnce(unavailable)
    await expect(handler.eraseSubject!(request, { dryRun: false, mode: 'anonymize' })).rejects.toThrow(unavailable)
    expect(revision.data).toEqual(originalData)
    expect(em.flush).not.toHaveBeenCalled()

    const applied = await handler.eraseSubject!(request, { dryRun: false, mode: 'anonymize' })
    expect(applied.filesToDelete).toEqual([FILE_ID])
    expect(applied.blockers).toEqual([])
    expect(applied.retained).toHaveLength(1)
    expect(applied.retained[0]?.disposition).toBe('independent_evidence')
    expect(JSON.parse(revision.data.toString('utf-8'))).toEqual({
      full_name: ANONYMIZED_FIELD_TOKEN,
      notes: ANONYMIZED_FIELD_TOKEN,
    })
    expect(revision.changeSummary).toBeNull()
    expect(invitation.recipientEmail).toBeNull()
    expect(invitation.recipientName).toBeNull()
    expect(audit.ip).toBeNull()
    expect(audit.ua).toBeNull()
    expect(attachment.fileId).toBeNull()
    expect(attachment.payloadInline).toBeNull()
    expect(inlineSnapshot.payloadInline).toBeNull()
    expect(inlineSnapshot.removedAt).toBeInstanceOf(Date)
    expect(submission.pdfSnapshotAttachmentId).toBeNull()
    expect(submission.erasedAt).toBeInstanceOf(Date)
    expect(em.flush).toHaveBeenCalledTimes(1)
    const reread = await handler.exportSubject(request)
    expect(reread.sections.find((section) => section.key === 'revisions')?.records[0]?.answers).toEqual({
      full_name: ANONYMIZED_FIELD_TOKEN,
      notes: ANONYMIZED_FIELD_TOKEN,
    })
  })

  it('refuses partial invitation scans for counting and for both erase paths', async () => {
    const clock = jest.spyOn(Date, 'now').mockReturnValue(0)
    try {
      const em = {
        find: jest.fn(async () => {
          clock.mockReturnValue(30_001)
          return []
        }),
        transactional: jest.fn(async (run: (tx: unknown) => Promise<unknown>): Promise<unknown> => run(em)),
        nativeDelete: jest.fn(),
      }
      const handler = createFormsPrivacyHandler(em as never)
      const request = { scope: { tenantId: TENANT_ID, organizationId: ORG_ID }, lookup: { emails: ['jan@example.com'] } }
      await expect(handler.countSubject(request)).rejects.toThrow('invitation privacy scan did not complete')
      clock.mockReturnValue(0)
      await expect(handler.eraseSubject!(request, { dryRun: true, mode: 'hard_delete' })).rejects.toThrow('invitation privacy scan did not complete')
      clock.mockReturnValue(0)
      await expect(handler.eraseSubject!(request, { dryRun: false, mode: 'hard_delete' })).rejects.toThrow('invitation privacy scan did not complete')
      expect(em.nativeDelete).not.toHaveBeenCalled()
    } finally {
      clock.mockRestore()
    }
  })

  it('rejects a matching email scan when an invitation cannot be decrypted', async () => {
    const invitation = Object.assign(new FormInvitation(), {
      id: FILE_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      recipientEmail: 'AAAAAAAAAAAAAAAA:YWJj:AAAAAAAAAAAAAAAAAAAAAA==:v1',
    })
    const em = { find: jest.fn(async () => [invitation]) }
    const handler = createFormsPrivacyHandler(em as never)
    const scope = { tenantId: TENANT_ID, organizationId: ORG_ID }
    const lookup = { emails: ['jan@example.com'] }
    const markScanIncomplete = jest.fn()
    expect(await handler.findSubjects(scope, lookup, { markScanIncomplete })).toEqual([])
    expect(markScanIncomplete).toHaveBeenCalledTimes(1)
    await expect(handler.countSubject({ scope, lookup })).rejects.toThrow('invitation privacy scan did not complete')
    await expect(handler.exportSubject({ scope, lookup })).rejects.toThrow('invitation privacy scan did not complete')
  })

  it('AnonymizeService supports full erasure mode clearing all fields, changeSummary, and access audits', async () => {
    const submission = Object.assign(new FormSubmission(), {
      id: SUB_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      formVersionId: '88888888-8888-4888-8888-888888888888',
      pdfSnapshotAttachmentId: PDF_ID,
    })
    const revision = Object.assign(new FormSubmissionRevision(), {
      id: REV_ID,
      submissionId: SUB_ID,
      organizationId: ORG_ID,
      revisionNumber: 1,
      data: Buffer.from(JSON.stringify({ public_note: 'keep-in-sensitive', ssn: '123' }), 'utf-8'),
      changeSummary: 'Edited ssn',
      anonymizedAt: new Date('2025-01-01T00:00:00.000Z'),
    })
    const audit = Object.assign(new FormAccessAudit(), {
      id: '99999999-9999-4999-8999-999999999992',
      submissionId: SUB_ID,
      organizationId: ORG_ID,
      ip: '127.0.0.1',
      ua: 'Chrome',
    })

    const inlineSnapshot = Object.assign(new FormAttachment(), {
      id: PDF_ID,
      submissionId: SUB_ID,
      organizationId: ORG_ID,
      fieldKey: '__snapshot__',
      kind: 'snapshot',
      fileId: null,
      payloadInline: Buffer.from('%PDF-1.4 inline'),
    })
    const linkedUpload = Object.assign(new FormAttachment(), {
      id: '99999999-9999-4999-8999-999999999995',
      submissionId: SUB_ID,
      organizationId: ORG_ID,
      fieldKey: 'cv',
      kind: 'user_upload',
      fileId: FILE_ID,
      payloadInline: null,
    })

    const em = {
      findOne: jest.fn(async (entity: unknown) => (entity === FormSubmission ? submission : null)),
      find: jest.fn(async (entity: unknown) => {
        if (entity === FormSubmissionRevision) return [revision]
        if (entity === FormAttachment) return [inlineSnapshot, linkedUpload]
        if (entity === FormAccessAudit) return [audit]
        return []
      }),
      flush: jest.fn(async () => undefined),
    }

    const service = new AnonymizeService({
      em: em as never,
      compiler: new FormVersionCompiler({ registry: defaultFieldTypeRegistry }),
      encryption: makePassThroughEncryption(),
    })

    const result = await service.anonymize(SUB_ID, { tenantId: TENANT_ID, organizationId: ORG_ID }, { mode: 'erasure' })
    expect(result.revisionsAnonymized).toBe(1)
    expect(result.filesToDelete).toEqual([FILE_ID])
    expect(submission.pdfSnapshotAttachmentId).toBeNull()
    expect(inlineSnapshot.payloadInline).toBeNull()
    expect(linkedUpload.fileId).toBeNull()
    expect(JSON.parse(revision.data.toString('utf-8'))).toEqual({
      public_note: ANONYMIZED_FIELD_TOKEN,
      ssn: ANONYMIZED_FIELD_TOKEN,
    })
    expect(revision.changeSummary).toBeNull()
    expect(audit.ip).toBeNull()
    expect(audit.ua).toBeNull()
  })

  it('refuses strict hard_delete on public/start invitation submissions, safely falls back when approved, and preserves admin audit rows', async () => {
    const INV_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
    const ADMIN_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2'
    const submission = Object.assign(new FormSubmission(), {
      id: SUB_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      formVersionId: '88888888-8888-4888-8888-888888888888',
      subjectType: 'forms_invitation',
      subjectId: INV_ID,
      status: 'submitted',
      startedBy: INV_ID,
      submittedBy: INV_ID,
      pdfSnapshotAttachmentId: PDF_ID,
      submitMetadata: { ip: '198.51.100.9', ua: 'PublicBrowser/1.0' },
    })
    const revision = Object.assign(new FormSubmissionRevision(), {
      id: REV_ID,
      submissionId: SUB_ID,
      organizationId: ORG_ID,
      revisionNumber: 1,
      data: Buffer.from(JSON.stringify({ full_name: 'Public Target', notes: 'Private' }), 'utf-8'),
      encryptionKeyVersion: 1,
      savedBy: INV_ID,
      savedByRole: 'participant',
      changeSummary: 'Submitted public form',
    })
    const actor = Object.assign(new FormSubmissionActor(), {
      id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3',
      submissionId: SUB_ID,
      organizationId: ORG_ID,
      userId: INV_ID,
      role: 'participant',
    })
    const adminAudit = Object.assign(new FormAccessAudit(), {
      id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd4',
      submissionId: SUB_ID,
      organizationId: ORG_ID,
      accessedBy: ADMIN_ID,
      accessPurpose: 'view',
      ip: '10.1.1.5',
      ua: 'AdminConsole/1.0',
    })
    const invitation = Object.assign(new FormInvitation(), {
      id: INV_ID,
      distributionId: '99999999-9999-4999-8999-999999999999',
      submissionId: SUB_ID,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      recipientEmail: 'public-target@example.com',
      recipientName: 'Public Target',
      recipientRef: 'ext-1',
      lastError: 'Temporary bounce for public-target@example.com',
      tokenHash: 'sha256-token-hash',
    })

    const em = {
      find: jest.fn(async (entity: unknown, where?: Record<string, unknown>) => {
        if (entity === FormSubmission) {
          if (where && 'subjectId' in where) return []
          return [submission]
        }
        if (entity === FormSubmissionRevision) return [revision]
        if (entity === FormSubmissionActor) return [actor]
        if (entity === FormAttachment) return []
        if (entity === FormAccessAudit) return [adminAudit]
        if (entity === FormInvitation) return [invitation]
        if (entity === FormConsentRecord) return []
        return []
      }),
      nativeDelete: jest.fn(async () => 1),
      flush: jest.fn(async () => undefined),
      transactional: jest.fn(async (run: (tx: unknown) => Promise<unknown>): Promise<unknown> => run(em)),
    }

    const encryption = makePassThroughEncryption()
    const handler = createFormsPrivacyHandler(em as never, encryption)
    const request = {
      scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
      subject: { kind: 'customers:person', id: PERSON_ID },
      lookup: { emails: ['public-target@example.com'] },
    }

    const strictPreview = await handler.eraseSubject!(request, { dryRun: true, mode: 'hard_delete', fallbackToAnonymize: false })
    const strictApply = await handler.eraseSubject!(request, { dryRun: false, mode: 'hard_delete', fallbackToAnonymize: false })
    expect(strictApply).toEqual(strictPreview)
    expect(strictPreview.blockers).toEqual([
      expect.objectContaining({
        table: 'forms_form_submission',
        count: 1,
        reason: 'other_party',
        canFallbackAnonymize: true,
        subject: request.subject,
        requiresRootRef: request.subject,
      }),
    ])
    expect(em.nativeDelete).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()

    const fallbackPreview = await handler.eraseSubject!(request, { dryRun: true, mode: 'hard_delete', fallbackToAnonymize: true })
    expect(fallbackPreview.blockers).toEqual([])
    expect(fallbackPreview.deleted).toBe(1) // invitation actor deleted
    expect(fallbackPreview.anonymized).toBe(3) // submission + revision + invitation (adminAudit untouched)
    expect(fallbackPreview.filesToDelete).toEqual([])

    const withReceipt = jest.fn(async (_kind: 'lock' | 'erase', mutate: (tx: unknown) => Promise<unknown>) => mutate(em))
    const fallbackApply = await handler.eraseSubject!(request, {
      dryRun: false,
      mode: 'hard_delete',
      fallbackToAnonymize: true,
      execution: { runId: 'run-1', receiptId: 'rcpt-1', leaseToken: 'lease-1', withReceipt: withReceipt as never },
    })
    expect(withReceipt).toHaveBeenCalledWith('erase', expect.any(Function))
    expect(fallbackApply).toEqual(fallbackPreview)
    expect(JSON.parse(revision.data.toString('utf-8'))).toEqual({
      full_name: ANONYMIZED_FIELD_TOKEN,
      notes: ANONYMIZED_FIELD_TOKEN,
    })
    expect(revision.changeSummary).toBeNull()
    expect(invitation.recipientEmail).toBeNull()
    expect(invitation.recipientName).toBeNull()
    expect(invitation.recipientRef).toBeNull()
    expect(invitation.lastError).toBeNull()
    expect(invitation.tokenHash).toBeNull()
    expect(submission.pdfSnapshotAttachmentId).toBeNull()
    expect(submission.anonymizedAt).toBeInstanceOf(Date)
    expect(adminAudit.ip).toBe('10.1.1.5')
    expect(adminAudit.ua).toBe('AdminConsole/1.0')
    expect(em.nativeDelete).toHaveBeenCalledWith(FormSubmissionActor, { id: { $in: [actor.id] } })
    expect(em.flush).toHaveBeenCalledTimes(1)
  })

  it('fails closed in both preview and apply for opaque/undecryptable revisions and foreign-authored portal actors', async () => {
    const INV_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2'
    const submission = Object.assign(new FormSubmission(), {
      id: SUB_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      formVersionId: '88888888-8888-4888-8888-888888888888',
      subjectType: 'forms_invitation',
      subjectId: INV_ID,
      startedBy: INV_ID,
    })
    const opaqueRevision = Object.assign(new FormSubmissionRevision(), {
      id: REV_ID,
      submissionId: SUB_ID,
      organizationId: ORG_ID,
      revisionNumber: 1,
      data: Buffer.from('not-json-opaque-ciphertext', 'utf-8'),
      savedBy: INV_ID,
    })
    const invitation = Object.assign(new FormInvitation(), {
      id: INV_ID,
      distributionId: '99999999-9999-4999-8999-999999999999',
      submissionId: SUB_ID,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      recipientEmail: 'opaque@example.com',
    })
    const em = {
      find: jest.fn(async (entity: unknown, where?: Record<string, unknown>) => {
        if (entity === FormSubmission) {
          if (where && 'subjectId' in where) return []
          return [submission]
        }
        if (entity === FormSubmissionRevision) return [opaqueRevision]
        if (entity === FormSubmissionActor) return []
        if (entity === FormAttachment) return []
        if (entity === FormAccessAudit) return []
        if (entity === FormInvitation) return [invitation]
        if (entity === FormConsentRecord) return []
        return []
      }),
      nativeDelete: jest.fn(async () => 0),
      flush: jest.fn(async () => undefined),
      transactional: jest.fn(async (run: (tx: unknown) => Promise<unknown>): Promise<unknown> => run(em)),
    }

    const handler = createFormsPrivacyHandler(em as never, makePassThroughEncryption())
    const request = {
      scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
      subject: { kind: 'customers:person', id: PERSON_ID },
      lookup: { emails: ['opaque@example.com'] },
    }

    const strictPreview = await handler.eraseSubject!(request, { dryRun: true, mode: 'hard_delete', fallbackToAnonymize: false })
    const fallbackPreview = await handler.eraseSubject!(request, { dryRun: true, mode: 'hard_delete', fallbackToAnonymize: true })
    const fallbackApply = await handler.eraseSubject!(request, { dryRun: false, mode: 'hard_delete', fallbackToAnonymize: true })
    expect(strictPreview.blockers).toEqual([
      expect.objectContaining({ reason: 'other_party', canFallbackAnonymize: false }),
    ])
    expect(fallbackPreview).toEqual(strictPreview)
    expect(fallbackApply).toEqual(fallbackPreview)
    expect(em.flush).not.toHaveBeenCalled()
    expect(em.nativeDelete).not.toHaveBeenCalled()

    // Foreign-authored revision by a portal actor on another subject's submission must also fail closed
    const PORTAL_USER_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee5'
    const FOREIGN_SUB_ID = 'ffffffff-ffff-4fff-8fff-fffffffffff6'
    const foreignActor = Object.assign(new FormSubmissionActor(), {
      id: '12121212-1212-4121-8121-121212121212',
      submissionId: FOREIGN_SUB_ID,
      organizationId: ORG_ID,
      userId: PORTAL_USER_ID,
      role: 'participant',
    })
    const foreignRev = Object.assign(new FormSubmissionRevision(), {
      id: '13131313-1313-4131-8131-131313131313',
      submissionId: FOREIGN_SUB_ID,
      organizationId: ORG_ID,
      savedBy: PORTAL_USER_ID,
      data: Buffer.from('{}', 'utf-8'),
    })
    const foreignEm = {
      find: jest.fn(async (entity: unknown, where?: Record<string, unknown>) => {
        if (entity === FormSubmission) {
          if (where && 'subjectId' in where) return []
          return [{ id: FOREIGN_SUB_ID }]
        }
        if (entity === FormSubmissionActor) return [foreignActor]
        if (entity === FormSubmissionRevision) return [foreignRev]
        return []
      }),
      nativeDelete: jest.fn(async () => 0),
      flush: jest.fn(async () => undefined),
      transactional: jest.fn(async (run: (tx: unknown) => Promise<unknown>): Promise<unknown> => run(foreignEm)),
    }
    const foreignHandler = createFormsPrivacyHandler(foreignEm as never, makePassThroughEncryption())
    const foreignReq = {
      scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
      subject: { kind: 'customer_accounts:user', id: PORTAL_USER_ID },
      lookup: {},
    }
    const foreignBlocked = await foreignHandler.eraseSubject!(foreignReq, {
      dryRun: false,
      mode: 'hard_delete',
      fallbackToAnonymize: true,
    })
    expect(foreignBlocked.blockers).toEqual([
      expect.objectContaining({
        table: 'forms_form_submission',
        count: 1,
        reason: 'other_party',
        canFallbackAnonymize: false,
      }),
    ])
    expect(foreignEm.nativeDelete).not.toHaveBeenCalled()
  })

  it('never misclassifies inline PDF snapshots or orphaned pdfSnapshotAttachmentId as platform file refs while preserving linked file_id refs', async () => {
    const SUB_INLINE_ID = '44444444-4444-4444-8444-444444444411'
    const SUB_LINKED_ID = '44444444-4444-4444-8444-444444444412'
    const SUB_ORPHAN_ID = '44444444-4444-4444-8444-444444444413'
    const INLINE_SNAP_ID = '77777777-7777-4777-8777-777777777711'
    const INLINE_UPLOAD_ID = '77777777-7777-4777-8777-777777777712'
    const LINKED_SNAP_ID = '77777777-7777-4777-8777-777777777713'
    const ORPHAN_SNAP_ID = '77777777-7777-4777-8777-777777777714'
    const PLATFORM_SNAP_FILE_ID = '66666666-6666-4666-8666-666666666611'
    const PLATFORM_UPLOAD_FILE_ID = '66666666-6666-4666-8666-666666666612'

    const submissions = [
      Object.assign(new FormSubmission(), {
        id: SUB_INLINE_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        formVersionId: '88888888-8888-4888-8888-888888888888',
        subjectType: 'customers:person',
        subjectId: PERSON_ID,
        status: 'submitted',
        startedBy: PERSON_ID,
        submittedBy: PERSON_ID,
        pdfSnapshotAttachmentId: INLINE_SNAP_ID,
      }),
      Object.assign(new FormSubmission(), {
        id: SUB_LINKED_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        formVersionId: '88888888-8888-4888-8888-888888888888',
        subjectType: 'customers:person',
        subjectId: PERSON_ID,
        status: 'submitted',
        startedBy: PERSON_ID,
        submittedBy: PERSON_ID,
        pdfSnapshotAttachmentId: LINKED_SNAP_ID,
      }),
      Object.assign(new FormSubmission(), {
        id: SUB_ORPHAN_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        formVersionId: '88888888-8888-4888-8888-888888888888',
        subjectType: 'customers:person',
        subjectId: PERSON_ID,
        status: 'submitted',
        startedBy: PERSON_ID,
        submittedBy: PERSON_ID,
        pdfSnapshotAttachmentId: ORPHAN_SNAP_ID,
      }),
    ]

    const attachments = [
      Object.assign(new FormAttachment(), {
        id: INLINE_SNAP_ID,
        submissionId: SUB_INLINE_ID,
        organizationId: ORG_ID,
        fieldKey: '__snapshot__',
        kind: 'snapshot',
        fileId: null,
        filename: 'inline-snapshot.pdf',
        contentType: 'application/pdf',
        sizeBytes: 2048,
        payloadInline: Buffer.from('%PDF-1.4 inline-only'),
      }),
      Object.assign(new FormAttachment(), {
        id: INLINE_UPLOAD_ID,
        submissionId: SUB_INLINE_ID,
        organizationId: ORG_ID,
        fieldKey: 'id_card',
        kind: 'user_upload',
        fileId: null,
        filename: 'id-card.png',
        contentType: 'image/png',
        sizeBytes: 512,
        payloadInline: Buffer.from('inline-png'),
      }),
      Object.assign(new FormAttachment(), {
        id: LINKED_SNAP_ID,
        submissionId: SUB_LINKED_ID,
        organizationId: ORG_ID,
        fieldKey: '__snapshot__',
        kind: 'snapshot',
        fileId: PLATFORM_SNAP_FILE_ID,
        filename: null,
        contentType: 'application/pdf',
        sizeBytes: 4096,
        payloadInline: null,
      }),
      Object.assign(new FormAttachment(), {
        id: '77777777-7777-4777-8777-777777777715',
        submissionId: SUB_LINKED_ID,
        organizationId: ORG_ID,
        fieldKey: 'resume',
        kind: 'user_upload',
        fileId: PLATFORM_UPLOAD_FILE_ID,
        filename: 'resume.pdf',
        contentType: 'application/pdf',
        sizeBytes: 1024,
        payloadInline: null,
      }),
    ]

    const em = {
      find: jest.fn(async (entity: unknown) => {
        if (entity === FormSubmission) return submissions
        if (entity === FormAttachment) return attachments
        return []
      }),
      nativeDelete: jest.fn(async () => 0),
      flush: jest.fn(async () => undefined),
      transactional: jest.fn(async (run: (tx: unknown) => Promise<unknown>): Promise<unknown> => run(em)),
    }

    const handler = createFormsPrivacyHandler(em as never, makePassThroughEncryption())
    const request = {
      scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
      subject: { kind: 'customers:person', id: PERSON_ID },
      lookup: {},
    }

    const counted = await handler.countSubject!(request)
    expect(counted.files).toBe(2)

    const exported = await handler.exportSubject(request)
    expect(exported.sections.find((s) => s.key === 'attachments')?.records).toHaveLength(4)
    expect(exported.files).toEqual([
      { attachmentId: PLATFORM_SNAP_FILE_ID, fileName: `submission-${SUB_LINKED_ID}.pdf` },
      { attachmentId: PLATFORM_UPLOAD_FILE_ID, fileName: 'resume.pdf' },
    ])
    for (const localId of [INLINE_SNAP_ID, INLINE_UPLOAD_ID, LINKED_SNAP_ID, ORPHAN_SNAP_ID]) {
      expect(exported.files?.some((f) => f.attachmentId === localId)).toBe(false)
    }

    const hardDeletePreview = await handler.eraseSubject!(request, { dryRun: true, mode: 'hard_delete' })
    expect(hardDeletePreview.filesToDelete).toEqual([PLATFORM_SNAP_FILE_ID, PLATFORM_UPLOAD_FILE_ID].sort())
    expect(hardDeletePreview.deleted).toBe(7) // 3 submissions + 4 FormAttachment rows

    const anonymizeApply = await handler.eraseSubject!(request, { dryRun: false, mode: 'anonymize' })
    expect(anonymizeApply.filesToDelete).toEqual([PLATFORM_SNAP_FILE_ID, PLATFORM_UPLOAD_FILE_ID].sort())
    for (const sub of submissions) {
      expect(sub.pdfSnapshotAttachmentId).toBeNull()
      expect(sub.erasedAt).toBeInstanceOf(Date)
    }
    for (const att of attachments) {
      expect(att.payloadInline).toBeNull()
      expect(att.fileId).toBeNull()
      expect(att.removedAt).toBeInstanceOf(Date)
    }

    // Inline-only submission returns 0 platform files and undefined export.files
    const inlineOnlyEm = {
      find: jest.fn(async (entity: unknown) => {
        if (entity === FormSubmission) return [submissions[0]]
        if (entity === FormAttachment) return [attachments[0]]
        return []
      }),
      nativeDelete: jest.fn(async () => 0),
      flush: jest.fn(async () => undefined),
      transactional: jest.fn(async (run: (tx: unknown) => Promise<unknown>): Promise<unknown> => run(inlineOnlyEm)),
    }
    submissions[0].pdfSnapshotAttachmentId = INLINE_SNAP_ID
    attachments[0].payloadInline = Buffer.from('%PDF-1.4 inline-only')
    attachments[0].removedAt = null
    const inlineOnlyHandler = createFormsPrivacyHandler(inlineOnlyEm as never, makePassThroughEncryption())
    expect((await inlineOnlyHandler.countSubject!(request)).files).toBe(0)
    expect((await inlineOnlyHandler.exportSubject(request)).files).toBeUndefined()
    expect((await inlineOnlyHandler.eraseSubject!(request, { dryRun: true, mode: 'hard_delete' })).filesToDelete).toEqual([])
  })
})
