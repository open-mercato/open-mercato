/** @jest-environment node */
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CreateScopedAttachmentInput } from '@open-mercato/core/modules/attachments'
import { DefaultAttachmentService } from '@open-mercato/core/modules/attachments/lib/attachment-service'
import type { StorageDriverFactory } from '@open-mercato/core/modules/attachments/lib/drivers'

const mockGetAuthFromRequest = jest.fn()
const mockResolveSyncExcelConcreteScope = jest.fn()
const mockCreateScoped = jest.fn()
const mockEntityManager = {
  create: jest.fn((_entity: unknown, payload: Record<string, unknown>) => payload),
  persist: jest.fn(),
  flush: jest.fn(),
}
const reader = new DefaultAttachmentService(mockEntityManager as unknown as EntityManager, {} as StorageDriverFactory)
const mockAttachmentService = { readUploadForm: reader.readUploadForm.bind(reader), createScoped: mockCreateScoped }
const mockContainer = { resolve: jest.fn(() => mockAttachmentService) }

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn((request: Request) => mockGetAuthFromRequest(request)),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

jest.mock('../../../lib/scope', () => ({
  resolveSyncExcelConcreteScope: jest.fn((params: unknown) => mockResolveSyncExcelConcreteScope(params)),
}))

const mockRunRouteMutationGuards = jest.fn()
const mockRunAfterSuccess = jest.fn(async () => undefined)

jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: jest.fn((params: unknown) => mockRunRouteMutationGuards(params)),
}))

type RouteModule = typeof import('../route')
let postHandler: RouteModule['POST']

beforeAll(async () => {
  const routeModule = await import('../route')
  postHandler = routeModule.POST
})

