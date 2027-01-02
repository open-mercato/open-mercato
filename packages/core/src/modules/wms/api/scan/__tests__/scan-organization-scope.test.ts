/** @jest-environment node */

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT_ID = '11111111-1111-4111-8111-111111111112'
const HOME_ORG_ID = '22222222-2222-4222-8222-222222222222'
const ALLOWED_ORG_ID = '33333333-3333-4333-8333-333333333333'
const REJECTED_ORG_ID = '33333333-3333-4333-8333-333333333334'
const USER_ID = '44444444-4444-4444-8444-444444444444'
const WAREHOUSE_ID = '55555555-5555-4555-8555-555555555555'
const VARIANT_ID = '66666666-6666-4666-8666-666666666666'
const ASN_ID = '77777777-7777-4777-8777-777777777777'
const ASN_LINE_ID = '88888888-8888-4888-8888-888888888888'
const LOCATION_ID = '99999999-9999-4999-8999-999999999991'
const LOT_ID = '99999999-9999-4999-8999-999999999992'

const mockGetAuthFromRequest = jest.fn()
const mockResolveOrganizationScopeForRequest = jest.fn()
const mockIsSelectionRejectedByFeatureScope = jest.fn()
const mockResolveLocationByCode = jest.fn()
const mockResolveLotByNumber = jest.fn()
const mockResolveScanReceiveCommandInput = jest.fn()
const mockExecuteWmsCustomPostRoute = jest.fn()

const mockContainer = {
  resolve: jest.fn((name: string) => {
    if (name === 'em') return { fork: jest.fn(() => ({})) }
    throw new Error(`Unexpected container resolve: ${name}`)
  }),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuthFromRequest(...args),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => mockResolveOrganizationScopeForRequest(...args),
  isSelectionRejectedByFeatureScope: (...args: unknown[]) => mockIsSelectionRejectedByFeatureScope(...args),
}))

jest.mock('../../../lib/scanResolve', () => ({
  resolveLocationByCode: (...args: unknown[]) => mockResolveLocationByCode(...args),
  resolveLotByNumber: (...args: unknown[]) => mockResolveLotByNumber(...args),
  resolveScanReceiveCommandInput: (...args: unknown[]) => mockResolveScanReceiveCommandInput(...args),
}))

jest.mock('../../inventory/helpers', () => ({
  executeWmsCustomPostRoute: (...args: unknown[]) => mockExecuteWmsCustomPostRoute(...args),
}))

import { NextResponse } from 'next/server'
import { POST as resolveLocationPost } from '../resolve-location/route'
import { POST as resolveLotPost } from '../resolve-lot/route'
import { POST as receivePost } from '../receive/route'

const postJson = (url: string, body: Record<string, unknown>, extraHeaders?: Record<string, string>) =>
  new Request(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(extraHeaders ?? {}) },
    body: JSON.stringify(body),
  })

const receiveBody = (overrides?: Record<string, unknown>) => ({
  tenantId: TENANT_ID,
  organizationId: HOME_ORG_ID,
  asnId: ASN_ID,
  lineId: ASN_LINE_ID,
  locationCode: 'BIN-1',
  receivedQty: 1,
  targetReceivedQty: 1,
  qcStatus: 'passed',
  performedBy: USER_ID,
  ...(overrides ?? {}),
})

