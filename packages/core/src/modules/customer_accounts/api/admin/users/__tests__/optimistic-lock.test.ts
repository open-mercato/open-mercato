/** @jest-environment node */
jest.mock('../../../../lib/customer-reference-lock', () => ({
  lockPortalCustomerReferences: jest.fn(async () => undefined),
  lockStoredPortalUserReferences: jest.fn(async () => undefined),
}))

import { CommandBus } from '@open-mercato/shared/lib/commands'
import '@open-mercato/core/modules/customer_accounts/commands'

import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { CustomerUser } from '@open-mercato/core/modules/customer_accounts/data/entities'
import { CustomerEntity } from '@open-mercato/core/modules/customers/data/entities'
import { GET, PUT, DELETE } from '../[id]'

const TENANT_ID = '123e4567-e89b-12d3-a456-426614174001'
const USER_ID = '123e4567-e89b-12d3-a456-426614174070'
const CURRENT_VERSION = '2026-06-01T10:00:00.000Z'
const STALE_VERSION = '2026-06-01T09:00:00.000Z'
const COMPANY_ID = '11111111-1111-4111-8111-111111111111'
const PERSON_ID = '22222222-2222-4222-8222-222222222222'
const NEW_LINK_ID = '33333333-3333-4333-8333-333333333333'

const mockGetAuthFromRequest = jest.fn()
const mockFindOneWithDecryption = jest.fn()
const mockFindWithDecryption = jest.fn()
const mockFindMetadata = jest.fn()

const mockEm = {
  transactional: jest.fn(async <Result>(work: (manager: typeof mockEm) => Promise<Result>): Promise<Result> => work(mockEm)),
  getMetadata: () => ({ find: mockFindMetadata }),
  nativeUpdate: jest.fn(async (_entity: unknown, _where: unknown, _updates: Record<string, unknown>) => 1),
  nativeDelete: jest.fn(async () => undefined),
  create: jest.fn(() => ({})),
  persist: jest.fn().mockReturnThis(),
  flush: jest.fn(async () => undefined),
}

const mockRbacService = { userHasAllFeatures: jest.fn(async () => true) }
const mockCustomerRbacService = { invalidateUserCache: jest.fn(async () => undefined) }
const mockCustomerUserService = {
  softDelete: jest.fn(async () => undefined),
}
const mockCustomerSessionService = { revokeAllUserSessions: jest.fn(async () => undefined) }

const mockServiceFactories = new Map<string, () => unknown>([
  ['em', () => mockEm],
  ['commandBus', () => new CommandBus()],
  ['rbacService', () => mockRbacService],
  ['customerRbacService', () => mockCustomerRbacService],
  ['customerUserService', () => mockCustomerUserService],
  ['customerSessionService', () => mockCustomerSessionService],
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

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn((...args: unknown[]) => mockFindOneWithDecryption(...args)),
  findWithDecryption: jest.fn((...args: unknown[]) => mockFindWithDecryption(...args)),
}))

jest.mock('@open-mercato/core/modules/customer_accounts/events', () => ({
  emitCustomerAccountsEvent: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(async () => ({
    selectedId: null,
    filterIds: null,
    allowedIds: null,
    tenantId: TENANT_ID,
  })),
}))