describe('sync_excel upload route limits', () => {
  const maxUploadEnv = 'OM_ATTACHMENT_MAX_UPLOAD_MB'
  const originalMaxUploadMb = process.env[maxUploadEnv]

  beforeEach(() => {
    jest.clearAllMocks()
    delete process.env[maxUploadEnv]
    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'user-1',
      tenantId: '22222222-2222-4222-8222-222222222222',
      orgId: '33333333-3333-4333-8333-333333333333',
    })
    mockResolveSyncExcelConcreteScope.mockResolvedValue({
      ok: true,
      scope: {
        organizationId: '33333333-3333-4333-8333-333333333333',
        tenantId: '22222222-2222-4222-8222-222222222222',
      },
    })
    mockCreateScoped.mockImplementation(async (input: CreateScopedAttachmentInput) => {
      await input.persistLink?.(mockEntityManager as unknown as EntityManager, 'attachment-1')
      await mockEntityManager.flush()
      return { id: 'attachment-1' }
    })
    mockEntityManager.flush.mockResolvedValue(undefined)
    mockRunRouteMutationGuards.mockResolvedValue({ ok: true, runAfterSuccess: mockRunAfterSuccess })
  })

  afterAll(() => {
    if (originalMaxUploadMb === undefined) delete process.env[maxUploadEnv]
    else process.env[maxUploadEnv] = originalMaxUploadMb
  })

  it('rejects All organizations scope before parsing form data', async () => {
    mockResolveSyncExcelConcreteScope.mockResolvedValueOnce({
      ok: false,
      status: 422,
      error: 'Select a concrete organization before importing CSV.',
    })

    const response = await postHandler(new Request('http://localhost/api/sync_excel/upload', {
      method: 'POST',
      headers: {
        cookie: 'om_selected_org=__all__',
      },
    }))

    expect(response.status).toBe(422)
    await expect(response.json()).resolves.toEqual({ error: 'Select a concrete organization before importing CSV.' })
  })

  it('rejects multipart payloads over the content-length guard before parsing form data', async () => {
    process.env[maxUploadEnv] = '0.000001'

    const response = await postHandler(new Request('http://localhost/api/sync_excel/upload', {
      method: 'POST',
      headers: {
        'content-type': 'multipart/form-data; boundary=too-large',
        'content-length': String(2 * 1024 * 1024),
      },
      body: '--too-large--',
    }))

    expect(response.status).toBe(413)
    await expect(response.json()).resolves.toEqual({ error: 'CSV upload exceeds the maximum upload size.' })
  })

  it.each([null, 'invalid', '1'])(
    'rejects an oversized streamed multipart body when content-length is %p',
    async (contentLength) => {
      process.env[maxUploadEnv] = '0.000001'
      const boundary = 'sync-excel-upload-limit'
      const body = new TextEncoder().encode([
        `--${boundary}\r\n`,
        'Content-Disposition: form-data; name="metadata"\r\n\r\n',
        'x'.repeat(1024 * 1024),
        `\r\n--${boundary}--\r\n`,
      ].join(''))
      const headers = new Headers({ 'content-type': `multipart/form-data; boundary=${boundary}` })
      if (contentLength !== null) headers.set('content-length', contentLength)

      const response = await postHandler(new Request('http://localhost/api/sync_excel/upload', {
        method: 'POST',
        headers,
        body,
      }))

      expect(response.status).toBe(413)
      await expect(response.json()).resolves.toEqual({ error: 'CSV upload exceeds the maximum upload size.' })
      expect(mockCreateScoped).not.toHaveBeenCalled()
    },
  )

  it('rejects CSV files larger than the attachment upload limit before reading the buffer', async () => {
    process.env[maxUploadEnv] = String(5 / (1024 * 1024))
    const formData = new FormData()
    formData.set('entityType', 'customers.person')
    formData.set('file', new File([Buffer.from('123456')], 'leads.csv', { type: 'text/csv' }))

    const response = await postHandler(new Request('http://localhost/api/sync_excel/upload', {
      method: 'POST',
      body: formData,
    }))

    expect(response.status).toBe(413)
    await expect(response.json()).resolves.toEqual({ error: 'CSV upload exceeds the maximum upload size.' })
  })

  it('accepts a valid CSV exactly at the configured file-size limit', async () => {
    const maxUploadBytes = 128
    process.env[maxUploadEnv] = String(maxUploadBytes / (1024 * 1024))
    const header = 'firstName\n'
    const csv = Buffer.from(`${header}${'x'.repeat(maxUploadBytes - Buffer.byteLength(header))}`)
    const formData = new FormData()
    formData.set('entityType', 'customers.person')
    formData.set('file', new File([csv], 'leads.csv', { type: 'text/csv' }))

    const response = await postHandler(new Request('http://localhost/api/sync_excel/upload', {
      method: 'POST',
      body: formData,
    }))

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({
      filename: 'leads.csv',
      fileSize: maxUploadBytes,
      entityType: 'customers.person',
    })
    expect(mockCreateScoped).toHaveBeenCalled()
  })

  function buildCsvUploadRequest(): Request {
    const formData = new FormData()
    formData.set('entityType', 'customers.person')
    formData.set('file', new File([Buffer.from('firstName\nAda\n')], 'leads.csv', { type: 'text/csv' }))
    return new Request('http://localhost/api/sync_excel/upload', { method: 'POST', body: formData })
  }

  it('blocks the upload before any write when a mutation guard rejects it', async () => {
    mockRunRouteMutationGuards.mockResolvedValueOnce({
      ok: false,
      errorStatus: 423,
      errorBody: { error: 'Record locked' },
      response: Response.json({ error: 'Record locked' }, { status: 423 }),
    })

    const response = await postHandler(buildCsvUploadRequest())

    expect(response.status).toBe(423)
    await expect(response.json()).resolves.toEqual({ error: 'Record locked' })
    expect(mockCreateScoped).not.toHaveBeenCalled()
    expect(mockEntityManager.persist).not.toHaveBeenCalled()
    expect(mockEntityManager.flush).not.toHaveBeenCalled()
    expect(mockRunAfterSuccess).not.toHaveBeenCalled()
  })

  it('runs the mutation guard as a create on sync_excel.upload and its after-success hook once persisted', async () => {
    const response = await postHandler(buildCsvUploadRequest())

    expect(response.status).toBe(200)
    expect(mockRunRouteMutationGuards).toHaveBeenCalledTimes(1)
    const guardParams = mockRunRouteMutationGuards.mock.calls[0][0]
    expect(guardParams).toMatchObject({
      container: mockContainer,
      auth: {
        userId: 'user-1',
        tenantId: '22222222-2222-4222-8222-222222222222',
        organizationId: '33333333-3333-4333-8333-333333333333',
      },
      input: {
        resourceKind: 'sync_excel.upload',
        operation: 'create',
        mutationPayload: expect.objectContaining({ entityType: 'customers.person', filename: 'leads.csv' }),
      },
    })
    const body = await response.json()
    expect(guardParams.input.resourceId).toBe(body.uploadId)
    expect(mockCreateScoped).toHaveBeenCalledWith(expect.objectContaining({
      recordId: body.uploadId,
      entityId: 'sync_excel:upload',
      partitionCode: 'privateAttachments',
      requireConfiguredDriver: true,
      skipTextExtraction: true,
      organizationId: '33333333-3333-4333-8333-333333333333',
      tenantId: '22222222-2222-4222-8222-222222222222',
      buffer: Buffer.from('firstName\nAda\n'),
    }))
    expect(mockEntityManager.persist).toHaveBeenCalledWith(expect.objectContaining({
      id: body.uploadId,
      attachmentId: 'attachment-1',
      status: 'uploaded',
    }))
    expect(mockRunAfterSuccess).toHaveBeenCalledTimes(1)
    expect(mockEntityManager.flush.mock.invocationCallOrder[0]).toBeLessThan(mockRunAfterSuccess.mock.invocationCallOrder[0])
  })
})
