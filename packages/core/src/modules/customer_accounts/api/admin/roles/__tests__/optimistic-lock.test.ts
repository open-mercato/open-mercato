/** @jest-environment node */
import { CommandBus } from '@open-mercato/shared/lib/commands'
import '@open-mercato/core/modules/customer_accounts/commands'

import { LockMode } from '@mikro-orm/core'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { createFallbackTranslator } from '@open-mercato/shared/lib/i18n/translate'
import { CustomerRole } from '@open-mercato/core/modules/customer_accounts/data/entities'
import { emitCustomerAccountsEvent } from '@open-mercato/core/modules/customer_accounts/events'
import polish from '../../../../i18n/pl.json'
import { GET, PUT, DELETE } from '../[id]'

const TENANT_ID = '123e4567-e89b-12d3-a456-426614174001'
const ORGANIZATION_ID = '123e4567-e89b-12d3-a456-426614174002'
const FOREIGN_ORGANIZATION_ID = '123e4567-e89b-12d3-a456-426614174003'
const ROLE_ID = '123e4567-e89b-12d3-a456-426614174080'
const CURRENT_VERSION = '2026-06-01T10:00:00.000Z'
const STALE_VERSION = '2026-06-01T09:00:00.000Z'
const SELECTED_ORGANIZATION_ID = '123e4567-e89b-12d3-a456-426614174004'

const mockGetAuthFromRequest = jest.fn()
const mockResolveOrganizationScope = jest.fn()
const mockTranslate = createFallbackTranslator(polish)

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({ translate: mockTranslate })),
}))

const mockEm = {
  transactional: jest.fn(async <Result>(work: (manager: typeof mockEm) => Promise<Result>): Promise<Result> => work(mockEm)),
  findOne: jest.fn(),
  count: jest.fn(async () => 0),
  nativeUpdate: jest.fn(async () => undefined),
}

const mockRbacService = { userHasAllFeatures: jest.fn(async () => true) }

const mockServiceFactories = new Map<string, () => unknown>([
  ['em', () => mockEm],
  ['commandBus', () => new CommandBus()],
  ['rbacService', () => mockRbacService],
])
const mockContainer = {
  hasRegistration: (token: string) => mockServiceFactories.has(token),
  resolve: jest.fn((token: string) => mockServiceFactories.get(token)?.() ?? null),
}

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn((req: Request) => mockGetAuthFromRequest(req)),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

jest.mock('@open-mercato/core/modules/customer_accounts/events', () => ({
  emitCustomerAccountsEvent: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (args: unknown) => mockResolveOrganizationScope(args),
}))

