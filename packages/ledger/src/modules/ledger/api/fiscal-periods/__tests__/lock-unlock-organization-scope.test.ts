/** @jest-environment node */

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const HOME_ORG_ID = '22222222-2222-4222-8222-222222222222'
const ALLOWED_ORG_ID = '33333333-3333-4333-8333-333333333333'
const PERIOD_ID = '44444444-4444-4444-8444-444444444444'

const mockGetAuthFromRequest = jest.fn()
const mockResolveOrganizationScope = jest.fn()
const mockIsSelectionRejectedByFeatureScope = jest.fn()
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
  isSelectionRejectedByFeatureScope: (...args: unknown[]) => mockIsSelectionRejectedByFeatureScope(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({ translate: (_key: string, fallback?: string) => fallback ?? _key })),
}))

jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: (...args: unknown[]) => mockRunRouteMutationGuards(...args),
}))

import { POST as lockPost } from '../[id]/lock/route'
import { POST as unlockPost } from '../[id]/unlock/route'

describe('ledger fiscal-periods lock/unlock authorized organization scope', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockIsSelectionRejectedByFeatureScope.mockReturnValue(false)
    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'user-1',
      tenantId: TENANT_ID,
      orgId: HOME_ORG_ID,
      features: ['ledger.periods.manage'],
    })
    mockRunRouteMutationGuards.mockResolvedValue({ ok: true, runAfterSuccess: jest.fn(async () => {}) })
    mockExecute.mockResolvedValue({ result: { id: PERIOD_ID, isLocked: true, updatedAt: '2026-01-01T00:00:00.000Z' } })
  })

  it('rejects unauthenticated requests with 401', async () => {
    mockGetAuthFromRequest.mockResolvedValue(null)
    const lockRes = await lockPost(
      new Request(`http://localhost/api/ledger/fiscal-periods/${PERIOD_ID}/lock`, { method: 'POST' }),
      { params: Promise.resolve({ id: PERIOD_ID }) },
    )
    const unlockRes = await unlockPost(
      new Request(`http://localhost/api/ledger/fiscal-periods/${PERIOD_ID}/unlock`, { method: 'POST' }),
      { params: Promise.resolve({ id: PERIOD_ID }) },
    )
    expect(lockRes.status).toBe(401)
    expect(unlockRes.status).toBe(401)
    expect(mockExecute).not.toHaveBeenCalled()
  })

  it('returns 400 organization_scope_required when role is limited to org B and nothing is selected, without falling back to home org A', async () => {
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

    expect(lockRes.status).toBe(400)
    await expect(lockRes.json()).resolves.toMatchObject({ code: 'organization_scope_required' })
    expect(unlockRes.status).toBe(400)
    await expect(unlockRes.json()).resolves.toMatchObject({ code: 'organization_scope_required' })
    expect(mockRunRouteMutationGuards).not.toHaveBeenCalled()
    expect(mockExecute).not.toHaveBeenCalled()
  })

  it('returns 400 organization_scope_required when __all__ is selected (even for superadmin)', async () => {
    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'super-1',
      tenantId: TENANT_ID,
      orgId: HOME_ORG_ID,
      isSuperAdmin: true,
    })
    mockResolveOrganizationScope.mockResolvedValue({
      tenantId: TENANT_ID,
      selectedId: null,
      filterIds: null,
      allowedIds: null,
    })

    const lockRes = await lockPost(
      new Request(`http://localhost/api/ledger/fiscal-periods/${PERIOD_ID}/lock`, {
        method: 'POST',
        headers: { cookie: 'om_selected_org=__all__' },
      }),
      { params: Promise.resolve({ id: PERIOD_ID }) },
    )
    const unlockRes = await unlockPost(
      new Request(`http://localhost/api/ledger/fiscal-periods/${PERIOD_ID}/unlock`, {
        method: 'POST',
        headers: { cookie: 'om_selected_org=__all__' },
      }),
      { params: Promise.resolve({ id: PERIOD_ID }) },
    )

    expect(lockRes.status).toBe(400)
    await expect(lockRes.json()).resolves.toMatchObject({ code: 'organization_scope_required' })
    expect(unlockRes.status).toBe(400)
    await expect(unlockRes.json()).resolves.toMatchObject({ code: 'organization_scope_required' })
    expect(mockExecute).not.toHaveBeenCalled()
  })

  it('returns 422 organization_selection_invalid without clearing cookie when selection is rejected', async () => {
    mockResolveOrganizationScope.mockResolvedValue({
      tenantId: TENANT_ID,
      selectedId: null,
      filterIds: [ALLOWED_ORG_ID],
      allowedIds: [ALLOWED_ORG_ID],
      selectionRejected: true,
    })

    const lockRes = await lockPost(
      new Request(`http://localhost/api/ledger/fiscal-periods/${PERIOD_ID}/lock`, { method: 'POST' }),
      { params: Promise.resolve({ id: PERIOD_ID }) },
    )
    expect(lockRes.status).toBe(422)
    await expect(lockRes.json()).resolves.toMatchObject({ code: 'organization_selection_invalid' })
    expect(lockRes.headers.get('set-cookie')).toBeNull()
    expect(mockExecute).not.toHaveBeenCalled()
  })

  it('returns 403 when organization scope is explicitly empty', async () => {
    mockResolveOrganizationScope.mockResolvedValue({
      tenantId: TENANT_ID,
      selectedId: null,
      filterIds: [],
      allowedIds: [],
    })

    const lockRes = await lockPost(
      new Request(`http://localhost/api/ledger/fiscal-periods/${PERIOD_ID}/lock`, { method: 'POST' }),
      { params: Promise.resolve({ id: PERIOD_ID }) },
    )
    expect(lockRes.status).toBe(403)
    expect(mockExecute).not.toHaveBeenCalled()
  })

  it('allows selected org B with rewritten scopedAuth and allows superadmin home org default only without cookie', async () => {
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
      expect.objectContaining({
        input: { id: PERIOD_ID, organizationId: ALLOWED_ORG_ID, tenantId: TENANT_ID },
        ctx: expect.objectContaining({
          auth: expect.objectContaining({ orgId: ALLOWED_ORG_ID, tenantId: TENANT_ID }),
          selectedOrganizationId: ALLOWED_ORG_ID,
          organizationIds: [ALLOWED_ORG_ID],
        }),
      }),
    )

    mockGetAuthFromRequest.mockResolvedValueOnce({
      sub: 'super-1',
      tenantId: TENANT_ID,
      orgId: HOME_ORG_ID,
      isSuperAdmin: true,
    })
    mockResolveOrganizationScope
      .mockResolvedValueOnce({
        tenantId: TENANT_ID,
        selectedId: null,
        filterIds: null,
        allowedIds: null,
      })
      .mockResolvedValueOnce({
        tenantId: TENANT_ID,
        selectedId: HOME_ORG_ID,
        filterIds: [HOME_ORG_ID],
        allowedIds: null,
      })
    const unlockRes = await unlockPost(
      new Request(`http://localhost/api/ledger/fiscal-periods/${PERIOD_ID}/unlock`, { method: 'POST' }),
      { params: Promise.resolve({ id: PERIOD_ID }) },
    )
    expect(unlockRes.status).toBe(200)
    expect(mockExecute).toHaveBeenLastCalledWith(
      'ledger.unlockFiscalPeriod',
      expect.objectContaining({
        input: { id: PERIOD_ID, organizationId: HOME_ORG_ID, tenantId: TENANT_ID },
        ctx: expect.objectContaining({
          auth: expect.objectContaining({ orgId: HOME_ORG_ID, tenantId: TENANT_ID }),
          selectedOrganizationId: HOME_ORG_ID,
          organizationIds: [HOME_ORG_ID],
        }),
      }),
    )
  })
})
