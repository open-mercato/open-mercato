import { NextResponse } from 'next/server'
import { forbidden } from '@open-mercato/shared/lib/crud/errors'
import { EnforcementScope } from '../../../data/entities'
import { GET } from '../compliance/route'
import {
  assertActorOwnsEnforcementScope,
  resolveActorContext,
  resolveEnforcementContext,
} from '../_shared'

jest.mock('../../i18n', () => ({
  securityApiError: jest.fn((status: number, message: string) => NextResponse.json({ error: message }, { status })),
}))

jest.mock('../_shared', () => ({
  resolveEnforcementContext: jest.fn(),
  assertActorOwnsEnforcementScope: jest.fn(),
  resolveActorContext: jest.fn(),
  mapEnforcementError: jest.fn((error: unknown) => {
    if (error instanceof Error && 'status' in error && 'body' in error) {
      const status = (error as Error & { status: number }).status
      const body = (error as Error & { body?: unknown }).body
      return NextResponse.json(body, { status })
    }
    return NextResponse.json({ error: 'Failed to process enforcement request.' }, { status: 500 })
  }),
}))

const mockedResolveEnforcementContext = resolveEnforcementContext as jest.MockedFunction<typeof resolveEnforcementContext>
const mockedAssertActorOwnsEnforcementScope = assertActorOwnsEnforcementScope as jest.MockedFunction<typeof assertActorOwnsEnforcementScope>
const mockedResolveActorContext = resolveActorContext as jest.MockedFunction<typeof resolveActorContext>

const tenantA = '33333333-3333-4333-8333-333333333333'
const tenantB = '44444444-4444-4444-8444-444444444444'

function buildContext(
  getComplianceReport: jest.Mock,
  options: {
    getPortalComplianceReport?: jest.Mock
    grantedFeatures?: string[]
    customerResolver?: unknown
  } = {},
) {
  const grantedFeatures = options.grantedFeatures ?? ['security.admin.manage']
  const rbacService = {
    userHasAllFeatures: jest.fn(async (_userId: string, required: string[]) =>
      required.every((feature) => grantedFeatures.includes(feature))),
  }
  return {
    auth: { sub: 'admin-1', tenantId: tenantA, orgId: 'org-1' },
    container: {
      resolve: jest.fn((name: string) => {
        if (name === 'rbacService') return rbacService
        if (name === 'customerMfaPrincipalResolver') return options.customerResolver
        return undefined
      }),
    },
    commandContext: {} as never,
    enforcementService: {
      getComplianceReport,
      getPortalComplianceReport: options.getPortalComplianceReport ?? jest.fn(),
    } as never,
  } as never
}