describe('WMS scan routes organization scope (#13898 / GHSA-gc7f-6wj9-chc2)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockIsSelectionRejectedByFeatureScope.mockReturnValue(false)
    mockGetAuthFromRequest.mockResolvedValue({
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: HOME_ORG_ID,
      isSuperAdmin: false,
    })
    mockResolveLocationByCode.mockResolvedValue({ locationId: LOCATION_ID, code: 'BIN-1', type: 'storage' })
    mockResolveLotByNumber.mockResolvedValue({ lotId: LOT_ID, lotNumber: 'LOT-1', expiresAt: null })
    mockResolveScanReceiveCommandInput.mockResolvedValue({
      organizationId: ALLOWED_ORG_ID,
      tenantId: TENANT_ID,
      asnId: ASN_ID,
      lineId: ASN_LINE_ID,
    })
    mockExecuteWmsCustomPostRoute.mockResolvedValue(
      NextResponse.json({ ok: true, movementIds: [], putawayTaskIds: [] }, { status: 200 }),
    )
  })

  it('denies home org A with 403 across resolve-location, resolve-lot, and receive when role is limited to org B and nothing is selected', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      tenantId: TENANT_ID,
      selectedId: null,
      filterIds: [ALLOWED_ORG_ID],
      allowedIds: [ALLOWED_ORG_ID],
    })

    const locRes = await resolveLocationPost(postJson('http://localhost/api/wms/scan/resolve-location', {
      tenantId: TENANT_ID,
      organizationId: HOME_ORG_ID,
      warehouseId: WAREHOUSE_ID,
      code: 'BIN-1',
    }))
    const lotRes = await resolveLotPost(postJson('http://localhost/api/wms/scan/resolve-lot', {
      tenantId: TENANT_ID,
      organizationId: HOME_ORG_ID,
      catalogVariantId: VARIANT_ID,
      lotNumber: 'LOT-1',
    }))
    const receiveRes = await receivePost(postJson('http://localhost/api/wms/scan/receive', receiveBody()))

    expect(locRes.status).toBe(403)
    expect(lotRes.status).toBe(403)
    expect(receiveRes.status).toBe(403)
    expect(mockResolveLocationByCode).not.toHaveBeenCalled()
    expect(mockResolveLotByNumber).not.toHaveBeenCalled()
    expect(mockResolveScanReceiveCommandInput).not.toHaveBeenCalled()
    expect(mockExecuteWmsCustomPostRoute).not.toHaveBeenCalled()
  })

  it('fails closed with 422 (no cookie clear on POST) when selectionRejected is true across all three scan routes', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      tenantId: TENANT_ID,
      selectedId: null,
      filterIds: [ALLOWED_ORG_ID],
      allowedIds: [ALLOWED_ORG_ID],
      selectionRejected: true,
    })

    const headers = { cookie: `om_selected_org=${REJECTED_ORG_ID}` }
    const locRes = await resolveLocationPost(postJson('http://localhost/api/wms/scan/resolve-location', {
      tenantId: TENANT_ID,
      organizationId: HOME_ORG_ID,
      warehouseId: WAREHOUSE_ID,
      code: 'BIN-1',
    }, headers))
    const lotRes = await resolveLotPost(postJson('http://localhost/api/wms/scan/resolve-lot', {
      tenantId: TENANT_ID,
      organizationId: HOME_ORG_ID,
      catalogVariantId: VARIANT_ID,
      lotNumber: 'LOT-1',
    }, headers))
    const receiveRes = await receivePost(postJson('http://localhost/api/wms/scan/receive', receiveBody(), headers))

    for (const res of [locRes, lotRes, receiveRes]) {
      expect(res.status).toBe(422)
      expect(res.headers.get('set-cookie')).toBeNull()
      await expect(res.json()).resolves.toMatchObject({ code: 'organization_selection_invalid' })
    }
    expect(mockResolveLocationByCode).not.toHaveBeenCalled()
    expect(mockResolveLotByNumber).not.toHaveBeenCalled()
    expect(mockResolveScanReceiveCommandInput).not.toHaveBeenCalled()
    expect(mockExecuteWmsCustomPostRoute).not.toHaveBeenCalled()
  })

  it('fails closed with 403 when selection is rejected by feature scope', async () => {
    mockIsSelectionRejectedByFeatureScope.mockReturnValue(true)
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      tenantId: TENANT_ID,
      selectedId: null,
      filterIds: [],
      allowedIds: [ALLOWED_ORG_ID],
      selectionRejected: true,
    })

    const res = await receivePost(postJson('http://localhost/api/wms/scan/receive', receiveBody(), {
      cookie: `om_selected_org=${HOME_ORG_ID}`,
    }))
    expect(res.status).toBe(403)
    expect(mockResolveScanReceiveCommandInput).not.toHaveBeenCalled()
    expect(mockExecuteWmsCustomPostRoute).not.toHaveBeenCalled()
  })

  it('fails closed with 400 organization_scope_required when selectedId is null, sentinel tenantId is null, or __all__ is selected', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      tenantId: TENANT_ID,
      selectedId: null,
      filterIds: null,
      allowedIds: null,
    })
    const missingSelected = await resolveLotPost(postJson('http://localhost/api/wms/scan/resolve-lot', {
      tenantId: TENANT_ID,
      organizationId: HOME_ORG_ID,
      catalogVariantId: VARIANT_ID,
      lotNumber: 'LOT-1',
    }))
    expect(missingSelected.status).toBe(400)
    await expect(missingSelected.json()).resolves.toMatchObject({ code: 'organization_scope_required' })

    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      tenantId: null,
      selectedId: null,
      filterIds: null,
      allowedIds: null,
    })
    const sentinel = await resolveLocationPost(postJson('http://localhost/api/wms/scan/resolve-location', {
      tenantId: TENANT_ID,
      organizationId: HOME_ORG_ID,
      warehouseId: WAREHOUSE_ID,
      code: 'BIN-1',
    }))
    expect(sentinel.status).toBe(400)
    await expect(sentinel.json()).resolves.toMatchObject({ code: 'organization_scope_required' })

    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      tenantId: TENANT_ID,
      selectedId: null,
      filterIds: null,
      allowedIds: null,
    })
    const allOrgs = await receivePost(postJson('http://localhost/api/wms/scan/receive', receiveBody(), {
      cookie: 'om_selected_org=__all__',
    }))
    expect(allOrgs.status).toBe(400)
    await expect(allOrgs.json()).resolves.toMatchObject({ code: 'organization_scope_required' })

    expect(mockResolveLocationByCode).not.toHaveBeenCalled()
    expect(mockResolveLotByNumber).not.toHaveBeenCalled()
    expect(mockResolveScanReceiveCommandInput).not.toHaveBeenCalled()
  })

  it('rejects cross-tenant scope and cross-tenant body tenantId with 403', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      tenantId: OTHER_TENANT_ID,
      selectedId: ALLOWED_ORG_ID,
      filterIds: [ALLOWED_ORG_ID],
      allowedIds: [ALLOWED_ORG_ID],
    })
    const scopeMismatch = await resolveLocationPost(postJson('http://localhost/api/wms/scan/resolve-location', {
      tenantId: TENANT_ID,
      organizationId: HOME_ORG_ID,
      warehouseId: WAREHOUSE_ID,
      code: 'BIN-1',
    }))
    expect(scopeMismatch.status).toBe(403)

    mockGetAuthFromRequest.mockResolvedValueOnce({
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: HOME_ORG_ID,
      isSuperAdmin: true,
    })
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      tenantId: TENANT_ID,
      selectedId: ALLOWED_ORG_ID,
      filterIds: [ALLOWED_ORG_ID],
      allowedIds: null,
    })
    const bodyMismatch = await receivePost(postJson('http://localhost/api/wms/scan/receive', receiveBody({
      tenantId: OTHER_TENANT_ID,
    })))
    expect(bodyMismatch.status).toBe(403)
    expect(mockResolveScanReceiveCommandInput).not.toHaveBeenCalled()
  })

  it('scopes to selected org B and passes scopedAuth downstream on receive, and preserves selected home org A for unrestricted users', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      tenantId: TENANT_ID,
      selectedId: ALLOWED_ORG_ID,
      filterIds: [ALLOWED_ORG_ID],
      allowedIds: [ALLOWED_ORG_ID],
    })

    const locAllowed = await resolveLocationPost(postJson('http://localhost/api/wms/scan/resolve-location', {
      tenantId: TENANT_ID,
      organizationId: HOME_ORG_ID,
      warehouseId: WAREHOUSE_ID,
      code: 'BIN-1',
    }))
    expect(locAllowed.status).toBe(200)
    expect(mockResolveLocationByCode).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ organizationId: ALLOWED_ORG_ID, tenantId: TENANT_ID }),
    )

    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      tenantId: TENANT_ID,
      selectedId: ALLOWED_ORG_ID,
      filterIds: [ALLOWED_ORG_ID],
      allowedIds: [ALLOWED_ORG_ID],
    })

    const receiveAllowed = await receivePost(postJson('http://localhost/api/wms/scan/receive', receiveBody()))
    expect(receiveAllowed.status).toBe(200)
    expect(mockResolveScanReceiveCommandInput).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ organizationId: ALLOWED_ORG_ID, tenantId: TENANT_ID }),
    )
    expect(mockExecuteWmsCustomPostRoute).toHaveBeenCalledWith(
      expect.objectContaining({
        routePath: 'wms/scan/receive',
        resolvedContext: expect.objectContaining({
          container: mockContainer,
          auth: expect.objectContaining({ orgId: ALLOWED_ORG_ID, tenantId: TENANT_ID }),
          ctx: expect.objectContaining({
            selectedOrganizationId: ALLOWED_ORG_ID,
            organizationIds: [ALLOWED_ORG_ID],
          }),
        }),
      }),
    )

    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      tenantId: TENANT_ID,
      selectedId: HOME_ORG_ID,
      filterIds: [HOME_ORG_ID],
      allowedIds: null,
    })

    const lotUnrestricted = await resolveLotPost(postJson('http://localhost/api/wms/scan/resolve-lot', {
      tenantId: TENANT_ID,
      organizationId: HOME_ORG_ID,
      catalogVariantId: VARIANT_ID,
      lotNumber: 'LOT-1',
    }))
    expect(lotUnrestricted.status).toBe(200)
    expect(mockResolveLotByNumber).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ organizationId: HOME_ORG_ID, tenantId: TENANT_ID }),
    )
  })
})
