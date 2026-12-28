/** @jest-environment node */

import { NextRequest } from 'next/server'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_A = '22222222-2222-4222-8222-222222222222'
const ORG_B = '33333333-3333-4333-8333-333333333333'

const em = {
  find: jest.fn(),
  findAndCount: jest.fn(),
  flush: jest.fn(),
  persist: jest.fn(),
}

const organizationScopeService = {
  resolveForRequest: jest.fn(),
}

const rateFetchingService = {
  fetchRatesForDate: jest.fn(),
}

const commandBus = {
  execute: jest.fn(),
}

const cacheStore = new Map<string, unknown>()
const cache = {
  get: jest.fn(async (key: string) => cacheStore.get(key) ?? null),
  set: jest.fn(async (key: string, value: unknown) => {
    cacheStore.set(key, value)
  }),
}

const container = {
  resolve: jest.fn((name: string) => {
    if (name === 'em') return em
    if (name === 'organizationScopeService') return organizationScopeService
    if (name === 'rateFetchingService') return rateFetchingService
    if (name === 'commandBus') return commandBus
    if (name === 'cache') return cache
    if (name === 'rbacService') return { loadAcl: jest.fn(async () => ({ isSuperAdmin: false, features: ['currencies.*'], organizations: [ORG_B] })) }
    throw new Error(`Unexpected container resolve: ${name}`)
  }),
  dispose: jest.fn(async () => undefined),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => container),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: jest.fn(async () => ({
    ok: true,
    runAfterSuccess: jest.fn(async () => undefined),
  })),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    locale: 'en',
    t: (_key: string, fallback?: string) => fallback ?? _key,
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))

import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { GET as getCurrencyOptions } from '../route'
import { DELETE as deleteCurrency } from '../../route'
import { GET as getExchangeRates, DELETE as deleteExchangeRate } from '../../../exchange-rates/route'
import { GET as getFetchConfigs } from '../../../fetch-configs/route'
import { POST as postFetchRates } from '../../../fetch-rates/route'
import { resolveFetchScope, requireFetchScope } from '../../../../lib/fetchScope'

