/** @jest-environment node */

import {
  FormSubmission,
  FormSubmissionActor,
  FormSubmissionRevision,
  FormVersion,
} from '../data/entities'
import { defaultFieldTypeRegistry } from '../schema/field-type-registry'
import { AttachmentService, isAttachmentServiceError } from '../services/attachment-service'
import { DevDeterministicKmsAdapter, FormsEncryptionService } from '../services/encryption-service'
import { FormVersionCompiler } from '../services/form-version-compiler'
import { PdfSnapshotService, isPdfSnapshotServiceError } from '../services/pdf-snapshot-service'
import { RolePolicyService } from '../services/role-policy-service'
import { SubmissionService, isSubmissionServiceError } from '../services/submission-service'
import { NoopUploadScanner } from '../services/upload-scanner'
import pdfSnapshotWorkerHandle from '../workers/pdf-snapshot'
import pdfSnapshotSubscriberHandle from '../subscribers/forms-pdf-snapshot'

const ORG_ID = '00000000-0000-0000-0000-000000000001'
const TENANT_ID = '00000000-0000-0000-0000-000000000002'
const SUBMISSION_ID = '00000000-0000-0000-0000-000000000010'
const REVISION_ID = '00000000-0000-0000-0000-000000000011'
const FORM_VERSION_ID = '00000000-0000-0000-0000-000000000012'
const USER_ID = '00000000-0000-0000-0000-000000000013'

function makeErasedSubmission(status: 'draft' | 'submitted' = 'draft'): FormSubmission {
  return Object.assign(new FormSubmission(), {
    id: SUBMISSION_ID,
    organizationId: ORG_ID,
    tenantId: TENANT_ID,
    formVersionId: FORM_VERSION_ID,
    subjectType: 'customer',
    subjectId: USER_ID,
    status,
    currentRevisionId: REVISION_ID,
    startedBy: USER_ID,
    submittedBy: status === 'submitted' ? USER_ID : null,
    submittedAt: status === 'submitted' ? new Date('2026-01-01T00:00:00Z') : null,
    anonymizedAt: new Date('2026-05-01T00:00:00Z'),
    erasedAt: new Date('2026-05-01T00:00:00Z'),
    pdfSnapshotAttachmentId: null,
    deletedAt: null,
  })
}

function makeFakeEm(submission: FormSubmission) {
  const actor = Object.assign(new FormSubmissionActor(), {
    id: '00000000-0000-0000-0000-000000000014',
    submissionId: SUBMISSION_ID,
    organizationId: ORG_ID,
    userId: USER_ID,
    role: 'patient',
    revokedAt: null,
    deletedAt: null,
  })
  const version = Object.assign(new FormVersion(), {
    id: FORM_VERSION_ID,
    formId: '00000000-0000-0000-0000-000000000015',
    organizationId: ORG_ID,
    tenantId: TENANT_ID,
    versionNumber: 1,
    status: 'published',
    schema: { type: 'object', 'x-om-roles': ['patient'], properties: {} },
    uiSchema: {},
    roles: ['patient'],
    schemaHash: 'hash',
    registryVersion: '1',
    updatedAt: new Date('2026-01-01T00:00:00Z'),
  })
  const revision = Object.assign(new FormSubmissionRevision(), {
    id: REVISION_ID,
    submissionId: SUBMISSION_ID,
    organizationId: ORG_ID,
    revisionNumber: 1,
    data: Buffer.from('{}'),
    encryptionKeyVersion: 1,
    savedBy: USER_ID,
    savedByRole: 'patient',
  })

  const em = {
    findOne: jest.fn(async (EntityClass: unknown) => {
      if (EntityClass === FormSubmission) return submission
      if (EntityClass === FormSubmissionActor) return actor
      if (EntityClass === FormVersion) return version
      if (EntityClass === FormSubmissionRevision) return revision
      return null
    }),
    find: jest.fn(async () => []),
    create: jest.fn(),
    persist: jest.fn(),
    flush: jest.fn(),
    transactional: async <T,>(cb: (trx: typeof em) => Promise<T>) => cb(em),
    fork: () => em,
  }
  return em
}

async function expectRejectsMatching(
  promise: Promise<unknown>,
  predicate: (error: unknown) => boolean,
): Promise<void> {
  let caught: unknown = null
  try {
    await promise
  } catch (error) {
    caught = error
  }
  expect(caught).not.toBeNull()
  expect(predicate(caught)).toBe(true)
}

