/** @jest-environment node */
import type { AwilixContainer } from 'awilix'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE } from '@open-mercato/shared/lib/auth/organizationScope'
import type { OrganizationScope } from '@open-mercato/core/modules/directory/utils/organizationScope'

const mockResolveOrganizationScopeForRequest = jest.fn()
const mockIsSelectionRejectedByFeatureScope = jest.fn()

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn((args: unknown) => mockResolveOrganizationScopeForRequest(args)),
  isSelectionRejectedByFeatureScope: jest.fn((scope: unknown) => mockIsSelectionRejectedByFeatureScope(scope)),
}))

import {
  assertExplicitBodyScopeMatches,
  isOrganizationAllowedByScope,
  resolveAuthorizedSelfReadScope,
  resolveAuthorizedSingleOrgScope,
  throwIfSelectionRejected,
} from '../../../../lib/authorizedOrgScope'

const translate = (_key: string, fallback?: string) => fallback ?? _key

const TENANT_A = '11111111-1111-4111-8111-111111111111'
const TENANT_B = '11111111-1111-4111-8111-111111111112'
const ORG_A = '22222222-2222-4222-8222-222222222221'
const ORG_B = '22222222-2222-4222-8222-222222222222'
const ORG_C = '22222222-2222-4222-8222-222222222223'

const fakeContainer = {} as AwilixContainer

async function captureCrudError(fn: () => Promise<unknown> | unknown) {
  try {
    await fn()
    return null
  } catch (err) {
    if (isCrudHttpError(err)) return err
    throw err
  }
}

