/** @jest-environment node */

const tenantA = '11111111-1111-4111-8111-111111111111'
const tenantB = '11111111-1111-4111-8111-222222222222'
const orgA = '22222222-2222-4222-8222-111111111111'
const orgB = '22222222-2222-4222-8222-222222222222'
const orgC = '22222222-2222-4222-8222-333333333333'
const userId = '33333333-3333-4333-8333-333333333333'
const warehouseId = '44444444-4444-4444-8444-444444444444'
const locationId = '55555555-5555-4555-8555-555555555555'
const catalogVariantId = '66666666-6666-4666-8666-666666666666'
const importBatchId = '77777777-7777-4777-8777-777777777777'
const progressJobId = '88888888-8888-4888-8888-888888888888'

const getAuthFromRequestMock = jest.fn()
const resolveOrganizationScopeForRequestMock = jest.fn()
const isSelectionRejectedByFeatureScopeMock = jest.fn()
const commandBusExecuteMock = jest.fn()
const runRouteMutationGuardsMock = jest.fn()
const runCustomRouteAfterInterceptorsMock = jest.fn()
const userHasAllFeaturesMock = jest.fn()
const validateInventoryImportMock = jest.fn()
const applyInventoryImportMock = jest.fn()
const enqueueInventoryImportMock = jest.fn()
const getInventoryImportJobMock = jest.fn()
const emFindOneMock = jest.fn()