function request(method: string, headerVersion: string | null, body?: unknown) {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (headerVersion) headers[OPTIMISTIC_LOCK_HEADER_NAME] = headerVersion
  return new Request(`http://localhost/api/customer_accounts/admin/roles/${ROLE_ID}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
}

const params = { params: { id: ROLE_ID } }

describe('customer_accounts admin role optimistic locking', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    delete process.env.OM_OPTIMISTIC_LOCK
    mockGetAuthFromRequest.mockResolvedValue({ sub: 'user-1', tenantId: TENANT_ID, orgId: ORGANIZATION_ID })
    mockResolveOrganizationScope.mockResolvedValue({ selectedId: ORGANIZATION_ID, tenantId: TENANT_ID })
    mockEm.findOne.mockResolvedValue({
      id: ROLE_ID,
      name: 'Reviewer',
      slug: 'reviewer',
      isSystem: false,
      updatedAt: new Date(CURRENT_VERSION),
    })
  })

  it.each([
    ['GET', GET, undefined, 'customer_accounts.view'],
    ['PUT', PUT, { name: 'Renamed' }, 'customer_accounts.roles.manage'],
    ['DELETE', DELETE, undefined, 'customer_accounts.roles.manage'],
  ] as const)('%s uses the selected organization for permission and role access', async (method, handler, body, feature) => {
    mockResolveOrganizationScope.mockResolvedValueOnce({ selectedId: SELECTED_ORGANIZATION_ID, tenantId: TENANT_ID })
    const scope = { tenantId: TENANT_ID, organizationId: SELECTED_ORGANIZATION_ID }

    expect((await handler(request(method, CURRENT_VERSION, body), params)).status).toBe(200)
    expect(mockRbacService.userHasAllFeatures).toHaveBeenCalledWith('user-1', [feature], scope)
    const roleFilter = { id: ROLE_ID, ...scope, deletedAt: null }
    if (method === 'GET') {
      expect(mockEm.findOne).toHaveBeenCalledWith(CustomerRole, roleFilter)
    } else {
      expect(mockEm.findOne).toHaveBeenCalledWith(CustomerRole, roleFilter, {
        lockMode: LockMode.PESSIMISTIC_WRITE,
        refresh: true,
      })
      expect(mockEm.nativeUpdate).toHaveBeenCalledWith(CustomerRole, { id: ROLE_ID, ...scope }, expect.anything())
      expect(emitCustomerAccountsEvent).toHaveBeenCalledWith(
        method === 'PUT' ? 'customer_accounts.role.updated' : 'customer_accounts.role.deleted',
        expect.objectContaining({ id: ROLE_ID, ...scope }),
        scope,
      )
    }
  })

  it('requires the selected organization manage grant before editing', async () => {
    mockResolveOrganizationScope.mockResolvedValueOnce({ selectedId: SELECTED_ORGANIZATION_ID, tenantId: TENANT_ID })
    mockRbacService.userHasAllFeatures.mockResolvedValueOnce(false)

    expect((await PUT(request('PUT', CURRENT_VERSION, { name: 'Renamed' }), params)).status).toBe(403)
    expect(mockEm.findOne).not.toHaveBeenCalled()
    expect(mockEm.nativeUpdate).not.toHaveBeenCalled()
  })

  it('PUT returns 409 with the structured conflict body when the expected version is stale', async () => {
    const res = await PUT(request('PUT', STALE_VERSION, { name: 'Renamed' }), params)
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.code).toBe('optimistic_lock_conflict')
    expect(body.currentUpdatedAt).toBe(CURRENT_VERSION)
    expect(mockEm.nativeUpdate).not.toHaveBeenCalled()
  })

  it('GET exposes the creation timestamp as the version of a legacy unedited role', async () => {
    mockEm.findOne.mockResolvedValueOnce({
      id: ROLE_ID,
      name: 'Legacy reviewer',
      slug: 'legacy-reviewer',
      createdAt: new Date(CURRENT_VERSION),
      updatedAt: null,
    }).mockResolvedValueOnce(null)

    const response = await GET(request('GET', null), params)

    expect(response.status).toBe(200)
    expect((await response.json()).updatedAt).toBe(CURRENT_VERSION)
  })

  it.each([
    ['PUT', () => PUT(request('PUT', STALE_VERSION, { name: 'Stale rename' }), params)],
    ['DELETE', () => DELETE(request('DELETE', STALE_VERSION), params)],
  ])('%s rejects a stale creation-time version before the first edit', async (_method, invoke) => {
    mockEm.findOne.mockResolvedValue({
      id: ROLE_ID,
      name: 'Legacy reviewer',
      slug: 'legacy-reviewer',
      isDefault: false,
      isSystem: false,
      createdAt: new Date(CURRENT_VERSION),
      updatedAt: null,
    })

    const response = await invoke()

    expect(response.status).toBe(409)
    expect((await response.json()).code).toBe('optimistic_lock_conflict')
    expect(mockEm.nativeUpdate).not.toHaveBeenCalled()
  })

  it('PUT succeeds and bumps updated_at when the expected version matches', async () => {
    const res = await PUT(request('PUT', CURRENT_VERSION, { name: 'Renamed' }), params)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.ok).toBe(true)
    expect(typeof body.updatedAt).toBe('string')
    const updates = mockEm.nativeUpdate.mock.calls[0][2] as Record<string, unknown>
    expect(updates.updatedAt).toBeInstanceOf(Date)
  })

  it('PUT is a no-op (no 409) when the client sends no expected-version header', async () => {
    const res = await PUT(request('PUT', null, { name: 'Renamed' }), params)
    expect(res.status).toBe(200)
  })

  it('DELETE returns 409 when the expected version is stale', async () => {
    const res = await DELETE(request('DELETE', STALE_VERSION), params)
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.code).toBe('optimistic_lock_conflict')
    expect(mockEm.nativeUpdate).not.toHaveBeenCalled()
  })

  it('PUT accepts a matching legacy-role creation version and returns its next version', async () => {
    const createdAt = new Date(CURRENT_VERSION)
    mockEm.findOne.mockResolvedValue({ id: ROLE_ID, createdAt, updatedAt: null })
    const clock = jest.spyOn(Date, 'now').mockReturnValue(createdAt.getTime())
    try {
      const response = await PUT(request('PUT', CURRENT_VERSION, { name: 'Fresh' }), params)
      expect(response.status).toBe(200)
      expect((await response.json()).updatedAt).toBe(new Date(createdAt.getTime() + 1).toISOString())
    } finally {
      clock.mockRestore()
    }
  })

  it('DELETE localizes the default-role refusal without mutating the role', async () => {
    mockEm.findOne.mockResolvedValueOnce({ id: ROLE_ID, isDefault: true })

    const response = await DELETE(request('DELETE', null), params)

    expect(response.status).toBe(400)
    expect((await response.json()).error).toBe(polish['customer_accounts.admin.roles.error.deleteDefault'])
    expect(mockEm.nativeUpdate).not.toHaveBeenCalled()
  })

  it('DELETE localizes the assigned-user refusal and interpolates its count', async () => {
    mockEm.count.mockResolvedValueOnce(4)

    const response = await DELETE(request('DELETE', null), params)

    expect(response.status).toBe(400)
    expect((await response.json()).error).toBe('Nie można usunąć roli z przypisanymi użytkownikami (4). Najpierw przypisz ich do innej roli.')
    expect(mockEm.nativeUpdate).not.toHaveBeenCalled()
  })

  it.each([
    ['GET', () => GET(request('GET', null), params)],
    ['PUT', () => PUT(request('PUT', null, { name: 'Renamed' }), params)],
    ['DELETE', () => DELETE(request('DELETE', null), params)],
  ])('%s returns 404 for a role owned by another organization in the same tenant', async (_method, invoke) => {
    const foreignRole = {
      id: ROLE_ID,
      tenantId: TENANT_ID,
      organizationId: FOREIGN_ORGANIZATION_ID,
      name: 'Foreign Reviewer',
      slug: 'foreign-reviewer',
      isDefault: false,
      isSystem: false,
      updatedAt: new Date(CURRENT_VERSION),
    }
    mockEm.findOne.mockImplementation(async (_entity: unknown, where: Record<string, unknown>) => (
      where.organizationId === ORGANIZATION_ID ? null : foreignRole
    ))

    const res = await invoke()

    expect(res.status).toBe(404)
    expect(mockEm.findOne.mock.calls[0][1]).toEqual(expect.objectContaining({
        id: ROLE_ID,
        tenantId: TENANT_ID,
        organizationId: ORGANIZATION_ID,
        deletedAt: null,
      }))
    expect(mockEm.count).not.toHaveBeenCalled()
    expect(mockEm.nativeUpdate).not.toHaveBeenCalled()
  })
})
