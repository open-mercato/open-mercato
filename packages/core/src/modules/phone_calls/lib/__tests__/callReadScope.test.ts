import { NextResponse } from 'next/server'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  isSelectionRejectedByFeatureScope,
  resolveOrganizationScopeForRequest,
  type OrganizationScope,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import {
  CLEAR_SELECTED_ORG_COOKIE,
  buildCrudErrorResponse,
  buildNarrowedCallScope,
  findReadablePhoneCall,
  isOrganizationAllowedByScope,
  resolvePhoneCallReadScope,
  resolveReadableOrganizationIds,
  type PhoneCallReadScope,
} from '@open-mercato/core/modules/phone_calls/lib/callReadScope'

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(),
}))
jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(),
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(),
  isSelectionRejectedByFeatureScope: jest.fn(),
}))

const auth = { sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-home' }

describe('resolveReadableOrganizationIds', () => {
  it('intersects filterIds with allowedIds and deduplicates ids', () => {
    expect(resolveReadableOrganizationIds(
      { selectedId: 'org-a', filterIds: ['org-a', 'org-b', 'org-a', 'org-c'], allowedIds: ['org-a', 'org-b'], tenantId: 'tenant-1' },
      auth,
    )).toEqual(['org-a', 'org-b'])
  })

  it('denies everything for an explicitly empty scope', () => {
    expect(resolveReadableOrganizationIds(
      { selectedId: null, filterIds: [], allowedIds: [], tenantId: 'tenant-1' },
      auth,
    )).toEqual([])
  })

  it('leaves the organization unconstrained only for an unrestricted all-organizations view', () => {
    expect(resolveReadableOrganizationIds(
      { selectedId: null, filterIds: null, allowedIds: null, tenantId: 'tenant-1' },
      auth,
    )).toBeNull()
  })

  it('uses the selected organization when allowedIds allows it and filterIds is null', () => {
    expect(resolveReadableOrganizationIds(
      { selectedId: 'org-a', filterIds: null, allowedIds: ['org-a'], tenantId: 'tenant-1' },
      auth,
    )).toEqual(['org-a'])
  })

  it('fails closed to empty when selectedId is outside allowedIds', () => {
    expect(resolveReadableOrganizationIds(
      { selectedId: 'org-home', filterIds: null, allowedIds: ['org-b'], tenantId: 'tenant-1' },
      auth,
    )).toEqual([])
  })

  it('fails closed to empty when scope is null instead of falling back to auth.orgId', () => {
    expect(resolveReadableOrganizationIds(null, auth)).toEqual([])
  })

  it('fails closed to empty for unresolved scope sentinels (null or blank tenantId)', () => {
    expect(resolveReadableOrganizationIds(
      { selectedId: null, filterIds: null, allowedIds: null, tenantId: null },
      auth,
    )).toEqual([])
    expect(resolveReadableOrganizationIds(
      { selectedId: 'org-a', filterIds: ['org-a'], allowedIds: ['org-a'], tenantId: '   ' },
      auth,
    )).toEqual([])
  })

  it('fails closed to empty when selectionRejected is true', () => {
    expect(resolveReadableOrganizationIds(
      { selectedId: 'org-home', filterIds: ['org-home'], allowedIds: ['org-home'], tenantId: 'tenant-1', selectionRejected: true },
      auth,
    )).toEqual([])
  })

  it('fails closed to empty on cross-tenant mismatch for non-superadmin auth', () => {
    expect(resolveReadableOrganizationIds(
      { selectedId: 'org-a', filterIds: ['org-a'], allowedIds: ['org-a'], tenantId: 'tenant-other' },
      auth,
    )).toEqual([])
  })

  it('uses allowedIds without falling back to auth.orgId when selectedId and filterIds are null', () => {
    expect(resolveReadableOrganizationIds(
      { selectedId: null, filterIds: null, allowedIds: ['org-b'], tenantId: 'tenant-1' },
      auth,
    )).toEqual(['org-b'])
  })
})

describe('resolvePhoneCallReadScope', () => {
  const emFork = { findOne: jest.fn() }
  const mockContainer = {
    resolve: jest.fn((name: string) => {
      if (name === 'em') return { fork: () => emFork }
      return null
    }),
  }

  beforeEach(() => {
    jest.clearAllMocks()
    jest.mocked(resolveTranslations).mockResolvedValue({
      translate: (_key: string, fallback?: string) => fallback ?? _key,
    } as Awaited<ReturnType<typeof resolveTranslations>>)
    jest.mocked(createRequestContainer).mockResolvedValue(mockContainer as never)
    jest.mocked(isSelectionRejectedByFeatureScope).mockReturnValue(false)
  })

  it('returns 401 when unauthenticated or missing tenant for non-superadmin', async () => {
    jest.mocked(getAuthFromRequest).mockResolvedValueOnce(null)
    const unauth = await resolvePhoneCallReadScope(new Request('http://localhost/api/phone_calls/calls/1'))
    expect(unauth).toBeInstanceOf(NextResponse)
    expect((unauth as NextResponse).status).toBe(401)

    jest.mocked(getAuthFromRequest).mockResolvedValueOnce({ sub: 'user-1', tenantId: null, orgId: 'org-home' } as never)
    const noTenant = await resolvePhoneCallReadScope(new Request('http://localhost/api/phone_calls/calls/1'))
    expect(noTenant).toBeInstanceOf(NextResponse)
    expect((noTenant as NextResponse).status).toBe(401)
  })

  it('propagates unexpected errors from resolveOrganizationScopeForRequest instead of failing open to auth.orgId', async () => {
    jest.mocked(getAuthFromRequest).mockResolvedValue(auth as never)
    jest.mocked(resolveOrganizationScopeForRequest).mockRejectedValue(new Error('db unavailable'))

    await expect(
      resolvePhoneCallReadScope(new Request('http://localhost/api/phone_calls/calls/1')),
    ).rejects.toThrow('db unavailable')
  })

  it('preserves headers when resolveOrganizationScopeForRequest throws a CrudHttpError', async () => {
    jest.mocked(getAuthFromRequest).mockResolvedValue(auth as never)
    jest.mocked(resolveOrganizationScopeForRequest).mockRejectedValue(
      new CrudHttpError(422, { error: 'Invalid selection', code: 'organization_selection_invalid' }, {
        headers: { 'set-cookie': CLEAR_SELECTED_ORG_COOKIE },
      }),
    )

    const res = await resolvePhoneCallReadScope(new Request('http://localhost/api/phone_calls/calls/1'))
    expect(res).toBeInstanceOf(NextResponse)
    expect((res as NextResponse).status).toBe(422)
    expect((res as NextResponse).headers.get('set-cookie')).toContain('om_selected_org=;')
  })

  it('rejects unresolved scope sentinel with 400 organization_scope_required', async () => {
    jest.mocked(getAuthFromRequest).mockResolvedValue(auth as never)
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: null,
    })

    const res = await resolvePhoneCallReadScope(new Request('http://localhost/api/phone_calls/calls/1'))
    expect(res).toBeInstanceOf(NextResponse)
    expect((res as NextResponse).status).toBe(400)
    expect(await (res as NextResponse).json()).toMatchObject({ code: 'organization_scope_required' })
  })

  it('rejects cross-tenant scope mismatch for non-superadmin with 403', async () => {
    jest.mocked(getAuthFromRequest).mockResolvedValue(auth as never)
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({
      selectedId: 'org-x',
      filterIds: ['org-x'],
      allowedIds: ['org-x'],
      tenantId: 'tenant-other',
    })

    const res = await resolvePhoneCallReadScope(new Request('http://localhost/api/phone_calls/calls/1'))
    expect(res).toBeInstanceOf(NextResponse)
    expect((res as NextResponse).status).toBe(403)
  })

  it('returns 422 and clears om_selected_org cookie on GET when selectionRejected is true', async () => {
    jest.mocked(getAuthFromRequest).mockResolvedValue(auth as never)
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({
      selectedId: 'org-home',
      filterIds: ['org-home'],
      allowedIds: ['org-home'],
      tenantId: 'tenant-1',
      selectionRejected: true,
    })

    const res = await resolvePhoneCallReadScope(new Request('http://localhost/api/phone_calls/calls/1', { method: 'GET' }))
    expect(res).toBeInstanceOf(NextResponse)
    expect((res as NextResponse).status).toBe(422)
    expect((res as NextResponse).headers.get('set-cookie')).toBe(CLEAR_SELECTED_ORG_COOKIE)
    expect(await (res as NextResponse).json()).toMatchObject({ code: 'organization_selection_invalid' })
  })

  it('returns 422 WITHOUT clearing om_selected_org cookie on DELETE when selectionRejected is true', async () => {
    jest.mocked(getAuthFromRequest).mockResolvedValue(auth as never)
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({
      selectedId: 'org-home',
      filterIds: ['org-home'],
      allowedIds: ['org-home'],
      tenantId: 'tenant-1',
      selectionRejected: true,
    })

    const res = await resolvePhoneCallReadScope(new Request('http://localhost/api/phone_calls/calls/1', { method: 'DELETE' }))
    expect(res).toBeInstanceOf(NextResponse)
    expect((res as NextResponse).status).toBe(422)
    expect((res as NextResponse).headers.get('set-cookie')).toBeNull()
  })

  it('returns 403 WITHOUT clearing cookie when selection is rejected by feature scope or allowedIds is empty', async () => {
    const featureRejectedScope: OrganizationScope = {
      selectedId: null,
      filterIds: [],
      allowedIds: ['org-b'],
      tenantId: 'tenant-1',
      selectionRejected: true,
    }
    jest.mocked(getAuthFromRequest).mockResolvedValue(auth as never)
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue(featureRejectedScope)
    jest.mocked(isSelectionRejectedByFeatureScope).mockReturnValue(true)

    const res = await resolvePhoneCallReadScope(new Request('http://localhost/api/phone_calls/calls/1', { method: 'GET' }))
    expect(res).toBeInstanceOf(NextResponse)
    expect((res as NextResponse).status).toBe(403)
    expect((res as NextResponse).headers.get('set-cookie')).toBeNull()
  })

  it('returns 403 on explicitly empty organization scope', async () => {
    jest.mocked(getAuthFromRequest).mockResolvedValue(auth as never)
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({
      selectedId: null,
      filterIds: [],
      allowedIds: [],
      tenantId: 'tenant-1',
    })

    const res = await resolvePhoneCallReadScope(new Request('http://localhost/api/phone_calls/calls/1'))
    expect(res).toBeInstanceOf(NextResponse)
    expect((res as NextResponse).status).toBe(403)
  })

  it('returns scopedAuth with resolved orgId (never raw auth.orgId when unselected or switched)', async () => {
    jest.mocked(getAuthFromRequest).mockResolvedValue(auth as never)
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValueOnce({
      selectedId: null,
      filterIds: ['org-b'],
      allowedIds: ['org-b'],
      tenantId: 'tenant-1',
    })

    const multiRes = await resolvePhoneCallReadScope(new Request('http://localhost/api/phone_calls/calls/1'))
    expect(multiRes).not.toBeInstanceOf(NextResponse)
    const multiScope = multiRes as PhoneCallReadScope
    expect(multiScope.organizationIds).toEqual(['org-b'])
    expect(multiScope.selectedOrganizationId).toBeNull()
    expect(multiScope.auth).toMatchObject({ sub: 'user-1', tenantId: 'tenant-1', orgId: null })

    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValueOnce({
      selectedId: 'org-b',
      filterIds: ['org-b', 'org-b-child'],
      allowedIds: ['org-b', 'org-b-child'],
      tenantId: 'tenant-1',
    })

    const selectedRes = await resolvePhoneCallReadScope(new Request('http://localhost/api/phone_calls/calls/1'))
    expect(selectedRes).not.toBeInstanceOf(NextResponse)
    const selectedScope = selectedRes as PhoneCallReadScope
    expect(selectedScope.organizationIds).toEqual(['org-b', 'org-b-child'])
    expect(selectedScope.selectedOrganizationId).toBe('org-b')
    expect(selectedScope.auth).toMatchObject({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-b' })
  })

  it('allows superadmin with cookie-switched tenant when auth.tenantId is null', async () => {
    jest.mocked(getAuthFromRequest).mockResolvedValue({
      sub: 'super-1',
      tenantId: null,
      orgId: null,
      isSuperAdmin: true,
    } as never)
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: 'tenant-switched',
    })

    const res = await resolvePhoneCallReadScope(new Request('http://localhost/api/phone_calls/calls/1'))
    expect(res).not.toBeInstanceOf(NextResponse)
    const scope = res as PhoneCallReadScope
    expect(scope.tenantId).toBe('tenant-switched')
    expect(scope.organizationIds).toBeNull()
    expect(scope.auth).toMatchObject({ sub: 'super-1', tenantId: 'tenant-switched', orgId: null })
  })
})

