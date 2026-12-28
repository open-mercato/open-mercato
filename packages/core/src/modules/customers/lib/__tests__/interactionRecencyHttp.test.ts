import type { EntityManager } from '@mikro-orm/postgresql'
import { asValue, createContainer } from 'awilix'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { ensureColumns } from '@open-mercato/shared/lib/crud/exporters'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { enrichCustomerDetailResponse } from '../detailResponseEnrichment'
import { InteractionRecencyError, loadLastContactedAt, resolveLastContactAccess } from '../interactionRecency'
import {
  applyLastContactedAtToExport,
  composeCustomerDetailResponse,
  rememberLastContactContext,
  takeLastContactContext,
  withListLastContactedAt,
} from '../interactionRecencyHttp'

jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: jest.fn() }))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: jest.fn() }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string) => `translated:${key}` }),
}))
jest.mock('@open-mercato/shared/lib/logger', () => {
  const logger = { warn: jest.fn(), error: jest.fn(), child: jest.fn().mockReturnThis() }
  return { createLogger: () => logger }
})
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/telemetry/runtime'),
  reportTelemetryError: jest.fn(),
}))
jest.mock('../interactionRecency', () => ({
  ...jest.requireActual('../interactionRecency'),
  resolveLastContactAccess: jest.fn(),
  loadLastContactedAt: jest.fn(),
}))
jest.mock('../detailResponseEnrichment', () => ({ enrichCustomerDetailResponse: jest.fn() }))

const logger = jest.mocked(createLogger('customers'))
const resolveAccess = jest.mocked(resolveLastContactAccess)
const loadRecency = jest.mocked(loadLastContactedAt)
const enrich = jest.mocked(enrichCustomerDetailResponse)
const report = jest.mocked(reportTelemetryError)
const auth = { sub: 'viewer', tenantId: 'selected-tenant', orgId: null }
const em = {} as EntityManager
const container = createContainer().register({ em: asValue(em) })
const access = {
  viewerUserId: auth.sub, allowedOrganizationIds: ['allowed'], sharedChannelRelation: null, accessPredicate: null,
}
const target = 'entity'
const timestamp = '2026-10-12T13:14:15.000Z'
const unavailable = { error: 'translated:customers.errors.last_contacted_unavailable' }

function makeRequest(query = '') {
  return new Request(`https://example.test/api/customers/people?${query}`)
}

function makePage() {
  const items = [
    { id: 'hidden', organization_id: 'denied' },
    { id: 'current', organization_id: 'allowed' },
    { id: 'empty', organizationId: 'allowed' },
    { id: 'unscoped' },
    { id: 17, organization_id: 'allowed' },
  ]
  return { items, total: 25, page: 2, pageSize: 5 }
}

function makeDetailContext() {
  return {
    request: makeRequest(), auth, container, em,
    record: { id: 'current', organizationId: 'allowed', tenantId: 'record-tenant' },
    enrichment: { auth, container, em, organizationId: null, tenantId: 'enrichment-tenant' },
  }
}

function expectPrivate(response: Response) {
  expect(response.headers.get('cache-control')).toBe('private, no-store')
  expect(response.headers.get('vary')).toBe('Cookie, Authorization, X-Api-Key')
}

beforeEach(() => {
  jest.clearAllMocks()
  enrich.mockImplementation(async (payload) => payload)
  resolveAccess.mockResolvedValue(access)
  loadRecency.mockResolvedValue(new Map([['current', timestamp], ['empty', null]]))
})

afterEach(() => {
  expect(createRequestContainer).not.toHaveBeenCalled()
  expect(getAuthFromRequest).not.toHaveBeenCalled()
})

describe('last contact request context', () => {
  it('only hands off authenticated requests once and keeps concurrent requests separate', () => {
    const first = makeRequest()
    const second = makeRequest()
    rememberLastContactContext({ request: first, auth: null, container })
    rememberLastContactContext({ auth, container })
    expect(takeLastContactContext(first)).toBeUndefined()
    rememberLastContactContext({ request: first, auth, container })
    rememberLastContactContext({ request: second, auth: { ...auth, tenantId: 'another' }, container })
    expect(takeLastContactContext(second)?.auth.tenantId).toBe('another')
    expect(takeLastContactContext(first)).toEqual({ auth, container })
    expect(takeLastContactContext(first)).toBeUndefined()
  })
})

