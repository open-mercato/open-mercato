/** @jest-environment node */

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const HOME_ORG_ID = '22222222-2222-4222-8222-222222222222'
const ORG_B_ID = '33333333-3333-4333-8333-333333333333'

const mockGetAuthFromRequest = jest.fn()
const mockResolveOrganizationScope = jest.fn()
const mockIsSelectionRejectedByFeatureScope = jest.fn()
const mockExecute = jest.fn()
const mockEm = {
  execute: mockExecute,
  fork: () => ({
    transactional: (run: (em: { execute: typeof mockExecute }) => Promise<unknown>) =>
      run({ execute: mockExecute }),
  }),
}

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuthFromRequest(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (token: string) => (token === 'em' ? mockEm : undefined),
  }),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => mockResolveOrganizationScope(...args),
  isSelectionRejectedByFeatureScope: (...args: unknown[]) => mockIsSelectionRejectedByFeatureScope(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

import { GET as getIdempotency } from '../idempotency/route'
import { withIdempotencyKey } from '../../lib/idempotencyHttp'
import {
  resolveAuthorizedMultiOrgScope,
  resolveAuthorizedSingleOrgScope,
  resolveCommandOrganizationId,
} from '../../lib/authorizedOrgScope'

const translate = (_key: string, fallback?: string) => fallback ?? _key

describe('GET /api/ledger/idempotency authorized organization scope', () => {
  beforeEach(() => {
    jest.resetAllMocks()
    mockIsSelectionRejectedByFeatureScope.mockReturnValue(false)
    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'user-1',
      tenantId: TENANT_ID,
      orgId: HOME_ORG_ID,
    })
    mockExecute
      .mockResolvedValueOnce([{ idempotency_epoch: '1', report_revision: '0', idempotency_key_required: false }])
      .mockResolvedValueOnce([{ today: '2026-12-20' }])
  })

  it('returns 401 when unauthenticated', async () => {
    mockGetAuthFromRequest.mockResolvedValueOnce(null)
    const res = await getIdempotency(new Request('http://localhost/api/ledger/idempotency'))
    expect(res.status).toBe(401)
  })

  it('returns 422 and clears om_selected_org cookie on stale/rejected selection', async () => {
    mockResolveOrganizationScope.mockResolvedValueOnce({
      tenantId: TENANT_ID,
      selectedId: null,
      filterIds: [ORG_B_ID],
      allowedIds: [ORG_B_ID],
      selectionRejected: true,
    })
    const res = await getIdempotency(new Request('http://localhost/api/ledger/idempotency'))
    expect(res.status).toBe(422)
    await expect(res.json()).resolves.toMatchObject({
      error: 'organization_selection_invalid',
      code: 'organization_selection_invalid',
    })
    expect(res.headers.get('set-cookie')).toContain('om_selected_org=;')
    expect(res.headers.get('set-cookie')).toContain('Max-Age=0')
  })

  it('returns 400 organization_scope_required on All organizations or missing selectedId without falling back to auth.orgId', async () => {
    mockResolveOrganizationScope.mockResolvedValueOnce({
      tenantId: TENANT_ID,
      selectedId: null,
      filterIds: [ORG_B_ID],
      allowedIds: [ORG_B_ID],
    })
    const res = await getIdempotency(
      new Request('http://localhost/api/ledger/idempotency', {
        headers: { cookie: 'om_selected_org=__all__' },
      }),
    )
    expect(res.status).toBe(400)
    await expect(res.json()).resolves.toMatchObject({
      error: 'organization_required',
      code: 'organization_scope_required',
    })
  })

  it('returns 403 on explicitly empty organization scope', async () => {
    mockResolveOrganizationScope.mockResolvedValueOnce({
      tenantId: TENANT_ID,
      selectedId: null,
      filterIds: [],
      allowedIds: [],
    })
    const res = await getIdempotency(new Request('http://localhost/api/ledger/idempotency'))
    expect(res.status).toBe(403)
  })

  it('returns 200 for valid selected Org B', async () => {
    mockResolveOrganizationScope.mockResolvedValueOnce({
      tenantId: TENANT_ID,
      selectedId: ORG_B_ID,
      filterIds: [ORG_B_ID],
      allowedIds: [ORG_B_ID],
    })
    const res = await getIdempotency(new Request('http://localhost/api/ledger/idempotency'))
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toMatchObject({
      epoch: '1',
      issueDate: '2026-12-20',
      keyRequired: false,
    })
  })
})

