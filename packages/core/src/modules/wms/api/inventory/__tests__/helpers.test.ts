/** @jest-environment node */

const tenantId = '11111111-1111-4111-8111-111111111111'
const selectedOrganizationId = '22222222-2222-4222-8222-222222222222'
const allowedOrganizationId = '33333333-3333-4333-8333-333333333333'
const disallowedOrganizationId = '44444444-4444-4444-8444-444444444444'
const userId = '55555555-5555-4555-8555-555555555555'

const commandBusExecuteMock = jest.fn()
const runRouteMutationGuardsMock = jest.fn()
const runCustomRouteAfterInterceptorsMock = jest.fn()
const resolveOrganizationScopeForRequestMock = jest.fn()
const getAuthFromRequestMock = jest.fn()
const userHasAllFeaturesMock = jest.fn()

const container = {
  resolve: jest.fn((name: string) => {
    if (name === 'commandBus') return { execute: (...args: unknown[]) => commandBusExecuteMock(...args) }
    if (name === 'em') return { fork: jest.fn() }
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

jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: (...args: unknown[]) => runRouteMutationGuardsMock(...args),
}))

jest.mock('@open-mercato/shared/lib/crud/custom-route-interceptor', () => ({
  runCustomRouteAfterInterceptors: (...args: unknown[]) => runCustomRouteAfterInterceptorsMock(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))

import { z } from 'zod'
import { executeWmsCustomPostRoute } from '../helpers'
import { POST as adjustPost } from '../adjust/route'

const inputSchema = z.object({
  organizationId: z.string().uuid(),
  tenantId: z.string().uuid(),
  warehouseId: z.string().uuid(),
})

const warehouseId = '66666666-6666-4666-8666-666666666666'

function postRequest(body: Record<string, unknown>): Request {
  return new Request('http://localhost/api/wms/inventory/receive', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

async function runRoute(
  body: Record<string, unknown>,
  options?: { requiredFeatureSets?: readonly (readonly string[])[] },
) {
  return executeWmsCustomPostRoute({
    request: postRequest(body),
    routePath: 'wms/inventory/receive',
    inputSchema,
    commandId: 'wms.inventory.receive',
    requiredFeatureSets: options?.requiredFeatureSets,
    describeResource: (input) => ({
      resourceKind: 'wms.inventory',
      resourceId: input.warehouseId,
    }),
    mapSuccess: () => ({ ok: true }),
  })
}

describe('executeWmsCustomPostRoute organization scoping', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    getAuthFromRequestMock.mockResolvedValue({
      sub: userId,
      tenantId,
      orgId: selectedOrganizationId,
    })
    resolveOrganizationScopeForRequestMock.mockResolvedValue({
      tenantId,
      selectedId: selectedOrganizationId,
      filterIds: [selectedOrganizationId, allowedOrganizationId],
      allowedIds: [selectedOrganizationId, allowedOrganizationId],
    })
    runRouteMutationGuardsMock.mockResolvedValue({
      ok: true,
      runAfterSuccess: jest.fn(async () => undefined),
    })
    commandBusExecuteMock.mockResolvedValue({ result: { movementId: warehouseId }, logEntry: null })
    runCustomRouteAfterInterceptorsMock.mockImplementation(
      async ({ response }: { response: { statusCode: number; body: unknown } }) => ({
        ok: true,
        statusCode: response.statusCode,
        body: response.body,
      }),
    )
  })

  it('defaults organizationId to the session selected org when the body omits it', async () => {
    const response = await runRoute({ warehouseId, tenantId })

    expect(response.status).toBe(200)
    expect(commandBusExecuteMock).toHaveBeenCalledWith(
      'wms.inventory.receive',
      expect.objectContaining({
        input: expect.objectContaining({
          organizationId: selectedOrganizationId,
          tenantId,
          warehouseId,
        }),
      }),
    )
    expect(runRouteMutationGuardsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        auth: expect.objectContaining({ organizationId: selectedOrganizationId }),
      }),
    )
  })

  it('passes through a body organizationId that is in the caller allowed org scope', async () => {
    const response = await runRoute({
      warehouseId,
      tenantId,
      organizationId: allowedOrganizationId,
    })

    expect(response.status).toBe(200)
    expect(commandBusExecuteMock).toHaveBeenCalledWith(
      'wms.inventory.receive',
      expect.objectContaining({
        input: expect.objectContaining({
          organizationId: allowedOrganizationId,
          tenantId,
        }),
      }),
    )
    expect(runRouteMutationGuardsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        auth: expect.objectContaining({ organizationId: allowedOrganizationId }),
      }),
    )
  })

  it('rejects a body organizationId outside the caller allowed org scope', async () => {
    const response = await runRoute({
      warehouseId,
      tenantId,
      organizationId: disallowedOrganizationId,
    })

    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toEqual({ error: 'Forbidden' })
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
  })

  it('still overwrites body tenantId with the authenticated tenant', async () => {
    const foreignTenantId = '77777777-7777-4777-8777-777777777777'
    const response = await runRoute({
      warehouseId,
      tenantId: foreignTenantId,
      organizationId: selectedOrganizationId,
    })

    expect(response.status).toBe(200)
    expect(commandBusExecuteMock).toHaveBeenCalledWith(
      'wms.inventory.receive',
      expect.objectContaining({
        input: expect.objectContaining({
          tenantId,
          organizationId: selectedOrganizationId,
        }),
      }),
    )
  })

  it('enforces requiredFeatureSets with OR semantics before schema parsing, guards, or command execution', async () => {
    const featureSets = [['wms.manage_putaway'], ['wms.adjust_inventory']] as const

    // Missing all required feature sets -> 403 even with invalid body (no 400 or DB lookup)
    userHasAllFeaturesMock.mockResolvedValue(false)
    const denied = await runRoute({}, { requiredFeatureSets: featureSets })
    expect(denied.status).toBe(403)
    expect(runRouteMutationGuardsMock).not.toHaveBeenCalled()
    expect(commandBusExecuteMock).not.toHaveBeenCalled()

    // Holding only the first set (`wms.manage_putaway`) -> allowed
    userHasAllFeaturesMock.mockImplementation(async (_sub: string, features: string[]) =>
      features.every((feature) => feature === 'wms.manage_putaway'),
    )
    const leadAllowed = await runRoute(
      { warehouseId, tenantId, organizationId: allowedOrganizationId },
      { requiredFeatureSets: featureSets },
    )
    expect(leadAllowed.status).toBe(200)
    expect(userHasAllFeaturesMock).toHaveBeenCalledWith(userId, ['wms.manage_putaway'], {
      tenantId,
      organizationId: allowedOrganizationId,
    })

    // Holding only the second set (`wms.adjust_inventory`) -> allowed
    userHasAllFeaturesMock.mockImplementation(async (_sub: string, features: string[]) =>
      features.every((feature) => feature === 'wms.adjust_inventory'),
    )
    const operatorAllowed = await runRoute({ warehouseId, tenantId }, { requiredFeatureSets: featureSets })
    expect(operatorAllowed.status).toBe(200)

    // Foreign organizationId in body still rejected with 403 before RBAC
    userHasAllFeaturesMock.mockClear()
    const foreignOrg = await runRoute(
      { warehouseId, tenantId, organizationId: disallowedOrganizationId },
      { requiredFeatureSets: featureSets },
    )
    expect(foreignOrg.status).toBe(403)
    expect(userHasAllFeaturesMock).not.toHaveBeenCalled()
  })

  it('reuses resolvedContext without creating a second request container or re-checking session-scoped features', async () => {
    const { createRequestContainer } = jest.requireMock('@open-mercato/shared/lib/di/container') as {
      createRequestContainer: jest.Mock
    }
    const auth = { sub: userId, tenantId, orgId: selectedOrganizationId }
    const organizationScope = {
      tenantId,
      selectedId: selectedOrganizationId,
      filterIds: [selectedOrganizationId],
      allowedIds: [selectedOrganizationId],
    }
    const request = postRequest({ warehouseId, tenantId, organizationId: selectedOrganizationId })
    const preResolvedCtx = {
      container,
      auth,
      organizationScope,
      selectedOrganizationId,
      organizationIds: [selectedOrganizationId],
      request,
    }
    const response = await executeWmsCustomPostRoute({
      request,
      routePath: 'wms/scan/putaway',
      inputSchema,
      commandId: 'wms.putaway-tasks.complete',
      requiredFeatureSets: [['wms.manage_putaway'], ['wms.adjust_inventory']],
      resolvedContext: {
        container: container as never,
        auth: auth as never,
        ctx: preResolvedCtx as never,
        featureCheckDone: true,
      },
      describeResource: (input) => ({
        resourceKind: 'wms.inventory',
        resourceId: input.warehouseId,
      }),
      mapSuccess: () => ({ ok: true }),
    })

    expect(response.status).toBe(200)
    expect(createRequestContainer).not.toHaveBeenCalled()
    expect(getAuthFromRequestMock).not.toHaveBeenCalled()
    expect(resolveOrganizationScopeForRequestMock).not.toHaveBeenCalled()
    expect(userHasAllFeaturesMock).not.toHaveBeenCalled()
  })

  it('rejects POST /api/wms/inventory/adjust targeting an allowed org where caller lacks wms.adjust_inventory (#13929)', async () => {
    userHasAllFeaturesMock.mockImplementation(
      async (_sub: string, features: string[], scope: { organizationId: string | null }) =>
        scope.organizationId === selectedOrganizationId && features.includes('wms.adjust_inventory'),
    )

    const response = await adjustPost(
      new Request('http://localhost/api/wms/inventory/adjust', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          organizationId: allowedOrganizationId,
          warehouseId,
          locationId: '77777777-7777-4777-8777-777777777777',
          catalogVariantId: '88888888-8888-4888-8888-888888888888',
          delta: 1,
          reason: 'damage',
          referenceType: 'manual',
          referenceId: '99999999-9999-4999-8999-999999999999',
          performedBy: userId,
        }),
      }),
    )

    expect(response.status).toBe(403)
    expect(userHasAllFeaturesMock).toHaveBeenCalledWith(userId, ['wms.adjust_inventory'], {
      tenantId,
      organizationId: allowedOrganizationId,
    })
    expect(runRouteMutationGuardsMock).not.toHaveBeenCalled()
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
  })
})