describe('withListLastContactedAt', () => {
  it.each([
    'sort=lastContactedAt', 'sort=last_contacted_at', 'sortField=lastContactedAt', 'sortField=last_contacted_at',
    'sort=last_contacted_at&sort=name', 'sort=name&sort=lastContactedAt', 'sortField=lastContactedAt&sortField=id',
  ])('rejects sorting before the handler for %s', async (query) => {
    const handler = jest.fn()
    const response = await withListLastContactedAt(handler, { target })(makeRequest(query))
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: 'translated:customers.errors.last_contacted_sort_unsupported' })
    expect(handler).not.toHaveBeenCalled()
  })

  it.each([
    'lastContactedAt=', 'last_contacted_at=1', 'lastContactedAtFrom=1', 'lastContactedAtTo=1',
    'last_contacted_at_from=1', 'last_contacted_at_to=1', 'filter[0][field]=last_contacted_at',
    'filter[conditions][0][field]=lastContactedAt&filter[conditions][0][field]=name',
    'filter[v]=2&filter[root][children][0][children][1][field]=lastContactedAt',
  ])('rejects filtering before the handler for %s', async (query) => {
    const handler = jest.fn()
    const response = await withListLastContactedAt(handler, { target })(makeRequest(query))
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: 'translated:customers.errors.last_contacted_filter_unsupported' })
    expect(handler).not.toHaveBeenCalled()
  })

  it.each([
    ['format=csv', 200, 'text/csv', 'attachment; filename="people.csv"'],
    ['format=json', 200, 'application/json', 'attachment; filename="people.json"'],
    ['format=markdown', 200, 'text/markdown', 'Attachment; filename="people.md"'],
    ['', 403, 'application/json', null],
    ['', 200, 'text/plain', null],
  ] as const)('passes through %s %i %s without reading the body', async (query, status, contentType, disposition) => {
    const request = makeRequest(query)
    const source = new Response(JSON.stringify(makePage()), {
      status,
      headers: {
        'Content-Type': contentType, ETag: 'original', 'X-Other': 'kept',
        ...(disposition ? { 'Content-Disposition': disposition } : {}),
      },
    })
    const clone = jest.spyOn(source, 'clone')
    const handler = async () => {
      rememberLastContactContext({ request, container, auth })
      return source
    }
    const response = await withListLastContactedAt(handler, { target })(request)
    expect(clone).not.toHaveBeenCalled()
    expect(source.bodyUsed).toBe(false)
    expect(response.status).toBe(status)
    expect(response.headers.get('etag')).toBe('original')
    expect(response.headers.get('x-other')).toBe('kept')
    expectPrivate(response)
    expect(await response.json()).toEqual(makePage())
    expect(takeLastContactContext(request)).toBeUndefined()
    expect(resolveAccess).not.toHaveBeenCalled()
    expect(loadRecency).not.toHaveBeenCalled()
    expect(report).not.toHaveBeenCalled()
  })

  it('can add private headers to an immutable response', async () => {
    const location = 'https://example.test/other'
    const source = Response.redirect(location, 307)
    const response = await withListLastContactedAt(async () => source, { target })(makeRequest())
    expectPrivate(response)
    expect(response.status).toBe(307)
    expect(response.headers.get('location')).toBe(location)
    expect(source.headers.has('cache-control')).toBe(false)
    expect(resolveAccess).not.toHaveBeenCalled()
  })

  it('preserves a non-list JSON response and discards the context', async () => {
    const request = makeRequest()
    rememberLastContactContext({ request, auth, container })
    const response = await withListLastContactedAt(async () => Response.json({ ok: true }), { target })(request)
    expect(await response.json()).toEqual({ ok: true })
    expectPrivate(response)
    expect(takeLastContactContext(request)).toBeUndefined()
    expect(resolveAccess).not.toHaveBeenCalled()
    expect(report).not.toHaveBeenCalled()
  })

  it.each([
    '', 'format=unknown', 'sort=id&filter[0][value]=lastContactedAt',
    'format=csv&format=json', 'format=json&format=csv', 'format=xml',
  ])(
    'composes %s from the scoped context, preserving the original page and row order',
    async (query) => {
      const request = makeRequest(query)
      const dispatcher = { auth: { ...auth, tenantId: 'actor-tenant' } }
      const page = makePage()
      const source = Response.json(page, {
        status: 201, headers: { 'content-length': '123', 'content-encoding': 'gzip', etag: 'stale', 'x-om-cache': 'hit' },
      })
      const handler = jest.fn(async (received: Request, _context: typeof dispatcher) => {
        rememberLastContactContext({ request: received, auth, container })
        return source
      })
      const response = await withListLastContactedAt(handler, { target })(request, dispatcher)
      expect(handler).toHaveBeenCalledWith(request, dispatcher)
      expect(resolveAccess).toHaveBeenCalledWith({
        request, auth, container, em, tenantId: auth.tenantId, target, organizationIds: ['denied', 'allowed'],
      })
      expect(loadRecency).toHaveBeenCalledWith({
        em, tenantId: auth.tenantId, target, access, requestNow: expect.any(Date),
        parents: [
          { id: 'hidden', organizationId: 'denied' }, { id: 'current', organizationId: 'allowed' },
          { id: 'empty', organizationId: 'allowed' },
        ],
      })
      expect(response.status).toBe(201)
      expectPrivate(response)
      expect(response.headers.get('x-om-cache')).toBe('hit')
      for (const header of ['content-length', 'content-encoding', 'etag']) expect(response.headers.has(header)).toBe(false)
      expect(await response.json()).toEqual({
        ...page,
        items: [
          page.items[0], { ...page.items[1], last_contacted_at: timestamp }, { ...page.items[2], last_contacted_at: null },
          page.items[3], page.items[4],
        ],
      })
      expect(page).toEqual(makePage())
      expect(await source.json()).toEqual(page)
      expect(takeLastContactContext(request)).toBeUndefined()
    },
  )

  it('warns and reports missing context without adding fields or exposing a partial result', async () => {
    const response = await withListLastContactedAt(async () => Response.json(makePage()), { target })(makeRequest())
    expectPrivate(response)
    expect(await response.json()).toEqual(makePage())
    expect(logger.warn).toHaveBeenCalledTimes(1)
    expect(report).toHaveBeenCalledWith(expect.any(InteractionRecencyError), {
      module: 'customers', code: 'customers.interaction_recency_context_missing', attributes: { target },
    })
    expect(resolveAccess).not.toHaveBeenCalled()
    expect(loadRecency).not.toHaveBeenCalled()
  })

  it('passes an empty page without context through silently, as the empty organization scope replies', async () => {
    const emptyPage = { items: [], total: 0, page: 1, pageSize: 50, totalPages: 0 }
    const response = await withListLastContactedAt(async () => Response.json(emptyPage), { target })(makeRequest())
    expectPrivate(response)
    expect(await response.json()).toEqual(emptyPage)
    expect(logger.warn).not.toHaveBeenCalled()
    expect(report).not.toHaveBeenCalled()
    expect(resolveAccess).not.toHaveBeenCalled()
    expect(loadRecency).not.toHaveBeenCalled()
  })
})

