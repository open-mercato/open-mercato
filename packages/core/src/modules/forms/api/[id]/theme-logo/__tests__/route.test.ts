/** @jest-environment node */

import type { NextRequest } from 'next/server'

const mockFindOne = jest.fn()
const mockBuildFormsRouteContext = jest.fn()

jest.mock('../../../helpers', () => ({
  buildFormsRouteContext: (...args: unknown[]) => mockBuildFormsRouteContext(...args),
  handleRouteError: jest.fn((_scope: string, error: unknown) => {
    throw error
  }),
  jsonError: jest.fn((status: number, error: string) => new Response(JSON.stringify({ error }), {
    status,
    headers: { 'content-type': 'application/json' },
  })),
}))

describe('POST /api/forms/[id]/theme-logo structural tenant scope (#2825)', () => {
  const formId = '550e8400-e29b-41d4-a716-446655440000'
  const tenantId = '11111111-1111-4111-8111-111111111111'
  const orgId = '22222222-2222-4222-8222-222222222222'

  beforeEach(() => {
    mockFindOne.mockReset()
    mockBuildFormsRouteContext.mockReset()
  })

  it('denies non-super-admin principals with null tenantId before querying Form', async () => {
    mockBuildFormsRouteContext.mockResolvedValueOnce({
      ctx: {
        container: { resolve: jest.fn(() => ({ findOne: mockFindOne })) },
        auth: { sub: 'api-key-1', tenantId: null, orgId: null, isSuperAdmin: false },
      },
      organizationId: null,
      tenantId: null,
      translate: (_k: string, f?: string) => f ?? _k,
    })

    const { POST } = await import('../route')
    const req = new Request(`http://localhost/api/forms/${formId}/theme-logo`, { method: 'POST' }) as NextRequest
    const response = await POST(req, { params: { id: formId } })

    expect(response.status).toBe(404)
    expect(mockFindOne).not.toHaveBeenCalled()
  })

  it('injects caller tenantId into the Form WHERE clause for tenant-bound callers', async () => {
    mockBuildFormsRouteContext.mockResolvedValueOnce({
      ctx: {
        container: { resolve: jest.fn(() => ({ findOne: mockFindOne })) },
        auth: { sub: 'user-1', tenantId, orgId, isSuperAdmin: false },
      },
      organizationId: orgId,
      tenantId,
      translate: (_k: string, f?: string) => f ?? _k,
    })
    mockFindOne.mockResolvedValueOnce(null)

    const { POST } = await import('../route')
    const req = new Request(`http://localhost/api/forms/${formId}/theme-logo`, { method: 'POST' }) as NextRequest
    const response = await POST(req, { params: { id: formId } })

    expect(response.status).toBe(404)
    expect(mockFindOne).toHaveBeenCalledTimes(1)
    expect(mockFindOne.mock.calls[0][1]).toEqual({
      id: formId,
      organizationId: orgId,
      tenantId,
    })
  })
})

describe('POST /api/forms/[id]/theme-logo upload size limit (#13991)', () => {
  const formId = '550e8400-e29b-41d4-a716-446655440000'
  const tenantId = '11111111-1111-4111-8111-111111111111'
  const orgId = '22222222-2222-4222-8222-222222222222'
  const MAX_UPLOAD_MB = 1
  const MAX_UPLOAD_BYTES = MAX_UPLOAD_MB * 1024 * 1024
  const BOUNDARY = '----om-forms-logo-limit'
  const encoder = new TextEncoder()
  const originalMaxUpload = process.env.OM_ATTACHMENT_MAX_UPLOAD_MB

  beforeAll(() => {
    process.env.OM_ATTACHMENT_MAX_UPLOAD_MB = String(MAX_UPLOAD_MB)
  })

  afterAll(() => {
    if (originalMaxUpload === undefined) delete process.env.OM_ATTACHMENT_MAX_UPLOAD_MB
    else process.env.OM_ATTACHMENT_MAX_UPLOAD_MB = originalMaxUpload
  })

  beforeEach(() => {
    mockFindOne.mockReset()
    mockBuildFormsRouteContext.mockReset()
    mockFindOne.mockResolvedValue({ id: formId })
    mockBuildFormsRouteContext.mockResolvedValue({
      ctx: {
        container: {
          resolve: jest.fn(() => ({ findOne: mockFindOne })),
          hasRegistration: jest.fn(() => true),
        },
        auth: { sub: 'user-1', tenantId, orgId, isSuperAdmin: false },
      },
      organizationId: orgId,
      tenantId,
      translate: (_k: string, f?: string) => f ?? _k,
    })
  })

  function chunkedLogoUpload(fileBytes: number) {
    const parts: Uint8Array[] = [encoder.encode(
      `--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="logo.png"\r\nContent-Type: image/png\r\n\r\n`,
    )]
    const chunkBytes = 64 * 1024
    for (let sent = 0; sent < fileBytes; sent += chunkBytes) {
      parts.push(new Uint8Array(Math.min(chunkBytes, fileBytes - sent)).fill(0x41))
    }
    parts.push(encoder.encode(`\r\n--${BOUNDARY}--\r\n`))
    const totalBytes = parts.reduce((sum, part) => sum + part.byteLength, 0)
    const progress = { pulledBytes: 0, totalBytes }
    let index = 0
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (index >= parts.length) {
          controller.close()
          return
        }
        progress.pulledBytes += parts[index].byteLength
        controller.enqueue(parts[index])
        index += 1
      },
    })
    const request = new Request(`http://localhost/api/forms/${formId}/theme-logo`, {
      method: 'POST',
      headers: { 'content-type': `multipart/form-data; boundary=${BOUNDARY}` },
      body,
      duplex: 'half',
    } as RequestInit & { duplex: 'half' }) as NextRequest
    return { request, progress }
  }

  it('answers 413 for a chunked body over the limit and stops reading it near the limit', async () => {
    const { request, progress } = chunkedLogoUpload(MAX_UPLOAD_BYTES * 6)
    expect(request.headers.get('content-length')).toBeNull()

    const { POST } = await import('../route')
    const response = await POST(request, { params: { id: formId } })

    expect(response.status).toBe(413)
    await expect(response.json()).resolves.toEqual({ error: 'forms.errors.file_too_large' })
    expect(progress.pulledBytes).toBeLessThan(progress.totalBytes / 2)
  })

  it('still parses a chunked body within the limit', async () => {
    const { request } = chunkedLogoUpload(1024)

    const { POST } = await import('../route')
    const response = await POST(request, { params: { id: formId } })

    expect(response.status).toBe(422)
    await expect(response.json()).resolves.toEqual({ error: 'forms.errors.invalid_image' })
  })
})