describe('security enforcement compliance route', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockedResolveActorContext.mockResolvedValue({ tenantId: tenantA, isSuperAdmin: false })
    mockedAssertActorOwnsEnforcementScope.mockResolvedValue(undefined)
  })

  test('returns 403 for a non-superadmin requesting platform scope', async () => {
    const getComplianceReport = jest.fn()
    mockedResolveEnforcementContext.mockResolvedValue(buildContext(getComplianceReport))
    mockedAssertActorOwnsEnforcementScope.mockRejectedValueOnce(
      forbidden('Platform scope requires platform administrator privileges.'),
    )

    const req = new Request('https://example.test/api/security/enforcement/compliance?scope=platform', { method: 'GET' })
    const response = await GET(req)

    expect(response.status).toBe(403)
    expect(getComplianceReport).not.toHaveBeenCalled()
  })

  test('returns 403 for a foreign tenant scope', async () => {
    const getComplianceReport = jest.fn()
    mockedResolveEnforcementContext.mockResolvedValue(buildContext(getComplianceReport))
    mockedAssertActorOwnsEnforcementScope.mockRejectedValueOnce(forbidden('Not authorized to target this tenant.'))

    const req = new Request(
      `https://example.test/api/security/enforcement/compliance?scope=tenant&scopeId=${tenantB}`,
      { method: 'GET' },
    )
    const response = await GET(req)

    expect(response.status).toBe(403)
    expect(getComplianceReport).not.toHaveBeenCalled()
  })

  test('returns 200 for an owned tenant scope', async () => {
    const getComplianceReport = jest.fn(async () => ({ total: 1, enrolled: 1, pending: 0, overdue: 0 }))
    mockedResolveEnforcementContext.mockResolvedValue(buildContext(getComplianceReport))

    const req = new Request(
      `https://example.test/api/security/enforcement/compliance?scope=tenant&scopeId=${tenantA}`,
      { method: 'GET' },
    )
    const response = await GET(req)

    expect(response.status).toBe(200)
    expect(getComplianceReport).toHaveBeenCalledWith(EnforcementScope.TENANT, tenantA, {
      tenantId: tenantA,
      isSuperAdmin: false,
    })
  })

  test('returns 200 for a superadmin requesting platform scope', async () => {
    const getComplianceReport = jest.fn(async () => ({ total: 5, enrolled: 5, pending: 0, overdue: 0 }))
    mockedResolveEnforcementContext.mockResolvedValue(buildContext(getComplianceReport))
    mockedResolveActorContext.mockResolvedValue({ tenantId: tenantA, isSuperAdmin: true })

    const req = new Request('https://example.test/api/security/enforcement/compliance?scope=platform', { method: 'GET' })
    const response = await GET(req)

    expect(response.status).toBe(200)
    expect(getComplianceReport).toHaveBeenCalledWith(EnforcementScope.PLATFORM, undefined, {
      tenantId: tenantA,
      isSuperAdmin: true,
    })
  })

  test('backoffice compliance response stays unchanged', async () => {
    const getComplianceReport = jest.fn(async () => ({ total: 2, enrolled: 1, pending: 1, overdue: 0 }))
    mockedResolveEnforcementContext.mockResolvedValue(buildContext(getComplianceReport))

    const response = await GET(new Request(
      `https://example.test/api/security/enforcement/compliance?scope=tenant&scopeId=${tenantA}`,
      { method: 'GET' },
    ))

    expect(await response.json()).toEqual({
      scope: EnforcementScope.TENANT,
      scopeId: tenantA,
      total: 2,
      enrolled: 1,
      pending: 1,
      overdue: 0,
    })
  })

  test('returns portal compliance for audience=portal with only security.portal_mfa.manage', async () => {
    const getComplianceReport = jest.fn()
    const customerResolver = { isAvailable: () => true, listActiveCustomerUserIds: jest.fn() }
    const getPortalComplianceReport = jest.fn(async () => ({ total: 3, enrolled: 1, pending: 2, overdue: 0 }))
    mockedResolveEnforcementContext.mockResolvedValue(buildContext(getComplianceReport, {
      getPortalComplianceReport,
      customerResolver,
      grantedFeatures: ['security.portal_mfa.manage'],
    }))

    const response = await GET(new Request(
      `https://example.test/api/security/enforcement/compliance?audience=portal&scope=tenant&scopeId=${tenantA}`,
      { method: 'GET' },
    ))

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      audience: 'portal',
      scope: EnforcementScope.TENANT,
      scopeId: tenantA,
      total: 3,
      enrolled: 1,
      pending: 2,
      overdue: 0,
    })
    expect(getPortalComplianceReport).toHaveBeenCalledWith(
      EnforcementScope.TENANT,
      tenantA,
      customerResolver,
      { tenantId: tenantA, isSuperAdmin: false },
    )
    expect(getComplianceReport).not.toHaveBeenCalled()
  })

  test('rejects backoffice compliance for a manager holding only security.portal_mfa.manage', async () => {
    const getComplianceReport = jest.fn()
    mockedResolveEnforcementContext.mockResolvedValue(buildContext(getComplianceReport, {
      grantedFeatures: ['security.portal_mfa.manage'],
    }))

    const response = await GET(new Request(
      `https://example.test/api/security/enforcement/compliance?scope=tenant&scopeId=${tenantA}`,
      { method: 'GET' },
    ))

    expect(response.status).toBe(403)
    expect(getComplianceReport).not.toHaveBeenCalled()
  })

  test('passes a null customer source when customer accounts are unavailable', async () => {
    const getPortalComplianceReport = jest.fn(async () => ({ total: 0, enrolled: 0, pending: 0, overdue: 0 }))
    mockedResolveEnforcementContext.mockResolvedValue(buildContext(jest.fn(), { getPortalComplianceReport }))

    const response = await GET(new Request(
      `https://example.test/api/security/enforcement/compliance?audience=portal&scope=tenant&scopeId=${tenantA}`,
      { method: 'GET' },
    ))

    expect(response.status).toBe(200)
    expect(getPortalComplianceReport).toHaveBeenCalledWith(EnforcementScope.TENANT, tenantA, null, expect.anything())
  })
})