describe('applyLastContactedAtToExport', () => {
  it('does nothing without the factory export signal', async () => {
    const payload = makePage()
    await applyLastContactedAtToExport(payload, { request: makeRequest(), auth, container }, { target })
    expect(payload).toEqual(makePage())
    expect(resolveAccess).not.toHaveBeenCalled()
    expect(loadRecency).not.toHaveBeenCalled()
  })

  it('adds a column for a later authorized row without adding a key to denied rows', async () => {
    const payload = makePage()
    const request = makeRequest('format=csv')
    await applyLastContactedAtToExport(payload, { request, auth, container, exportFormat: 'csv' }, { target: 'deal' })
    expect(resolveAccess).toHaveBeenCalledWith(expect.objectContaining({ request, auth, tenantId: auth.tenantId, target: 'deal' }))
    expect(payload.items[0]).not.toHaveProperty('last_contacted_at')
    expect(payload.items[1]).toHaveProperty('last_contacted_at', timestamp)
    expect(payload.items[2]).toHaveProperty('last_contacted_at', null)
    expect(ensureColumns(payload.items).map(({ field }) => field)).toContain('last_contacted_at')
  })

  it('omits the column altogether when no organization is authorized', async () => {
    const payload = makePage()
    resolveAccess.mockResolvedValueOnce({ ...access, allowedOrganizationIds: [] })
    loadRecency.mockResolvedValueOnce(new Map())
    await applyLastContactedAtToExport(payload, { request: makeRequest(), auth, container, exportFormat: 'json' }, { target })
    expect(ensureColumns(payload.items).map(({ field }) => field)).not.toContain('last_contacted_at')
  })
})