describe('staff authorizedOrgScope helper', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockIsSelectionRejectedByFeatureScope.mockReturnValue(false)
  })

  describe('resolveAuthorizedSingleOrgScope', () => {
    it('rejects missing auth or blank sub with 401', async () => {
      const noAuth = await captureCrudError(() =>
        resolveAuthorizedSingleOrgScope({
          scope: { tenantId: TENANT_A, selectedId: ORG_A, filterIds: [ORG_A], allowedIds: [ORG_A] },
          auth: null,
          translate,
        }),
      )
      expect(noAuth?.status).toBe(401)

      const blankSub = await captureCrudError(() =>
        resolveAuthorizedSingleOrgScope({
          scope: { tenantId: TENANT_A, selectedId: ORG_A, filterIds: [ORG_A], allowedIds: [ORG_A] },
          auth: { sub: '   ', tenantId: TENANT_A, orgId: ORG_A },
          translate,
        }),
      )
      expect(blankSub?.status).toBe(401)
    })

    it('rejects missing tenant on non-superadmin and cross-tenant scope with 403', async () => {
      const missingTenant = await captureCrudError(() =>
        resolveAuthorizedSingleOrgScope({
          scope: { tenantId: TENANT_A, selectedId: ORG_A, filterIds: [ORG_A], allowedIds: [ORG_A] },
          auth: { sub: 'user-1', tenantId: null, orgId: ORG_A },
          translate,
        }),
      )
      expect(missingTenant?.status).toBe(403)

      const crossTenant = await captureCrudError(() =>
        resolveAuthorizedSingleOrgScope({
          scope: { tenantId: TENANT_B, selectedId: ORG_B, filterIds: [ORG_B], allowedIds: [ORG_B] },
          auth: { sub: 'user-1', tenantId: TENANT_A, orgId: ORG_A },
          translate,
        }),
      )
      expect(crossTenant?.status).toBe(403)
    })

    it('rejects unresolved scope sentinel and missing single-org selection with 400 organization_scope_required without falling back to auth.orgId', async () => {
      const unresolved = await captureCrudError(() =>
        resolveAuthorizedSingleOrgScope({
          scope: { tenantId: null, selectedId: null, filterIds: null, allowedIds: null },
          auth: { sub: 'user-1', tenantId: TENANT_A, orgId: ORG_A },
          translate,
        }),
      )
      expect(unresolved?.status).toBe(400)
      expect(unresolved?.body).toMatchObject({ code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE })

      const missingSingleOrg = await captureCrudError(() =>
        resolveAuthorizedSingleOrgScope({
          scope: { tenantId: TENANT_A, selectedId: null, filterIds: [ORG_B], allowedIds: [ORG_B] },
          auth: { sub: 'user-1', tenantId: TENANT_A, orgId: ORG_A },
          translate,
        }),
      )
      expect(missingSingleOrg?.status).toBe(400)
      expect(missingSingleOrg?.body).toMatchObject({ code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE })
    })

    it('rejects explicit om_selected_org=__all__ cookie with 400 organization_scope_required even for superadmin', async () => {
      const req = new Request('http://localhost/api/staff/leave-requests/accept', {
        method: 'POST',
        headers: { cookie: 'om_selected_org=__all__' },
      })
      const err = await captureCrudError(() =>
        resolveAuthorizedSingleOrgScope({
          container: fakeContainer,
          scope: { tenantId: TENANT_A, selectedId: null, filterIds: null, allowedIds: null },
          auth: { sub: 'admin-1', tenantId: TENANT_A, orgId: ORG_A, isSuperAdmin: true },
          request: req,
          translate,
        }),
      )
      expect(err?.status).toBe(400)
      expect(err?.body).toMatchObject({ code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE })
    })

    it('rejects explicitly empty scope and unauthorized selectedId with 403', async () => {
      const emptyFilter = await captureCrudError(() =>
        resolveAuthorizedSingleOrgScope({
          scope: { tenantId: TENANT_A, selectedId: null, filterIds: [], allowedIds: [ORG_B] },
          auth: { sub: 'user-1', tenantId: TENANT_A, orgId: ORG_A },
          translate,
        }),
      )
      expect(emptyFilter?.status).toBe(403)

      const emptyAllowed = await captureCrudError(() =>
        resolveAuthorizedSingleOrgScope({
          scope: { tenantId: TENANT_A, selectedId: null, filterIds: [ORG_B], allowedIds: [] },
          auth: { sub: 'user-1', tenantId: TENANT_A, orgId: ORG_A },
          translate,
        }),
      )
      expect(emptyAllowed?.status).toBe(403)

      const unauthorizedSelected = await captureCrudError(() =>
        resolveAuthorizedSingleOrgScope({
          scope: { tenantId: TENANT_A, selectedId: ORG_A, filterIds: [ORG_A], allowedIds: [ORG_B] },
          auth: { sub: 'user-1', tenantId: TENANT_A, orgId: ORG_A },
          translate,
        }),
      )
      expect(unauthorizedSelected?.status).toBe(403)
    })

    it('rejects feature-rejected selection with 403 without clearing cookie', async () => {
      const scope: OrganizationScope = {
        tenantId: TENANT_A,
        selectedId: null,
        filterIds: [],
        allowedIds: [ORG_B],
        selectionRejected: true,
      }
      mockIsSelectionRejectedByFeatureScope.mockReturnValue(true)

      const err = await captureCrudError(() =>
        resolveAuthorizedSingleOrgScope({
          scope,
          auth: { sub: 'user-1', tenantId: TENANT_A, orgId: ORG_A },
          request: new Request('http://localhost/api/staff/leave-requests/accept', { method: 'POST' }),
          translate,
        }),
      )
      expect(err?.status).toBe(403)
      expect(err?.headers).toBeUndefined()
    })

    it('rejects stale selection with 422 organization_selection_invalid and clears cookie on GET only', async () => {
      const scope: OrganizationScope = {
        tenantId: TENANT_A,
        selectedId: null,
        filterIds: [ORG_B],
        allowedIds: [ORG_B],
        selectionRejected: true,
      }
      const postErr = await captureCrudError(() =>
        throwIfSelectionRejected(
          scope,
          new Request('http://localhost/api/staff/leave-requests/accept', { method: 'POST' }),
          translate,
        ),
      )
      expect(postErr?.status).toBe(422)
      expect(postErr?.body).toMatchObject({ code: 'organization_selection_invalid' })
      expect(postErr?.headers).toBeUndefined()

      const deleteErr = await captureCrudError(() =>
        throwIfSelectionRejected(
          scope,
          new Request('http://localhost/api/staff/timesheets/tags/task-assignments', { method: 'DELETE' }),
          translate,
        ),
      )
      expect(deleteErr?.status).toBe(422)
      expect(deleteErr?.body).toMatchObject({ code: 'organization_selection_invalid' })
      expect(deleteErr?.headers).toBeUndefined()

      const getErr = await captureCrudError(() =>
        throwIfSelectionRejected(
          scope,
          new Request('http://localhost/api/staff/team-members/self', { method: 'GET' }),
          translate,
        ),
      )
      expect(getErr?.status).toBe(422)
      expect(getErr?.body).toMatchObject({ code: 'organization_selection_invalid' })
      expect(getErr?.headers?.['set-cookie']).toContain('om_selected_org=;')
      expect(getErr?.headers?.['set-cookie']).toContain('Max-Age=0')
    })

    it('resolves authorized selected org and overrides scopedAuth.orgId instead of raw auth.orgId', async () => {
      const scope: OrganizationScope = {
        tenantId: TENANT_A,
        selectedId: ORG_B,
        filterIds: [ORG_B, ORG_C],
        allowedIds: [ORG_B],
      }
      const resolved = await resolveAuthorizedSingleOrgScope({
        scope,
        auth: { sub: 'user-1', tenantId: TENANT_A, orgId: ORG_A },
        request: new Request('http://localhost/api/staff/team-members/tags/assign', { method: 'POST' }),
        translate,
      })
      expect(resolved.tenantId).toBe(TENANT_A)
      expect(resolved.organizationId).toBe(ORG_B)
      expect(resolved.scopedAuth.orgId).toBe(ORG_B)
      expect(resolved.organizationIds).toEqual([ORG_B])
    })

    it('resolves superadmin home org default when no cookie is present and tenant matches actor tenant', async () => {
      mockResolveOrganizationScopeForRequest.mockResolvedValue({
        tenantId: TENANT_A,
        selectedId: ORG_A,
        filterIds: [ORG_A],
        allowedIds: null,
      })
      const resolved = await resolveAuthorizedSingleOrgScope({
        container: fakeContainer,
        scope: { tenantId: TENANT_A, selectedId: null, filterIds: null, allowedIds: null },
        auth: { sub: 'admin-1', tenantId: TENANT_A, orgId: ORG_A, isSuperAdmin: true },
        request: new Request('http://localhost/api/staff/leave-requests/accept', { method: 'POST' }),
        translate,
      })
      expect(resolved.organizationId).toBe(ORG_A)
      expect(resolved.scopedAuth.orgId).toBe(ORG_A)
      expect(resolved.organizationIds).toEqual([ORG_A])
    })

    it('refuses superadmin default home org when viewing a foreign tenant without selected org', async () => {
      const err = await captureCrudError(() =>
        resolveAuthorizedSingleOrgScope({
          container: fakeContainer,
          scope: { tenantId: TENANT_B, selectedId: null, filterIds: null, allowedIds: null },
          auth: { sub: 'admin-1', tenantId: TENANT_B, actorTenantId: TENANT_A, orgId: null, actorOrgId: ORG_A, isSuperAdmin: true },
          request: new Request('http://localhost/api/staff/leave-requests/accept', { method: 'POST' }),
          translate,
        }),
      )
      expect(err?.status).toBe(400)
      expect(err?.body).toMatchObject({ code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE })
    })
  })

  describe('resolveAuthorizedSelfReadScope', () => {
    it('rejects missing auth (401), cross-tenant non-superadmin (403), empty scope (403), and stale GET selection (422 + Set-Cookie)', async () => {
      const noAuth = await captureCrudError(() =>
        resolveAuthorizedSelfReadScope({
          scope: { tenantId: TENANT_A, selectedId: ORG_A, filterIds: [ORG_A], allowedIds: [ORG_A] },
          auth: null,
          translate,
        }),
      )
      expect(noAuth?.status).toBe(401)

      const crossTenant = await captureCrudError(() =>
        resolveAuthorizedSelfReadScope({
          scope: { tenantId: TENANT_B, selectedId: ORG_B, filterIds: [ORG_B], allowedIds: [ORG_B] },
          auth: { sub: 'user-1', tenantId: TENANT_A, orgId: ORG_A },
          translate,
        }),
      )
      expect(crossTenant?.status).toBe(403)

      const emptyScope = await captureCrudError(() =>
        resolveAuthorizedSelfReadScope({
          scope: { tenantId: TENANT_A, selectedId: null, filterIds: [], allowedIds: [] },
          auth: { sub: 'user-1', tenantId: TENANT_A, orgId: ORG_A },
          translate,
        }),
      )
      expect(emptyScope?.status).toBe(403)

      const staleGet = await captureCrudError(() =>
        resolveAuthorizedSelfReadScope({
          scope: { tenantId: TENANT_A, selectedId: null, filterIds: [ORG_B], allowedIds: [ORG_B], selectionRejected: true },
          auth: { sub: 'user-1', tenantId: TENANT_A, orgId: ORG_A },
          request: new Request('http://localhost/api/staff/team-members/self', { method: 'GET' }),
          translate,
        }),
      )
      expect(staleGet?.status).toBe(422)
      expect(staleGet?.headers?.['set-cookie']).toContain('om_selected_org=;')
    })

    it('never falls back to raw auth.orgId when selectedId is null', () => {
      const resolved = resolveAuthorizedSelfReadScope({
        scope: { tenantId: TENANT_A, selectedId: null, filterIds: [ORG_B], allowedIds: [ORG_B] },
        auth: { sub: 'user-1', tenantId: TENANT_A, orgId: ORG_A },
        request: new Request('http://localhost/api/staff/team-members/self', { method: 'GET' }),
        translate,
      })
      expect(resolved).toMatchObject({
        tenantId: TENANT_A,
        preferredOrganizationId: null,
        allowedOrganizationIds: [ORG_B],
      })
      expect(resolved?.scopedAuth.orgId).toBeNull()
    })
  })

  describe('assertExplicitBodyScopeMatches', () => {
    const resolved = { tenantId: TENANT_A, organizationId: ORG_B }

    it('accepts omitted or matching organizationId/tenantId (camelCase and snake_case) and trims whitespace', () => {
      expect(assertExplicitBodyScopeMatches({ id: 'x' }, resolved, translate)).toEqual({ id: 'x' })
      expect(
        assertExplicitBodyScopeMatches(
          { organizationId: `  ${ORG_B}  `, tenantId: ` ${TENANT_A} ` },
          resolved,
          translate,
        ),
      ).toEqual({ organizationId: ORG_B, tenantId: TENANT_A })
      expect(
        assertExplicitBodyScopeMatches(
          { organization_id: ORG_B, tenant_id: TENANT_A },
          resolved,
          translate,
        ),
      ).toEqual({ organization_id: ORG_B, tenant_id: TENANT_A })
    })

    it('rejects mismatched organizationId/organization_id or tenantId/tenant_id with 403', async () => {
      for (const body of [
        { organizationId: ORG_A },
        { organization_id: ORG_A },
        { tenantId: TENANT_B },
        { tenant_id: TENANT_B },
      ]) {
        const err = await captureCrudError(() => assertExplicitBodyScopeMatches(body, resolved, translate))
        expect(err?.status).toBe(403)
      }
    })

    it('rejects non-string or blank organizationId/tenantId with 400', async () => {
      for (const body of [
        { organizationId: '' },
        { organizationId: '   ' },
        { organizationId: 123 },
        { organization_id: [] },
        { tenantId: '' },
        { tenantId: '   ' },
        { tenant_id: false },
      ]) {
        const err = await captureCrudError(() => assertExplicitBodyScopeMatches(body, resolved, translate))
        expect(err?.status).toBe(400)
      }
    })
  })

  describe('isOrganizationAllowedByScope', () => {
    it('returns false when scope is unresolved or org is outside allowedIds or filterIds', () => {
      expect(isOrganizationAllowedByScope(null, ORG_A)).toBe(false)
      expect(isOrganizationAllowedByScope({ tenantId: null, selectedId: ORG_A, filterIds: [ORG_A], allowedIds: [ORG_A] }, ORG_A)).toBe(false)
      expect(isOrganizationAllowedByScope({ tenantId: TENANT_A, selectedId: ORG_A, filterIds: [ORG_B], allowedIds: [ORG_A] }, ORG_A)).toBe(false)
      expect(isOrganizationAllowedByScope({ tenantId: TENANT_A, selectedId: ORG_A, filterIds: [ORG_A], allowedIds: [ORG_B] }, ORG_A)).toBe(false)
      expect(isOrganizationAllowedByScope({ tenantId: TENANT_A, selectedId: ORG_B, filterIds: [ORG_B], allowedIds: [ORG_B] }, ORG_B)).toBe(true)
    })
  })
})
