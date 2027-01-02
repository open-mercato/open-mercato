const isSelectionRejectedByFeatureScopeMock = jest.fn(() => false)
const resolveOrganizationScopeForRequestMock = jest.fn()

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  isSelectionRejectedByFeatureScope: (...args: unknown[]) => isSelectionRejectedByFeatureScopeMock(...args),
  resolveOrganizationScopeForRequest: (...args: unknown[]) => resolveOrganizationScopeForRequestMock(...args),
}))

import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import type { OrganizationScope } from '@open-mercato/core/modules/directory/utils/organizationScope'
import {
  CLEAR_SELECTED_ORG_COOKIE,
  assertAuthorizedTenantId,
  assertExplicitBodyScopeMatches,
  buildCrudErrorResponse,
  isUnresolvedScopeSentinel,
  resolveAuthorizedSingleOrgScope,
  throwIfSelectionRejected,
} from '../authorizedOrgScope'

const translate = (key: string, fallback?: string) => `t:${key}${fallback ? '' : ''}`

function makeAuth(overrides: Partial<NonNullable<AuthContext>> = {}): NonNullable<AuthContext> {
  return {
    sub: 'user-1',
    tenantId: 'tenant-1',
    orgId: 'org-home',
    roles: ['admin'],
    ...overrides,
  }
}

function makeRequest(method: 'GET' | 'POST' = 'GET', headers: Record<string, string> = {}): Request {
  return new Request('http://localhost/api/upgrade_actions/actions', {
    method,
    headers,
  })
}

async function catchCrudError(fn: () => Promise<unknown> | unknown): Promise<CrudHttpError> {
  try {
    await fn()
  } catch (err) {
    if (isCrudHttpError(err)) return err
    throw err
  }
  throw new Error('Expected CrudHttpError to be thrown')
}

