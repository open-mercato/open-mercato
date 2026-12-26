/** @jest-environment node */
import { CommandBus } from '@open-mercato/shared/lib/commands'
import '@open-mercato/core/modules/customer_accounts/commands'

import { DELETE } from '../[id]'

const TENANT_ID = '123e4567-e89b-12d3-a456-426614174001'
const ROLE_ID = '123e4567-e89b-12d3-a456-426614174080'

const mockGetAuthFromRequest = jest.fn()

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
  resolveOrganizationScopeForRequest: async ({ auth }: { auth: { orgId: string; tenantId: string } }) => ({
    selectedId: auth.orgId,
    tenantId: auth.tenantId,
  }),
}))

function deleteRequest() {
  return new Request(`http://localhost/api/customer_accounts/admin/roles/${ROLE_ID}`, {
    method: 'DELETE',
    headers: { 'content-type': 'application/json' },
  })
}

const params = { params: { id: ROLE_ID } }

describe('customer_accounts admin role deletion (#3556)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    delete process.env.OM_OPTIMISTIC_LOCK
    mockGetAuthFromRequest.mockResolvedValue({ sub: 'user-1', tenantId: TENANT_ID, orgId: 'org-1' })
    mockEm.count.mockResolvedValue(0)
  })

  it('soft-deletes a seeded system role once it has no dependents', async () => {
    mockEm.findOne.mockResolvedValue({
      id: ROLE_ID,
      name: 'Viewer',
      slug: 'viewer',
      isSystem: true,
      isDefault: false,
      updatedAt: null,
    })
    const res = await DELETE(deleteRequest(), params)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.ok).toBe(true)
    expect(mockEm.nativeUpdate).toHaveBeenCalledTimes(2)
  })

  it('blocks deleting the default role and guides the admin to reassign it first', async () => {
    mockEm.findOne.mockResolvedValue({
      id: ROLE_ID,
      name: 'Buyer',
      slug: 'buyer',
      isSystem: true,
      isDefault: true,
      updatedAt: null,
    })
    const res = await DELETE(deleteRequest(), params)
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.ok).toBe(false)
    expect(body.error).toMatch(/default role/i)
    expect(mockEm.nativeUpdate).not.toHaveBeenCalled()
  })

  it('blocks deleting a role that still has assigned users', async () => {
    mockEm.findOne.mockResolvedValue({
      id: ROLE_ID,
      name: 'Reviewer',
      slug: 'reviewer',
      isSystem: false,
      isDefault: false,
      updatedAt: null,
    })
    mockEm.count.mockResolvedValue(2)
    const res = await DELETE(deleteRequest(), params)
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.ok).toBe(false)
    expect(body.error).toMatch(/assigned user/i)
    expect(mockEm.nativeUpdate).not.toHaveBeenCalled()
  })

  it('waits for an in-flight assignment before deciding whether the role has holders (#8736)', async () => {
    let releaseAssignment!: () => void
    const assignment = new Promise<void>((resolve) => { releaseAssignment = resolve })
    const role = { id: ROLE_ID, name: 'Viewer', slug: 'viewer', isDefault: false, updatedAt: null }
    mockEm.findOne.mockImplementation(async (_entity: unknown, _where: unknown, options?: { lockMode?: number }) => {
      if (options?.lockMode) await assignment
      return role
    })
    const deletion = DELETE(deleteRequest(), params)
    try {
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(mockEm.count).not.toHaveBeenCalled()
      expect(mockEm.nativeUpdate).not.toHaveBeenCalled()
      mockEm.count.mockResolvedValue(1)
    } finally {
      releaseAssignment()
    }
    const response = await deletion
    expect(response.status).toBe(400)
    expect(mockEm.nativeUpdate).not.toHaveBeenCalled()
  })

})
