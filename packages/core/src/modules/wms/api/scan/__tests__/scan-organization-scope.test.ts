/** @jest-environment node */

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const HOME_ORG_ID = '22222222-2222-4222-8222-222222222222'
const ALLOWED_ORG_ID = '33333333-3333-4333-8333-333333333333'
const USER_ID = '44444444-4444-4444-8444-444444444444'
const WAREHOUSE_ID = '55555555-5555-4555-8555-555555555555'
const VARIANT_ID = '66666666-6666-4666-8666-666666666666'
const ASN_ID = '77777777-7777-4777-8777-777777777777'
const ASN_LINE_ID = '88888888-8888-4888-8888-888888888888'
const LOCATION_ID = '99999999-9999-4999-8999-999999999991'
const LOT_ID = '99999999-9999-4999-8999-999999999992'

const mockGetAuthFromRequest = jest.fn()
const mockResolveOrganizationScopeForRequest = jest.fn()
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

const postJson = (url: string, body: Record<string, unknown>) =>
  new Request(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })

describe('WMS scan routes organization scope (#13898)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockGetAuthFromRequest.mockResolvedValue({
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: HOME_ORG_ID,
    })
    mockResolveLocationByCode.mockResolvedValue({ locationId: LOCATION_ID, code: 'BIN-1', type: 'storage' })
    mockResolveLotByNumber.mockResolvedValue({ lotId: LOT_ID, lotNumber: 'LOT-1', expiresAt: null })
    mockResolveScanReceiveCommandInput.mockResolvedValue({ asnId: ASN_ID, lineId: ASN_LINE_ID })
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
    const receiveRes = await receivePost(postJson('http://localhost/api/wms/scan/receive', {
      tenantId: TENANT_ID,
      organizationId: HOME_ORG_ID,
      asnId: ASN_ID,
      lineId: ASN_LINE_ID,
      warehouseId: WAREHOUSE_ID,
      locationCode: 'BIN-1',
      targetReceivedQty: 1,
      qcOutcome: 'pass',
      performedBy: USER_ID,
    }))

    expect(locRes.status).toBe(403)
    expect(lotRes.status).toBe(403)
    expect(receiveRes.status).toBe(403)
    expect(mockResolveLocationByCode).not.toHaveBeenCalled()
    expect(mockResolveLotByNumber).not.toHaveBeenCalled()
    expect(mockResolveScanReceiveCommandInput).not.toHaveBeenCalled()
    expect(mockExecuteWmsCustomPostRoute).not.toHaveBeenCalled()
  })

  it('scopes to org B when org B is selected and preserves home org A for unrestricted users', async () => {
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
      expect.objectContaining({ organizationId: ALLOWED_ORG_ID }),
    )

    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      tenantId: TENANT_ID,
      selectedId: null,
      filterIds: null,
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
      expect.objectContaining({ organizationId: HOME_ORG_ID }),
    )
  })
})
