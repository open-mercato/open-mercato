/** @jest-environment node */

const tenantId = '11111111-1111-4111-8111-111111111111'
const orgId = '22222222-2222-4222-8222-222222222222'
const userId = '33333333-3333-4333-8333-333333333333'
const taskId = '44444444-4444-4444-8444-444444444444'
const targetLocationId = '55555555-5555-4555-8555-555555555555'

const getAuthFromRequestMock = jest.fn()
const resolveOrganizationScopeForRequestMock = jest.fn()
const userHasAllFeaturesMock = jest.fn()
const resolveScanPutawayCommandInputMock = jest.fn()
const executeWmsCustomPostRouteMock = jest.fn()

const container = {
  resolve: jest.fn((name: string) => {
    if (name === 'em') return { fork: jest.fn(() => ({})) }
    if (name === 'rbacService') return { userHasAllFeatures: (...args: unknown[]) => userHasAllFeaturesMock(...args) }
    throw new Error(`Unexpected container resolve: ${name}`)
  }),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => container),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => getAuthFromRequestMock(...args),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) =>
    resolveOrganizationScopeForRequestMock(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))

jest.mock('../../../lib/scanResolve', () => ({
  resolveScanPutawayCommandInput: (...args: unknown[]) => resolveScanPutawayCommandInputMock(...args),
}))

jest.mock('../../inventory/helpers', () => ({
  executeWmsCustomPostRoute: (...args: unknown[]) => executeWmsCustomPostRouteMock(...args),
}))

import { NextResponse } from 'next/server'
import { PUTAWAY_EXECUTION_FEATURES } from '../../../lib/putaway'
import { metadata, POST } from '../putaway/route'

function buildRequest(body: Record<string, unknown>): Request {
  return new Request('http://localhost/api/wms/scan/putaway', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

const validBody = {
  tenantId,
  organizationId: orgId,
  taskId,
  targetLocationCode: 'BIN-1',
  confirmedQuantity: 1,
  performedBy: userId,
}

describe('POST /api/wms/scan/putaway RBAC floor', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    getAuthFromRequestMock.mockResolvedValue({
      sub: userId,
      tenantId,
      orgId,
    })
    resolveOrganizationScopeForRequestMock.mockResolvedValue({
      tenantId,
      selectedId: orgId,
      filterIds: [orgId],
      allowedIds: [orgId],
    })
    resolveScanPutawayCommandInputMock.mockResolvedValue({
      organizationId: orgId,
      tenantId,
      id: taskId,
      confirmedQuantity: 1,
      targetLocationId,
      performedBy: userId,
    })
    executeWmsCustomPostRouteMock.mockResolvedValue(
      NextResponse.json({ ok: true, movementId: '66666666-6666-4666-8666-666666666666' }, { status: 200 }),
    )
  })

  it('declares requireAuth without an AND-only adjust_inventory gate', () => {
    expect(metadata).toEqual({ POST: { requireAuth: true } })
  })

  it('rejects a view-only caller with 403 before task/location lookup (no 404 oracle)', async () => {
    userHasAllFeaturesMock.mockResolvedValue(false)

    const response = await POST(buildRequest(validBody))

    expect(response.status).toBe(403)
    expect(resolveScanPutawayCommandInputMock).not.toHaveBeenCalled()
    expect(executeWmsCustomPostRouteMock).not.toHaveBeenCalled()
  })

  it('allows wms.manage_putaway-only and wms.adjust_inventory-only callers through to execution', async () => {
    for (const granted of ['wms.manage_putaway', 'wms.adjust_inventory']) {
      jest.clearAllMocks()
      getAuthFromRequestMock.mockResolvedValue({ sub: userId, tenantId, orgId })
      resolveOrganizationScopeForRequestMock.mockResolvedValue({
        tenantId,
        selectedId: orgId,
        filterIds: [orgId],
        allowedIds: [orgId],
      })
      resolveScanPutawayCommandInputMock.mockResolvedValue({
        organizationId: orgId,
        tenantId,
        id: taskId,
        confirmedQuantity: 1,
        targetLocationId,
        performedBy: userId,
      })
      executeWmsCustomPostRouteMock.mockResolvedValue(
        NextResponse.json({ ok: true, movementId: '66666666-6666-4666-8666-666666666666' }, { status: 200 }),
      )
      userHasAllFeaturesMock.mockImplementation(async (_sub: string, required: string[]) =>
        required.every((feature) => feature === granted),
      )

      const response = await POST(buildRequest(validBody))

      expect(response.status).toBe(200)
      expect(resolveScanPutawayCommandInputMock).toHaveBeenCalledTimes(1)
      expect(executeWmsCustomPostRouteMock).toHaveBeenCalledWith(
        expect.objectContaining({
          routePath: 'wms/scan/putaway',
          commandId: 'wms.putaway-tasks.complete',
          requiredFeatureSets: PUTAWAY_EXECUTION_FEATURES,
          resolvedContext: expect.objectContaining({
            container,
            featureCheckDone: true,
          }),
        }),
      )
    }
  })

  it('rejects explicitly empty organization scope with 403 before lookup', async () => {
    resolveOrganizationScopeForRequestMock.mockResolvedValue({
      tenantId,
      selectedId: null,
      filterIds: [],
      allowedIds: [],
    })
    userHasAllFeaturesMock.mockResolvedValue(true)

    const response = await POST(buildRequest(validBody))

    expect(response.status).toBe(403)
    expect(resolveScanPutawayCommandInputMock).not.toHaveBeenCalled()
  })

  it('rejects home org A when role is limited to org B and no org is selected', async () => {
    const allowedOrgId = '99999999-9999-4999-8999-999999999999'
    resolveOrganizationScopeForRequestMock.mockResolvedValue({
      tenantId,
      selectedId: null,
      filterIds: [allowedOrgId],
      allowedIds: [allowedOrgId],
    })
    userHasAllFeaturesMock.mockResolvedValue(true)

    const response = await POST(buildRequest(validBody))

    expect(response.status).toBe(403)
    expect(resolveScanPutawayCommandInputMock).not.toHaveBeenCalled()
    expect(executeWmsCustomPostRouteMock).not.toHaveBeenCalled()
  })
})