describe('findReadablePhoneCall and helpers', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('uses single-org organizationId for both query filter and decryption scope when selectedOrganizationId is null', async () => {
    const call = { id: 'call-1', tenantId: 'tenant-1', organizationId: 'org-b' }
    jest.mocked(findOneWithDecryption).mockResolvedValue(call as never)

    const result = await findReadablePhoneCall(
      {
        container: {} as never,
        em: {} as never,
        auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: null } as never,
        tenantId: 'tenant-1',
        organizationIds: ['org-b'],
        selectedOrganizationId: null,
        organizationScope: { selectedId: null, filterIds: ['org-b'], allowedIds: ['org-b'], tenantId: 'tenant-1' },
      },
      'call-1',
    )

    expect(result).toBe(call)
    expect(findOneWithDecryption).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      { id: 'call-1', deletedAt: null, tenantId: 'tenant-1', organizationId: 'org-b' },
      undefined,
      { tenantId: 'tenant-1', organizationId: 'org-b' },
    )
  })

  it('fails closed in defense-in-depth post-check if returned record org is outside scope', async () => {
    jest.mocked(findOneWithDecryption).mockResolvedValue({
      id: 'call-1',
      tenantId: 'tenant-1',
      organizationId: 'org-home',
    } as never)

    const result = await findReadablePhoneCall(
      {
        container: {} as never,
        em: {} as never,
        auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-b' } as never,
        tenantId: 'tenant-1',
        organizationIds: ['org-b'],
        selectedOrganizationId: 'org-b',
        organizationScope: { selectedId: 'org-b', filterIds: ['org-b'], allowedIds: ['org-b'], tenantId: 'tenant-1' },
      },
      'call-1',
    )

    expect(result).toBeNull()
  })

  it('buildCrudErrorResponse preserves Set-Cookie and other headers', async () => {
    const err = new CrudHttpError(
      422,
      { error: 'Invalid selection', code: 'organization_selection_invalid' },
      { headers: { 'set-cookie': CLEAR_SELECTED_ORG_COOKIE, 'x-test': '1' } },
    )
    const response = buildCrudErrorResponse(err)
    expect(response.status).toBe(422)
    expect(response.headers.get('set-cookie')).toBe(CLEAR_SELECTED_ORG_COOKIE)
    expect(response.headers.get('x-test')).toBe('1')
  })

  it('buildNarrowedCallScope narrows auth and organizationScope without carrying selectionRejected', () => {
    const narrowed = buildNarrowedCallScope(
      {
        auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: null } as never,
        organizationScope: {
          selectedId: null,
          filterIds: ['org-a', 'org-b'],
          allowedIds: ['org-a', 'org-b'],
          tenantId: 'tenant-1',
          selectionRejected: true,
        },
      },
      { tenantId: 'tenant-1', organizationId: 'org-b' },
    )
    expect(narrowed.scopedAuth).toMatchObject({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-b' })
    expect(narrowed.organizationScope).toEqual({
      tenantId: 'tenant-1',
      selectedId: 'org-b',
      filterIds: ['org-b'],
      allowedIds: ['org-b'],
    })
    expect(narrowed.organizationScope.selectionRejected).toBeUndefined()
    expect(narrowed.organizationIds).toEqual(['org-b'])
    expect(narrowed.selectedOrganizationId).toBe('org-b')
  })

  it('isOrganizationAllowedByScope fails closed when selectionRejected is true', () => {
    expect(
      isOrganizationAllowedByScope(
        {
          selectedId: 'org-b',
          filterIds: ['org-b'],
          allowedIds: ['org-b'],
          tenantId: 'tenant-1',
          selectionRejected: true,
        },
        'org-b',
      ),
    ).toBe(false)
  })
})
