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
        if (entity === FormAttachment) return [attachment]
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

    const exported = await handler.exportSubject(request)
    expect(exported.sections.find((s) => s.key === 'submissions')?.records).toHaveLength(1)
    expect(exported.sections.find((s) => s.key === 'consent_records')?.records).toHaveLength(1)
    expect(exported.files?.map((f) => f.attachmentId).sort()).toEqual([FILE_ID, PDF_ID].sort())

    const dryRun = await handler.eraseSubject!(request, { dryRun: true, mode: 'anonymize' })
    expect(dryRun.filesToDelete.sort()).toEqual([FILE_ID, PDF_ID].sort())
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
    expect(applied.filesToDelete.sort()).toEqual([FILE_ID, PDF_ID].sort())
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
    expect(submission.pdfSnapshotAttachmentId).toBeNull()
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

    const em = {
      findOne: jest.fn(async (entity: unknown) => (entity === FormSubmission ? submission : null)),
      find: jest.fn(async (entity: unknown) => {
        if (entity === FormSubmissionRevision) return [revision]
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
    expect(result.filesToDelete).toEqual([PDF_ID])
    expect(JSON.parse(revision.data.toString('utf-8'))).toEqual({
      public_note: ANONYMIZED_FIELD_TOKEN,
      ssn: ANONYMIZED_FIELD_TOKEN,
    })
    expect(revision.changeSummary).toBeNull()
    expect(audit.ip).toBeNull()
    expect(audit.ua).toBeNull()
  })
})
