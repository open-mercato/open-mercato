import { LockMode } from '@mikro-orm/core'
import { FormAttachment, FormSubmission, type FormSubmissionStatus } from '../data/entities'
import { V1_FIELD_TYPES } from '../schema/field-type-registry'
import { FILE_TYPE, readFileRefs } from '../schema/file-field'
import {
  DEFAULT_MAX_ATTACHMENTS_PER_SUBMISSION,
  DEFAULT_MAX_TOTAL_ATTACHMENTS_MULTIPLIER,
  DEFAULT_MAX_UPLOAD_BYTES,
  evaluateUploadGate,
  isContentTypeAllowed,
  resolveMaxAttachmentsPerSubmission,
  resolveMaxTotalAttachmentsPerSubmission,
  resolveMaxUploadBytes,
} from '../services/upload-validation'
import {
  AttachmentService,
  AttachmentServiceError,
} from '../services/attachment-service'
import { NoopUploadScanner, type UploadScanner } from '../services/upload-scanner'
import type { EncryptionService } from '../services/encryption-service'

describe('file field type (W4)', () => {
  it('is registered on the default registry with the file widget + paperclip icon', () => {
    const spec = V1_FIELD_TYPES.file
    expect(spec).toBe(FILE_TYPE)
    expect(spec.category).toBe('input')
    expect(spec.icon).toBe('paperclip')
    expect(spec.displayNameKey).toBe('forms.studio.palette.input.file')
    expect(spec.defaultUiSchema).toEqual({ widget: 'file' })
    expect(spec.renderer).toBeNull()
  })

  describe('validator', () => {
    const ref = { id: 'att-1', filename: 'box.jpg', contentType: 'image/jpeg', sizeBytes: 1024 }

    it('treats null / undefined as valid (required-ness enforced elsewhere)', () => {
      expect(FILE_TYPE.validator(null, {})).toBe(true)
      expect(FILE_TYPE.validator(undefined, {})).toBe(true)
    })

    it('accepts a single attachment id string', () => {
      expect(FILE_TYPE.validator('att-1', {})).toBe(true)
    })

    it('accepts a single ref object and an array of refs', () => {
      expect(FILE_TYPE.validator(ref, {})).toBe(true)
      expect(FILE_TYPE.validator([ref], {})).toBe(true)
    })

    it('rejects malformed refs (missing id / wrong field types)', () => {
      expect(FILE_TYPE.validator({ filename: 'x', contentType: 'image/png', sizeBytes: 1 }, {})).not.toBe(true)
      expect(FILE_TYPE.validator({ id: 1, filename: 'x', contentType: 'image/png', sizeBytes: 1 }, {})).not.toBe(true)
      expect(FILE_TYPE.validator({ id: 'a', filename: 'x', contentType: 'image/png', sizeBytes: -1 }, {})).not.toBe(true)
      expect(FILE_TYPE.validator(42, {})).not.toBe(true)
      expect(FILE_TYPE.validator('', {})).not.toBe(true)
    })

    it('rejects more than one file when x-om-multiple is not set', () => {
      expect(FILE_TYPE.validator([ref, { ...ref, id: 'att-2' }], {})).not.toBe(true)
    })

    it('accepts multiple files when x-om-multiple is true', () => {
      expect(
        FILE_TYPE.validator([ref, { ...ref, id: 'att-2' }], { 'x-om-multiple': true }),
      ).toBe(true)
    })
  })

  describe('exportAdapter', () => {
    it('joins filenames, falling back to id when filename is empty', () => {
      expect(
        FILE_TYPE.exportAdapter([
          { id: 'a', filename: 'box.jpg', contentType: 'image/jpeg', sizeBytes: 1 },
          { id: 'b', filename: '', contentType: 'image/png', sizeBytes: 1 },
        ]),
      ).toBe('box.jpg, b')
    })

    it('exports an empty string for no files', () => {
      expect(FILE_TYPE.exportAdapter(null)).toBe('')
      expect(FILE_TYPE.exportAdapter([])).toBe('')
    })
  })

  describe('readFileRefs', () => {
    it('normalizes a bare id string into a ref', () => {
      expect(readFileRefs('att-1')).toEqual([{ id: 'att-1', filename: '', contentType: '', sizeBytes: 0 }])
    })

    it('returns null for unparseable values', () => {
      expect(readFileRefs(42)).toBeNull()
      expect(readFileRefs({ filename: 'x' })).toBeNull()
    })
  })
})