describe('authorizedOrgScope', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    isSelectionRejectedByFeatureScopeMock.mockReturnValue(false)
  })

  describe('isUnresolvedScopeSentinel', () => {
    it('treats null scope, undefined/null tenantId, and blank tenantId as unresolved', () => {
      expect(isUnresolvedScopeSentinel(null)).toBe(true)
      expect(isUnresolvedScopeSentinel(undefined)).toBe(true)
      expect(isUnresolvedScopeSentinel({ selectedId: null, filterIds: null, allowedIds: null, tenantId: undefined as unknown as null })).toBe(true)
      expect(isUnresolvedScopeSentinel({ selectedId: null, filterIds: null, allowedIds: null, tenantId: null })).toBe(true)
      expect(isUnresolvedScopeSentinel({ selectedId: null, filterIds: null, allowedIds: null, tenantId: '   ' })).toBe(true)
      expect(isUnresolvedScopeSentinel({ selectedId: 'org-1', filterIds: ['org-1'], allowedIds: ['org-1'], tenantId: 'tenant-1' })).toBe(false)
    })
  })

  describe('assertAuthorizedTenantId', () => {
    it('rejects cross-tenant mismatch for non-superadmin with 403', async () => {
      const err = await catchCrudError(() =>
        assertAuthorizedTenantId(
          { selectedId: 'org-1', filterIds: ['org-1'], allowedIds: ['org-1'], tenantId: 'tenant-other' },
          makeAuth({ tenantId: 'tenant-1' }),
          translate,
        ),
      )
      expect(err.status).toBe(403)
    })

    it('rejects missing auth tenantId for non-superadmin with 403', async () => {
      const err = await catchCrudError(() =>
        assertAuthorizedTenantId(
          { selectedId: 'org-1', filterIds: ['org-1'], allowedIds: ['org-1'], tenantId: 'tenant-1' },
          makeAuth({ tenantId: null }),
          translate,
        ),
      )
      expect(err.status).toBe(403)
    })

    it('allows superadmin to target another tenant resolved on scope', () => {
      const tenantId = assertAuthorizedTenantId(
        { selectedId: 'org-2', filterIds: ['org-2'], allowedIds: null, tenantId: 'tenant-2' },
        makeAuth({ isSuperAdmin: true, tenantId: 'tenant-1' }),
        translate,
      )
      expect(tenantId).toBe('tenant-2')
    })
  })

  describe('throwIfSelectionRejected', () => {
    it('throws 422 and clears om_selected_org cookie on GET when selection is stale', async () => {
      const scope: OrganizationScope = {
        selectedId: null,
        filterIds: ['org-1'],
        allowedIds: ['org-1'],
        tenantId: 'tenant-1',
        selectionRejected: true,
      }
      const err = await catchCrudError(() => throwIfSelectionRejected(scope, makeRequest('GET'), translate))
      expect(err.status).toBe(422)
      expect(err.body).toEqual({
        error: 't:directory.errors.organizationSelectionInvalid',
        code: 'organization_selection_invalid',
      })
      expect(new Headers(err.headers).get('set-cookie')).toBe(CLEAR_SELECTED_ORG_COOKIE)
    })

    it('throws 422 without Set-Cookie header on POST when selection is stale', async () => {
      const scope: OrganizationScope = {
        selectedId: null,
        filterIds: ['org-1'],
        allowedIds: ['org-1'],
        tenantId: 'tenant-1',
        selectionRejected: true,
      }
      const err = await catchCrudError(() => throwIfSelectionRejected(scope, makeRequest('POST'), translate))
      expect(err.status).toBe(422)
      expect(err.headers).toBeUndefined()
    })

    it('throws 403 without Set-Cookie when rejected by feature scope', async () => {
      isSelectionRejectedByFeatureScopeMock.mockReturnValueOnce(true)
      const scope: OrganizationScope = {
        selectedId: null,
        filterIds: [],
        allowedIds: ['org-b'],
        tenantId: 'tenant-1',
        selectionRejected: true,
      }
      const err = await catchCrudError(() => throwIfSelectionRejected(scope, makeRequest('GET'), translate))
      expect(err.status).toBe(403)
      expect(err.headers).toBeUndefined()
    })

    it('throws 403 without Set-Cookie when selection is rejected and allowedIds is empty', async () => {
      const scope: OrganizationScope = {
        selectedId: null,
        filterIds: [],
        allowedIds: [],
        tenantId: 'tenant-1',
        selectionRejected: true,
      }
      const err = await catchCrudError(() => throwIfSelectionRejected(scope, makeRequest('GET'), translate))
      expect(err.status).toBe(403)
      expect(err.headers).toBeUndefined()
    })
  })

  describe('resolveAuthorizedSingleOrgScope', () => {
    it('rejects unauthenticated or missing-tenant non-superadmin with 401', async () => {
      const unauthErr = await catchCrudError(() =>
        resolveAuthorizedSingleOrgScope({ scope: null, auth: null, translate }),
      )
      expect(unauthErr.status).toBe(401)

      const noTenantErr = await catchCrudError(() =>
        resolveAuthorizedSingleOrgScope({
          scope: { selectedId: 'org-1', filterIds: ['org-1'], allowedIds: ['org-1'], tenantId: 'tenant-1' },
          auth: makeAuth({ tenantId: null }),
          translate,
        }),
      )
      expect(noTenantErr.status).toBe(401)
    })

    it('rejects unresolved scope sentinel with 400 organization_scope_required', async () => {
      const err = await catchCrudError(() =>
        resolveAuthorizedSingleOrgScope({
          scope: { selectedId: null, filterIds: null, allowedIds: null, tenantId: null },
          auth: makeAuth(),
          request: makeRequest('GET'),
          translate,
        }),
      )
      expect(err.status).toBe(400)
      expect(err.body).toMatchObject({ code: 'organization_scope_required' })
    })

    it('rejects explicitly empty allowedIds or filterIds with 403', async () => {
      const emptyAllowedErr = await catchCrudError(() =>
        resolveAuthorizedSingleOrgScope({
          scope: { selectedId: null, filterIds: null, allowedIds: [], tenantId: 'tenant-1' },
          auth: makeAuth(),
          request: makeRequest('GET'),
          translate,
        }),
      )
      expect(emptyAllowedErr.status).toBe(403)

      const emptyFilterErr = await catchCrudError(() =>
        resolveAuthorizedSingleOrgScope({
          scope: { selectedId: null, filterIds: [], allowedIds: ['org-b'], tenantId: 'tenant-1' },
          auth: makeAuth(),
          request: makeRequest('GET'),
          translate,
        }),
      )
      expect(emptyFilterErr.status).toBe(403)
    })

    it('rejects explicit __all__ cookie with 400 instead of falling back to home org', async () => {
      const err = await catchCrudError(() =>
        resolveAuthorizedSingleOrgScope({
          scope: { selectedId: null, filterIds: null, allowedIds: null, tenantId: 'tenant-1' },
          auth: makeAuth({ orgId: 'org-home' }),
          request: makeRequest('GET', { cookie: 'om_selected_org=__all__' }),
          translate,
        }),
      )
      expect(err.status).toBe(400)
      expect(err.body).toMatchObject({ code: 'organization_scope_required' })
    })

    it('returns scopedAuth narrowed to the authorized selected organization rather than home auth.orgId', async () => {
      const resolved = await resolveAuthorizedSingleOrgScope({
        scope: { selectedId: 'org-b', filterIds: ['org-b'], allowedIds: ['org-b'], tenantId: 'tenant-1' },
        auth: makeAuth({ orgId: 'org-home' }),
        request: makeRequest('POST', { cookie: 'om_selected_org=org-b' }),
        translate,
      })
      expect(resolved.tenantId).toBe('tenant-1')
      expect(resolved.organizationId).toBe('org-b')
      expect(resolved.scopedAuth.orgId).toBe('org-b')
      expect(resolved.scopedAuth.tenantId).toBe('tenant-1')
      expect(resolved.organizationIds).toEqual(['org-b'])
    })

    it('rejects non-superadmin unselected request when home org is outside allowedIds with 403', async () => {
      const err = await catchCrudError(() =>
        resolveAuthorizedSingleOrgScope({
          scope: { selectedId: null, filterIds: ['org-b'], allowedIds: ['org-b'], tenantId: 'tenant-1' },
          auth: makeAuth({ orgId: 'org-home' }),
          request: makeRequest('GET'),
          translate,
        }),
      )
      expect(err.status).toBe(403)
    })

    it('rejects non-superadmin when selectedId is not in allowedIds with 403', async () => {
      const err = await catchCrudError(() =>
        resolveAuthorizedSingleOrgScope({
          scope: { selectedId: 'org-home', filterIds: ['org-home'], allowedIds: ['org-b'], tenantId: 'tenant-1' },
          auth: makeAuth({ orgId: 'org-home' }),
          request: makeRequest('POST', { cookie: 'om_selected_org=org-home' }),
          translate,
        }),
      )
      expect(err.status).toBe(403)
    })

    it('validates and resolves superadmin home org when unselected in own tenant', async () => {
      const homeScope: OrganizationScope = {
        selectedId: 'org-home',
        filterIds: ['org-home'],
        allowedIds: null,
        tenantId: 'tenant-1',
      }
      resolveOrganizationScopeForRequestMock.mockResolvedValueOnce(homeScope)
      const container = {} as AppContainer
      const req = makeRequest('GET')
      const resolved = await resolveAuthorizedSingleOrgScope({
        container,
        scope: { selectedId: null, filterIds: null, allowedIds: null, tenantId: 'tenant-1' },
        auth: makeAuth({ isSuperAdmin: true, orgId: 'org-home', tenantId: 'tenant-1' }),
        request: req,
        translate,
      })
      expect(resolved.organizationId).toBe('org-home')
      expect(resolved.scopedAuth.orgId).toBe('org-home')
      expect(resolveOrganizationScopeForRequestMock).toHaveBeenCalledWith({
        container,
        auth: expect.objectContaining({ isSuperAdmin: true, orgId: 'org-home' }),
        request: req,
        selectedId: 'org-home',
        tenantId: 'tenant-1',
      })
    })

    it('rejects superadmin unselected request across switched tenant with 400 instead of leaking actorOrgId', async () => {
      const container = {} as AppContainer
      const err = await catchCrudError(() =>
        resolveAuthorizedSingleOrgScope({
          container,
          scope: { selectedId: null, filterIds: null, allowedIds: null, tenantId: 'tenant-2' },
          auth: makeAuth({
            isSuperAdmin: true,
            tenantId: 'tenant-2',
            actorTenantId: 'tenant-1',
            orgId: null,
            actorOrgId: 'org-tenant-1',
          }),
          request: makeRequest('GET'),
          translate,
        }),
      )
      expect(err.status).toBe(400)
      expect(err.body).toMatchObject({ code: 'organization_scope_required' })
      expect(resolveOrganizationScopeForRequestMock).not.toHaveBeenCalled()
    })

    it('rejects superadmin with explicit __all__ cookie with 400', async () => {
      const container = {} as AppContainer
      const err = await catchCrudError(() =>
        resolveAuthorizedSingleOrgScope({
          container,
          scope: { selectedId: null, filterIds: null, allowedIds: null, tenantId: 'tenant-1' },
          auth: makeAuth({ isSuperAdmin: true, orgId: 'org-home', tenantId: 'tenant-1' }),
          request: makeRequest('POST', { cookie: 'om_selected_org=__all__' }),
          translate,
        }),
      )
      expect(err.status).toBe(400)
      expect(err.body).toMatchObject({ code: 'organization_scope_required' })
      expect(resolveOrganizationScopeForRequestMock).not.toHaveBeenCalled()
    })
  })

  describe('assertExplicitBodyScopeMatches', () => {
    const resolved = { tenantId: 'tenant-1', organizationId: 'org-b' }

    it('allows bodies without scope fields or with matching scope fields', () => {
      expect(() => assertExplicitBodyScopeMatches({ actionId: 'a' }, resolved, translate)).not.toThrow()
      expect(() =>
        assertExplicitBodyScopeMatches(
          { actionId: 'a', tenantId: 'tenant-1', organizationId: 'org-b' },
          resolved,
          translate,
        ),
      ).not.toThrow()
    })

    it('rejects forged organizationId / organization_id with 403', async () => {
      const camelErr = await catchCrudError(() =>
        assertExplicitBodyScopeMatches({ actionId: 'a', organizationId: 'org-home' }, resolved, translate),
      )
      expect(camelErr.status).toBe(403)

      const snakeErr = await catchCrudError(() =>
        assertExplicitBodyScopeMatches({ actionId: 'a', organization_id: 'org-home' }, resolved, translate),
      )
      expect(snakeErr.status).toBe(403)
    })

    it('rejects forged tenantId / tenant_id with 403', async () => {
      const err = await catchCrudError(() =>
        assertExplicitBodyScopeMatches({ actionId: 'a', tenantId: 'tenant-other' }, resolved, translate),
      )
      expect(err.status).toBe(403)
    })

    it('rejects non-string, blank, or conflicting scope fields with 400', async () => {
      const blankErr = await catchCrudError(() =>
        assertExplicitBodyScopeMatches({ organizationId: '   ' }, resolved, translate),
      )
      expect(blankErr.status).toBe(400)

      const nonStringErr = await catchCrudError(() =>
        assertExplicitBodyScopeMatches({ tenantId: 42 }, resolved, translate),
      )
      expect(nonStringErr.status).toBe(400)

      const conflictErr = await catchCrudError(() =>
        assertExplicitBodyScopeMatches({ organizationId: 'org-b', organization_id: 'org-home' }, resolved, translate),
      )
      expect(conflictErr.status).toBe(400)

      const reversedConflictErr = await catchCrudError(() =>
        assertExplicitBodyScopeMatches({ organizationId: 'org-home', organization_id: 'org-b' }, resolved, translate),
      )
      expect(reversedConflictErr.status).toBe(400)

      const forgedPlusInvalidErr = await catchCrudError(() =>
        assertExplicitBodyScopeMatches({ organizationId: 'org-home', organization_id: 123 }, resolved, translate),
      )
      expect(forgedPlusInvalidErr.status).toBe(400)
    })
  })

  describe('buildCrudErrorResponse', () => {
    it('preserves status, body, and Set-Cookie headers', async () => {
      const err = new CrudHttpError(
        422,
        { error: 'Invalid selection', code: 'organization_selection_invalid' },
        { headers: { 'set-cookie': CLEAR_SELECTED_ORG_COOKIE } },
      )
      const response = buildCrudErrorResponse(err)
      expect(response.status).toBe(422)
      expect(response.headers.get('set-cookie')).toBe(CLEAR_SELECTED_ORG_COOKIE)
      await expect(response.json()).resolves.toEqual({
        error: 'Invalid selection',
        code: 'organization_selection_invalid',
      })
    })
  })
})
