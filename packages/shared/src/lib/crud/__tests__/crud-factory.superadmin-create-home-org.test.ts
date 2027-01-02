import { makeCrudRoute, type CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { badRequest } from '@open-mercato/shared/lib/crud/errors'
import { z } from 'zod'
import type { InterceptorRequest } from '@open-mercato/shared/lib/crud/api-interceptor'

const tenantId = '123e4567-e89b-12d3-a456-426614174000'
const otherTenantId = '223e4567-e89b-12d3-a456-426614174000'
const homeOrgId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const otherOrgId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

type TestAuth = {
  sub: string
  tenantId: string | null
  orgId: string | null
  isSuperAdmin?: boolean
  actorTenantId?: string | null
  actorOrgId?: string | null
}
type TestScope = {
  selectedId: string | null
  filterIds: string[] | null
  allowedIds: string[] | null
  tenantId: string | null
  selectionRejected?: boolean
}
type ScopeArgs = { selectedId?: string | null }

const allOrganizationsScope = (scopeTenantId: string): TestScope => ({
  selectedId: null,
  filterIds: null,
  allowedIds: null,
  tenantId: scopeTenantId,
})

let currentAuth: TestAuth
let currentScope: TestScope
let homeSelectionScope: TestScope | null
let interceptorOrganizationId: string | null
const scopeCalls: ScopeArgs[] = []
const capturedCtx: CrudCtx[] = []
const capturedAroundCreateCtx: CrudCtx[] = []
const commandBus = { execute: jest.fn(async () => ({ result: { id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' }, logEntry: null })) }
const mockEm = {
  findOne: jest.fn(async (_entity: unknown, where: Record<string, unknown>) => {
    if (where?.tenant === tenantId && (where?.id === homeOrgId || where?.id === otherOrgId)) {
      return { id: where.id }
    }
    return null
  }),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (key: string) => {
      if (key === 'commandBus') return commandBus
      if (key === 'em') return mockEm
      return undefined
    },
    registrations: {},
  }),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  __esModule: true,
  getAuthFromCookies: async () => currentAuth,
  getAuthFromRequest: async () => currentAuth,
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: async (args: ScopeArgs) => {
    scopeCalls.push({ selectedId: args.selectedId })
    if (args.selectedId !== undefined) {
      return homeSelectionScope ?? {
        selectedId: args.selectedId,
        filterIds: args.selectedId ? [args.selectedId] : null,
        allowedIds: null,
        tenantId: currentScope.tenantId,
      }
    }
    return currentScope
  },
}))

jest.mock('@open-mercato/shared/lib/crud/interceptor-runner', () => ({
  runApiInterceptorsBefore: async ({ request }: { request: InterceptorRequest }) => ({
    ok: true,
    request: interceptorOrganizationId
      ? { ...request, body: { ...request.body, organizationId: interceptorOrganizationId } }
      : request,
    metadataByInterceptor: {},
  }),
  runApiInterceptorsAfter: async ({ response }: { response: object }) => ({ ok: true, ...response }),
}))

class Person {}

const buildRoute = (orgField: 'organizationId' | null) => makeCrudRoute({
  metadata: { POST: { requireAuth: true } },
  orm: { entity: Person, idField: 'id', orgField, tenantField: 'tenantId', softDeleteField: 'deletedAt' },
  hooks: {
    aroundCreate: async (_request, ctx, next) => {
      capturedAroundCreateCtx.push(ctx)
      return next()
    },
  },
  actions: {
    create: {
      commandId: 'example.person.create',
      schema: z.object({ name: z.string(), organizationId: z.string().nullish(), organization_id: z.string().nullish() }),
      mapInput: async ({ parsed, ctx }) => {
        capturedCtx.push(ctx)
        const organizationId = parsed.organizationId || parsed.organization_id || ctx.selectedOrganizationId || ctx.auth?.orgId
        if (!organizationId) {
          throw badRequest('Organization context is required')
        }
        return { ...parsed, organizationId }
      },
      response: () => ({ id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' }),
      status: 201,
    },
  },
})
const route = buildRoute('organizationId')
const tenantLevelRoute = buildRoute(null)

function createRequest(cookie?: string, body: Record<string, unknown> = { name: 'Ada' }): Request {
  return new Request('http://localhost/api/example/people', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(body),
  })
}

describe('CRUD create for a superadmin with no organization selection (#11834)', () => {
  beforeEach(() => {
    scopeCalls.length = 0
    capturedCtx.length = 0
    capturedAroundCreateCtx.length = 0
    homeSelectionScope = null
    interceptorOrganizationId = null
    commandBus.execute.mockClear()
    currentAuth = { sub: 'user-1', tenantId, orgId: homeOrgId, isSuperAdmin: true }
    currentScope = allOrganizationsScope(tenantId)
  })

  it('creates the record in the home organization when no organization is selected', async () => {
    const response = await route.POST(createRequest())

    expect(response.status).toBe(201)
    expect(scopeCalls).toEqual([{ selectedId: undefined }, { selectedId: homeOrgId }])
    expect(capturedCtx[0].selectedOrganizationId).toBe(homeOrgId)
    expect(capturedCtx[0].auth?.orgId).toBe(homeOrgId)
    expect(capturedCtx[0].organizationIds).toEqual([homeOrgId])
    expect(commandBus.execute).toHaveBeenCalledTimes(1)
  })

  it('keeps refusing when "All organizations" is selected explicitly', async () => {
    const response = await route.POST(createRequest('om_selected_org=__all__'))

    expect(response.status).toBe(400)
    expect(scopeCalls).toEqual([{ selectedId: undefined }])
    expect(capturedCtx[0].selectedOrganizationId).toBeNull()
    expect(commandBus.execute).not.toHaveBeenCalled()
  })

  it('treats a blank organization cookie as no selection', async () => {
    const response = await route.POST(createRequest('om_selected_org='))

    expect(response.status).toBe(201)
    expect(scopeCalls).toEqual([{ selectedId: undefined }, { selectedId: homeOrgId }])
    expect(capturedCtx[0].selectedOrganizationId).toBe(homeOrgId)
    expect(commandBus.execute).toHaveBeenCalledTimes(1)
  })

  it('does not pick the home organization in a tenant the superadmin switched into', async () => {
    currentAuth = { sub: 'user-1', tenantId: otherTenantId, orgId: homeOrgId, isSuperAdmin: true, actorTenantId: tenantId, actorOrgId: homeOrgId }
    currentScope = allOrganizationsScope(otherTenantId)

    const response = await route.POST(createRequest(`om_selected_tenant=${otherTenantId}`))

    expect(response.status).toBe(400)
    expect(scopeCalls).toEqual([{ selectedId: undefined }])
    expect(commandBus.execute).not.toHaveBeenCalled()
  })

  it('keeps refusing when the home organization no longer resolves', async () => {
    homeSelectionScope = { ...allOrganizationsScope(tenantId), selectionRejected: true }

    const response = await route.POST(createRequest())

    expect(response.status).toBe(400)
    expect(scopeCalls).toEqual([{ selectedId: undefined }, { selectedId: homeOrgId }])
    expect(capturedCtx[0].selectedOrganizationId).toBeNull()
    expect(commandBus.execute).not.toHaveBeenCalled()
  })

  it('keeps the all-organizations scope on a route without an organization field', async () => {
    const response = await tenantLevelRoute.POST(createRequest())

    expect(response.status).toBe(400)
    expect(scopeCalls).toEqual([{ selectedId: undefined }])
    expect(capturedCtx[0].selectedOrganizationId).toBeNull()
    expect(commandBus.execute).not.toHaveBeenCalled()
  })

  it.each(['organizationId', 'organization_id'])('keeps the unrestricted scope when the body names an organization (%s)', async (field) => {
    const response = await route.POST(createRequest(undefined, { name: 'Ada', [field]: otherOrgId }))

    expect(response.status).toBe(201)
    expect(scopeCalls).toEqual([{ selectedId: undefined }])
    expect(capturedCtx[0].selectedOrganizationId).toBeNull()
    expect(capturedCtx[0].organizationIds).toBeNull()
  })

  it('keeps the original scope when a before interceptor names an organization', async () => {
    interceptorOrganizationId = otherOrgId

    const response = await route.POST(createRequest())

    expect(response.status).toBe(201)
    expect(scopeCalls).toEqual([{ selectedId: undefined }])
    expect(capturedCtx[0].organizationIds).toBeNull()
    expect(commandBus.execute).toHaveBeenCalledWith(
      'example.person.create',
      expect.objectContaining({ input: expect.objectContaining({ organizationId: otherOrgId }) }),
    )
  })

  it.each([null, ''])('still uses the home organization when the body organization is empty (%p)', async (value) => {
    const response = await route.POST(createRequest(undefined, { name: 'Ada', organizationId: value }))

    expect(response.status).toBe(201)
    expect(scopeCalls).toEqual([{ selectedId: undefined }, { selectedId: homeOrgId }])
    expect(capturedCtx[0].selectedOrganizationId).toBe(homeOrgId)
  })

  it('leaves an explicit organization selection untouched', async () => {
    currentScope = { selectedId: otherOrgId, filterIds: [otherOrgId], allowedIds: null, tenantId }

    const response = await route.POST(createRequest(`om_selected_org=${otherOrgId}`))

    expect(response.status).toBe(201)
    expect(scopeCalls).toEqual([{ selectedId: undefined }])
    expect(capturedCtx[0].selectedOrganizationId).toBe(otherOrgId)
  })

  it('preserves actorOrgId on scoped superadmin ctx.auth for aroundCreate when no organization is selected', async () => {
    const response = await route.POST(createRequest())

    expect(response.status).toBe(201)
    expect(capturedAroundCreateCtx).toHaveLength(1)
    expect(capturedAroundCreateCtx[0].selectedOrganizationId).toBeNull()
    expect(capturedAroundCreateCtx[0].auth?.orgId).toBeNull()
    expect(capturedAroundCreateCtx[0].auth?.actorOrgId).toBe(homeOrgId)
    expect(capturedAroundCreateCtx[0].auth?.tenantId).toBe(tenantId)
  })

  it('does not attach actorOrgId or actorTenantId on scoped ctx.auth for non-superadmins', async () => {
    currentAuth = { sub: 'user-2', tenantId, orgId: homeOrgId, isSuperAdmin: false }
    currentScope = { selectedId: otherOrgId, filterIds: [otherOrgId], allowedIds: [otherOrgId], tenantId }

    const response = await route.POST(createRequest(`om_selected_org=${otherOrgId}`))

    expect(response.status).toBe(201)
    expect(capturedAroundCreateCtx).toHaveLength(1)
    expect(capturedAroundCreateCtx[0].auth).not.toHaveProperty('actorOrgId')
    expect(capturedAroundCreateCtx[0].auth).not.toHaveProperty('actorTenantId')
  })
})