describe('upload-validation gate (SEC-4)', () => {
  const hardCeilingBytes = 1000

  it('resolves the env hard ceiling and falls back to the default', () => {
    expect(resolveMaxUploadBytes({ FORMS_MAX_UPLOAD_BYTES: '2048' } as NodeJS.ProcessEnv)).toBe(2048)
    expect(resolveMaxUploadBytes({} as NodeJS.ProcessEnv)).toBe(DEFAULT_MAX_UPLOAD_BYTES)
    expect(resolveMaxUploadBytes({ FORMS_MAX_UPLOAD_BYTES: 'nope' } as NodeJS.ProcessEnv)).toBe(
      DEFAULT_MAX_UPLOAD_BYTES,
    )
    expect(resolveMaxUploadBytes({ FORMS_MAX_UPLOAD_BYTES: '-5' } as NodeJS.ProcessEnv)).toBe(
      DEFAULT_MAX_UPLOAD_BYTES,
    )
  })

  it('resolves the env per-submission attachment cap and falls back to the default', () => {
    expect(resolveMaxAttachmentsPerSubmission({ FORMS_MAX_ATTACHMENTS_PER_SUBMISSION: '5' } as NodeJS.ProcessEnv)).toBe(5)
    expect(resolveMaxAttachmentsPerSubmission({} as NodeJS.ProcessEnv)).toBe(DEFAULT_MAX_ATTACHMENTS_PER_SUBMISSION)
    expect(resolveMaxAttachmentsPerSubmission({ FORMS_MAX_ATTACHMENTS_PER_SUBMISSION: '0' } as NodeJS.ProcessEnv)).toBe(
      DEFAULT_MAX_ATTACHMENTS_PER_SUBMISSION,
    )
    expect(resolveMaxAttachmentsPerSubmission({ FORMS_MAX_ATTACHMENTS_PER_SUBMISSION: 'abc' } as NodeJS.ProcessEnv)).toBe(
      DEFAULT_MAX_ATTACHMENTS_PER_SUBMISSION,
    )
  })

  it('resolves the env lifetime attachment cap and never falls below the active cap', () => {
    expect(resolveMaxTotalAttachmentsPerSubmission(20, {} as NodeJS.ProcessEnv)).toBe(
      20 * DEFAULT_MAX_TOTAL_ATTACHMENTS_MULTIPLIER,
    )
    expect(
      resolveMaxTotalAttachmentsPerSubmission(20, {
        FORMS_MAX_TOTAL_ATTACHMENTS_PER_SUBMISSION: '50',
      } as NodeJS.ProcessEnv),
    ).toBe(50)
    expect(
      resolveMaxTotalAttachmentsPerSubmission(20, {
        FORMS_MAX_TOTAL_ATTACHMENTS_PER_SUBMISSION: '5',
      } as NodeJS.ProcessEnv),
    ).toBe(20)
    expect(
      resolveMaxTotalAttachmentsPerSubmission(10, {
        FORMS_MAX_TOTAL_ATTACHMENTS_PER_SUBMISSION: 'invalid',
      } as NodeJS.ProcessEnv),
    ).toBe(10 * DEFAULT_MAX_TOTAL_ATTACHMENTS_MULTIPLIER)
  })

  it('matches exact and wildcard MIME allowlist entries', () => {
    expect(isContentTypeAllowed('image/png', ['image/*'])).toBe(true)
    expect(isContentTypeAllowed('image/png', ['image/png'])).toBe(true)
    expect(isContentTypeAllowed('application/pdf', ['image/*'])).toBe(false)
    expect(isContentTypeAllowed('anything/x', [])).toBe(true)
    expect(isContentTypeAllowed('anything/x', null)).toBe(true)
  })

  it('rejects empty uploads with 413', () => {
    const result = evaluateUploadGate({ contentType: 'image/png', sizeBytes: 0, hardCeilingBytes })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe('EMPTY')
      expect(result.status).toBe(413)
    }
  })

  it('rejects oversize uploads against the smaller of field cap and hard ceiling (413)', () => {
    const result = evaluateUploadGate({
      contentType: 'image/png',
      sizeBytes: 600,
      fieldMaxSizeBytes: 500,
      hardCeilingBytes,
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('TOO_LARGE')
  })

  it('lets the hard ceiling win even when the field cap is larger', () => {
    const result = evaluateUploadGate({
      contentType: 'image/png',
      sizeBytes: 1200,
      fieldMaxSizeBytes: 5000,
      hardCeilingBytes,
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('TOO_LARGE')
  })

  it('rejects disallowed MIME types with 422', () => {
    const result = evaluateUploadGate({
      contentType: 'application/x-msdownload',
      sizeBytes: 100,
      accept: ['image/*'],
      hardCeilingBytes,
    })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe('DISALLOWED_TYPE')
      expect(result.status).toBe(422)
    }
  })

  it('accepts a valid upload', () => {
    expect(
      evaluateUploadGate({
        contentType: 'image/png',
        sizeBytes: 100,
        accept: ['image/*'],
        fieldMaxSizeBytes: 500,
        hardCeilingBytes,
      }),
    ).toEqual({ ok: true })
  })
})

describe('AttachmentService scan hook (SEC-4)', () => {
  const organizationId = 'org-1'
  const tenantId = 'tenant-1'
  const submissionId = 'sub-1'

  function buildEm(
    persisted: Record<string, unknown>[],
    options: {
      status?: FormSubmissionStatus
      erasedAt?: Date | null
      existingAttachments?: Record<string, unknown>[]
    } = {},
  ) {
    const submissionRow = {
      id: submissionId,
      organizationId,
      tenantId,
      status: options.status ?? ('draft' as FormSubmissionStatus),
      erasedAt: options.erasedAt ?? null,
      deletedAt: null,
    }
    const existing = options.existingAttachments ?? []
    const em = {
      findOne: jest.fn(async (entity: unknown, where: Record<string, unknown>, _opts?: Record<string, unknown>) => {
        if (entity === FormSubmission) {
          if (where.id === submissionId) return submissionRow
          return null
        }
        if (entity === FormAttachment) {
          const all = [...existing, ...persisted]
          return (
            all.find((row) => {
              if (where.id !== undefined && row.id !== where.id) return false
              if (where.submissionId !== undefined && row.submissionId !== where.submissionId) return false
              if (where.organizationId !== undefined && row.organizationId !== where.organizationId) return false
              if (where.kind !== undefined && row.kind !== where.kind) return false
              if (where.removedAt === null && row.removedAt != null) return false
              return true
            }) ?? null
          )
        }
        return null
      }),
      count: jest.fn(async (_entity: unknown, where: Record<string, unknown>) => {
        const all = [...existing, ...persisted]
        return all.filter((row) => {
          if (where.submissionId !== undefined && row.submissionId !== where.submissionId) return false
          if (where.organizationId !== undefined && row.organizationId !== where.organizationId) return false
          if (where.fieldKey !== undefined && row.fieldKey !== where.fieldKey) return false
          if (where.kind !== undefined && row.kind !== where.kind) return false
          if (where.removedAt === null && row.removedAt != null) return false
          return true
        }).length
      }),
      create: jest.fn((_entity: unknown, data: Record<string, unknown>) => {
        const row = { id: `att-${persisted.length + 1}`, removedAt: null, ...data }
        return row
      }),
      persist: jest.fn((row: Record<string, unknown>) => {
        persisted.push(row)
      }),
      flush: jest.fn(async () => undefined),
      transactional: jest.fn(async <T,>(cb: (trx: typeof em) => Promise<T>, _opts?: Record<string, unknown>) => cb(em)),
    }
    return em
  }

  const encryption: EncryptionService = {
    encrypt: jest.fn(async (_org: string, plaintext: Buffer) => Buffer.concat([Buffer.from('enc:'), plaintext])),
    decrypt: jest.fn(async (_org: string, ciphertext: Buffer) => ciphertext.subarray(4)),
    currentKeyVersion: jest.fn(async () => 1),
    rotate: jest.fn(async () => 1),
  }

  const baseArgs = {
    organizationId,
    tenantId,
    submissionId,
    fieldKey: 'field_1',
    filename: 'box.jpg',
    contentType: 'image/jpeg',
    bytes: Buffer.from('hello-world'),
    uploadedBy: 'user-1',
    accept: ['image/*'],
  }

  it('persists an encrypted attachment when the scanner reports clean and locks the submission row', async () => {
    const persisted: Record<string, unknown>[] = []
    const em = buildEm(persisted)
    const service = new AttachmentService({
      emFactory: () => em as never,
      encryptionService: encryption,
      scanner: new NoopUploadScanner(),
      hardCeilingBytes: 10 * 1024,
    })
    const result = await service.storeUpload(baseArgs)
    expect(result.filename).toBe('box.jpg')
    expect(result.sizeBytes).toBe(baseArgs.bytes.length)
    expect(em.transactional).toHaveBeenCalledTimes(1)
    expect(em.transactional).toHaveBeenCalledWith(expect.any(Function), { clear: true })
    expect(em.findOne).toHaveBeenCalledWith(
      FormSubmission,
      { id: submissionId, organizationId, tenantId, deletedAt: null },
      { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
    )
    expect(persisted).toHaveLength(1)
    expect(encryption.encrypt).toHaveBeenCalledWith(organizationId, baseArgs.bytes)
    const stored = persisted[0]
    expect(Buffer.isBuffer(stored.payloadInline)).toBe(true)
    expect((stored.payloadInline as Buffer).subarray(0, 4).toString()).toBe('enc:')
    expect(stored.kind).toBe('user_upload')
  })

  it('accepts uploads on reopened submissions', async () => {
    const persisted: Record<string, unknown>[] = []
    const em = buildEm(persisted, { status: 'reopened' })
    const service = new AttachmentService({
      emFactory: () => em as never,
      encryptionService: encryption,
      scanner: new NoopUploadScanner(),
      hardCeilingBytes: 10 * 1024,
    })
    const result = await service.storeUpload(baseArgs)
    expect(result.id).toBe('att-1')
    expect(persisted).toHaveLength(1)
  })

  it.each<FormSubmissionStatus>(['submitted', 'archived'])(
    'refuses uploads with 422 INVALID_STATUS when submission status is %s',
    async (status) => {
      const persisted: Record<string, unknown>[] = []
      const em = buildEm(persisted, { status })
      const scanner: UploadScanner = { scan: jest.fn(async () => ({ clean: true })) }
      const service = new AttachmentService({
        emFactory: () => em as never,
        encryptionService: encryption,
        scanner,
        hardCeilingBytes: 10 * 1024,
      })
      await expect(service.storeUpload(baseArgs)).rejects.toMatchObject({
        code: 'INVALID_STATUS',
        httpStatus: 422,
      })
      expect(scanner.scan).not.toHaveBeenCalled()
      expect(em.flush).not.toHaveBeenCalled()
      expect(persisted).toHaveLength(0)
    },
  )

  it('keeps 409 SUBMISSION_ERASED precedence over status checks on erased submitted rows', async () => {
    const persisted: Record<string, unknown>[] = []
    const em = buildEm(persisted, { status: 'submitted', erasedAt: new Date('2026-01-01T00:00:00Z') })
    const service = new AttachmentService({
      emFactory: () => em as never,
      encryptionService: encryption,
      scanner: new NoopUploadScanner(),
      hardCeilingBytes: 10 * 1024,
    })
    await expect(service.storeUpload(baseArgs)).rejects.toMatchObject({
      code: 'SUBMISSION_ERASED',
      httpStatus: 409,
    })
    expect(persisted).toHaveLength(0)
  })

  it('enforces single-file fields (multiple: false / omitted) while permitting uploads to other fields', async () => {
    const persisted: Record<string, unknown>[] = []
    const em = buildEm(persisted)
    const scanner: UploadScanner = { scan: jest.fn(async () => ({ clean: true })) }
    const service = new AttachmentService({
      emFactory: () => em as never,
      encryptionService: encryption,
      scanner,
      hardCeilingBytes: 10 * 1024,
    })

    await expect(service.storeUpload({ ...baseArgs, multiple: false })).resolves.toMatchObject({ id: 'att-1' })
    await expect(service.storeUpload({ ...baseArgs, multiple: false })).rejects.toMatchObject({
      code: 'TOO_MANY_FILES',
      httpStatus: 422,
    })
    // Omitted `multiple` also fails closed to single-file.
    await expect(service.storeUpload(baseArgs)).rejects.toMatchObject({
      code: 'TOO_MANY_FILES',
      httpStatus: 422,
    })
    // A separate single-file field on the same submission still accepts its first file.
    await expect(service.storeUpload({ ...baseArgs, fieldKey: 'field_2', multiple: false })).resolves.toMatchObject({
      id: 'att-2',
    })
    expect(persisted).toHaveLength(2)
    expect(scanner.scan).toHaveBeenCalledTimes(2)
  })

  it('allows multiple files when multiple is true up to maxAttachmentsPerSubmission and ignores non-user or removed rows', async () => {
    const persisted: Record<string, unknown>[] = []
    const em = buildEm(persisted, {
      existingAttachments: [
        { submissionId, organizationId, fieldKey: 'field_1', kind: 'snapshot', removedAt: null },
        { submissionId, organizationId, fieldKey: 'field_1', kind: 'generated', removedAt: null },
        { submissionId, organizationId, fieldKey: 'field_1', kind: 'user_upload', removedAt: new Date() },
      ],
    })
    const service = new AttachmentService({
      emFactory: () => em as never,
      encryptionService: encryption,
      scanner: new NoopUploadScanner(),
      hardCeilingBytes: 10 * 1024,
      maxAttachmentsPerSubmission: 2,
    })

    await expect(service.storeUpload({ ...baseArgs, multiple: true })).resolves.toMatchObject({ id: 'att-1' })
    await expect(service.storeUpload({ ...baseArgs, multiple: true })).resolves.toMatchObject({ id: 'att-2' })
    await expect(service.storeUpload({ ...baseArgs, multiple: true })).rejects.toMatchObject({
      code: 'TOO_MANY_FILES',
      httpStatus: 422,
    })
    // Also blocked on a different field once submission total hits the cap.
    await expect(service.storeUpload({ ...baseArgs, fieldKey: 'field_2', multiple: false })).rejects.toMatchObject({
      code: 'TOO_MANY_FILES',
      httpStatus: 422,
    })
    expect(persisted).toHaveLength(2)
  })

  it('rejects the upload with 422 when the scanner reports not-clean', async () => {
    const persisted: Record<string, unknown>[] = []
    const em = buildEm(persisted)
    const dirtyScanner: UploadScanner = {
      scan: jest.fn(async () => ({ clean: false, reason: 'EICAR test signature' })),
    }
    const service = new AttachmentService({
      emFactory: () => em as never,
      encryptionService: encryption,
      scanner: dirtyScanner,
      hardCeilingBytes: 10 * 1024,
    })
    await expect(service.storeUpload(baseArgs)).rejects.toMatchObject({
      code: 'SCAN_REJECTED',
      httpStatus: 422,
    })
    expect(persisted).toHaveLength(0)
  })

  it('rejects disallowed MIME before scanning, opening a transaction, or persisting', async () => {
    const persisted: Record<string, unknown>[] = []
    const em = buildEm(persisted)
    const scanner: UploadScanner = { scan: jest.fn(async () => ({ clean: true })) }
    const service = new AttachmentService({
      emFactory: () => em as never,
      encryptionService: encryption,
      scanner,
      hardCeilingBytes: 10 * 1024,
    })
    await expect(
      service.storeUpload({ ...baseArgs, contentType: 'application/x-msdownload' }),
    ).rejects.toBeInstanceOf(AttachmentServiceError)
    expect(scanner.scan).not.toHaveBeenCalled()
    expect(em.transactional).not.toHaveBeenCalled()
    expect(persisted).toHaveLength(0)
  })

  it('runs AV scanning and encryption before acquiring the PESSIMISTIC_WRITE transaction lock', async () => {
    const order: string[] = []
    const persisted: Record<string, unknown>[] = []
    const em = buildEm(persisted)
    em.transactional.mockImplementation(async (cb) => {
      order.push('transactional:enter')
      return cb(em)
    })
    const orderedScanner: UploadScanner = {
      scan: jest.fn(async () => {
        order.push('scan')
        return { clean: true }
      }),
    }
    const orderedEncryption: EncryptionService = {
      ...encryption,
      encrypt: jest.fn(async (_org: string, plaintext: Buffer) => {
        order.push('encrypt')
        return Buffer.concat([Buffer.from('enc:'), plaintext])
      }),
    }
    const service = new AttachmentService({
      emFactory: () => em as never,
      encryptionService: orderedEncryption,
      scanner: orderedScanner,
      hardCeilingBytes: 10 * 1024,
    })

    await service.storeUpload(baseArgs)
    expect(order).toEqual(['scan', 'encrypt', 'transactional:enter'])
  })

  it('soft-removes an upload (clearing payloadInline), allows single-file replacement, and bounds lifetime uploads', async () => {
    const persisted: Record<string, unknown>[] = []
    const em = buildEm(persisted)
    const service = new AttachmentService({
      emFactory: () => em as never,
      encryptionService: encryption,
      scanner: new NoopUploadScanner(),
      hardCeilingBytes: 10 * 1024,
      maxAttachmentsPerSubmission: 2,
      maxTotalAttachmentsPerSubmission: 3,
    })

    const first = await service.storeUpload({ ...baseArgs, multiple: false })
    await expect(service.storeUpload({ ...baseArgs, multiple: false })).rejects.toMatchObject({
      code: 'TOO_MANY_FILES',
      httpStatus: 422,
    })

    const removed = await service.removeUpload({
      organizationId,
      tenantId,
      submissionId,
      attachmentId: first.id,
      canWriteField: (key) => key === 'field_1',
    })
    expect(removed).toEqual({ id: first.id, fieldKey: 'field_1' })
    expect(persisted[0].removedAt).toBeInstanceOf(Date)
    expect(persisted[0].payloadInline).toBeNull()

    // Replacement succeeds on the single-file field.
    const second = await service.storeUpload({ ...baseArgs, multiple: false })
    expect(second.id).toBe('att-2')

    // Removing again and re-uploading reaches the lifetime cap of 3 total rows.
    await service.removeUpload({
      organizationId,
      tenantId,
      submissionId,
      attachmentId: second.id,
      canWriteField: () => true,
    })
    const third = await service.storeUpload({ ...baseArgs, multiple: false })
    expect(third.id).toBe('att-3')
    await service.removeUpload({
      organizationId,
      tenantId,
      submissionId,
      attachmentId: third.id,
      canWriteField: () => true,
    })
    await expect(service.storeUpload({ ...baseArgs, multiple: false })).rejects.toMatchObject({
      code: 'TOO_MANY_FILES',
      httpStatus: 422,
    })
  })

  it('refuses removeUpload on non-editable status, erased submissions, and non-writable fields', async () => {
    const existingRow = {
      id: 'att-existing',
      submissionId,
      organizationId,
      fieldKey: 'field_1',
      kind: 'user_upload',
      payloadInline: Buffer.from('enc:secret'),
      removedAt: null as Date | null,
    }

    // Submitted submission rejects removal for a writable field with 422 INVALID_STATUS.
    const submittedEm = buildEm([], { status: 'submitted', existingAttachments: [existingRow] })
    const submittedService = new AttachmentService({
      emFactory: () => submittedEm as never,
      encryptionService: encryption,
      scanner: new NoopUploadScanner(),
    })
    await expect(
      submittedService.removeUpload({
        organizationId,
        tenantId,
        submissionId,
        attachmentId: existingRow.id,
        canWriteField: () => true,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_STATUS', httpStatus: 422 })
    expect(existingRow.removedAt).toBeNull()
    expect(existingRow.payloadInline).not.toBeNull()

    // Hidden/read-only field fails closed with 404 NOT_FOUND even when submitted.
    await expect(
      submittedService.removeUpload({
        organizationId,
        tenantId,
        submissionId,
        attachmentId: existingRow.id,
        canWriteField: () => false,
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', httpStatus: 404 })

    // Erased submission returns 409 SUBMISSION_ERASED.
    const erasedEm = buildEm([], { status: 'submitted', erasedAt: new Date(), existingAttachments: [existingRow] })
    const erasedService = new AttachmentService({
      emFactory: () => erasedEm as never,
      encryptionService: encryption,
      scanner: new NoopUploadScanner(),
    })
    await expect(
      erasedService.removeUpload({
        organizationId,
        tenantId,
        submissionId,
        attachmentId: existingRow.id,
        canWriteField: () => true,
      }),
    ).rejects.toMatchObject({ code: 'SUBMISSION_ERASED', httpStatus: 409 })
  })
})
