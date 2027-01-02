/** @jest-environment node */
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import {
  isSelectionRejectedByFeatureScope,
  resolveOrganizationScopeForRequest,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { sendEmail } from '@open-mercato/shared/lib/email/send'
import { loadSalesSettings } from '../../../../commands/settings'
import { SalesQuote } from '../../../../data/entities'
import { createSalesDocumentLockKyselyFixture } from '../../../../commands/__tests__/salesDocumentLockFixture'
import { POST } from '../route'

const mockExternalEmailBudget = { reserve: jest.fn() }
const mockEm: Record<string, jest.Mock> = {
  fork: jest.fn(),
  findOne: jest.fn(),
  count: jest.fn(),
  persist: jest.fn(),
  transactional: jest.fn(),
  getKysely: jest.fn(() => createSalesDocumentLockKyselyFixture('quote-send-org-scope')),
}

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (token: string) => {
      if (token === 'em') return mockEm
      if (token === 'externalEmailBudget') return mockExternalEmailBudget
      return null
    },
  })),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(),
  isSelectionRejectedByFeatureScope: jest.fn(() => false),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
  detectLocale: jest.fn(async () => 'en'),
}))

jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: jest.fn(async () => ({
    ok: true,
    runAfterSuccess: jest.fn(async () => {}),
  })),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/email/send', () => ({
  sendEmail: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/shared/lib/crud/cache', () => ({
  invalidateCrudCache: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/shared/lib/date-locale/registry', () => ({
  resolveDateLocaleSettingsForScope: jest.fn(async () => ({})),
}))

jest.mock('../../../../commands/settings', () => ({
  loadSalesSettings: jest.fn(),
}))

jest.mock('../../../../lib/recurrenceStore', () => ({
  loadQuoteRecurrenceSnapshot: jest.fn(async () => null),
}))

jest.mock('../../../../lib/statusHelpers', () => ({
  resolveStatusEntryIdByValue: jest.fn(async () => 'entry-sent'),
}))

const USER_ID = '33333333-3333-4333-8333-333333333333'
const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const FOREIGN_TENANT_ID = '99999999-9999-4999-8999-999999999999'
const HOME_ORG_ID = '22222222-2222-4222-8222-222222222222'
const SELECTED_ORG_ID = '44444444-4444-4444-8444-444444444444'
const OTHER_ORG_ID = '55555555-5555-4555-8555-555555555555'
const QUOTE_ID = '66666666-6666-4666-8666-666666666666'

function makeQuote(organizationId = SELECTED_ORG_ID) {
  return {
    id: QUOTE_ID,
    tenantId: TENANT_ID,
    organizationId,
    quoteNumber: 'SQ-100',
    currencyCode: 'USD',
    grandTotalGrossAmount: '120.00',
    status: 'draft',
    statusEntryId: null,
    customerSnapshot: null,
    metadata: { customerEmail: 'buyer@example.test' },
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    validUntil: null,
    sentAt: null,
    acceptanceToken: null,
  }
}

function makePostRequest(bodyOverrides: Record<string, unknown> = {}, cookie?: string) {
  return new Request('http://localhost/api/sales/quotes/send', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(cookie ? { cookie } : {}),
    },
    body: JSON.stringify({
      quoteId: QUOTE_ID,
      validForDays: 14,
      ...bodyOverrides,
    }),
  })
}

