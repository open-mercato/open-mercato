/** @jest-environment node */

const createRequestContainer = jest.fn()
const getAuthFromRequest = jest.fn()
const readUpload = jest.fn()
const log = jest.fn()

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => createRequestContainer(...args),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => getAuthFromRequest(...args),
}))

import { GET } from '../api/submissions/[submissionId]/attachments/[attachmentId]/route'

function callGet() {
  const request = new Request('http://test/api/forms/submissions/sid/attachments/aid', {
    method: 'GET',
    headers: { 'x-forwarded-for': '127.0.0.1', 'user-agent': 'test' },
  })
  return GET(request as never, { params: Promise.resolve({ submissionId: 'sid', attachmentId: 'aid' }) } as never)
}

describe('Forms staff attachment download content-type', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    getAuthFromRequest.mockResolvedValue({
      tenantId: 'tenant-1',
      orgId: 'org-1',
      userId: 'user-1',
    })
    log.mockResolvedValue(undefined)
    readUpload.mockReset()
    createRequestContainer.mockResolvedValue({
      resolve: (name: string) => {
        if (name === 'em') return {}
        if (name === 'formsAttachmentService') return { readUpload }
        if (name === 'formsAccessAuditLogger') return { log }
        throw new Error(`[internal] unexpected dependency ${name}`)
      },
    })
  })

  it('downgrades a client-declared JavaScript MIME type to application/octet-stream', async () => {
    readUpload.mockResolvedValue({ filename: 'evil.js', contentType: 'text/javascript', bytes: Buffer.from('console.log(1)') })

    const response = (await callGet()) as Response
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('application/octet-stream')
    expect(response.headers.get('content-disposition')).toBe('attachment; filename="evil.js"')
  })

  it('keeps an inline-safe image MIME type', async () => {
    readUpload.mockResolvedValue({ filename: 'logo.png', contentType: 'image/png', bytes: Buffer.from('png-bytes') })

    const response = (await callGet()) as Response
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('image/png')
  })

  it('downgrades an empty declared MIME type to application/octet-stream', async () => {
    readUpload.mockResolvedValue({ filename: 'blob', contentType: '', bytes: Buffer.from('data') })

    const response = (await callGet()) as Response
    expect(response.headers.get('content-type')).toBe('application/octet-stream')
  })
})