function request(method: string, headerVersion: string | null, body?: unknown) {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (headerVersion) headers[OPTIMISTIC_LOCK_HEADER_NAME] = headerVersion
  return new Request(`http://localhost/api/customer_accounts/admin/users/${USER_ID}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
}

const params = { params: { id: USER_ID } }

describe('customer_accounts admin user optimistic locking', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    delete process.env.OM_OPTIMISTIC_LOCK
    mockGetAuthFromRequest.mockResolvedValue({ sub: 'user-1', tenantId: TENANT_ID, orgId: 'org-1' })
    mockFindOneWithDecryption.mockResolvedValue({ id: USER_ID, tenantId: TENANT_ID, organizationId: 'org-1', email: 'a@b.com', updatedAt: new Date(CURRENT_VERSION) })
    mockFindWithDecryption.mockResolvedValue([])
  })

  it('PUT returns 409 with the structured conflict body when the expected version is stale', async () => {
    const res = await PUT(request('PUT', STALE_VERSION, { displayName: 'X' }), params)
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.code).toBe('optimistic_lock_conflict')
    expect(body.currentUpdatedAt).toBe(CURRENT_VERSION)
    expect(mockEm.nativeUpdate).not.toHaveBeenCalled()
  })

  it('PUT succeeds and bumps updated_at when the expected version matches', async () => {
    const res = await PUT(request('PUT', CURRENT_VERSION, { displayName: 'X' }), params)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.ok).toBe(true)
    expect(typeof body.updatedAt).toBe('string')
    expect(mockEm.nativeUpdate).toHaveBeenCalled()
    const updates = mockEm.nativeUpdate.mock.calls[0][2] as Record<string, unknown>
    expect(updates.updatedAt).toBeInstanceOf(Date)
  })

  it('PUT never writes the encrypted display_name through nativeUpdate (#3837)', async () => {
    const res = await PUT(request('PUT', CURRENT_VERSION, { displayName: 'X' }), params)
    expect(res.status).toBe(200)
    const updates = mockEm.nativeUpdate.mock.calls[0][2] as Record<string, unknown>
    expect(updates.displayName).toBeUndefined()
    const managedUser = await mockFindOneWithDecryption.mock.results[0].value
    expect(managedUser.displayName).toBe('X')
    expect(mockEm.flush).toHaveBeenCalledTimes(1)
  })

  it('PUT skips the profile flush when no display name is submitted', async () => {
    const res = await PUT(request('PUT', CURRENT_VERSION, { isActive: false }), params)
    expect(res.status).toBe(200)
    expect(mockEm.flush).not.toHaveBeenCalled()
  })

  it('PUT is a no-op (no 409) when the client sends no expected-version header (strictly additive)', async () => {
    const res = await PUT(request('PUT', null, { displayName: 'X' }), params)
    expect(res.status).toBe(200)
    expect(mockEm.nativeUpdate).toHaveBeenCalled()
  })

  describe('never-updated record (null updated_at)', () => {
    const CREATED_AT = '2026-05-01T08:00:00.000Z'

    it('GET reports the creation time as the version so the client can send it back', async () => {
      mockFindOneWithDecryption.mockResolvedValue({
        id: USER_ID,
        email: 'a@b.com',
        organizationId: 'org-2',
        createdAt: new Date(CREATED_AT),
        updatedAt: null,
      })
      const res = await GET(request('GET', null), params)
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(new Date(body.updatedAt).toISOString()).toBe(CREATED_AT)
      expect(body.organizationId).toBe('org-2')
    })

    it('PUT refuses a first-save form after another admin already saved the record', async () => {
      mockFindOneWithDecryption.mockResolvedValue({
        id: USER_ID,
        tenantId: TENANT_ID,
        organizationId: 'org-1',
        email: 'a@b.com',
        createdAt: new Date(CREATED_AT),
        updatedAt: new Date(CURRENT_VERSION),
      })
      const res = await PUT(request('PUT', CREATED_AT, { displayName: 'X' }), params)
      expect(res.status).toBe(409)
      expect(mockEm.flush).not.toHaveBeenCalled()
      expect(mockEm.nativeUpdate).not.toHaveBeenCalled()
    })

    it('PUT accepts the creation-time version while the record is still unchanged', async () => {
      mockFindOneWithDecryption.mockResolvedValue({
        id: USER_ID,
        tenantId: TENANT_ID,
        organizationId: 'org-1',
        email: 'a@b.com',
        createdAt: new Date(CREATED_AT),
        updatedAt: null,
      })
      const res = await PUT(request('PUT', CREATED_AT, { isActive: false }), params)
      expect(res.status).toBe(200)
      expect(mockEm.nativeUpdate).toHaveBeenCalled()
    })
  })

  it('DELETE returns 409 when the expected version is stale', async () => {
    const res = await DELETE(request('DELETE', STALE_VERSION), params)
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.code).toBe('optimistic_lock_conflict')
  })

  it('GET exposes the creation timestamp as updatedAt for a legacy unedited user', async () => {
    mockFindOneWithDecryption.mockResolvedValueOnce({
      id: USER_ID,
      tenantId: TENANT_ID,
      organizationId: 'org-1',
      email: 'legacy@example.com',
      displayName: 'Legacy User',
      isActive: true,
      createdAt: new Date(CURRENT_VERSION),
      updatedAt: null,
    })

    const res = await GET(request('GET', null), params)
    expect(res.status).toBe(200)
    expect((await res.json()).updatedAt).toBe(CURRENT_VERSION)
  })

  it.each([
    ['PUT', () => PUT(request('PUT', STALE_VERSION, { displayName: 'Stale' }), params)],
    ['DELETE', () => DELETE(request('DELETE', STALE_VERSION), params)],
  ])('%s rejects a stale creation-time version before the first edit when updatedAt is null', async (_method, invoke) => {
    mockFindOneWithDecryption.mockResolvedValue({
      id: USER_ID,
      tenantId: TENANT_ID,
      organizationId: 'org-1',
      email: 'legacy@example.com',
      createdAt: new Date(CURRENT_VERSION),
      updatedAt: null,
    })

    const res = await invoke()
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.code).toBe('optimistic_lock_conflict')
    expect(body.currentUpdatedAt).toBe(CURRENT_VERSION)
    expect(mockEm.nativeUpdate).not.toHaveBeenCalled()
    expect(mockCustomerUserService.softDelete).not.toHaveBeenCalled()
  })

  it('PUT accepts a matching legacy creation version and advances updatedAt monotonically', async () => {
    const createdAt = new Date(CURRENT_VERSION)
    mockFindOneWithDecryption.mockResolvedValue({
      id: USER_ID,
      tenantId: TENANT_ID,
      organizationId: 'org-1',
      email: 'legacy@example.com',
      createdAt,
      updatedAt: null,
    })
    const clock = jest.spyOn(Date, 'now').mockReturnValue(createdAt.getTime())
    try {
      const res = await PUT(request('PUT', CURRENT_VERSION, { displayName: 'Fresh' }), params)
      expect(res.status).toBe(200)
      expect((await res.json()).updatedAt).toBe(new Date(createdAt.getTime() + 1).toISOString())
    } finally {
      clock.mockRestore()
    }
  })
})

describe('customer_accounts admin user CRM links', () => {
  const storedLinks = { customerEntityId: COMPANY_ID, personEntityId: PERSON_ID }
  const user = {
    id: USER_ID,
    email: 'buyer@example.test',
    tenantId: TENANT_ID,
    organizationId: 'org-1',
    updatedAt: new Date(CURRENT_VERSION),
    ...storedLinks,
  }

  beforeEach(() => {
    jest.clearAllMocks()
    delete process.env.OM_OPTIMISTIC_LOCK
    mockGetAuthFromRequest.mockResolvedValue({ sub: 'user-1', tenantId: TENANT_ID, orgId: user.organizationId })
    mockFindOneWithDecryption.mockImplementation(async (_em: unknown, entity: unknown) => entity === CustomerUser ? user : null)
    mockFindMetadata.mockReturnValue(undefined)
  })

  it('saves a display name while retaining both stored CRM links when customers is disabled', async () => {
    const res = await PUT(request('PUT', CURRENT_VERSION, { ...storedLinks, displayName: 'Buyer' }), params)

    expect(res.status).toBe(200)
    expect(mockFindOneWithDecryption.mock.calls.map(([, entity]) => entity)).toEqual([CustomerUser, CustomerUser])
    expect(user).toMatchObject({ displayName: 'Buyer' })
    expect(mockEm.flush).toHaveBeenCalledTimes(1)
    expect(mockEm.nativeUpdate).toHaveBeenCalledWith(
      CustomerUser,
      { id: USER_ID, tenantId: TENANT_ID, organizationId: user.organizationId },
      { updatedAt: expect.any(Date) },
    )
  })

  it.each([
    ['customerEntityId', 'Company not found'],
    ['personEntityId', 'Person not found'],
  ] as const)('rejects a changed %s when customers is disabled', async (field, error) => {
    const res = await PUT(request('PUT', CURRENT_VERSION, { ...storedLinks, [field]: NEW_LINK_ID }), params)

    expect(res.status).toBe(400)
    await expect(res.json()).resolves.toEqual({ ok: false, error })
    expect(mockFindOneWithDecryption.mock.calls.map(([, entity]) => entity)).toEqual([CustomerUser, CustomerUser])
    expect(mockEm.nativeUpdate).not.toHaveBeenCalled()
  })

  it('allows explicit unlinking when customers is disabled', async () => {
    const unlinked = { customerEntityId: null, personEntityId: null }
    const res = await PUT(request('PUT', CURRENT_VERSION, unlinked), params)

    expect(res.status).toBe(200)
    expect(mockEm.nativeUpdate).toHaveBeenCalledWith(
      CustomerUser,
      { id: USER_ID, tenantId: TENANT_ID, organizationId: user.organizationId },
      { ...unlinked, updatedAt: expect.any(Date) },
    )
  })

  it.each([
    ['customerEntityId', 'company', 'Company not found'],
    ['personEntityId', 'person', 'Person not found'],
  ] as const)('validates a resubmitted %s within the caller scope when customers is enabled', async (field, kind, error) => {
    mockFindMetadata.mockImplementation((entity: unknown) => entity === CustomerEntity ? { class: entity } : undefined)

    const res = await PUT(request('PUT', CURRENT_VERSION, { [field]: storedLinks[field] }), params)

    expect(res.status).toBe(400)
    await expect(res.json()).resolves.toEqual({ ok: false, error })
    expect(mockFindOneWithDecryption).toHaveBeenCalledWith(
      mockEm,
      CustomerEntity,
      {
        id: storedLinks[field],
        tenantId: TENANT_ID,
        organizationId: user.organizationId,
        kind,
        deletedAt: null,
      },
      undefined,
      { tenantId: TENANT_ID, organizationId: user.organizationId },
    )
    expect(mockEm.nativeUpdate).not.toHaveBeenCalled()
  })
})
