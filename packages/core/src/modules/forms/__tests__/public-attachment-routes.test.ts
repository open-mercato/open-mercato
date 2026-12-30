/** @jest-environment node */

const mockReportError = jest.fn()
const mockLoggerError = jest.fn()
const mockLoggerWarn = jest.fn()

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: (...args: unknown[]) => mockReportError(...args) }),
}))

jest.mock('@open-mercato/shared/lib/logger', () => ({
  createLogger: () => ({
    debug: jest.fn(),
    info: jest.fn(),
    warn: (...args: unknown[]) => mockLoggerWarn(...args),
    error: (...args: unknown[]) => mockLoggerError(...args),
    child: function child() { return this },
  }),
}))

const createRequestContainer = jest.fn()
const resolveRuntimePrincipal = jest.fn()
const parseUploadBody = jest.fn()
const enforcePublicRateLimit = jest.fn(async () => null)
const readUpload = jest.fn()
const storeUpload = jest.fn()
const removeUpload = jest.fn()
const emFindOne = jest.fn()
const ensureSnapshot = jest.fn()
const readSnapshotForViewer = jest.fn()

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => createRequestContainer(...args),
}))

jest.mock('../lib/runtime-principal', () => ({
  resolveRuntimePrincipal: (...args: unknown[]) => resolveRuntimePrincipal(...args),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (em: { findOne: typeof emFindOne }, entity: unknown, where: unknown, options: unknown) =>
    em.findOne(entity, where, options),
}))

jest.mock('../api/attachment-helpers', () => {
  const actual = jest.requireActual('../api/attachment-helpers')
  return {
    ...actual,
    parseUploadBody: (...args: unknown[]) => parseUploadBody(...args),
  }
})

jest.mock('../api/public/rate-limit', () => ({
  buildPublicRateLimitKey: (namespace: string, ...identifiers: string[]) =>
    `${namespace}:${identifiers.join(':')}`,
  enforcePublicRateLimit: (...args: unknown[]) => enforcePublicRateLimit(...args),
}))

jest.mock('../services/pdf-snapshot-service', () => {
  const marker = Symbol.for('@open-mercato/forms/PdfSnapshotServiceError')
  class PdfSnapshotServiceError extends Error {
    readonly [marker] = true
    code = 'NOT_FOUND'
  }
  return {
    PdfSnapshotService: class PdfSnapshotService {},
    PdfSnapshotServiceError,
    isPdfSnapshotServiceError: (error: unknown) =>
      typeof error === 'object' && error !== null && marker in error,
  }
})

import { POST as uploadAttachment } from '../api/public/submissions/[id]/attachments/route'
import {
  GET as downloadAttachment,
  DELETE as deleteAttachment,
} from '../api/public/submissions/[id]/attachments/[attachmentId]/route'
import { GET as downloadPdf } from '../api/public/submissions/[id]/pdf/route'
import { FormAttachment, FormSubmission, FormVersion } from '../data/entities'
import { AttachmentServiceError } from '../services/attachment-service'
import { FormVersionCompiler } from '../services/form-version-compiler'
import { RolePolicyService } from '../services/role-policy-service'

const compiler = new FormVersionCompiler()
const rolePolicy = new RolePolicyService()
const pinnedVersion = {
  id: 'version-pinned',
  updatedAt: new Date('2026-10-01T00:00:00Z'),
  schema: {
    type: 'object',
    'x-om-roles': ['patient', 'clinician'],
    properties: {
      public_scan: {
        type: 'array',
        'x-om-type': 'file',
        'x-om-editable-by': ['patient', 'clinician'],
      },
      multi_scan: {
        type: 'array',
        'x-om-type': 'file',
        'x-om-multiple': true,
        'x-om-editable-by': ['patient', 'clinician'],
      },
      private_scan: {
        type: 'array',
        'x-om-type': 'file',
        'x-om-editable-by': ['clinician'],
        'x-om-visible-to': ['clinician'],
      },
      shared_scan: {
        type: 'array',
        'x-om-type': 'file',
        'x-om-editable-by': ['clinician'],
        'x-om-visible-to': ['patient', 'clinician'],
      },
    },
  },
  uiSchema: {},
}