describe('withIdempotencyKey fail-closed organization scope', () => {
  beforeEach(() => {
    jest.resetAllMocks()
    mockIsSelectionRejectedByFeatureScope.mockReturnValue(false)
  })

  it('returns 401 when unauthenticated, and rejects selectionRejected (422, no cookie clear), empty scope (403), missing selectedId (400), and __all__ (400)', async () => {
    const handle = jest.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 201 }))
    const baseCtx = {
      container: { resolve: () => mockEm } as never,
      auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: HOME_ORG_ID, roles: [] },
      selectedOrganizationId: null,
      organizationIds: null,
    }

    const unauthRes = await withIdempotencyKey(
      new Request('http://localhost/api/ledger/accounts', { method: 'POST' }),
      {
        operation: 'ledger.accounts.create',
        ctx: {
          ...baseCtx,
          auth: null,
          organizationScope: null,
        },
        handle,
      },
    )
    expect(unauthRes.status).toBe(401)

    const rejectedRes = await withIdempotencyKey(
      new Request('http://localhost/api/ledger/accounts', { method: 'POST' }),
      {
        operation: 'ledger.accounts.create',
        ctx: {
          ...baseCtx,
          organizationScope: {
            tenantId: null,
            selectedId: null,
            filterIds: [],
            allowedIds: [],
            selectionRejected: true,
          },
        },
        handle,
      },
    )
    expect(rejectedRes.status).toBe(422)
    expect(rejectedRes.headers.get('set-cookie')).toBeNull()

    const emptyRes = await withIdempotencyKey(
      new Request('http://localhost/api/ledger/accounts', { method: 'POST' }),
      {
        operation: 'ledger.accounts.create',
        ctx: {
          ...baseCtx,
          organizationScope: {
            tenantId: TENANT_ID,
            selectedId: null,
            filterIds: [],
            allowedIds: [],
          },
        },
        handle,
      },
    )
    expect(emptyRes.status).toBe(403)

    const missingSelectedRes = await withIdempotencyKey(
      new Request('http://localhost/api/ledger/accounts', { method: 'POST' }),
      {
        operation: 'ledger.accounts.create',
        ctx: {
          ...baseCtx,
          organizationScope: {
            tenantId: TENANT_ID,
            selectedId: null,
            filterIds: [ORG_B_ID],
            allowedIds: [ORG_B_ID],
          },
        },
        handle,
      },
    )
    expect(missingSelectedRes.status).toBe(400)
    await expect(missingSelectedRes.json()).resolves.toMatchObject({ code: 'organization_scope_required' })

    const allRes = await withIdempotencyKey(
      new Request('http://localhost/api/ledger/accounts', {
        method: 'POST',
        headers: { cookie: 'om_selected_org=__all__' },
      }),
      {
        operation: 'ledger.accounts.create',
        ctx: {
          ...baseCtx,
          organizationScope: {
            tenantId: TENANT_ID,
            selectedId: null,
            filterIds: null,
            allowedIds: null,
          },
        },
        handle,
      },
    )
    expect(allRes.status).toBe(400)
    await expect(allRes.json()).resolves.toMatchObject({ code: 'organization_scope_required' })
    expect(handle).not.toHaveBeenCalled()
  })

  it('enforces 428 idempotency_key_required for superadmin without om_selected_org cookie instead of bypassing', async () => {
    const handle = jest.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 201 }))
    mockGetAuthFromRequest.mockResolvedValueOnce({
      sub: 'super-1',
      tenantId: TENANT_ID,
      orgId: HOME_ORG_ID,
      isSuperAdmin: true,
    })
    mockResolveOrganizationScope.mockResolvedValueOnce({
      tenantId: TENANT_ID,
      selectedId: HOME_ORG_ID,
      filterIds: [HOME_ORG_ID],
      allowedIds: null,
    })
    mockExecute.mockResolvedValueOnce([{ idempotency_epoch: '1', report_revision: '0', idempotency_key_required: true }])

    const res = await withIdempotencyKey(
      new Request('http://localhost/api/ledger/accounts', { method: 'POST' }),
      {
        operation: 'ledger.accounts.create',
        ctx: {
          container: { resolve: () => mockEm } as never,
          auth: { sub: 'super-1', tenantId: TENANT_ID, orgId: null, isSuperAdmin: true, roles: [] },
          selectedOrganizationId: null,
          organizationIds: null,
          organizationScope: {
            tenantId: TENANT_ID,
            selectedId: null,
            filterIds: null,
            allowedIds: null,
          },
        },
        handle,
      },
    )

    expect(res.status).toBe(428)
    await expect(res.json()).resolves.toMatchObject({ error: 'idempotency_key_required' })
    expect(handle).not.toHaveBeenCalled()
  })
})

describe('authorizedOrgScope helpers', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockIsSelectionRejectedByFeatureScope.mockReturnValue(false)
  })

  it('never falls back to auth.orgId in resolveCommandOrganizationId', () => {
    expect(
      resolveCommandOrganizationId({
        selectedOrganizationId: null,
        organizationScope: { selectedId: null, tenantId: TENANT_ID, filterIds: null, allowedIds: null },
      }),
    ).toBeNull()
    expect(
      resolveCommandOrganizationId({
        selectedOrganizationId: ORG_B_ID,
        organizationScope: null,
      }),
    ).toBe(ORG_B_ID)
  })

  it('rewrites scopedAuth.orgId to the resolved authorized organization', async () => {
    const single = await resolveAuthorizedSingleOrgScope({
      scope: { tenantId: TENANT_ID, selectedId: ORG_B_ID, filterIds: [ORG_B_ID], allowedIds: [ORG_B_ID] },
      auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: HOME_ORG_ID, roles: [] },
      request: new Request('http://localhost/api/ledger/fiscal-periods/generate', { method: 'POST' }),
      translate,
    })
    expect(single.organizationId).toBe(ORG_B_ID)
    expect(single.scopedAuth.orgId).toBe(ORG_B_ID)
    expect(single.organizationIds).toEqual([ORG_B_ID])

    const multi = await resolveAuthorizedMultiOrgScope({
      scope: { tenantId: TENANT_ID, selectedId: null, filterIds: [ORG_B_ID], allowedIds: [ORG_B_ID] },
      auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: HOME_ORG_ID, roles: [] },
      request: new Request('http://localhost/api/ledger/accounts', { method: 'GET' }),
      translate,
      emptyScopeBehavior: 'empty',
    })
    expect(multi.isEmpty).toBe(false)
    expect(multi.organizationIds).toEqual([ORG_B_ID])
    expect(multi.scopedAuth.orgId).toBeNull()
  })
})
