import { CrudHttpError, forbidden } from '@open-mercato/shared/lib/crud/errors'
import { resetGuidedTourConfigForTests } from '../lib/config'

const getAuthFromRequest = jest.fn()
const resolveAuthorizedOrganizationIdForRequest = jest.fn()
let toggleOn = true
const mockContainer = {
  resolve: (name: string) => {
    if (name === 'featureTogglesService') return { getBoolConfig: async () => ({ ok: true, value: toggleOn }) }
    throw new Error(`unexpected ${name}`)
  },
}

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => getAuthFromRequest(...args),
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveAuthorizedOrganizationIdForRequest: (...args: unknown[]) => resolveAuthorizedOrganizationIdForRequest(...args),
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => mockContainer,
}))

import { NO_STORE_HEADERS, resolveStandaloneRouteContext } from '../lib/route-context'

const TENANT = '11111111-1111-4111-8111-111111111111'
const HOME_ORG = '22222222-2222-4222-8222-222222222222'
const SELECTED_ORG = '44444444-4444-4444-8444-444444444444'
const USER = '33333333-3333-4333-8333-333333333333'

describe('resolveStandaloneRouteContext', () => {
  beforeEach(() => {
    process.env.GUIDED_TOUR_ENABLED = 'true'
    resetGuidedTourConfigForTests()
    toggleOn = true
    getAuthFromRequest.mockResolvedValue({ sub: USER, tenantId: TENANT, orgId: HOME_ORG })
    resolveAuthorizedOrganizationIdForRequest.mockResolvedValue(SELECTED_ORG)
  })

  afterEach(() => {
    delete process.env.GUIDED_TOUR_ENABLED
    resetGuidedTourConfigForTests()
    jest.clearAllMocks()
  })

  it('uses resolveAuthorizedOrganizationIdForRequest and binds the selected organizationId', async () => {
    const req = new Request('http://localhost/api/guided_tours/tours', {
      headers: { cookie: `om_selected_org=${SELECTED_ORG}` },
    })
    const resolution = await resolveStandaloneRouteContext(req)
    expect(resolution.ok).toBe(true)
    if (!resolution.ok) return
    expect(resolveAuthorizedOrganizationIdForRequest).toHaveBeenCalledWith({
      container: mockContainer,
      auth: { sub: USER, tenantId: TENANT, orgId: HOME_ORG },
      request: req,
    })
    expect(resolution.context.organizationId).toBe(SELECTED_ORG)
    expect(resolution.context.commandCtx.selectedOrganizationId).toBe(SELECTED_ORG)
    expect(resolution.context.commandCtx.organizationIds).toEqual([SELECTED_ORG])
  })

  it('converts CrudHttpError 422 selection rejection into { ok: false, response } with no-store and error headers', async () => {
    resolveAuthorizedOrganizationIdForRequest.mockRejectedValue(
      new CrudHttpError(
        422,
        { error: 'Invalid selection', code: 'organization_selection_invalid' },
        { headers: { 'set-cookie': 'om_selected_org=; Path=/; Max-Age=0; SameSite=Lax' } },
      ),
    )
    const req = new Request('http://localhost/api/guided_tours/tours')
    const resolution = await resolveStandaloneRouteContext(req)
    expect(resolution.ok).toBe(false)
    if (resolution.ok) return
    expect(resolution.response.status).toBe(422)
    expect(resolution.response.headers.get('cache-control')).toBe(NO_STORE_HEADERS['Cache-Control'])
    expect(resolution.response.headers.get('set-cookie')).toContain('om_selected_org=;')
    expect(await resolution.response.json()).toEqual({
      error: 'Invalid selection',
      code: 'organization_selection_invalid',
    })
  })

  it('converts CrudHttpError 403 forbidden into { ok: false, response } with no-store', async () => {
    resolveAuthorizedOrganizationIdForRequest.mockRejectedValue(forbidden())
    const req = new Request('http://localhost/api/guided_tours/tours')
    const resolution = await resolveStandaloneRouteContext(req)
    expect(resolution.ok).toBe(false)
    if (resolution.ok) return
    expect(resolution.response.status).toBe(403)
    expect(resolution.response.headers.get('cache-control')).toBe(NO_STORE_HEADERS['Cache-Control'])
    expect(await resolution.response.json()).toEqual({ error: 'Forbidden' })
  })

  it('returns organizationScopeRequiredResponse when resolveAuthorizedOrganizationIdForRequest returns null', async () => {
    resolveAuthorizedOrganizationIdForRequest.mockResolvedValue(null)
    const req = new Request('http://localhost/api/guided_tours/tours')
    const resolution = await resolveStandaloneRouteContext(req)
    expect(resolution.ok).toBe(false)
    if (resolution.ok) return
    expect(resolution.response.status).toBe(400)
  })
})
