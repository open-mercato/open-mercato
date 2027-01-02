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
  resolveCrudWriteOrganizationScope,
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

  it('enforces 428 idempotency_key_required for superadmin without om_selected_org cookie using ctx.auth actorOrgId without re-resolving auth', async () => {
    const handle = jest.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 201 }))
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
          auth: { sub: 'super-1', tenantId: TENANT_ID, orgId: null, actorOrgId: HOME_ORG_ID, isSuperAdmin: true, roles: [] },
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
    expect(mockGetAuthFromRequest).not.toHaveBeenCalled()
    expect(handle).not.toHaveBeenCalled()
  })

  it('allows keyed superadmin create without om_selected_org cookie and refuses explicit __all__ even with actorOrgId', async () => {
    const handle = jest.fn(async () => new Response(JSON.stringify({ id: 'created-1' }), { status: 201 }))
    mockResolveOrganizationScope.mockResolvedValueOnce({
      tenantId: TENANT_ID,
      selectedId: HOME_ORG_ID,
      filterIds: [HOME_ORG_ID],
      allowedIds: null,
    })
    mockExecute
      .mockResolvedValueOnce([{ idempotency_epoch: '1', report_revision: '0', idempotency_key_required: true }])
      .mockResolvedValueOnce([{ today: '2026-12-20' }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 'receipt-1' }])
      .mockResolvedValueOnce([{ status: 'completed' }])

    const superadminCtx = {
      container: { resolve: () => mockEm } as never,
      auth: { sub: 'super-1', tenantId: TENANT_ID, orgId: null, actorOrgId: HOME_ORG_ID, isSuperAdmin: true, roles: [] },
      selectedOrganizationId: null,
      organizationIds: null,
      organizationScope: {
        tenantId: TENANT_ID,
        selectedId: null,
        filterIds: null,
        allowedIds: null,
      },
    }

    const keyedRes = await withIdempotencyKey(
      new Request('http://localhost/api/ledger/accounts', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'Idempotency-Key': '1.2026-12-20.AbCdEfGhIjKlMnOpQrStUv',
        },
        body: JSON.stringify({ number: '101' }),
      }),
      {
        operation: 'ledger.accounts.create',
        ctx: superadminCtx,
        handle,
      },
    )

    expect(keyedRes.status).toBe(201)
    expect(handle).toHaveBeenCalledTimes(1)
    expect(mockGetAuthFromRequest).not.toHaveBeenCalled()

    const explicitAllRes = await withIdempotencyKey(
      new Request('http://localhost/api/ledger/accounts', {
        method: 'POST',
        headers: { cookie: 'om_selected_org=__all__' },
      }),
      {
        operation: 'ledger.accounts.create',
        ctx: superadminCtx,
        handle,
      },
    )
    expect(explicitAllRes.status).toBe(400)
    await expect(explicitAllRes.json()).resolves.toMatchObject({ code: 'organization_scope_required' })
    expect(mockGetAuthFromRequest).not.toHaveBeenCalled()
  })

  it('refuses cross-tenant superadmin without om_selected_org cookie even when actorOrgId is present', async () => {
    const handle = jest.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 201 }))
    const otherTenantId = '99999999-9999-4999-8999-999999999999'

    const res = await withIdempotencyKey(
      new Request('http://localhost/api/ledger/accounts', { method: 'POST' }),
      {
        operation: 'ledger.accounts.create',
        ctx: {
          container: { resolve: () => mockEm } as never,
          auth: {
            sub: 'super-1',
            tenantId: otherTenantId,
            orgId: null,
            actorTenantId: TENANT_ID,
            actorOrgId: HOME_ORG_ID,
            isSuperAdmin: true,
            roles: [],
          },
          selectedOrganizationId: null,
          organizationIds: null,
          organizationScope: {
            tenantId: otherTenantId,
            selectedId: null,
            filterIds: null,
            allowedIds: null,
          },
        },
        handle,
      },
    )

    expect(res.status).toBe(400)
    await expect(res.json()).resolves.toMatchObject({ code: 'organization_scope_required' })
    expect(mockGetAuthFromRequest).not.toHaveBeenCalled()
    expect(mockResolveOrganizationScope).not.toHaveBeenCalled()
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

  it('resolves superadmin home org in resolveCrudWriteOrganizationScope via ctx.auth actorOrgId without calling getAuthFromRequest', async () => {
    mockResolveOrganizationScope.mockResolvedValueOnce({
      tenantId: TENANT_ID,
      selectedId: HOME_ORG_ID,
      filterIds: [HOME_ORG_ID],
      allowedIds: null,
    })

    const resolved = await resolveCrudWriteOrganizationScope(
      {
        container: { resolve: () => mockEm } as never,
        auth: { sub: 'super-1', tenantId: TENANT_ID, orgId: null, actorOrgId: HOME_ORG_ID, isSuperAdmin: true, roles: [] },
        selectedOrganizationId: null,
        organizationIds: null,
        organizationScope: {
          tenantId: TENANT_ID,
          selectedId: null,
          filterIds: null,
          allowedIds: null,
        },
        request: new Request('http://localhost/api/ledger/accounts', { method: 'PUT' }),
      },
      translate,
      { id: 'acc-1' },
    )

    expect(resolved).toEqual({ tenantId: TENANT_ID, organizationId: HOME_ORG_ID })
    expect(mockGetAuthFromRequest).not.toHaveBeenCalled()

    await expect(
      resolveCrudWriteOrganizationScope(
        {
          container: { resolve: () => mockEm } as never,
          auth: { sub: 'super-1', tenantId: TENANT_ID, orgId: null, actorOrgId: HOME_ORG_ID, isSuperAdmin: true, roles: [] },
          selectedOrganizationId: null,
          organizationIds: null,
          organizationScope: {
            tenantId: TENANT_ID,
            selectedId: null,
            filterIds: null,
            allowedIds: null,
          },
          request: new Request('http://localhost/api/ledger/accounts', {
            method: 'PUT',
            headers: { cookie: 'om_selected_org=__all__' },
          }),
        },
        translate,
        { id: 'acc-1' },
      ),
    ).rejects.toMatchObject({ status: 400, body: { code: 'organization_scope_required' } })
    expect(mockGetAuthFromRequest).not.toHaveBeenCalled()
  })
})
