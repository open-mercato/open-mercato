import { makeCrudRoute, type CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { badRequest } from '@open-mercato/shared/lib/crud/errors'
import { z } from 'zod'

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
const scopeCalls: ScopeArgs[] = []
const capturedCtx: CrudCtx[] = []
const commandBus = { execute: jest.fn(async () => ({ result: { id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' }, logEntry: null })) }

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (key: string) => {
      if (key === 'commandBus') return commandBus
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

class Person {}

const buildRoute = (orgField: 'organizationId' | null) => makeCrudRoute({
  metadata: { POST: { requireAuth: true } },
  orm: { entity: Person, idField: 'id', orgField, tenantField: 'tenantId', softDeleteField: 'deletedAt' },
  actions: {
    create: {
      commandId: 'example.person.create',
      schema: z.object({ name: z.string() }),
      mapInput: async ({ parsed, ctx }) => {
        capturedCtx.push(ctx)
        if (!(ctx.selectedOrganizationId ?? ctx.auth?.orgId)) {
          throw badRequest('Organization context is required')
        }
        return { ...parsed, organizationId: ctx.selectedOrganizationId ?? ctx.auth?.orgId }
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
    homeSelectionScope = null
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

    expect(response.status).toBe(400)
    expect(scopeCalls).toEqual([{ selectedId: undefined }])
    expect(capturedCtx[0].selectedOrganizationId).toBeNull()
    expect(capturedCtx[0].organizationIds).toBeNull()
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
})