describe('forms erased_at write barriers', () => {
  it('refuses save, submit, reopen, and assignActor once erased_at is set', async () => {
    const draftSubmission = makeErasedSubmission('draft')
    const draftEm = makeFakeEm(draftSubmission)
    const encryption = new FormsEncryptionService({
      emFactory: () => draftEm as never,
      kmsAdapter: new DevDeterministicKmsAdapter('barrier-test-key'),
    })
    const submissionService = new SubmissionService({
      emFactory: () => draftEm as never,
      formVersionCompiler: new FormVersionCompiler({ registry: defaultFieldTypeRegistry }),
      encryptionService: encryption,
      rolePolicyService: new RolePolicyService(),
      emitEvent: jest.fn(),
    })

    await expectRejectsMatching(
      submissionService.save({
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
        submissionId: SUBMISSION_ID,
        baseRevisionId: REVISION_ID,
        patch: { name: 'Refilled' },
        savedBy: USER_ID,
      }),
      (error) => isSubmissionServiceError(error) && error.code === 'SUBMISSION_ERASED' && error.httpStatus === 409,
    )

    await expectRejectsMatching(
      submissionService.submit({
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
        submissionId: SUBMISSION_ID,
        baseRevisionId: REVISION_ID,
        submittedBy: USER_ID,
      }),
      (error) => isSubmissionServiceError(error) && error.code === 'SUBMISSION_ERASED' && error.httpStatus === 409,
    )

    await expectRejectsMatching(
      submissionService.assignActor({
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
        submissionId: SUBMISSION_ID,
        userId: USER_ID,
        role: 'patient',
        assignedBy: USER_ID,
      }),
      (error) => isSubmissionServiceError(error) && error.code === 'SUBMISSION_ERASED' && error.httpStatus === 409,
    )

    const submittedSubmission = makeErasedSubmission('submitted')
    const submittedEm = makeFakeEm(submittedSubmission)
    const submittedService = new SubmissionService({
      emFactory: () => submittedEm as never,
      formVersionCompiler: new FormVersionCompiler({ registry: defaultFieldTypeRegistry }),
      encryptionService: encryption,
      rolePolicyService: new RolePolicyService(),
      emitEvent: jest.fn(),
    })

    await expectRejectsMatching(
      submittedService.reopen({
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
        submissionId: SUBMISSION_ID,
        reopenedBy: USER_ID,
      }),
      (error) => isSubmissionServiceError(error) && error.code === 'SUBMISSION_ERASED' && error.httpStatus === 409,
    )

    expect(draftEm.flush).not.toHaveBeenCalled()
    expect(submittedEm.flush).not.toHaveBeenCalled()
  })

  it('still allows authorized getCurrent tombstone readback once erased_at is set', async () => {
    const submission = makeErasedSubmission('submitted')
    const em = makeFakeEm(submission)
    const encryption = {
      encrypt: jest.fn(async (_orgId: string, plain: Buffer) => plain),
      decrypt: jest.fn(async (_orgId: string, cipher: Buffer) => cipher),
      currentKeyVersion: jest.fn(async () => 1),
    }
    const tombstonedPayload = Buffer.from(JSON.stringify({ full_name: '__anonymized__' }), 'utf8')
    const version = Object.assign(new FormVersion(), {
      id: FORM_VERSION_ID,
      formId: '00000000-0000-0000-0000-000000000015',
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      versionNumber: 1,
      status: 'published',
      schema: {
        type: 'object',
        'x-om-roles': ['admin', 'patient'],
        properties: {
          full_name: {
            type: 'string',
            'x-om-type': 'text',
            'x-om-visible-to': ['admin', 'patient'],
            'x-om-editable-by': ['patient'],
          },
        },
      },
      uiSchema: {},
      roles: ['admin', 'patient'],
      schemaHash: 'hash',
      registryVersion: '1',
      updatedAt: new Date('2026-01-01T00:00:00Z'),
    })
    const revision = Object.assign(new FormSubmissionRevision(), {
      id: REVISION_ID,
      submissionId: SUBMISSION_ID,
      organizationId: ORG_ID,
      revisionNumber: 1,
      data: tombstonedPayload,
      encryptionKeyVersion: 1,
      savedBy: USER_ID,
      savedByRole: 'patient',
      anonymizedAt: submission.anonymizedAt,
      changeSummary: null,
    })
    em.findOne.mockImplementation(async (EntityClass: unknown) => {
      if (EntityClass === FormSubmission) return submission
      if (EntityClass === FormVersion) return version
      if (EntityClass === FormSubmissionRevision) return revision
      return null
    })

    const submissionService = new SubmissionService({
      emFactory: () => em as never,
      formVersionCompiler: new FormVersionCompiler({ registry: defaultFieldTypeRegistry }),
      encryptionService: encryption,
      rolePolicyService: new RolePolicyService(),
      emitEvent: jest.fn(),
    })

    const view = await submissionService.getCurrent({
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      submissionId: SUBMISSION_ID,
      viewerRole: 'admin',
      viewerUserId: USER_ID,
      surface: 'admin',
    })

    expect(view.submission.erasedAt).toEqual(submission.erasedAt)
    expect(view.submission.anonymizedAt).toEqual(submission.anonymizedAt)
    expect(view.decodedData).toEqual({ full_name: '__anonymized__' })
  })

  it('refuses attachment uploads and hides reads once erased_at is set', async () => {
    const submission = makeErasedSubmission('draft')
    const em = makeFakeEm(submission)
    const encryption = new FormsEncryptionService({
      emFactory: () => em as never,
      kmsAdapter: new DevDeterministicKmsAdapter('barrier-test-key'),
    })
    const attachments = new AttachmentService({
      emFactory: () => em as never,
      encryptionService: encryption,
      scanner: new NoopUploadScanner(),
    })

    await expectRejectsMatching(
      attachments.storeUpload({
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
        submissionId: SUBMISSION_ID,
        fieldKey: 'document',
        filename: 'refill.pdf',
        contentType: 'application/pdf',
        bytes: Buffer.from('%PDF-1.4'),
        uploadedBy: USER_ID,
      }),
      (error) => isAttachmentServiceError(error) && error.code === 'SUBMISSION_ERASED' && error.httpStatus === 409,
    )

    await expectRejectsMatching(
      attachments.readUpload({
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
        submissionId: SUBMISSION_ID,
        attachmentId: '00000000-0000-0000-0000-000000000099',
      }),
      (error) => isAttachmentServiceError(error) && error.code === 'NOT_FOUND' && error.httpStatus === 404,
    )

    expect(em.flush).not.toHaveBeenCalled()
  })

  it('refuses PDF snapshot regeneration in PdfSnapshotService, worker, and subscriber once erased_at is set', async () => {
    const submission = makeErasedSubmission('submitted')
    const em = makeFakeEm(submission)
    const encryption = new FormsEncryptionService({
      emFactory: () => em as never,
      kmsAdapter: new DevDeterministicKmsAdapter('barrier-test-key'),
    })
    const snapshots = new PdfSnapshotService({
      emFactory: () => em as never,
      encryptionService: encryption,
    })

    await expectRejectsMatching(
      snapshots.ensureSnapshot({
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
        submissionId: SUBMISSION_ID,
      }),
      (error) => isPdfSnapshotServiceError(error) && error.code === 'SUBMISSION_ERASED' && error.httpStatus === 409,
    )

    await expectRejectsMatching(
      snapshots.readSnapshotForViewer({
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
        submissionId: SUBMISSION_ID,
        viewerRole: 'patient',
      }),
      (error) => isPdfSnapshotServiceError(error) && error.code === 'SUBMISSION_ERASED' && error.httpStatus === 409,
    )

    await expect(
      snapshots.readSnapshot({
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
        submissionId: SUBMISSION_ID,
      }),
    ).resolves.toBeNull()

    const ensureSnapshotSpy = jest.fn()
    await pdfSnapshotWorkerHandle(
      {
        payload: {
          submissionId: SUBMISSION_ID,
          organizationId: ORG_ID,
          tenantId: TENANT_ID,
        },
      } as never,
      {
        resolve: (name: string) => {
          if (name === 'em') return em
          if (name === 'formsPdfSnapshotService') return { ensureSnapshot: ensureSnapshotSpy }
          return null
        },
      } as never,
    )
    expect(ensureSnapshotSpy).not.toHaveBeenCalled()

    await pdfSnapshotSubscriberHandle(
      { submissionId: SUBMISSION_ID },
      {
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        container: {
          resolve: (name: string) => {
            if (name === 'em') return em
            if (name === 'formsPdfSnapshotService') return { ensureSnapshot: ensureSnapshotSpy }
            return null
          },
        },
      },
    )
    expect(ensureSnapshotSpy).not.toHaveBeenCalled()
  })
})
