/**
 * @jest-environment node
 */

const mockGetAuthFromRequest = jest.fn()
const mockResolveOrganizationScope = jest.fn()
const mockUserHasAllFeatures = jest.fn()
const mockReadScopeState = jest.fn()
const mockReadSnapshotUtcDay = jest.fn()
const mockTransactional = jest.fn(async (run: (em: unknown) => Promise<unknown>) => run({}))

const mockContainer = {
  resolve: (name: string) => {
    if (name === 'rbacService') return { userHasAllFeatures: mockUserHasAllFeatures }
    if (name === 'em') return { fork: () => ({ transactional: mockTransactional }) }
    return undefined
  },
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))
jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn((req: Request) => mockGetAuthFromRequest(req)),
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn((args: unknown) => mockResolveOrganizationScope(args)),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({ translate: (key: string, fallback?: string) => fallback ?? key })),
}))
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({ getTelemetryRuntime: () => ({ reportError: jest.fn() }) }))
jest.mock('@open-mercato/shared/lib/logger', () => {
  const logger = { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() }
  return { createLogger: () => ({ ...logger, child: () => logger }) }
})
jest.mock('../../../lib/scopeState', () => ({ readScopeState: (...args: unknown[]) => mockReadScopeState(...args) }))
jest.mock('../../../lib/accountBalances', () => ({ readSnapshotUtcDay: (...args: unknown[]) => mockReadSnapshotUtcDay(...args) }))

type RouteModule = typeof import('../route')
let route: RouteModule

beforeAll(async () => {
  route = await import('../route')
})

function grant(features: string[]) {
  mockUserHasAllFeatures.mockImplementation(async (_userId: string, required: string[]) =>
    required.every((feature) => features.includes(feature)),
  )
}

beforeEach(() => {
  jest.clearAllMocks()
  mockGetAuthFromRequest.mockResolvedValue({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-home' })
  mockResolveOrganizationScope.mockResolvedValue({ tenantId: 'tenant-1', selectedId: 'org-a', filterIds: ['org-a'] })
  mockReadScopeState.mockResolvedValue({ idempotencyEpoch: 'e1', idempotencyKeyRequired: false })
  mockReadSnapshotUtcDay.mockResolvedValue('2026-12-02')
})

const get = () => route.GET(new Request('http://localhost/api/ledger/idempotency'))

describe('GET /api/ledger/idempotency access', () => {
  it('requires a session but no single feature in metadata (the handler checks either feature)', () => {
    expect(route.metadata.GET).toEqual({ requireAuth: true })
  })

  it('serves key parameters with ledger.accounts.manage', async () => {
    grant(['ledger.accounts.manage'])
    const response = await get()
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({ epoch: 'e1', issueDate: '2026-12-02' })
  })

  it('serves key parameters with ledger.entries.post only, so the manual entry form can send a key', async () => {
    grant(['ledger.entries.post'])
    const response = await get()
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({ epoch: 'e1' })
  })

  it('refuses a user with neither feature and reads nothing', async () => {
    grant(['ledger.entries.view', 'ledger.accounts.view'])
    const response = await get()
    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toMatchObject({ error: 'forbidden' })
    expect(mockReadScopeState).not.toHaveBeenCalled()
  })

  it('checks the features in the selected organization', async () => {
    grant(['ledger.entries.post'])
    await get()
    expect(mockUserHasAllFeatures).toHaveBeenCalledWith('user-1', expect.any(Array), { tenantId: 'tenant-1', organizationId: 'org-a' })
  })

  it('still answers 400 without a single selected organization', async () => {
    grant(['ledger.entries.post'])
    mockResolveOrganizationScope.mockResolvedValue({ tenantId: 'tenant-1', selectedId: null, filterIds: ['org-a', 'org-b'] })
    const response = await get()
    expect(response.status).toBe(400)
  })
})

export {}
