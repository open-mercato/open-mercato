/** @jest-environment node */

import { NextResponse } from 'next/server'
import {
  buildAttachmentDownloadResponse,
  parseUploadBody,
  resolveSafeAttachmentContentType,
  SANDBOXED_DOWNLOAD_HEADERS,
} from '../api/attachment-helpers'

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
})