function uploadRequest(): Request {
  return new Request('http://test/api/forms/public/submissions/sub-1/attachments', { method: 'POST' })
}

function downloadRequest(): Request {
  return new Request('http://test/api/forms/public/submissions/sub-1/attachments/attachment-1')
}

function deleteRequest(): Request {
  return new Request('http://test/api/forms/public/submissions/sub-1/attachments/attachment-1', { method: 'DELETE' })
}

const principal = {
  source: 'token',
  principal: '00000000-0000-0000-0000-000000000004',
  role: 'patient',
  organizationId: '00000000-0000-0000-0000-000000000001',
  tenantId: '00000000-0000-0000-0000-000000000002',
}

describe('Forms public attachment routes', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    enforcePublicRateLimit.mockResolvedValue(null)
    resolveRuntimePrincipal.mockResolvedValue(principal)
    parseUploadBody.mockResolvedValue({
      fieldKey: 'public_scan',
      filename: 'scan.png',
      contentType: 'image/png',
      bytes: Buffer.from('scan'),
    })
    emFindOne.mockImplementation(async (entity: unknown) => {
      if (entity === FormSubmission) return { id: 'sub-1', formVersionId: pinnedVersion.id }
      if (entity === FormVersion) return pinnedVersion
      if (entity === FormAttachment) return { fieldKey: 'public_scan' }
      return null
    })
    storeUpload.mockResolvedValue({ id: 'attachment-1', filename: 'scan.png', contentType: 'image/png', sizeBytes: 4 })
    removeUpload.mockResolvedValue({ id: 'attachment-1', fieldKey: 'public_scan' })
    readUpload.mockResolvedValue({
      id: 'attachment-1', filename: 'scan.png', contentType: 'image/png', sizeBytes: 4, bytes: Buffer.from('scan'),
    })
    createRequestContainer.mockResolvedValue({
      resolve: (name: string) => {
        if (name === 'em') return { findOne: emFindOne }
        if (name === 'formVersionCompiler') return compiler
        if (name === 'formsRolePolicyService') return rolePolicy
        if (name === 'formsAttachmentService') return { readUpload, storeUpload, removeUpload }
        if (name === 'formsPdfSnapshotService') return { ensureSnapshot, readSnapshotForViewer }
        throw new Error(`[internal] unexpected dependency ${name}`)
      },
    })
  })

  it.each(['token', 'customer'])('denies hidden-field uploads and downloads for %s participants before storage or decryption', async (source) => {
    resolveRuntimePrincipal.mockResolvedValue({ ...principal, source })
    parseUploadBody.mockResolvedValue({ fieldKey: 'private_scan', bytes: Buffer.from('secret') })
    emFindOne.mockImplementation(async (entity: unknown) => {
      if (entity === FormSubmission) return { id: 'sub-1', formVersionId: pinnedVersion.id }
      if (entity === FormVersion) return pinnedVersion
      if (entity === FormAttachment) return { fieldKey: 'private_scan' }
      return null
    })

    const upload = await uploadAttachment(uploadRequest() as never, { params: { id: 'sub-1' } })
    const download = await downloadAttachment(downloadRequest() as never, {
      params: { id: 'sub-1', attachmentId: 'attachment-1' },
    })

    expect(upload.status).toBe(404)
    expect(await upload.json()).toEqual({ error: 'NOT_FOUND' })
    expect(download.status).toBe(404)
    expect(await download.json()).toEqual({ error: 'NOT_FOUND' })
    expect(storeUpload).not.toHaveBeenCalled()
    expect(readUpload).not.toHaveBeenCalled()
  })

  it('allows read-only field access without permitting uploads', async () => {
    parseUploadBody.mockResolvedValue({ fieldKey: 'shared_scan', bytes: Buffer.from('scan') })
    emFindOne.mockImplementation(async (entity: unknown) => {
      if (entity === FormSubmission) return { id: 'sub-1', formVersionId: pinnedVersion.id }
      if (entity === FormVersion) return pinnedVersion
      if (entity === FormAttachment) return { fieldKey: 'shared_scan' }
      return null
    })

    const upload = await uploadAttachment(uploadRequest() as never, { params: { id: 'sub-1' } })
    const download = await downloadAttachment(downloadRequest() as never, {
      params: { id: 'sub-1', attachmentId: 'attachment-1' },
    })

    expect(upload.status).toBe(404)
    expect(storeUpload).not.toHaveBeenCalled()
    expect(download.status).toBe(200)
    expect(Buffer.from(await download.arrayBuffer())).toEqual(Buffer.from('scan'))
  })

  it.each([null, 'unknown'])('fails closed for a %s role', async (role) => {
    resolveRuntimePrincipal.mockResolvedValue({ ...principal, role })

    const upload = await uploadAttachment(uploadRequest() as never, { params: { id: 'sub-1' } })
    const download = await downloadAttachment(downloadRequest() as never, {
      params: { id: 'sub-1', attachmentId: 'attachment-1' },
    })

    expect(upload.status).toBe(404)
    expect(download.status).toBe(404)
    expect(storeUpload).not.toHaveBeenCalled()
    expect(readUpload).not.toHaveBeenCalled()
  })

  it.each([FormSubmission, FormVersion])('fails closed when the scoped %p is missing', async (missingEntity) => {
    emFindOne.mockImplementation(async (entity: unknown) => {
      if (entity === missingEntity) return null
      if (entity === FormSubmission) return { id: 'sub-1', formVersionId: pinnedVersion.id }
      return pinnedVersion
    })

    const upload = await uploadAttachment(uploadRequest() as never, { params: { id: 'sub-1' } })
    const download = await downloadAttachment(downloadRequest() as never, {
      params: { id: 'sub-1', attachmentId: 'attachment-1' },
    })

    expect(upload.status).toBe(404)
    expect(download.status).toBe(404)
    expect(storeUpload).not.toHaveBeenCalled()
    expect(readUpload).not.toHaveBeenCalled()
  })

  it('uses the pinned version and server scope for authorized requests', async () => {
    const compile = jest.spyOn(compiler, 'compile')

    const upload = await uploadAttachment(uploadRequest() as never, { params: { id: 'sub-1' } })
    const download = await downloadAttachment(downloadRequest() as never, {
      params: { id: 'sub-1', attachmentId: 'attachment-1' },
    })

    expect(upload.status).toBe(201)
    expect(await upload.json()).toEqual({ id: 'attachment-1', filename: 'scan.png', contentType: 'image/png', sizeBytes: 4 })
    expect(download.status).toBe(200)
    expect(compile).toHaveBeenCalledWith(pinnedVersion)
    expect(emFindOne).toHaveBeenCalledWith(FormSubmission, {
      id: 'sub-1', organizationId: principal.organizationId, tenantId: principal.tenantId, deletedAt: null,
    }, undefined)
    expect(emFindOne).toHaveBeenCalledWith(FormVersion, {
      id: pinnedVersion.id, organizationId: principal.organizationId, tenantId: principal.tenantId,
    }, undefined)
    expect(emFindOne).toHaveBeenCalledWith(FormAttachment, {
      id: 'attachment-1', submissionId: 'sub-1', organizationId: principal.organizationId, kind: 'user_upload', removedAt: null,
    }, { fields: ['fieldKey'] })
    expect(readUpload).toHaveBeenCalledWith({
      organizationId: principal.organizationId, tenantId: principal.tenantId, submissionId: 'sub-1', attachmentId: 'attachment-1',
    })
    compile.mockRestore()
  })

  it('returns the same download denial for missing attachments and hidden fields', async () => {
    emFindOne.mockImplementation(async (entity: unknown) => {
      if (entity === FormSubmission) return { id: 'sub-1', formVersionId: pinnedVersion.id }
      if (entity === FormVersion) return pinnedVersion
      return null
    })

    const response = await downloadAttachment(downloadRequest() as never, {
      params: { id: 'sub-1', attachmentId: 'attachment-1' },
    })

    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: 'NOT_FOUND' })
    expect(readUpload).not.toHaveBeenCalled()
  })

  it('authenticates an upload before parsing or buffering multipart bytes', async () => {
    resolveRuntimePrincipal.mockResolvedValue(null)
    const request = new Request('http://test/api/forms/public/submissions/sub-1/attachments', {
      method: 'POST',
      headers: { 'content-type': 'multipart/form-data; boundary=test' },
      body: '--test\r\nlarge-body-that-must-not-be-read',
    })

    const response = await uploadAttachment(request as never, { params: { id: 'sub-1' } })

    expect(response.status).toBe(401)
    expect(parseUploadBody).not.toHaveBeenCalled()
  })

  it('sets a sandbox CSP and nosniff on participant attachment downloads', async () => {
    resolveRuntimePrincipal.mockResolvedValue(principal)
    readUpload.mockResolvedValue({
      id: 'attachment-1',
      filename: 'participant.html',
      contentType: 'text/html',
      sizeBytes: 13,
      bytes: Buffer.from('<h1>unsafe</h1>'),
    })

    const response = await downloadAttachment(
      new Request('http://test/api/forms/public/submissions/sub-1/attachments/attachment-1') as never,
      { params: { id: 'sub-1', attachmentId: 'attachment-1' } },
    )

    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('application/octet-stream')
    expect(response.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox")
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
  })

  it('downgrades client-declared JavaScript MIME types and normalizes inline-safe types on participant downloads', async () => {
    resolveRuntimePrincipal.mockResolvedValue(principal)
    readUpload.mockResolvedValueOnce({
      id: 'attachment-1',
      filename: 'evil.js',
      contentType: 'text/javascript',
      sizeBytes: 14,
      bytes: Buffer.from('console.log(1)'),
    })

    const jsResponse = await downloadAttachment(
      new Request('http://test/api/forms/public/submissions/sub-1/attachments/attachment-1') as never,
      { params: { id: 'sub-1', attachmentId: 'attachment-1' } },
    )

    expect(jsResponse.status).toBe(200)
    expect(jsResponse.headers.get('content-type')).toBe('application/octet-stream')
    expect(jsResponse.headers.get('content-disposition')).toBe('attachment; filename="evil.js"')
    expect(jsResponse.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox")
    expect(jsResponse.headers.get('x-content-type-options')).toBe('nosniff')

    readUpload.mockResolvedValueOnce({
      id: 'attachment-1',
      filename: 'logo.png',
      contentType: ' IMAGE/PNG\r\n',
      sizeBytes: 9,
      bytes: Buffer.from('png-bytes'),
    })

    const pngResponse = await downloadAttachment(
      new Request('http://test/api/forms/public/submissions/sub-1/attachments/attachment-1') as never,
      { params: { id: 'sub-1', attachmentId: 'attachment-1' } },
    )

    expect(pngResponse.status).toBe(200)
    expect(pngResponse.headers.get('content-type')).toBe('image/png')
  })

  it('sets the same download policy on generated PDF snapshots', async () => {
    resolveRuntimePrincipal.mockResolvedValue(principal)
    readSnapshotForViewer.mockResolvedValue({
      attachmentId: null,
      filename: 'submission.pdf',
      contentType: 'application/pdf',
      bytes: Buffer.from('%PDF-test'),
    })

    const response = await downloadPdf(
      new Request('http://test/api/forms/public/submissions/sub-1/pdf') as never,
      { params: { id: 'sub-1' } },
    )

    expect(response.status).toBe(200)
    expect(response.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox")
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
  })

  it('forwards the pinned field multiple setting to storeUpload and maps 422 service errors', async () => {
    const single = await uploadAttachment(uploadRequest() as never, { params: { id: 'sub-1' } })
    expect(single.status).toBe(201)
    expect(storeUpload).toHaveBeenCalledWith(expect.objectContaining({
      fieldKey: 'public_scan',
      multiple: false,
    }))

    parseUploadBody.mockResolvedValueOnce({
      fieldKey: 'multi_scan',
      filename: 'scan-2.png',
      contentType: 'image/png',
      bytes: Buffer.from('scan-2'),
    })
    const multi = await uploadAttachment(uploadRequest() as never, { params: { id: 'sub-1' } })
    expect(multi.status).toBe(201)
    expect(storeUpload).toHaveBeenLastCalledWith(expect.objectContaining({
      fieldKey: 'multi_scan',
      multiple: true,
    }))

    storeUpload.mockRejectedValueOnce(new AttachmentServiceError('INVALID_STATUS', 'Submission is already submitted.', 422))
    const submitted = await uploadAttachment(uploadRequest() as never, { params: { id: 'sub-1' } })
    expect(submitted.status).toBe(422)
    expect(await submitted.json()).toEqual({
      error: 'INVALID_STATUS',
      message: 'Submission is already submitted.',
    })

    storeUpload.mockRejectedValueOnce(new AttachmentServiceError('TOO_MANY_FILES', 'Field "public_scan" accepts only a single file.', 422))
    const tooMany = await uploadAttachment(uploadRequest() as never, { params: { id: 'sub-1' } })
    expect(tooMany.status).toBe(422)
    expect(await tooMany.json()).toEqual({
      error: 'TOO_MANY_FILES',
      message: 'Field "public_scan" accepts only a single file.',
    })
  })

  it('soft-removes an attachment via DELETE with role write guard and maps status errors', async () => {
    const ok = await deleteAttachment(deleteRequest() as never, {
      params: { id: 'sub-1', attachmentId: 'attachment-1' },
    })
    expect(ok.status).toBe(200)
    expect(await ok.json()).toEqual({ id: 'attachment-1', removed: true })
    expect(removeUpload).toHaveBeenCalledWith(expect.objectContaining({
      organizationId: principal.organizationId,
      tenantId: principal.tenantId,
      submissionId: 'sub-1',
      attachmentId: 'attachment-1',
      canWriteField: expect.any(Function),
    }))
    const canWriteField = removeUpload.mock.calls[0][0].canWriteField as (fieldKey: string) => boolean
    expect(canWriteField('public_scan')).toBe(true)
    expect(canWriteField('shared_scan')).toBe(false)
    expect(canWriteField('private_scan')).toBe(false)

    removeUpload.mockRejectedValueOnce(new AttachmentServiceError('INVALID_STATUS', 'Submission is already submitted.', 422))
    const submitted = await deleteAttachment(deleteRequest() as never, {
      params: { id: 'sub-1', attachmentId: 'attachment-1' },
    })
    expect(submitted.status).toBe(422)
    expect(await submitted.json()).toEqual({
      error: 'INVALID_STATUS',
      message: 'Submission is already submitted.',
    })

    resolveRuntimePrincipal.mockResolvedValueOnce(null)
    const unauth = await deleteAttachment(deleteRequest() as never, {
      params: { id: 'sub-1', attachmentId: 'attachment-1' },
    })
    expect(unauth.status).toBe(401)
  })

  it('masks unexpected upload and download errors without leaking marker text while logging and reporting', async () => {
    const uploadMarker = 'INTERNAL_MARKER_PUBLIC_UPLOAD_13957_blob_store'
    const uploadError = new Error(`blob store failed: ${uploadMarker}`)
    storeUpload.mockRejectedValueOnce(uploadError)

    const uploadRes = await uploadAttachment(uploadRequest() as never, { params: { id: 'sub-1' } })
    const uploadBody = await uploadRes.json()

    expect(uploadRes.status).toBe(500)
    expect(uploadBody).toEqual({
      error: 'INTERNAL_ERROR',
      message: 'Something went wrong. Please try again.',
    })
    expect(JSON.stringify(uploadBody)).not.toContain(uploadMarker)
    expect(mockLoggerError).toHaveBeenCalledWith('Form attachment request failed', { err: uploadError })
    expect(mockReportError).toHaveBeenCalledWith(uploadError, {
      module: 'forms',
      code: 'forms.attachment_request_failed',
    })

    const downloadMarker = 'INTERNAL_MARKER_PUBLIC_DOWNLOAD_13957_kms_key'
    const downloadError = new Error(`decrypt failed: ${downloadMarker}`)
    readUpload.mockRejectedValueOnce(downloadError)

    const downloadRes = await downloadAttachment(downloadRequest() as never, {
      params: { id: 'sub-1', attachmentId: 'attachment-1' },
    })
    const downloadBody = await downloadRes.json()

    expect(downloadRes.status).toBe(500)
    expect(downloadBody).toEqual({
      error: 'INTERNAL_ERROR',
      message: 'Something went wrong. Please try again.',
    })
    expect(JSON.stringify(downloadBody)).not.toContain(downloadMarker)
    expect(mockReportError).toHaveBeenCalledWith(downloadError, {
      module: 'forms',
      code: 'forms.attachment_request_failed',
    })
  })
})