const container = {
  resolve: jest.fn((name: string) => {
    if (name === 'commandBus') return { execute: (...args: unknown[]) => commandBusExecuteMock(...args) }
    if (name === 'em') return { findOne: (...args: unknown[]) => emFindOneMock(...args), fork: jest.fn() }
    if (name === 'rbacService') return { userHasAllFeatures: (...args: unknown[]) => userHasAllFeaturesMock(...args) }
    return undefined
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
  isSelectionRejectedByFeatureScope: (...args: unknown[]) =>
    isSelectionRejectedByFeatureScopeMock(...args),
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

jest.mock('../lib/inventoryImportService', () => ({
  validateInventoryImport: (...args: unknown[]) => validateInventoryImportMock(...args),
  applyInventoryImport: (...args: unknown[]) => applyInventoryImportMock(...args),
}))

jest.mock('../lib/inventoryImportJobs', () => ({
  enqueueInventoryImport: (...args: unknown[]) => enqueueInventoryImportMock(...args),
  getInventoryImportJob: (...args: unknown[]) => getInventoryImportJobMock(...args),
}))

import { z } from 'zod'
import { executeWmsCustomPostRoute } from '../api/inventory/helpers'
import {
  executeWmsInventoryImportRoute,
  readWmsInventoryImportJob,
} from '../api/inventory/import/helpers'

const customPostSchema = z.object({
  organizationId: z.string().uuid(),
  tenantId: z.string().uuid(),
  warehouseId: z.string().uuid(),
})

function makeCustomPostRequest(body: Record<string, unknown>, cookie?: string): Request {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (cookie !== undefined) headers.cookie = cookie
  return new Request('http://localhost/api/wms/inventory/adjust', {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  })
}

async function callCustomPost(
  body: Record<string, unknown>,
  options?: {
    cookie?: string
    requiredFeatureSets?: readonly (readonly string[])[]
    resolvedContext?: Parameters<typeof executeWmsCustomPostRoute>[0]['resolvedContext']
  },
) {
  return executeWmsCustomPostRoute({
    request: makeCustomPostRequest(body, options?.cookie),
    routePath: 'wms/inventory/adjust',
    inputSchema: customPostSchema,
    commandId: 'wms.inventory.adjust',
    requiredFeatureSets: options?.requiredFeatureSets,
    resolvedContext: options?.resolvedContext,
    describeResource: (input) => ({
      resourceKind: 'wms.inventory',
      resourceId: input.warehouseId,
    }),
    mapSuccess: () => ({ ok: true }),
  })
}

function makeValidatePayload(overrides?: Record<string, unknown>) {
  return {
    tenantId: tenantA,
    organizationId: orgB,
    rows: [{ warehouseCode: 'WH-B', locationCode: 'BIN-1', sku: 'SKU-1', quantity: '5' }],
    ...overrides,
  }
}

function makeApplyPayload(overrides?: Record<string, unknown>) {
  return {
    tenantId: tenantA,
    organizationId: orgB,
    importBatchId,
    continueOnError: true,
    rows: [
      {
        rowNumber: 1,
        warehouseId,
        locationId,
        catalogVariantId,
        quantity: 5,
        delta: 5,
      },
    ],
    ...overrides,
  }
}

function makeImportPostRequest(
  path: string,
  body: Record<string, unknown>,
  cookie?: string,
): Request {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (cookie !== undefined) headers.cookie = cookie
  return new Request(`http://localhost/api/${path}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  })
}

function makeImportGetRequest(cookie?: string): Request {
  const headers: Record<string, string> = {}
  if (cookie !== undefined) headers.cookie = cookie
  return new Request(`http://localhost/api/wms/inventory/import/apply?progressJobId=${progressJobId}`, {
    method: 'GET',
    headers,
  })
}

describe('WMS inventory helpers authorized organization scope (GHSA-gc7f-6wj9-chc2)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    getAuthFromRequestMock.mockResolvedValue({
      sub: userId,
      tenantId: tenantA,
      orgId: orgA,
    })
    resolveOrganizationScopeForRequestMock.mockResolvedValue({
      tenantId: tenantA,
      selectedId: orgB,
      filterIds: [orgB],
      allowedIds: [orgB],
    })
    isSelectionRejectedByFeatureScopeMock.mockReturnValue(false)
    userHasAllFeaturesMock.mockResolvedValue(true)
    emFindOneMock.mockResolvedValue(null)
    runRouteMutationGuardsMock.mockResolvedValue({
      ok: true,
      runAfterSuccess: jest.fn(async () => undefined),
    })
    commandBusExecuteMock.mockResolvedValue({ result: { movementId: warehouseId }, logEntry: null })
    runCustomRouteAfterInterceptorsMock.mockImplementation(
      async ({ response }: { response: { statusCode: number; body: unknown; headers?: Record<string, string> } }) => ({
        ok: true,
        statusCode: response.statusCode,
        body: response.body,
        headers: response.headers ?? {},
      }),
    )
    validateInventoryImportMock.mockResolvedValue({
      ok: true,
      importBatchId,
      summary: { totalRows: 1, validRows: 1, errorRows: 0, warningRows: 0, skipRows: 0 },
      rows: [],
    })
    applyInventoryImportMock.mockResolvedValue({
      ok: true,
      importBatchId,
      summary: { applied: 1, skipped: 0, failed: 0 },
      rows: [{ rowNumber: 1, status: 'applied', movementId: warehouseId }],
    })
    enqueueInventoryImportMock.mockResolvedValue(progressJobId)
    getInventoryImportJobMock.mockResolvedValue({
      id: progressJobId,
      status: 'completed',
      processedCount: 1,
      totalCount: 1,
      resultSummary: { ok: true },
      errorMessage: null,
    })
  })

  describe('401 missing auth', () => {
    it.each([
      ['null auth', null],
      ['missing sub', { sub: '', tenantId: tenantA, orgId: orgA }],
      ['missing tenantId', { sub: userId, tenantId: null, orgId: orgA }],
    ] as const)('returns 401 across custom POST and import helpers on %s', async (_label, authValue) => {
      getAuthFromRequestMock.mockResolvedValue(authValue)

      const postRes = await callCustomPost({ warehouseId })
      const valRes = await executeWmsInventoryImportRoute({
        request: makeImportPostRequest('wms/inventory/import/validate', makeValidatePayload()),
        routePath: 'wms/inventory/import/validate',
        mode: 'validate',
      })
      const applyRes = await executeWmsInventoryImportRoute({
        request: makeImportPostRequest('wms/inventory/import/apply', makeApplyPayload()),
        routePath: 'wms/inventory/import/apply',
        mode: 'apply',
      })
      const getRes = await readWmsInventoryImportJob(makeImportGetRequest())

      expect(postRes.status).toBe(401)
      expect(valRes.status).toBe(401)
      expect(applyRes.status).toBe(401)
      expect(getRes.status).toBe(401)
      expect(commandBusExecuteMock).not.toHaveBeenCalled()
      expect(validateInventoryImportMock).not.toHaveBeenCalled()
      expect(applyInventoryImportMock).not.toHaveBeenCalled()
      expect(getInventoryImportJobMock).not.toHaveBeenCalled()
    })
  })

  describe('zero fallback to raw auth.orgId', () => {
    it('never falls back to home auth.orgId when selectedId is null and returns 400 organization_scope_required', async () => {
      // User has home orgA in auth.orgId, but scope only authorizes [orgB] with no single org selected.
      resolveOrganizationScopeForRequestMock.mockResolvedValue({
        tenantId: tenantA,
        selectedId: null,
        filterIds: [orgB],
        allowedIds: [orgB],
      })

      const postRes = await callCustomPost({ warehouseId })
      expect(postRes.status).toBe(400)
      await expect(postRes.json()).resolves.toMatchObject({ code: 'organization_scope_required' })

      const valRes = await executeWmsInventoryImportRoute({
        request: makeImportPostRequest('wms/inventory/import/validate', makeValidatePayload({ organizationId: orgA })),
        routePath: 'wms/inventory/import/validate',
        mode: 'validate',
      })
      expect(valRes.status).toBe(400)
      await expect(valRes.json()).resolves.toMatchObject({ code: 'organization_scope_required' })

      const applyRes = await executeWmsInventoryImportRoute({
        request: makeImportPostRequest('wms/inventory/import/apply', makeApplyPayload({ organizationId: orgA })),
        routePath: 'wms/inventory/import/apply',
        mode: 'apply',
      })
      expect(applyRes.status).toBe(400)
      await expect(applyRes.json()).resolves.toMatchObject({ code: 'organization_scope_required' })

      const getRes = await readWmsInventoryImportJob(makeImportGetRequest())
      expect(getRes.status).toBe(400)
      await expect(getRes.json()).resolves.toMatchObject({ code: 'organization_scope_required' })

      expect(commandBusExecuteMock).not.toHaveBeenCalled()
      expect(validateInventoryImportMock).not.toHaveBeenCalled()
      expect(applyInventoryImportMock).not.toHaveBeenCalled()
      expect(getInventoryImportJobMock).not.toHaveBeenCalled()
    })

    it('never falls back to raw auth.orgId when filterIds is null on unrestricted non-superadmin scope', async () => {
      resolveOrganizationScopeForRequestMock.mockResolvedValue({
        tenantId: tenantA,
        selectedId: null,
        filterIds: null,
        allowedIds: null,
      })

      const postRes = await callCustomPost({ warehouseId })
      expect(postRes.status).toBe(400)
      await expect(postRes.json()).resolves.toMatchObject({ code: 'organization_scope_required' })

      const applyRes = await executeWmsInventoryImportRoute({
        request: makeImportPostRequest('wms/inventory/import/apply', makeApplyPayload({ organizationId: orgA })),
        routePath: 'wms/inventory/import/apply',
        mode: 'apply',
      })
      expect(applyRes.status).toBe(400)
      await expect(applyRes.json()).resolves.toMatchObject({ code: 'organization_scope_required' })

      const getRes = await readWmsInventoryImportJob(makeImportGetRequest())
      expect(getRes.status).toBe(400)
      await expect(getRes.json()).resolves.toMatchObject({ code: 'organization_scope_required' })
    })

    it('sanitizes ctx.auth.orgId and ctx.organizationIds to authorized org B (never home org A)', async () => {
      resolveOrganizationScopeForRequestMock.mockResolvedValue({
        tenantId: tenantA,
        selectedId: orgB,
        filterIds: null,
        allowedIds: [orgB],
      })

      const postRes = await callCustomPost({ warehouseId })
      expect(postRes.status).toBe(200)
      expect(commandBusExecuteMock).toHaveBeenCalledWith(
        'wms.inventory.adjust',
        expect.objectContaining({
          input: expect.objectContaining({ organizationId: orgB, tenantId: tenantA }),
          ctx: expect.objectContaining({
            selectedOrganizationId: orgB,
            organizationIds: [orgB],
            auth: expect.objectContaining({ orgId: orgB, tenantId: tenantA }),
          }),
        }),
      )

      const valRes = await executeWmsInventoryImportRoute({
        request: makeImportPostRequest('wms/inventory/import/validate', makeValidatePayload({ organizationId: orgB })),
        routePath: 'wms/inventory/import/validate',
        mode: 'validate',
      })
      expect(valRes.status).toBe(200)
      expect(validateInventoryImportMock).toHaveBeenCalledWith(
        expect.objectContaining({
          selectedOrganizationId: orgB,
          organizationIds: [orgB],
          auth: expect.objectContaining({ orgId: orgB, tenantId: tenantA }),
        }),
        expect.objectContaining({ organizationId: orgB, tenantId: tenantA }),
      )

      const getRes = await readWmsInventoryImportJob(makeImportGetRequest())
      expect(getRes.status).toBe(200)
      expect(getInventoryImportJobMock).toHaveBeenCalledWith(
        expect.objectContaining({
          selectedOrganizationId: orgB,
          organizationIds: [orgB],
          auth: expect.objectContaining({ orgId: orgB, tenantId: tenantA }),
        }),
        progressJobId,
      )
    })
  })

  describe('400 organization_scope_required on om_selected_org=__all__', () => {
    it('rejects explicit om_selected_org=__all__ with 400 organization_scope_required across custom POST and import routes', async () => {
      resolveOrganizationScopeForRequestMock.mockResolvedValue({
        tenantId: tenantA,
        selectedId: null,
        filterIds: null,
        allowedIds: null,
      })
      const cookie = 'om_selected_org=__all__'

      const postOmittedOrg = await callCustomPost({ warehouseId }, { cookie })
      expect(postOmittedOrg.status).toBe(400)
      await expect(postOmittedOrg.json()).resolves.toMatchObject({ code: 'organization_scope_required' })

      const postWithBodyOrg = await callCustomPost({ warehouseId, organizationId: orgA }, { cookie })
      expect(postWithBodyOrg.status).toBe(400)
      await expect(postWithBodyOrg.json()).resolves.toMatchObject({ code: 'organization_scope_required' })

      const valRes = await executeWmsInventoryImportRoute({
        request: makeImportPostRequest('wms/inventory/import/validate', makeValidatePayload({ organizationId: orgA }), cookie),
        routePath: 'wms/inventory/import/validate',
        mode: 'validate',
      })
      expect(valRes.status).toBe(400)
      await expect(valRes.json()).resolves.toMatchObject({ code: 'organization_scope_required' })

      const applyRes = await executeWmsInventoryImportRoute({
        request: makeImportPostRequest('wms/inventory/import/apply', makeApplyPayload({ organizationId: orgA }), cookie),
        routePath: 'wms/inventory/import/apply',
        mode: 'apply',
      })
      expect(applyRes.status).toBe(400)
      await expect(applyRes.json()).resolves.toMatchObject({ code: 'organization_scope_required' })

      const getRes = await readWmsInventoryImportJob(makeImportGetRequest(cookie))
      expect(getRes.status).toBe(400)
      await expect(getRes.json()).resolves.toMatchObject({ code: 'organization_scope_required' })
    })

    it('rejects superadmin under explicit om_selected_org=__all__ and foreign-tenant superadmin without org selection', async () => {
      getAuthFromRequestMock.mockResolvedValue({
        sub: userId,
        tenantId: tenantA,
        actorTenantId: tenantA,
        orgId: orgA,
        isSuperAdmin: true,
      })
      resolveOrganizationScopeForRequestMock.mockResolvedValue({
        tenantId: tenantA,
        selectedId: null,
        filterIds: null,
        allowedIds: null,
      })

      const allOrgsRes = await callCustomPost({ warehouseId }, { cookie: 'om_selected_org=__all__' })
      expect(allOrgsRes.status).toBe(400)
      await expect(allOrgsRes.json()).resolves.toMatchObject({ code: 'organization_scope_required' })

      // Foreign-tenant superadmin (switched to tenantB while actorTenantId is tenantA): must NOT use home orgA
      resolveOrganizationScopeForRequestMock.mockResolvedValue({
        tenantId: tenantB,
        selectedId: null,
        filterIds: null,
        allowedIds: null,
      })
      const crossTenantRes = await callCustomPost({ warehouseId })
      expect(crossTenantRes.status).toBe(400)
      await expect(crossTenantRes.json()).resolves.toMatchObject({ code: 'organization_scope_required' })
      expect(commandBusExecuteMock).not.toHaveBeenCalled()
    })

    it('resolves superadmin default home org when unrestricted without cookie only after re-verifying home scope', async () => {
      getAuthFromRequestMock.mockResolvedValue({
        sub: userId,
        tenantId: tenantA,
        actorTenantId: tenantA,
        orgId: orgA,
        isSuperAdmin: true,
      })
      resolveOrganizationScopeForRequestMock
        .mockResolvedValueOnce({
          tenantId: tenantA,
          selectedId: null,
          filterIds: null,
          allowedIds: null,
        })
        .mockResolvedValueOnce({
          tenantId: tenantA,
          selectedId: orgA,
          filterIds: [orgA],
          allowedIds: null,
        })

      const res = await callCustomPost({ warehouseId })
      expect(res.status).toBe(200)
      expect(commandBusExecuteMock).toHaveBeenCalledWith(
        'wms.inventory.adjust',
        expect.objectContaining({
          input: expect.objectContaining({ tenantId: tenantA, organizationId: orgA }),
        }),
      )
    })
  })

  describe('403 empty, unresolved, unauthorized, feature-rejected, and cross-tenant scopes', () => {
    it.each([
      ['null scope', null],
      ['unresolved tenantId: null sentinel', { tenantId: null, selectedId: null, filterIds: null, allowedIds: null }],
      ['empty filterIds', { tenantId: tenantA, selectedId: null, filterIds: [], allowedIds: [orgB] }],
      ['empty allowedIds', { tenantId: tenantA, selectedId: null, filterIds: [orgB], allowedIds: [] }],
      ['selectedId outside allowedIds', { tenantId: tenantA, selectedId: orgA, filterIds: [orgA], allowedIds: [orgB] }],
      ['cross-tenant scope for non-superadmin', { tenantId: tenantB, selectedId: orgB, filterIds: [orgB], allowedIds: [orgB] }],
    ] as const)('returns 403 across custom POST and import routes on %s', async (_label, scopeValue) => {
      resolveOrganizationScopeForRequestMock.mockResolvedValue(scopeValue)

      const postRes = await callCustomPost({ warehouseId })
      const valRes = await executeWmsInventoryImportRoute({
        request: makeImportPostRequest('wms/inventory/import/validate', makeValidatePayload()),
        routePath: 'wms/inventory/import/validate',
        mode: 'validate',
      })
      const applyRes = await executeWmsInventoryImportRoute({
        request: makeImportPostRequest('wms/inventory/import/apply', makeApplyPayload()),
        routePath: 'wms/inventory/import/apply',
        mode: 'apply',
      })
      const getRes = await readWmsInventoryImportJob(makeImportGetRequest())

      expect(postRes.status).toBe(403)
      expect(valRes.status).toBe(403)
      expect(applyRes.status).toBe(403)
      expect(getRes.status).toBe(403)
      expect(postRes.headers.get('set-cookie')).toBeNull()
      expect(getRes.headers.get('set-cookie')).toBeNull()
      expect(commandBusExecuteMock).not.toHaveBeenCalled()
      expect(validateInventoryImportMock).not.toHaveBeenCalled()
      expect(applyInventoryImportMock).not.toHaveBeenCalled()
      expect(getInventoryImportJobMock).not.toHaveBeenCalled()
    })

    it('returns 403 without clearing cookie on feature-rejected selectionRejected scope', async () => {
      const featureRejectedScope = {
        tenantId: tenantA,
        selectedId: null,
        filterIds: [],
        allowedIds: [orgB],
        selectionRejected: true,
      }
      resolveOrganizationScopeForRequestMock.mockResolvedValue(featureRejectedScope)
      isSelectionRejectedByFeatureScopeMock.mockReturnValue(true)

      const postRes = await callCustomPost({ warehouseId })
      const valRes = await executeWmsInventoryImportRoute({
        request: makeImportPostRequest('wms/inventory/import/validate', makeValidatePayload()),
        routePath: 'wms/inventory/import/validate',
        mode: 'validate',
      })
      const getRes = await readWmsInventoryImportJob(makeImportGetRequest(`om_selected_org=${orgA}`))

      expect(postRes.status).toBe(403)
      expect(valRes.status).toBe(403)
      expect(getRes.status).toBe(403)
      expect(postRes.headers.get('set-cookie')).toBeNull()
      expect(valRes.headers.get('set-cookie')).toBeNull()
      expect(getRes.headers.get('set-cookie')).toBeNull()
    })

    it('enforces fail-closed checks on pre-resolvedContext passed to executeWmsCustomPostRoute', async () => {
      const auth = { sub: userId, tenantId: tenantA, orgId: orgA }
      const emptyCtx = {
        container,
        auth,
        organizationScope: { tenantId: tenantA, selectedId: null, filterIds: [], allowedIds: [] },
        selectedOrganizationId: orgA,
        organizationIds: [orgA],
        request: makeCustomPostRequest({ warehouseId }),
      }

      const res = await callCustomPost(
        { warehouseId },
        {
          resolvedContext: {
            container: container as never,
            auth: auth as never,
            ctx: emptyCtx as never,
            featureCheckDone: true,
          },
        },
      )
      expect(res.status).toBe(403)
      expect(commandBusExecuteMock).not.toHaveBeenCalled()
    })
  })

  describe('422 organization_selection_invalid on stale selection', () => {
    it('returns 422 without clearing cookie on writes and clears om_selected_org cookie on GET only', async () => {
      const staleScope = {
        tenantId: tenantA,
        selectedId: null,
        filterIds: [orgB],
        allowedIds: [orgB],
        selectionRejected: true,
      }
      resolveOrganizationScopeForRequestMock.mockResolvedValue(staleScope)
      isSelectionRejectedByFeatureScopeMock.mockReturnValue(false)

      const cookie = `om_selected_org=${orgC}`
      const postRes = await callCustomPost({ warehouseId }, { cookie })
      const valRes = await executeWmsInventoryImportRoute({
        request: makeImportPostRequest('wms/inventory/import/validate', makeValidatePayload(), cookie),
        routePath: 'wms/inventory/import/validate',
        mode: 'validate',
      })
      const applyRes = await executeWmsInventoryImportRoute({
        request: makeImportPostRequest('wms/inventory/import/apply', makeApplyPayload(), cookie),
        routePath: 'wms/inventory/import/apply',
        mode: 'apply',
      })
      const getRes = await readWmsInventoryImportJob(makeImportGetRequest(cookie))

      expect(postRes.status).toBe(422)
      await expect(postRes.json()).resolves.toMatchObject({ code: 'organization_selection_invalid' })
      expect(postRes.headers.get('set-cookie')).toBeNull()

      expect(valRes.status).toBe(422)
      await expect(valRes.json()).resolves.toMatchObject({ code: 'organization_selection_invalid' })
      expect(valRes.headers.get('set-cookie')).toBeNull()

      expect(applyRes.status).toBe(422)
      await expect(applyRes.json()).resolves.toMatchObject({ code: 'organization_selection_invalid' })
      expect(applyRes.headers.get('set-cookie')).toBeNull()

      expect(getRes.status).toBe(422)
      await expect(getRes.json()).resolves.toMatchObject({ code: 'organization_selection_invalid' })
      expect(getRes.headers.get('set-cookie')).toContain('om_selected_org=;')
      expect(getRes.headers.get('set-cookie')).toContain('Max-Age=0')
    })
  })

  describe('403/400 explicit body organizationId and tenantId mismatch', () => {
    it('rejects body tenantId/tenant_id mismatch with 403 and blank/non-string values with 400 on custom POST', async () => {
      const foreignTenantRes = await callCustomPost({ warehouseId, tenantId: tenantB, organizationId: orgB })
      expect(foreignTenantRes.status).toBe(403)

      const foreignSnakeTenantRes = await callCustomPost({ warehouseId, tenant_id: tenantB, organizationId: orgB })
      expect(foreignSnakeTenantRes.status).toBe(403)

      const blankTenantRes = await callCustomPost({ warehouseId, tenantId: '   ', organizationId: orgB })
      expect(blankTenantRes.status).toBe(400)

      const nonStringTenantRes = await callCustomPost({ warehouseId, tenantId: 123, organizationId: orgB })
      expect(nonStringTenantRes.status).toBe(400)

      expect(commandBusExecuteMock).not.toHaveBeenCalled()
    })

    it('rejects body organizationId mismatch with 403 and malformed/conflicting values with 400 on custom POST', async () => {
      const foreignOrgRes = await callCustomPost({ warehouseId, organizationId: orgA })
      expect(foreignOrgRes.status).toBe(403)

      const foreignSnakeOrgRes = await callCustomPost({ warehouseId, organization_id: orgA })
      expect(foreignSnakeOrgRes.status).toBe(403)

      const malformedOrgRes = await callCustomPost({ warehouseId, organizationId: 'not-a-uuid' })
      expect(malformedOrgRes.status).toBe(400)

      const blankOrgRes = await callCustomPost({ warehouseId, organizationId: ' ' })
      expect(blankOrgRes.status).toBe(400)

      const conflictOrgRes = await callCustomPost({ warehouseId, organizationId: orgB, organization_id: orgA })
      expect(conflictOrgRes.status).toBe(400)

      expect(commandBusExecuteMock).not.toHaveBeenCalled()
    })

    it('rejects unrestricted non-superadmin targeting a foreign-tenant organizationId via DB verification', async () => {
      resolveOrganizationScopeForRequestMock.mockResolvedValue({
        tenantId: tenantA,
        selectedId: orgB,
        filterIds: [orgB],
        allowedIds: null,
      })
      emFindOneMock.mockResolvedValueOnce(null)

      const res = await callCustomPost({ warehouseId, organizationId: orgC })
      expect(res.status).toBe(403)
      expect(runRouteMutationGuardsMock).not.toHaveBeenCalled()
      expect(commandBusExecuteMock).not.toHaveBeenCalled()
    })

    it('fails closed before guards and dispatch when em is unavailable for unrestricted target org verification', async () => {
      resolveOrganizationScopeForRequestMock.mockResolvedValue({
        tenantId: tenantA,
        selectedId: orgB,
        filterIds: [orgB],
        allowedIds: null,
      })
      container.resolve.mockImplementationOnce((name: string) => {
        if (name === 'em') {
          const err = new Error("Could not resolve 'em'.")
          err.name = 'AwilixResolutionError'
          throw err
        }
        return undefined
      })

      const res = await callCustomPost(
        { warehouseId, organizationId: orgC },
        { requiredFeatureSets: [['wms.adjust_inventory']] },
      )
      expect(res.status).toBe(403)
      expect(userHasAllFeaturesMock).not.toHaveBeenCalled()
      expect(runRouteMutationGuardsMock).not.toHaveBeenCalled()
      expect(commandBusExecuteMock).not.toHaveBeenCalled()
    })

    it('fails closed before guards and dispatch when em lacks findOne for unrestricted target org verification', async () => {
      resolveOrganizationScopeForRequestMock.mockResolvedValue({
        tenantId: tenantA,
        selectedId: orgB,
        filterIds: [orgB],
        allowedIds: null,
      })
      container.resolve.mockImplementationOnce((name: string) => {
        if (name === 'em') return { fork: jest.fn() }
        return undefined
      })

      const res = await callCustomPost(
        { warehouseId, organizationId: orgC },
        { requiredFeatureSets: [['wms.adjust_inventory']] },
      )
      expect(res.status).toBe(403)
      expect(userHasAllFeaturesMock).not.toHaveBeenCalled()
      expect(runRouteMutationGuardsMock).not.toHaveBeenCalled()
      expect(commandBusExecuteMock).not.toHaveBeenCalled()
    })

    it('allows unrestricted caller targeting another org in the same tenant once DB membership is verified', async () => {
      resolveOrganizationScopeForRequestMock.mockResolvedValue({
        tenantId: tenantA,
        selectedId: orgB,
        filterIds: [orgB],
        allowedIds: null,
      })
      emFindOneMock.mockResolvedValueOnce({ id: orgC })

      const res = await callCustomPost({ warehouseId, organizationId: orgC })
      expect(res.status).toBe(200)
      expect(emFindOneMock).toHaveBeenCalledTimes(1)
      expect(commandBusExecuteMock).toHaveBeenCalledWith(
        'wms.inventory.adjust',
        expect.objectContaining({
          input: expect.objectContaining({ organizationId: orgC, tenantId: tenantA }),
          ctx: expect.objectContaining({
            selectedOrganizationId: orgC,
            organizationIds: [orgC],
          }),
        }),
      )
    })

    it('rejects mismatched body organizationId/tenantId on import validate (JSON & multipart) and apply with 403', async () => {
      // Even if user has allowedIds: [orgA, orgB], active selection is orgB so orgA body must fail closed.
      resolveOrganizationScopeForRequestMock.mockResolvedValue({
        tenantId: tenantA,
        selectedId: orgB,
        filterIds: [orgB],
        allowedIds: [orgA, orgB],
      })

      const valMismatchOrg = await executeWmsInventoryImportRoute({
        request: makeImportPostRequest('wms/inventory/import/validate', makeValidatePayload({ organizationId: orgA })),
        routePath: 'wms/inventory/import/validate',
        mode: 'validate',
      })
      expect(valMismatchOrg.status).toBe(403)

      const valMismatchTenant = await executeWmsInventoryImportRoute({
        request: makeImportPostRequest('wms/inventory/import/validate', makeValidatePayload({ tenantId: tenantB })),
        routePath: 'wms/inventory/import/validate',
        mode: 'validate',
      })
      expect(valMismatchTenant.status).toBe(403)

      const formData = new FormData()
      formData.set('tenantId', tenantA)
      formData.set('organizationId', orgA)
      formData.set('file', new File(['warehouse_code,location_code,sku,quantity\nWH,BIN,SKU,1\n'], 't.csv', { type: 'text/csv' }))
      const multipartMismatch = await executeWmsInventoryImportRoute({
        request: new Request('http://localhost/api/wms/inventory/import/validate', {
          method: 'POST',
          body: formData,
        }),
        routePath: 'wms/inventory/import/validate',
        mode: 'validate',
      })
      expect(multipartMismatch.status).toBe(403)

      const applyMismatchOrg = await executeWmsInventoryImportRoute({
        request: makeImportPostRequest('wms/inventory/import/apply', makeApplyPayload({ organizationId: orgA })),
        routePath: 'wms/inventory/import/apply',
        mode: 'apply',
      })
      expect(applyMismatchOrg.status).toBe(403)

      const applyMismatchTenant = await executeWmsInventoryImportRoute({
        request: makeImportPostRequest('wms/inventory/import/apply', makeApplyPayload({ tenantId: tenantB })),
        routePath: 'wms/inventory/import/apply',
        mode: 'apply',
      })
      expect(applyMismatchTenant.status).toBe(403)

      const applyBlankOrg = await executeWmsInventoryImportRoute({
        request: makeImportPostRequest('wms/inventory/import/apply', makeApplyPayload({ organizationId: '' })),
        routePath: 'wms/inventory/import/apply',
        mode: 'apply',
      })
      expect(applyBlankOrg.status).toBe(400)

      expect(validateInventoryImportMock).not.toHaveBeenCalled()
      expect(applyInventoryImportMock).not.toHaveBeenCalled()
    })
  })
})
