/** @jest-environment node */

import {
  ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE,
  organizationScopeRequiredResponse,
  resolveActiveOrganizationId,
  resolveSingleOrganizationIdOrDeny,
  resolveWriteOrganizationIdOrDeny,
} from '../organizationScope'

const ALL_ORGANIZATIONS_COOKIE_VALUE = '__all__'

const accountOrgId = '22222222-2222-4222-8222-222222222222'
const selectedOrgId = '33333333-3333-4333-8333-333333333333'
const actorTenantId = '44444444-4444-4444-8444-444444444444'
const foreignTenantId = '55555555-5555-4555-8555-555555555555'

describe('resolveActiveOrganizationId', () => {
  it('uses the selected organization when one is set', () => {
    expect(
      resolveActiveOrganizationId({ orgId: selectedOrgId, actorOrgId: accountOrgId }),
    ).toBe(selectedOrgId)
  })

  // `orgId: null` + `actorOrgId` set is exactly the shape `applySuperAdminScope` produces for an
  // all-organizations selection. Answering 401 for it sent `apiFetch` into a refresh loop.
  it('falls back to the actor organization for an all-organizations selection', () => {
    expect(
      resolveActiveOrganizationId({ orgId: null, actorOrgId: accountOrgId }),
    ).toBe(accountOrgId)
  })

  // `actorTenantId` is only present when the super-admin cookie override switched tenants.
  // Selecting the actor's own tenant explicitly keeps the fallback valid.
  it('keeps the fallback when the tenant override selects the actor tenant', () => {
    expect(
      resolveActiveOrganizationId({
        orgId: null,
        actorOrgId: accountOrgId,
        tenantId: actorTenantId,
        actorTenantId,
      }),
    ).toBe(accountOrgId)
  })

  // The reviewed blocker: tenant B + "all organizations" must not pair the actor's
  // tenant-A organization with tenant B. No fallback — the route answers 400 instead.
  it('refuses the fallback when the effective tenant is not the actor tenant', () => {
    expect(
      resolveActiveOrganizationId({
        orgId: null,
        actorOrgId: accountOrgId,
        tenantId: foreignTenantId,
        actorTenantId,
      }),
    ).toBeNull()
  })

  it('refuses the fallback when the tenant override cleared the tenant entirely', () => {
    expect(
      resolveActiveOrganizationId({
        orgId: null,
        actorOrgId: accountOrgId,
        tenantId: null,
        actorTenantId,
      }),
    ).toBeNull()
    expect(
      resolveActiveOrganizationId({
        orgId: null,
        actorOrgId: accountOrgId,
        tenantId: foreignTenantId,
        actorTenantId: null,
      }),
    ).toBeNull()
  })

  it('returns null when the caller has no organization at all', () => {
    expect(resolveActiveOrganizationId({ orgId: null })).toBeNull()
    expect(resolveActiveOrganizationId({ orgId: null, actorOrgId: null })).toBeNull()
    expect(resolveActiveOrganizationId(null)).toBeNull()
  })

  it('ignores blank and non-string values rather than scoping to them', () => {
    expect(resolveActiveOrganizationId({ orgId: '   ', actorOrgId: accountOrgId })).toBe(accountOrgId)
    expect(resolveActiveOrganizationId({ orgId: null, actorOrgId: '  ' })).toBeNull()
    expect(resolveActiveOrganizationId({ orgId: null, actorOrgId: 42 })).toBeNull()
  })

  it('still honours an explicit organization selection across tenants', () => {
    expect(
      resolveActiveOrganizationId({
        orgId: selectedOrgId,
        actorOrgId: accountOrgId,
        tenantId: foreignTenantId,
        actorTenantId,
      }),
    ).toBe(selectedOrgId)
  })
})

describe('organizationScopeRequiredResponse', () => {
  // 401 would send `apiFetch` back into the session-refresh loop; the scope error must not.
  it('answers 400 with a machine-readable code', async () => {
    const response = organizationScopeRequiredResponse()
    expect(response.status).toBe(400)
    const body = await response.json()
    expect(body.code).toBe(ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE)
    expect(typeof body.error).toBe('string')
  })
})

