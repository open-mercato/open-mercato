/** @jest-environment node */

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_A = '22222222-2222-4222-8222-222222222222'
const ORG_B = '33333333-3333-4333-8333-333333333333'

const mockGetAuthFromRequest = jest.fn()
const mockCreateRequestContainer = jest.fn()
const mockLoadAcl = jest.fn()
const mockIsEnabled = jest.fn()
const mockResolveCredentials = jest.fn()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuthFromRequest(...args),
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => mockCreateRequestContainer(...args),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    locale: 'en',
    t: (_key: string, fallback?: string) => fallback ?? _key,
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))

import { GET as getStatus } from '../api/status/route'
import { GET as getLookup } from '../api/lookup/route'

describe('GUS REGON API org isolation (#13899: home org A, limited role on org B)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockIsEnabled.mockResolvedValue(false)
    mockResolveCredentials.mockResolvedValue(null)
    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'user-a-limited-to-b',
      tenantId: TENANT_ID,
      orgId: ORG_A,
      roles: ['org-b-gus'],
      isSuperAdmin: false,
    })
    mockLoadAcl.mockResolvedValue({
      isSuperAdmin: false,
      features: ['gus_regon.lookup'],
      organizations: [ORG_B],
    })
    const em = {
      find: jest.fn(async (Entity: { name?: string }) => {
        if (Entity?.name === 'Organization') {
          return [
            { id: ORG_A, isActive: true, descendantIds: [] },
            { id: ORG_B, isActive: true, descendantIds: [] },
          ]
        }
        return []
      }),
    }
    mockCreateRequestContainer.mockResolvedValue({
      resolve: (name: string) => {
        if (name === 'em') return em
        if (name === 'rbacService') return { loadAcl: mockLoadAcl }
        if (name === 'integrationStateService') return { isEnabled: mockIsEnabled }
        if (name === 'integrationCredentialsService') return { resolve: mockResolveCredentials }
        throw new Error(`Unexpected dependency: ${name}`)
      },
    })
  })

  it('GET /api/gus_regon/status and GET /api/gus_regon/lookup use org B, never home org A', async () => {
    const statusRes = await getStatus(new Request('http://localhost/api/gus_regon/status'))
    expect(statusRes.status).toBe(200)
    expect(mockIsEnabled).toHaveBeenCalledWith('gus_regon', { tenantId: TENANT_ID, organizationId: ORG_B })
    expect(mockResolveCredentials).toHaveBeenCalledWith('gus_regon', { tenantId: TENANT_ID, organizationId: ORG_B })

    const lookupRes = await getLookup(
      new Request('http://localhost/api/gus_regon/lookup?nip=5261040828', {
        headers: { Cookie: `om_selected_org=${ORG_B}` },
      }),
    )
    expect(lookupRes.status).toBe(200)
    expect(await lookupRes.json()).toEqual({ ok: false, reason: 'not_configured' })
    expect(mockIsEnabled).toHaveBeenLastCalledWith('gus_regon', { tenantId: TENANT_ID, organizationId: ORG_B })
  })

  it('rejects unauthorized home org A selection with 422 on status and lookup', async () => {
    const statusRes = await getStatus(
      new Request('http://localhost/api/gus_regon/status', {
        headers: { Cookie: `om_selected_org=${ORG_A}` },
      }),
    )
    expect(statusRes.status).toBe(422)
    expect(statusRes.headers.get('set-cookie')).toContain('om_selected_org=;')
    expect(mockIsEnabled).not.toHaveBeenCalled()

    const lookupRes = await getLookup(
      new Request('http://localhost/api/gus_regon/lookup?nip=5261040828', {
        headers: { Cookie: `om_selected_org=${ORG_A}` },
      }),
    )
    expect(lookupRes.status).toBe(422)
    expect(lookupRes.headers.get('set-cookie')).toContain('om_selected_org=;')
    expect(mockIsEnabled).not.toHaveBeenCalled()
  })

  it('rejects explicitly empty organization scope with 403', async () => {
    mockLoadAcl.mockResolvedValue({
      isSuperAdmin: false,
      features: ['gus_regon.lookup'],
      organizations: [],
    })

    const statusRes = await getStatus(new Request('http://localhost/api/gus_regon/status'))
    expect(statusRes.status).toBe(403)
    expect(mockIsEnabled).not.toHaveBeenCalled()
  })

  it('supports superadmin own-tenant fallback and rejects foreign-tenant null org with 400', async () => {
    mockGetAuthFromRequest.mockResolvedValueOnce({
      sub: 'superadmin-1',
      tenantId: TENANT_ID,
      actorTenantId: TENANT_ID,
      orgId: null,
      actorOrgId: ORG_A,
      roles: ['superadmin'],
      isSuperAdmin: true,
    })

    const ownRes = await getStatus(new Request('http://localhost/api/gus_regon/status'))
    expect(ownRes.status).toBe(200)
    expect(mockIsEnabled).toHaveBeenCalledWith('gus_regon', { tenantId: TENANT_ID, organizationId: ORG_A })

    mockGetAuthFromRequest.mockResolvedValueOnce({
      sub: 'superadmin-1',
      tenantId: '99999999-9999-4999-8999-999999999999',
      actorTenantId: TENANT_ID,
      orgId: null,
      actorOrgId: ORG_A,
      roles: ['superadmin'],
      isSuperAdmin: true,
    })

    const foreignRes = await getLookup(new Request('http://localhost/api/gus_regon/lookup?nip=5261040828'))
    expect(foreignRes.status).toBe(400)
    expect(await foreignRes.json()).toMatchObject({ code: 'organization_scope_required' })
  })
})