describe('Currencies options, exchange-rates & fetch-configs org isolation (#13899: home org A, limited role on org B)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    cacheStore.clear()
    em.flush.mockResolvedValue(undefined)
    rateFetchingService.fetchRatesForDate.mockResolvedValue({ totalFetched: 0, byProvider: {}, errors: [] })
    commandBus.execute.mockResolvedValue({ result: { ok: true }, logEntry: null })
    // Home org in JWT is ORG_A, role is restricted to ORG_B.
    jest.mocked(getAuthFromRequest).mockResolvedValue({
      sub: 'user-a-limited-to-b',
      tenantId: TENANT_ID,
      orgId: ORG_A,
      roles: ['org-b-currencies'],
      isSuperAdmin: false,
    })
  })

  it.each([
    ['org B selected', { tenantId: TENANT_ID, selectedId: ORG_B, filterIds: [ORG_B], allowedIds: [ORG_B] }],
    ['nothing selected (falls back to allowed org B, never home org A)', { tenantId: TENANT_ID, selectedId: null, filterIds: [ORG_B], allowedIds: [ORG_B] }],
  ])('GET /api/currencies/currencies/options queries only org B (%s)', async (_label, resolvedScope) => {
    organizationScopeService.resolveForRequest.mockResolvedValue(resolvedScope)
    em.find.mockResolvedValue([
      { id: 'c-b', organizationId: ORG_B, tenantId: TENANT_ID, code: 'PLN', name: 'Polish Zloty', isActive: true },
    ])

    const res = await getCurrencyOptions(new Request('http://localhost/api/currencies/currencies/options'))

    expect(res.status).toBe(200)
    expect(em.find).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ tenantId: TENANT_ID, organizationId: ORG_B, deletedAt: null }),
      expect.anything(),
    )
    expect(await res.json()).toEqual({ items: [{ value: 'PLN', label: 'PLN - Polish Zloty' }] })
  })

  it('GET /api/currencies/currencies/options allows superadmin all-organizations view (no org filter)', async () => {
    jest.mocked(getAuthFromRequest).mockResolvedValueOnce({
      sub: 'superadmin-1',
      tenantId: TENANT_ID,
      orgId: null,
      roles: ['superadmin'],
      isSuperAdmin: true,
    })
    em.find.mockResolvedValueOnce([
      { id: 'c-a', organizationId: ORG_A, tenantId: TENANT_ID, code: 'USD', name: 'US Dollar', isActive: true },
    ])

    const res = await getCurrencyOptions(new Request('http://localhost/api/currencies/currencies/options'))

    expect(res.status).toBe(200)
    const where = em.find.mock.calls[0]?.[1] as Record<string, unknown>
    expect(where.tenantId).toBe(TENANT_ID)
    expect(where.organizationId).toBeUndefined()
  })

  it('GET /api/currencies/currencies/options rejects explicitly empty org scope with 403', async () => {
    organizationScopeService.resolveForRequest.mockResolvedValue({
      tenantId: TENANT_ID,
      selectedId: null,
      filterIds: [],
      allowedIds: [],
    })

    const res = await getCurrencyOptions(new Request('http://localhost/api/currencies/currencies/options'))

    expect(res.status).toBe(403)
    expect(em.find).not.toHaveBeenCalled()
  })

  it('GET /api/currencies/currencies/options rejects unauthorized home org A selection with 422 and clears cookie', async () => {
    organizationScopeService.resolveForRequest.mockResolvedValue({
      tenantId: TENANT_ID,
      selectedId: null,
      filterIds: [],
      allowedIds: [ORG_B],
      selectionRejected: true,
    })

    const res = await getCurrencyOptions(
      new Request('http://localhost/api/currencies/currencies/options', {
        headers: { Cookie: `om_selected_org=${ORG_A}` },
      }),
    )

    expect(res.status).toBe(422)
    expect(await res.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(res.headers.get('set-cookie')).toContain('om_selected_org=;')
    expect(em.find).not.toHaveBeenCalled()
  })

  it('GET /api/currencies/exchange-rates scopes to org B, rejects empty scope with 403, and rejects home org A with 422', async () => {
    organizationScopeService.resolveForRequest.mockResolvedValueOnce({
      tenantId: TENANT_ID,
      selectedId: null,
      filterIds: [ORG_B],
      allowedIds: [ORG_B],
    })
    em.findAndCount.mockResolvedValue([[], 0])

    const okRes = await getExchangeRates(new Request('http://localhost/api/currencies/exchange-rates'))
    expect(okRes.status).toBe(200)
    expect(em.findAndCount).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ tenantId: TENANT_ID, organizationId: ORG_B, deletedAt: null }),
      expect.anything(),
    )

    organizationScopeService.resolveForRequest.mockResolvedValueOnce({
      tenantId: TENANT_ID,
      selectedId: null,
      filterIds: [],
      allowedIds: [],
    })
    const emptyRes = await getExchangeRates(new Request('http://localhost/api/currencies/exchange-rates'))
    expect(emptyRes.status).toBe(403)

    organizationScopeService.resolveForRequest.mockResolvedValueOnce({
      tenantId: TENANT_ID,
      selectedId: null,
      filterIds: [],
      allowedIds: [ORG_B],
      selectionRejected: true,
    })
    const rejectedRes = await getExchangeRates(
      new Request('http://localhost/api/currencies/exchange-rates', {
        headers: { Cookie: `om_selected_org=${ORG_A}` },
      }),
    )
    expect(rejectedRes.status).toBe(422)
    expect(rejectedRes.headers.get('set-cookie')).toContain('om_selected_org=;')
  })

  it.each([
    ['org B cookie', { Cookie: `om_selected_org=${ORG_B}` }, { tenantId: TENANT_ID, selectedId: ORG_B, filterIds: [ORG_B], allowedIds: [ORG_B] }],
    ['no org cookie (resolves org B, never home org A -> 403)', {}, { tenantId: TENANT_ID, selectedId: null, filterIds: [ORG_B], allowedIds: [ORG_B] }],
  ])('GET /api/currencies/fetch-configs and POST /api/currencies/fetch-rates act in org B (%s)', async (_label, headers, resolvedScope) => {
    organizationScopeService.resolveForRequest.mockResolvedValue(resolvedScope)
    em.find.mockResolvedValue([])

    const configsRes = await getFetchConfigs(
      new NextRequest('http://localhost/api/currencies/fetch-configs', { headers }),
    )
    expect(configsRes.status).toBe(200)
    expect(em.find).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ tenantId: TENANT_ID, organizationId: ORG_B }),
      expect.anything(),
    )

    const fetchRes = await postFetchRates(
      new NextRequest('http://localhost/api/currencies/fetch-rates', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ providers: ['NBP'] }),
      }),
    )
    expect(fetchRes.status).toBe(200)
    expect(rateFetchingService.fetchRatesForDate).toHaveBeenCalledWith(
      expect.any(Date),
      { tenantId: TENANT_ID, organizationId: ORG_B },
      expect.anything(),
    )
  })

  it('GET /api/currencies/fetch-configs clears cookie on 422 for home org A and rejects empty scope with 403', async () => {
    organizationScopeService.resolveForRequest.mockResolvedValueOnce({
      tenantId: TENANT_ID,
      selectedId: null,
      filterIds: [ORG_B],
      allowedIds: [ORG_B],
      selectionRejected: true,
    })
    const rejectedRes = await getFetchConfigs(
      new NextRequest('http://localhost/api/currencies/fetch-configs', {
        headers: { Cookie: `om_selected_org=${ORG_A}` },
      }),
    )
    expect(rejectedRes.status).toBe(422)
    expect(rejectedRes.headers.get('set-cookie')).toContain('om_selected_org=;')

    organizationScopeService.resolveForRequest.mockResolvedValueOnce({
      tenantId: TENANT_ID,
      selectedId: null,
      filterIds: [],
      allowedIds: [],
      selectionRejected: true,
    })
    const emptyRes = await getFetchConfigs(
      new NextRequest('http://localhost/api/currencies/fetch-configs', {
        headers: { Cookie: `om_selected_org=${ORG_A}` },
      }),
    )
    expect(emptyRes.status).toBe(403)
  })

  it('resolveFetchScope preserves __all__ read-only mode and requireFetchScope rejects it with 400', async () => {
    organizationScopeService.resolveForRequest.mockResolvedValue({
      tenantId: TENANT_ID,
      selectedId: null,
      filterIds: null,
      allowedIds: null,
    })
    const auth = { sub: 'superadmin-1', tenantId: TENANT_ID, orgId: null, isSuperAdmin: true }
    const req = new Request('http://localhost/api/currencies/fetch-configs', {
      headers: { Cookie: 'om_selected_org=__all__' },
    })

    const resolved = await resolveFetchScope(container as never, req, auth as never)
    expect(resolved.organizationId).toBeNull()

    await expect(requireFetchScope(container as never, req, auth as never)).rejects.toMatchObject({ status: 400 })
  })

  it('DELETE /api/currencies/currencies and /exchange-rates map organizationId from resolved org B, never home org A', async () => {
    em.find.mockImplementation(async (Entity: { name?: string }) => {
      if (Entity?.name === 'Organization') {
        return [
          { id: ORG_A, isActive: true, descendantIds: [] },
          { id: ORG_B, isActive: true, descendantIds: [] },
        ]
      }
      return []
    })

    const curRes = await deleteCurrency(
      new Request('http://localhost/api/currencies/currencies?id=44444444-4444-4444-8444-444444444444', {
        method: 'DELETE',
      }),
    )
    expect(curRes.status).toBe(200)
    expect(commandBus.execute).toHaveBeenCalledWith(
      'currencies.currencies.delete',
      expect.objectContaining({
        input: expect.objectContaining({
          id: '44444444-4444-4444-8444-444444444444',
          organizationId: ORG_B,
          tenantId: TENANT_ID,
        }),
      }),
    )

    const rateRes = await deleteExchangeRate(
      new Request('http://localhost/api/currencies/exchange-rates?id=55555555-5555-4555-8555-555555555555', {
        method: 'DELETE',
      }),
    )
    expect(rateRes.status).toBe(200)
    expect(commandBus.execute).toHaveBeenCalledWith(
      'currencies.exchange_rates.delete',
      expect.objectContaining({
        input: expect.objectContaining({
          id: '55555555-5555-4555-8555-555555555555',
          organizationId: ORG_B,
          tenantId: TENANT_ID,
        }),
      }),
    )
  })
})