describe('resolveSingleOrganizationIdOrDeny', () => {
  const auth = { orgId: accountOrgId }

  it('prefers a selected organization and preserves unrestricted or absent home fallback', () => {
    expect(resolveSingleOrganizationIdOrDeny(
      { selectedId: selectedOrgId, filterIds: [selectedOrgId], allowedIds: [selectedOrgId] },
      auth,
    )).toBe(selectedOrgId)
    expect(resolveSingleOrganizationIdOrDeny(
      { selectedId: null, filterIds: null, allowedIds: null },
      auth,
    )).toBe(accountOrgId)
    expect(resolveSingleOrganizationIdOrDeny(undefined, auth)).toBe(accountOrgId)
  })

  it.each([
<<<<<<< HEAD
=======
    { selectedId: null, allowedIds: [selectedOrgId] },
    { selectedId: null, filterIds: [selectedOrgId], allowedIds: [accountOrgId, selectedOrgId] },
    { selectedId: selectedOrgId, allowedIds: [accountOrgId] },
    { selectedId: selectedOrgId, filterIds: [accountOrgId] },
    { selectedId: null, selectionRejected: true, allowedIds: [selectedOrgId] },
    { selectedId: '   ', filterIds: [selectedOrgId], allowedIds: [selectedOrgId] },
  ])('denies a selected or fallback organization outside the effective scope %p', (scope) => {
    expect(() => resolveSingleOrganizationIdOrDeny(scope, auth)).toThrow(
      expect.objectContaining({ status: 403, body: { error: 'Forbidden' } }),
    )
  })

  it('normalizes blank selectedId and auth.orgId without bypassing restricted scope checks', () => {
    expect(resolveSingleOrganizationIdOrDeny(
      { selectedId: '   ', filterIds: null, allowedIds: null },
      auth,
    )).toBe(accountOrgId)
    expect(resolveSingleOrganizationIdOrDeny(
      { selectedId: ` ${selectedOrgId} `, filterIds: [selectedOrgId], allowedIds: [selectedOrgId] },
      auth,
    )).toBe(selectedOrgId)
    expect(resolveSingleOrganizationIdOrDeny(
      { selectedId: null, filterIds: [selectedOrgId], allowedIds: [selectedOrgId] },
      { orgId: '   ' },
    )).toBeNull()
    expect(resolveSingleOrganizationIdOrDeny(
      { selectedId: null, filterIds: [selectedOrgId], allowedIds: [selectedOrgId] },
      { orgId: selectedOrgId },
    )).toBe(selectedOrgId)
  })

  it.each([
>>>>>>> e9e14fb3ef (fix(auth): deny out-of-scope home organization fallback across inline routes (#13898) (#14597))
    { selectedId: null, filterIds: [], allowedIds: [] },
    { selectedId: null, filterIds: [], allowedIds: null },
    { selectedId: null, filterIds: null, allowedIds: [] },
  ])('denies an explicit finite empty scope', (scope) => {
    expect(() => resolveSingleOrganizationIdOrDeny(scope, auth)).toThrow(
      expect.objectContaining({ status: 403, body: { error: 'Forbidden' } }),
    )
  })
})

describe('resolveWriteOrganizationIdOrDeny', () => {
  const auth = { orgId: accountOrgId }
  const translate = (key: string) => key
  const rejectedSelection = expect.objectContaining({
    status: 422,
    body: {
      code: 'organization_selection_invalid',
      error: 'api.errors.organizationSelectionInvalid',
    },
  })

  it.each([selectedOrgId, null])('rejects a rejected selection before using %s or the home organization', (selectedId) => {
    const scope = { selectedId, allowedIds: [selectedOrgId, accountOrgId], selectionRejected: true }

    expect(() => resolveWriteOrganizationIdOrDeny(scope, auth, { translate })).toThrow(rejectedSelection)
    expect(resolveSingleOrganizationIdOrDeny(scope, auth)).toBe(selectedId ?? accountOrgId)
  })

  it('requires the resolved scope to honor a concrete selection even without a rejection flag', () => {
    const options = { translate, requestedOrganizationId: selectedOrgId }

    expect(() => resolveWriteOrganizationIdOrDeny({ selectedId: accountOrgId }, auth, options))
      .toThrow(rejectedSelection)
    expect(() => resolveWriteOrganizationIdOrDeny({ selectedId: null }, auth, options))
      .toThrow(rejectedSelection)
    expect(resolveWriteOrganizationIdOrDeny({ selectedId: selectedOrgId }, auth, options))
      .toBe(selectedOrgId)
  })

  it('preserves established defaults when there is no concrete selection', () => {
    expect(resolveWriteOrganizationIdOrDeny(undefined, auth, { translate })).toBe(accountOrgId)
    expect(resolveWriteOrganizationIdOrDeny({ selectedId: null }, auth, {
      translate,
      requestedOrganizationId: ALL_ORGANIZATIONS_COOKIE_VALUE,
    })).toBe(accountOrgId)
    expect(resolveWriteOrganizationIdOrDeny({ selectedId: null }, null, { translate })).toBeNull()
  })

  it('still denies an explicitly empty scope', () => {
    expect(() => resolveWriteOrganizationIdOrDeny({ filterIds: [] }, auth, { translate }))
      .toThrow(expect.objectContaining({ status: 403, body: { error: 'Forbidden' } }))
  })
})