describe('composeCustomerDetailResponse', () => {
  it.each(['person', 'company', 'deal'] as const)('uses the %s record scope and clones the enriched result', async (key) => {
    const context = makeDetailContext()
    const payload = { [key]: { id: 'current' } }
    const enriched: Record<string, unknown> = { ...payload, _extra: { label: 'kept' } }
    enrich.mockResolvedValueOnce(enriched)
    const response = await composeCustomerDetailResponse(payload, key, context)
    expect(enrich).toHaveBeenCalledWith(payload, key, context.enrichment)
    expect(enrich.mock.calls[0][2]).toBe(context.enrichment)
    const expectedTarget = key === 'deal' ? 'deal' : 'entity'
    expect(resolveAccess).toHaveBeenCalledWith({
      request: context.request, auth, container, em, target: expectedTarget, tenantId: 'record-tenant', organizationIds: ['allowed'],
    })
    expect(loadRecency).toHaveBeenCalledWith({
      em, access, tenantId: 'record-tenant', target: expectedTarget, requestNow: expect.any(Date),
      parents: [{ id: 'current', organizationId: 'allowed' }],
    })
    expectPrivate(response)
    expect(await response.json()).toEqual({ ...enriched, [key]: { id: 'current', lastContactedAt: timestamp } })
    expect(enriched[key]).not.toHaveProperty('lastContactedAt')
  })

  it('omits the key when denied and skips the aggregate', async () => {
    resolveAccess.mockResolvedValueOnce({ ...access, allowedOrganizationIds: [] })
    const payload = { company: { id: 'current' } }
    const response = await composeCustomerDetailResponse(payload, 'company', makeDetailContext())
    expectPrivate(response)
    expect(await response.json()).toEqual(payload)
    expect(loadRecency).not.toHaveBeenCalled()
  })
})

describe('interaction recency failures', () => {
  it.each(['list', 'detail', 'export'])('reports only safe metadata and returns a translated %s failure', async (path) => {
    const request = makeRequest()
    const sentinel = 'de3e722f-04b4-4d38-b742-f2f8d3e05fa5'
    const message = 'private database failure'
    const original = Object.assign(new TypeError(`${message} ${sentinel}`), { code: '42P01', id: sentinel })
    if (path === 'detail') resolveAccess.mockRejectedValueOnce(original)
    else loadRecency.mockRejectedValueOnce(original)
    if (path === 'export') {
      const result = applyLastContactedAtToExport(makePage(), { request, auth, container, exportFormat: 'json' }, { target })
      await expect(result).rejects.toBeInstanceOf(CrudHttpError)
      await expect(result).rejects.toMatchObject({ status: 500, body: unavailable })
    } else {
      const response = path === 'detail'
        ? await composeCustomerDetailResponse({ person: { id: 'current' } }, 'person', makeDetailContext())
        : await withListLastContactedAt(async () => {
            rememberLastContactContext({ request, auth, container })
            return Response.json(makePage())
          }, { target })(request)
      expectPrivate(response)
      expect(response.status).toBe(500)
      expect(await response.json()).toEqual(unavailable)
    }
    const attributes = { target, parentCount: path === 'detail' ? 1 : 3, errorClass: 'TypeError', sqlState: '42P01' }
    expect(logger.error).toHaveBeenCalledTimes(1)
    expect(logger.error).toHaveBeenCalledWith(expect.any(String), { component: 'interactionRecency', ...attributes })
    expect(report).toHaveBeenCalledTimes(1)
    expect(report).toHaveBeenCalledWith(expect.any(InteractionRecencyError), {
      module: 'customers', code: 'customers.interaction_recency_failed', attributes,
    })
    const reported = report.mock.calls[0][0]
    expect(reported).toHaveProperty('message', '[internal] interaction recency failed')
    expect(reported).not.toHaveProperty('cause')
    const recorded = JSON.stringify([logger.error.mock.calls, report.mock.calls], (_key, value) =>
      value instanceof Error ? { ...value, message: value.message, stack: value.stack } : value,
    )
    expect(recorded).not.toContain(sentinel)
    expect(recorded).not.toContain(message)
  })

  it.each(['UNSAFE', 'EPIPE', 'ABCDE', '42p01', '4201', 42601])(
    'omits the non-SQLSTATE error code %p from both destinations',
    async (code) => {
      loadRecency.mockRejectedValueOnce(Object.assign(new Error('[internal] failed'), { code }))
      const response = await composeCustomerDetailResponse({ deal: {} }, 'deal', makeDetailContext())
      expect(response.status).toBe(500)
      expect(logger.error.mock.calls[0][1]).not.toHaveProperty('sqlState')
      expect(report.mock.calls[0][1]?.attributes).not.toHaveProperty('sqlState')
    },
  )

  it('reports the SQLSTATE a driver error wrapper carries on its cause', async () => {
    const driverError = Object.assign(new Error('[internal] canceled'), { code: '57014' })
    loadRecency.mockRejectedValueOnce(Object.assign(new Error('[internal] query failed', { cause: driverError }), { code: 'ERR_QUERY' }))
    const response = await composeCustomerDetailResponse({ deal: {} }, 'deal', makeDetailContext())
    expect(response.status).toBe(500)
    expect(logger.error.mock.calls[0][1]).toHaveProperty('sqlState', '57014')
    expect(report.mock.calls[0][1]?.attributes).toHaveProperty('sqlState', '57014')
  })
})
