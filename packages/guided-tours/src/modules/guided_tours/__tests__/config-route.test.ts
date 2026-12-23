import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resetGuidedTourConfigForTests } from '../lib/config'

const getAuthFromRequest = jest.fn()
const resolve = jest.fn()
const resolveAuthorizedOrganizationIdForRequest = jest.fn()

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveAuthorizedOrganizationIdForRequest: (...args: unknown[]) => resolveAuthorizedOrganizationIdForRequest(...args),
}))
const userHasAllFeatures = jest.fn(async (..._args: unknown[]) => undefined)

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => getAuthFromRequest(...args),
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({ resolve: (name: string) => resolve(name) }),
}))

import { GET, metadata } from '../api/config/route'

const ENV_KEYS = [
  'GUIDED_TOUR_ENABLED',
  'GUIDED_TOUR_EMBEDDED_ENABLED',
  'GUIDED_TOUR_ALLOWED_ORIGINS',
  'GUIDED_TOUR_NAV_ALLOWLIST',
]

function wire(options: { toggle?: boolean; feature?: boolean; missingToggles?: boolean }) {
  resolve.mockImplementation((name: string) => {
    if (name === 'featureTogglesService') {
      if (options.missingToggles) throw new Error('not registered')
      return { getBoolConfig: async () => ({ ok: true, value: options.toggle ?? false }) }
    }
    if (name === 'rbacService') {
      return { userHasAllFeatures: (...args: unknown[]) => userHasAllFeatures(...args).then(() => options.feature ?? false) }
    }
    throw new Error(`unexpected ${name}`)
  })
}

function enableModule() {
  process.env.GUIDED_TOUR_ENABLED = 'true'
  process.env.GUIDED_TOUR_EMBEDDED_ENABLED = 'true'
  process.env.GUIDED_TOUR_ALLOWED_ORIGINS = 'https://tutorials.example.com'
  process.env.GUIDED_TOUR_NAV_ALLOWLIST = '/backend/customers'
}

describe('GET /api/guided_tours/config', () => {
  beforeEach(() => {
    resetGuidedTourConfigForTests()
    resolveAuthorizedOrganizationIdForRequest.mockImplementation(async ({ auth }) => auth.orgId ?? auth.actorOrgId ?? null)
    getAuthFromRequest.mockResolvedValue({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' })
  })
  afterEach(() => {
    ENV_KEYS.forEach((key) => delete process.env[key])
    resetGuidedTourConfigForTests()
    jest.clearAllMocks()
  })

  it('requires auth', () => {
    expect(metadata.GET.requireAuth).toBe(true)
  })

  it('returns 401 without auth', async () => {
    getAuthFromRequest.mockResolvedValue(null)
    const res = await GET(new Request('http://localhost/api/guided_tours/config'))
    expect(res.status).toBe(401)
  })

  it('returns the disabled shape with no-store', async () => {
    wire({ toggle: true, feature: true })
    const res = await GET(new Request('http://localhost/api/guided_tours/config'))
    expect(res.headers.get('Cache-Control')).toBe('private, no-store')
    const body = await res.json()
    expect(body).toMatchObject({
      enabled: false,
      embedded: { enabled: false, allowedOrigins: [], navAllowlist: [] },
      standalone: { enabled: false },
      anchorTimeoutMs: 5000,
    })
    expect(typeof body.moduleVersion).toBe('string')
  })

  it('returns the enabled shape', async () => {
    enableModule()
    wire({ toggle: true, feature: true })
    const body = await (await GET(new Request('http://localhost/api/guided_tours/config'))).json()
    expect(body.enabled).toBe(true)
    expect(body.embedded).toEqual({
      enabled: true,
      allowedOrigins: ['https://tutorials.example.com'],
      navAllowlist: ['/backend/customers'],
    })
    expect(body.standalone).toEqual({ enabled: true })
  })

  it.each([true, false])('uses authorized selected-org permissions (granted=%s), not home-org permissions', async (granted) => {
    enableModule()
    wire({ toggle: true, feature: granted })
    resolveAuthorizedOrganizationIdForRequest.mockResolvedValue('org-selected')
    const request = new Request('http://localhost/api/guided_tours/config', {
      headers: { cookie: 'om_selected_org=org-selected' },
    })
    const body = await (await GET(request)).json()
    expect(body.standalone.enabled).toBe(granted)
    expect(resolveAuthorizedOrganizationIdForRequest).toHaveBeenCalledWith(expect.objectContaining({ request }))
    expect(userHasAllFeatures).toHaveBeenCalledWith('user-1', ['guided_tours.view'], {
      tenantId: 'tenant-1', organizationId: 'org-selected',
    })
  })

  it.each([403, 422])('hides standalone for rejected scope (%s) without checking home-org permissions', async (status) => {
    enableModule()
    wire({ toggle: true, feature: true })
    resolveAuthorizedOrganizationIdForRequest.mockRejectedValue(new CrudHttpError(status, { error: 'Denied scope' }))
    const response = await GET(new Request('http://localhost/api/guided_tours/config'))
    expect(response.status).toBe(200)
    expect((await response.json()).standalone.enabled).toBe(false)
    expect(userHasAllFeatures).not.toHaveBeenCalled()
  })

  it('disables standalone when the toggle is off', async () => {
    enableModule()
    wire({ toggle: false, feature: true })
    const body = await (await GET(new Request('http://localhost/api/guided_tours/config'))).json()
    expect(body.standalone.enabled).toBe(false)
  })

  it('disables standalone when the user lacks the view feature', async () => {
    enableModule()
    wire({ toggle: true, feature: false })
    const body = await (await GET(new Request('http://localhost/api/guided_tours/config'))).json()
    expect(body.standalone.enabled).toBe(false)
  })

  it('disables standalone when the feature toggles service is unavailable', async () => {
    enableModule()
    wire({ missingToggles: true, feature: true })
    const body = await (await GET(new Request('http://localhost/api/guided_tours/config'))).json()
    expect(body.standalone.enabled).toBe(false)
  })

  it('checks the view feature in the actor organization when all organizations are selected', async () => {
    enableModule()
    wire({ toggle: true, feature: true })
    getAuthFromRequest.mockResolvedValue({ sub: 'user-1', tenantId: 'tenant-1', orgId: null, actorOrgId: 'org-home', actorTenantId: 'tenant-1' })
    const body = await (await GET(new Request('http://localhost/api/guided_tours/config'))).json()
    expect(body.standalone.enabled).toBe(true)
    expect(userHasAllFeatures).toHaveBeenCalledWith('user-1', ['guided_tours.view'], { tenantId: 'tenant-1', organizationId: 'org-home' })
  })

  it('disables standalone when no active organization can be resolved', async () => {
    enableModule()
    wire({ toggle: true, feature: true })
    getAuthFromRequest.mockResolvedValue({ sub: 'user-1', tenantId: 'tenant-1', orgId: null })
    const body = await (await GET(new Request('http://localhost/api/guided_tours/config'))).json()
    expect(body.standalone.enabled).toBe(false)
  })
})