describe('/api/sales/quotes/send authorized organization scope', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockEm.fork.mockReturnValue(mockEm)
    mockEm.transactional.mockImplementation(async (callback: (trx: unknown) => Promise<unknown>) => callback(mockEm))
    mockExternalEmailBudget.reserve.mockResolvedValue(null)
    jest.mocked(isSelectionRejectedByFeatureScope).mockReturnValue(false)
    jest.mocked(getAuthFromRequest).mockResolvedValue({
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: HOME_ORG_ID,
    })
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({
      selectedId: SELECTED_ORG_ID,
      filterIds: [SELECTED_ORG_ID],
      allowedIds: [SELECTED_ORG_ID],
      tenantId: TENANT_ID,
    })
    jest.mocked(loadSalesSettings).mockResolvedValue({ defaultQuoteValidityDays: 14 } as never)
    jest.mocked(findOneWithDecryption).mockImplementation(async (_em, entity) => {
      if (entity === SalesQuote) return makeQuote(SELECTED_ORG_ID) as never
      return null as never
    })
  })

  it.each([
    ['null auth', null],
    ['missing sub', { sub: '', tenantId: TENANT_ID, orgId: HOME_ORG_ID }],
    ['missing tenantId for non-superadmin', { sub: USER_ID, tenantId: null, orgId: HOME_ORG_ID }],
  ])('returns 401 for %s', async (_label, authValue) => {
    jest.mocked(getAuthFromRequest).mockResolvedValue(authValue as never)

    const response = await POST(makePostRequest())

    expect(response.status).toBe(401)
    expect(findOneWithDecryption).not.toHaveBeenCalled()
    expect(sendEmail).not.toHaveBeenCalled()
  })

  it('returns 422 organization_selection_invalid without clearing cookie on POST when selectionRejected is true', async () => {
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({
      selectedId: HOME_ORG_ID,
      filterIds: [HOME_ORG_ID],
      allowedIds: [HOME_ORG_ID],
      tenantId: TENANT_ID,
      selectionRejected: true,
    })

    const response = await POST(makePostRequest({}, `om_selected_org=${OTHER_ORG_ID}`))

    expect(response.status).toBe(422)
    await expect(response.json()).resolves.toMatchObject({ code: 'organization_selection_invalid' })
    expect(response.headers.get('set-cookie')).toBeNull()
    expect(findOneWithDecryption).not.toHaveBeenCalled()
    expect(sendEmail).not.toHaveBeenCalled()
  })

  it('returns 403 when selectionRejected is caused by feature scope', async () => {
    jest.mocked(isSelectionRejectedByFeatureScope).mockReturnValue(true)
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({
      selectedId: null,
      filterIds: [],
      allowedIds: [SELECTED_ORG_ID],
      tenantId: TENANT_ID,
      selectionRejected: true,
    })

    const response = await POST(makePostRequest({}, `om_selected_org=${HOME_ORG_ID}`))

    expect(response.status).toBe(403)
    expect(response.headers.get('set-cookie')).toBeNull()
    expect(findOneWithDecryption).not.toHaveBeenCalled()
  })

  it.each([
    ['empty allowedIds', { selectedId: null, filterIds: [HOME_ORG_ID], allowedIds: [], tenantId: TENANT_ID }],
    ['empty filterIds', { selectedId: null, filterIds: [], allowedIds: [HOME_ORG_ID], tenantId: TENANT_ID }],
  ])('returns 403 on explicitly empty scope (%s)', async (_label, scope) => {
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue(scope)

    const response = await POST(makePostRequest())

    expect(response.status).toBe(403)
    expect(findOneWithDecryption).not.toHaveBeenCalled()
  })

  it('returns 400 organization_scope_required on __all__ cookie even for superadmin', async () => {
    jest.mocked(getAuthFromRequest).mockResolvedValue({
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: HOME_ORG_ID,
      isSuperAdmin: true,
    })
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: TENANT_ID,
    })

    const response = await POST(makePostRequest({}, 'om_selected_org=__all__'))

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toMatchObject({ code: 'organization_scope_required' })
    expect(findOneWithDecryption).not.toHaveBeenCalled()
  })

  it('returns 403 instead of falling back to home auth.orgId when unselected home org is outside allowed org scope (#13898)', async () => {
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({
      selectedId: null,
      filterIds: [SELECTED_ORG_ID],
      allowedIds: [SELECTED_ORG_ID],
      tenantId: TENANT_ID,
    })

    const response = await POST(makePostRequest())

    expect(response.status).toBe(403)
    expect(findOneWithDecryption).not.toHaveBeenCalled()
  })

  it('returns 400 organization_scope_required when selectedId is null and home org is missing for non-superadmin', async () => {
    jest.mocked(getAuthFromRequest).mockResolvedValue({
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: null,
    })
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({
      selectedId: null,
      filterIds: [SELECTED_ORG_ID],
      allowedIds: [SELECTED_ORG_ID],
      tenantId: TENANT_ID,
    })

    const response = await POST(makePostRequest())

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toMatchObject({ code: 'organization_scope_required' })
    expect(findOneWithDecryption).not.toHaveBeenCalled()
  })

  it('returns 400 organization_scope_required on __all__ cookie for non-superadmin whose home org is outside allowed scope', async () => {
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({
      selectedId: null,
      filterIds: [SELECTED_ORG_ID],
      allowedIds: [SELECTED_ORG_ID],
      tenantId: TENANT_ID,
    })

    const response = await POST(makePostRequest({}, 'om_selected_org=__all__'))

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toMatchObject({ code: 'organization_scope_required' })
    expect(findOneWithDecryption).not.toHaveBeenCalled()
  })

  it('returns 400 organization_scope_required on unresolved scope sentinel', async () => {
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: null,
    })

    const response = await POST(makePostRequest())

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toMatchObject({ code: 'organization_scope_required' })
    expect(findOneWithDecryption).not.toHaveBeenCalled()
  })

  it('returns 403 when non-superadmin scope tenantId differs from auth tenantId', async () => {
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({
      selectedId: SELECTED_ORG_ID,
      filterIds: [SELECTED_ORG_ID],
      allowedIds: [SELECTED_ORG_ID],
      tenantId: FOREIGN_TENANT_ID,
    })

    const response = await POST(makePostRequest())

    expect(response.status).toBe(403)
    expect(findOneWithDecryption).not.toHaveBeenCalled()
  })

  it.each([
    ['forged organizationId', { organizationId: HOME_ORG_ID }, 403],
    ['forged organization_id', { organization_id: HOME_ORG_ID }, 403],
    ['forged tenantId', { tenantId: FOREIGN_TENANT_ID }, 403],
    ['forged tenant_id', { tenant_id: FOREIGN_TENANT_ID }, 403],
    ['empty organizationId', { organizationId: '   ' }, 400],
    ['non-string organizationId', { organizationId: 123 }, 400],
    ['conflicting organizationId and organization_id', { organizationId: SELECTED_ORG_ID, organization_id: HOME_ORG_ID }, 400],
    ['conflicting tenantId and tenant_id', { tenantId: TENANT_ID, tenant_id: FOREIGN_TENANT_ID }, 400],
  ])('rejects %s in request body with %i', async (_label, bodyOverrides, expectedStatus) => {
    const response = await POST(makePostRequest(bodyOverrides))

    expect(response.status).toBe(expectedStatus)
    expect(runRouteMutationGuards).not.toHaveBeenCalled()
    expect(findOneWithDecryption).not.toHaveBeenCalled()
    expect(sendEmail).not.toHaveBeenCalled()
  })

  it('returns 404 when the organization-scoped initial lookup finds no quote in the selected org', async () => {
    jest.mocked(findOneWithDecryption).mockResolvedValue(null as never)

    const response = await POST(makePostRequest({}, `om_selected_org=${SELECTED_ORG_ID}`))

    expect(response.status).toBe(404)
    expect(findOneWithDecryption).toHaveBeenCalledWith(
      mockEm,
      SalesQuote,
      { id: QUOTE_ID, tenantId: TENANT_ID, organizationId: SELECTED_ORG_ID, deletedAt: null },
      {},
      { tenantId: TENANT_ID, organizationId: SELECTED_ORG_ID },
    )
    expect(sendEmail).not.toHaveBeenCalled()
  })

  it('rejects sending a quote that belongs to home org when scoped to selected org', async () => {
    jest.mocked(findOneWithDecryption).mockResolvedValue(makeQuote(HOME_ORG_ID) as never)

    const response = await POST(makePostRequest({}, `om_selected_org=${SELECTED_ORG_ID}`))

    expect(response.status).toBe(403)
    expect(findOneWithDecryption).toHaveBeenCalledWith(
      mockEm,
      SalesQuote,
      { id: QUOTE_ID, tenantId: TENANT_ID, organizationId: SELECTED_ORG_ID, deletedAt: null },
      {},
      { tenantId: TENANT_ID, organizationId: SELECTED_ORG_ID },
    )
    expect(sendEmail).not.toHaveBeenCalled()
  })

  it('scopes guards, settings lookup, and quote delivery to selected authorized org instead of home auth.orgId', async () => {
    const quote = makeQuote(SELECTED_ORG_ID)
    jest.mocked(findOneWithDecryption).mockResolvedValue(quote as never)

    const response = await POST(makePostRequest({ validForDays: undefined }, `om_selected_org=${SELECTED_ORG_ID}`))

    expect(response.status).toBe(200)
    expect(loadSalesSettings).toHaveBeenCalledWith(mockEm, {
      tenantId: TENANT_ID,
      organizationId: SELECTED_ORG_ID,
    })
    expect(runRouteMutationGuards).toHaveBeenCalledWith(expect.objectContaining({
      auth: {
        tenantId: TENANT_ID,
        organizationId: SELECTED_ORG_ID,
        userId: USER_ID,
      },
    }))
    expect(findOneWithDecryption).toHaveBeenCalledWith(
      mockEm,
      SalesQuote,
      { id: QUOTE_ID, tenantId: TENANT_ID, organizationId: SELECTED_ORG_ID, deletedAt: null },
      {},
      { tenantId: TENANT_ID, organizationId: SELECTED_ORG_ID },
    )
    expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({
      tenantId: TENANT_ID,
      organizationId: SELECTED_ORG_ID,
    }))
  })

  it('denies superadmin cross-tenant default fallback when actorTenantId differs from target tenantId without cookie', async () => {
    jest.mocked(getAuthFromRequest).mockResolvedValue({
      sub: USER_ID,
      tenantId: FOREIGN_TENANT_ID,
      actorTenantId: TENANT_ID,
      orgId: null,
      actorOrgId: HOME_ORG_ID,
      isSuperAdmin: true,
    } as never)
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: FOREIGN_TENANT_ID,
    })

    const response = await POST(makePostRequest())

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toMatchObject({ code: 'organization_scope_required' })
    expect(findOneWithDecryption).not.toHaveBeenCalled()
  })

  it('allows __all__ cookie only when x-om-effective-organization matches a bound selectedId', async () => {
    const quote = makeQuote(SELECTED_ORG_ID)
    jest.mocked(findOneWithDecryption).mockResolvedValue(quote as never)

    const validHeaderReq = new Request('http://localhost/api/sales/quotes/send', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: 'om_selected_org=__all__',
        'x-om-effective-organization': SELECTED_ORG_ID,
      },
      body: JSON.stringify({ quoteId: QUOTE_ID, validForDays: 14 }),
    })
    const validRes = await POST(validHeaderReq)
    expect(validRes.status).toBe(200)

    const spoofedHeaderReq = new Request('http://localhost/api/sales/quotes/send', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: 'om_selected_org=__all__',
        'x-om-effective-organization': OTHER_ORG_ID,
      },
      body: JSON.stringify({ quoteId: QUOTE_ID, validForDays: 14 }),
    })
    const spoofedRes = await POST(spoofedHeaderReq)
    expect(spoofedRes.status).toBe(400)
    await expect(spoofedRes.json()).resolves.toMatchObject({ code: 'organization_scope_required' })
  })

  it('allows superadmin without cookie to fall back to validated home organization', async () => {
    const homeQuote = makeQuote(HOME_ORG_ID)
    jest.mocked(getAuthFromRequest).mockResolvedValue({
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: HOME_ORG_ID,
      isSuperAdmin: true,
    })
    jest.mocked(resolveOrganizationScopeForRequest)
      .mockResolvedValueOnce({
        selectedId: null,
        filterIds: null,
        allowedIds: null,
        tenantId: TENANT_ID,
      })
      .mockResolvedValueOnce({
        selectedId: HOME_ORG_ID,
        filterIds: [HOME_ORG_ID],
        allowedIds: null,
        tenantId: TENANT_ID,
      })
    jest.mocked(findOneWithDecryption).mockResolvedValue(homeQuote as never)

    const response = await POST(makePostRequest())

    expect(response.status).toBe(200)
    expect(resolveOrganizationScopeForRequest).toHaveBeenNthCalledWith(2, expect.objectContaining({
      selectedId: HOME_ORG_ID,
    }))
    expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({
      tenantId: TENANT_ID,
      organizationId: HOME_ORG_ID,
    }))
  })
})
