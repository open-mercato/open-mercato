/** @jest-environment node */

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_A = '22222222-2222-4222-8222-222222222222'
const ORG_B = '33333333-3333-4333-8333-333333333333'

const em = {
  find: jest.fn(),
  findAndCount: jest.fn(),
}

const organizationScopeService = {
  resolveForRequest: jest.fn(),
}

const container = {
  resolve: jest.fn((name: string) => {
    if (name === 'em') return em
    if (name === 'organizationScopeService') return organizationScopeService
    throw new Error(`Unexpected container resolve: ${name}`)
  }),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => container),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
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
import { GET as getExchangeRates } from '../../../exchange-rates/route'

describe('Currencies options & exchange-rates org isolation (#13899: home org A, limited role on org B)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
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

  it('GET /api/currencies/exchange-rates scopes to org B and rejects unauthorized home org A selection', async () => {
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
})
