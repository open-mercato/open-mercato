/** @jest-environment node */

const mockReportError = jest.fn()
const mockLoggerError = jest.fn()
const mockLoggerWarn = jest.fn()
const mockResolveTranslations = jest.fn(async () => ({
  translate: (_key: string, fallback?: string) => fallback ?? _key,
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: (...args: unknown[]) => mockResolveTranslations(...args),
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

import { NextResponse } from 'next/server'
import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import {
  buildAttachmentDownloadResponse,
  mapAttachmentError,
  parseUploadBody,
  resolveSafeAttachmentContentType,
  SANDBOXED_DOWNLOAD_HEADERS,
} from '../api/attachment-helpers'
import { AttachmentServiceError } from '../services/attachment-service'
import { FormCompilationError } from '../services/form-version-compiler'

describe('Forms attachment HTTP guards', () => {
  it('rejects a declared oversized multipart body before reading it', async () => {
    const request = new Request('http://test/api/forms/public/submissions/sub-1/attachments', {
      method: 'POST',
      headers: {
        'content-type': 'multipart/form-data; boundary=test',
        'content-length': String(64 * 1024 + 11),
      },
      body: '--test--',
    })
    const readerSpy = jest.spyOn(request.body!, 'getReader')

    const response = await parseUploadBody(request, 10)

    expect(response).toBeInstanceOf(NextResponse)
    expect((response as NextResponse).status).toBe(413)
    expect(readerSpy).not.toHaveBeenCalled()
  })

  it('enforces the file ceiling before materializing the File array buffer', async () => {
    const form = new FormData()
    form.set('field_key', 'document')
    form.set('file', new File([Buffer.alloc(11)], 'document.bin', { type: 'application/octet-stream' }))
    const request = new Request('http://test/api/forms/public/submissions/sub-1/attachments', {
      method: 'POST',
      body: form,
    })

    const response = await parseUploadBody(request, 10)

    expect(response).toBeInstanceOf(NextResponse)
    expect((response as NextResponse).status).toBe(413)
  })

  it('defines the sandbox and nosniff download policy', () => {
    expect(SANDBOXED_DOWNLOAD_HEADERS).toEqual({
      'content-security-policy': "default-src 'none'; sandbox",
      'x-content-type-options': 'nosniff',
    })
  })

  it('normalizes inline-safe MIME types and downgrades unsafe or parameterized values', () => {
    expect(resolveSafeAttachmentContentType('image/png')).toBe('image/png')
    expect(resolveSafeAttachmentContentType(' IMAGE/WEBP\r\n')).toBe('image/webp')
    expect(resolveSafeAttachmentContentType('text/javascript')).toBe('application/octet-stream')
    expect(resolveSafeAttachmentContentType('application/javascript')).toBe('application/octet-stream')
    expect(resolveSafeAttachmentContentType('text/html')).toBe('application/octet-stream')
    expect(resolveSafeAttachmentContentType('image/svg+xml')).toBe('application/octet-stream')
    expect(resolveSafeAttachmentContentType('image/png; charset=utf-8')).toBe('application/octet-stream')
    expect(resolveSafeAttachmentContentType('')).toBe('application/octet-stream')
    expect(resolveSafeAttachmentContentType(null)).toBe('application/octet-stream')
  })

  it('builds a sandboxed download response with normalized content-type and sanitized filename', () => {
    const response = buildAttachmentDownloadResponse({
      filename: 'evil"\r\n.js',
      contentType: 'text/javascript',
      bytes: Buffer.from('alert(1)'),
    })

    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('application/octet-stream')
    expect(response.headers.get('content-disposition')).toBe('attachment; filename="evil___.js"')
    expect(response.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox")
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
  })

  it('masks unexpected attachment errors while logging and reporting to telemetry', async () => {
    jest.clearAllMocks()
    const marker = 'INTERNAL_MARKER_FORMS_ATTACH_13957_s3_bucket'
    const unexpectedError = new Error(`storage failure: ${marker}`)

    const response = await mapAttachmentError(unexpectedError)
    const body = await response.json()

    expect(response.status).toBe(500)
    expect(body).toEqual({
      error: 'INTERNAL_ERROR',
      message: 'Something went wrong. Please try again.',
    })
    expect(JSON.stringify(body)).not.toContain(marker)
    expect(mockLoggerError).toHaveBeenCalledWith('Form attachment request failed', { err: unexpectedError })
    expect(mockReportError).toHaveBeenCalledWith(unexpectedError, {
      module: 'forms',
      code: 'forms.attachment_request_failed',
    })
  })

  it('preserves AttachmentServiceError, FormCompilationError, and EncryptionUnavailableError', async () => {
    jest.clearAllMocks()

    const domainRes = await mapAttachmentError(new AttachmentServiceError('DISALLOWED_TYPE', 'File type not allowed.', 422))
    expect(domainRes.status).toBe(422)
    await expect(domainRes.json()).resolves.toEqual({ error: 'DISALLOWED_TYPE', message: 'File type not allowed.' })

    const compileRes = await mapAttachmentError(new FormCompilationError('INVALID_SCHEMA_SHAPE', 'Invalid schema', []))
    expect(compileRes.status).toBe(422)
    await expect(compileRes.json()).resolves.toMatchObject({ error: 'INVALID_FORM_SCHEMA', code: 'INVALID_SCHEMA_SHAPE' })

    const encRes = await mapAttachmentError(new EncryptionUnavailableError({ retryAfterSeconds: 6 }))
    expect(encRes.status).toBe(503)
    expect(encRes.headers.get('Retry-After')).toBe('6')
    expect(mockReportError).not.toHaveBeenCalled()
  })

  it('reports translation recovery failures independently while preserving the masked 500 response', async () => {
    jest.clearAllMocks()
    const unexpectedError = new Error('storage boom')
    const translationError = new Error('i18n catalog unavailable')
    mockResolveTranslations.mockRejectedValueOnce(translationError)

    const response = await mapAttachmentError(unexpectedError)
    const body = await response.json()

    expect(response.status).toBe(500)
    expect(body).toEqual({
      error: 'INTERNAL_ERROR',
      message: 'Something went wrong. Please try again.',
    })
    expect(mockReportError).toHaveBeenCalledTimes(2)
    expect(mockReportError).toHaveBeenNthCalledWith(1, unexpectedError, {
      module: 'forms',
      code: 'forms.attachment_request_failed',
    })
    expect(mockReportError).toHaveBeenNthCalledWith(2, translationError, {
      module: 'forms',
      code: 'forms.attachment_error_translation_failed',
    })
  })
})
