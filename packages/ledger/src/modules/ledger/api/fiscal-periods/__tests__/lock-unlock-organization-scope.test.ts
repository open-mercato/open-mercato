/** @jest-environment node */

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const HOME_ORG_ID = '22222222-2222-4222-8222-222222222222'
const ALLOWED_ORG_ID = '33333333-3333-4333-8333-333333333333'
const PERIOD_ID = '44444444-4444-4444-8444-444444444444'

const mockGetAuthFromRequest = jest.fn()
const mockResolveOrganizationScope = jest.fn()
const mockRunRouteMutationGuards = jest.fn()
const mockExecute = jest.fn()

const mockContainer = {
  resolve: jest.fn((token: string) => {
    if (token === 'commandBus') return { execute: mockExecute }
    return undefined
  }),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuthFromRequest(...args),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => mockResolveOrganizationScope(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({ translate: (_key: string, fallback?: string) => fallback ?? _key })),
}))

jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: (...args: unknown[]) => mockRunRouteMutationGuards(...args),
}))

import { POST as lockPost } from '../[id]/lock/route'
import { POST as unlockPost } from '../[id]/unlock/route'

describe('ledger fiscal-periods lock/unlock organization scope (#13898)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'user-1',
      tenantId: TENANT_ID,
      orgId: HOME_ORG_ID,
      features: ['ledger.periods.manage'],
    })
    mockRunRouteMutationGuards.mockResolvedValue({ ok: true, runAfterSuccess: jest.fn(async () => {}) })
    mockExecute.mockResolvedValue({ result: { id: PERIOD_ID, isLocked: true, updatedAt: '2026-01-01T00:00:00.000Z' } })
  })

  it('denies home org A with 403 on lock and unlock when role is limited to org B and nothing is selected', async () => {
    mockResolveOrganizationScope.mockResolvedValue({
      tenantId: TENANT_ID,
      selectedId: null,
      filterIds: [ALLOWED_ORG_ID],
      allowedIds: [ALLOWED_ORG_ID],
    })

    const lockRes = await lockPost(
      new Request(`http://localhost/api/ledger/fiscal-periods/${PERIOD_ID}/lock`, { method: 'POST' }),
      { params: Promise.resolve({ id: PERIOD_ID }) },
    )
    const unlockRes = await unlockPost(
      new Request(`http://localhost/api/ledger/fiscal-periods/${PERIOD_ID}/unlock`, { method: 'POST' }),
      { params: Promise.resolve({ id: PERIOD_ID }) },
    )

    expect(lockRes.status).toBe(403)
    expect(unlockRes.status).toBe(403)
    expect(mockRunRouteMutationGuards).not.toHaveBeenCalled()
    expect(mockExecute).not.toHaveBeenCalled()
  })

  it('allows selected org B and preserves unrestricted home org A', async () => {
    mockResolveOrganizationScope.mockResolvedValueOnce({
      tenantId: TENANT_ID,
      selectedId: ALLOWED_ORG_ID,
      filterIds: [ALLOWED_ORG_ID],
      allowedIds: [ALLOWED_ORG_ID],
    })
    const lockRes = await lockPost(
      new Request(`http://localhost/api/ledger/fiscal-periods/${PERIOD_ID}/lock`, { method: 'POST' }),
      { params: Promise.resolve({ id: PERIOD_ID }) },
    )
    expect(lockRes.status).toBe(200)
    expect(mockExecute).toHaveBeenCalledWith(
      'ledger.lockFiscalPeriod',
      expect.objectContaining({ input: { id: PERIOD_ID, organizationId: ALLOWED_ORG_ID, tenantId: TENANT_ID } }),
    )

    mockResolveOrganizationScope.mockResolvedValueOnce({
      tenantId: TENANT_ID,
      selectedId: null,
      filterIds: null,
      allowedIds: null,
    })
    const unlockRes = await unlockPost(
      new Request(`http://localhost/api/ledger/fiscal-periods/${PERIOD_ID}/unlock`, { method: 'POST' }),
      { params: Promise.resolve({ id: PERIOD_ID }) },
    )
    expect(unlockRes.status).toBe(200)
    expect(mockExecute).toHaveBeenLastCalledWith(
      'ledger.unlockFiscalPeriod',
      expect.objectContaining({ input: { id: PERIOD_ID, organizationId: HOME_ORG_ID, tenantId: TENANT_ID } }),
    )
  })
})
