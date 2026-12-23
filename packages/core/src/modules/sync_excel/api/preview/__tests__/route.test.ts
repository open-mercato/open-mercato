/** @jest-environment node */

import { createFallbackTranslator } from '@open-mercato/shared/lib/i18n/translate'
import english from '../../../i18n/en.json'
import polish from '../../../i18n/pl.json'

let mockLocale: 'en' | 'pl' = 'en'
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: createFallbackTranslator(mockLocale === 'pl' ? polish : english) }),
}))

import { Readable } from 'stream'

const mockGetAuthFromRequest = jest.fn()
const mockFindOneWithDecryption = jest.fn()
const mockResolveSyncExcelConcreteScope = jest.fn()
const mockOpenScoped = jest.fn()
const mockRelease = jest.fn(async () => undefined)
const mockContainer = {
  resolve: jest.fn((token: string) => {
    if (token === 'em') return {}
    if (token === 'attachmentService') return { openScoped: mockOpenScoped }
    return undefined
  }),
}

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn((request: Request) => mockGetAuthFromRequest(request)),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
}))

jest.mock('../../../lib/scope', () => ({
  resolveSyncExcelConcreteScope: jest.fn((params: unknown) => mockResolveSyncExcelConcreteScope(params)),
}))

type RouteModule = typeof import('../route')
let getHandler: RouteModule['GET']

beforeAll(async () => {
  const routeModule = await import('../route')
  getHandler = routeModule.GET
})

describe('sync_excel preview route scope', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockLocale = 'en'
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
    mockFindOneWithDecryption.mockResolvedValue({
      id: '11111111-1111-4111-8111-111111111111',
      filename: 'Leads.csv',
      mimeType: 'text/csv',
      fileSize: 42,
      entityType: 'customers.person',
      headers: ['Email', 'Lead Name'],
      sampleRows: [{ Email: 'ada@example.com', 'Lead Name': 'Ada Lovelace' }],
      totalRows: 1,
    })
  })

  it('returns 422 when All organizations is selected', async () => {
    mockResolveSyncExcelConcreteScope.mockResolvedValueOnce({
      ok: false,
      status: 422,
      error: 'Select a concrete organization before importing CSV.',
    })

    const response = await getHandler(new Request('http://localhost/api/sync_excel/preview?uploadId=11111111-1111-4111-8111-111111111111&entityType=customers.person', {
      headers: {
        cookie: 'om_selected_org=__all__',
      },
    }))

    expect(response.status).toBe(422)
    await expect(response.json()).resolves.toEqual({ error: 'Select a concrete organization before importing CSV.' })
  })

  it('loads previews through the concrete organization scope', async () => {
    const response = await getHandler(new Request('http://localhost/api/sync_excel/preview?uploadId=11111111-1111-4111-8111-111111111111&entityType=customers.person', {
      headers: {
        cookie: 'om_selected_org=33333333-3333-4333-8333-333333333333',
      },
    }))

    expect(response.status).toBe(200)
    expect(mockFindOneWithDecryption).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        id: '11111111-1111-4111-8111-111111111111',
        organizationId: '33333333-3333-4333-8333-333333333333',
        tenantId: '22222222-2222-4222-8222-222222222222',
      }),
      undefined,
      {
        organizationId: '33333333-3333-4333-8333-333333333333',
        tenantId: '22222222-2222-4222-8222-222222222222',
      },
    )
    await expect(response.json()).resolves.toMatchObject({
      sampleRowValues: [['ada@example.com', 'Ada Lovelace']],
    })
    expect(mockOpenScoped).not.toHaveBeenCalled()
  })

  it('streams positional sampleRowValues when stored headers contain duplicates', async () => {
    mockFindOneWithDecryption.mockResolvedValueOnce({
      id: '11111111-1111-4111-8111-111111111111',
      attachmentId: '22222222-2222-4222-8222-222222222222',
      filename: 'Dup.csv',
      mimeType: 'text/csv',
      fileSize: 42,
      entityType: 'customers.person',
      headers: ['Id', 'Email', 'Email'],
      sampleRows: [{ Id: '1', Email: 'second@example.test' }],
      totalRows: 1,
    })
    mockOpenScoped.mockResolvedValueOnce({
      openStream: () => Readable.from([Buffer.from('Id,Email,Email\n1,first@example.test,second@example.test\n')]),
      release: mockRelease,
    })

    const response = await getHandler(new Request('http://localhost/api/sync_excel/preview?uploadId=11111111-1111-4111-8111-111111111111&entityType=customers.person', {
      headers: {
        cookie: 'om_selected_org=33333333-3333-4333-8333-333333333333',
      },
    }))

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({
      headers: ['Id', 'Email', 'Email'],
      sampleRows: [{ Id: '1' }],
      sampleRowValues: [['1', 'first@example.test', 'second@example.test']],
      suggestedMapping: {
        fields: [expect.objectContaining({ externalField: 'Email', externalColumnIndex: 1 })],
        unmappedColumnIndices: [0, 2],
      },
    })
    expect(mockOpenScoped).toHaveBeenCalledTimes(1)
    expect(mockRelease).toHaveBeenCalledTimes(1)
  })

  it('handles Object.prototype header names without returning inherited functions', async () => {
    mockFindOneWithDecryption.mockResolvedValueOnce({
      id: '11111111-1111-4111-8111-111111111111',
      filename: 'Proto.csv',
      mimeType: 'text/csv',
      fileSize: 42,
      entityType: 'customers.person',
      headers: ['toString', 'constructor', 'Lead Name'],
      sampleRows: [{ 'Lead Name': 'Ada Lovelace' }],
      totalRows: 1,
    })

    const response = await getHandler(new Request('http://localhost/api/sync_excel/preview?uploadId=11111111-1111-4111-8111-111111111111&entityType=customers.person', {
      headers: {
        cookie: 'om_selected_org=33333333-3333-4333-8333-333333333333',
      },
    }))

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({
      sampleRowValues: [[null, null, 'Ada Lovelace']],
    })
    expect(mockOpenScoped).not.toHaveBeenCalled()
  })

  it.each(['en', 'pl'] as const)('returns a %s preview failure without leaking internals', async (locale) => {
    mockLocale = locale
    mockFindOneWithDecryption.mockResolvedValueOnce({
      id: '11111111-1111-4111-8111-111111111111',
      attachmentId: '22222222-2222-4222-8222-222222222222',
      filename: 'Dup.csv',
      mimeType: 'text/csv',
      fileSize: 42,
      entityType: 'customers.person',
      headers: ['Id', 'Email', 'Email'],
      sampleRows: [{ Id: '1' }],
      totalRows: 1,
    })
    mockOpenScoped.mockRejectedValueOnce(new Error('/secret/storage/path'))

    const response = await getHandler(new Request('http://localhost/api/sync_excel/preview?uploadId=11111111-1111-4111-8111-111111111111&entityType=customers.person', {
      headers: {
        cookie: 'om_selected_org=33333333-3333-4333-8333-333333333333',
      },
    }))

    expect(response.status).toBe(500)
    const body = await response.json()
    expect(body).toEqual({ error: locale === 'pl' ? 'Nie udało się wczytać podglądu pozycji kolumn.' : 'Failed to load positional preview rows.' })
    expect(JSON.stringify(body)).not.toContain('/secret/storage/path')
  })
})
