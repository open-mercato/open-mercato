/** @jest-environment node */
import type { AwilixContainer } from 'awilix'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import {
  resolveAuthorizedCrudListItemOrganizationId,
  resolveAuthorizedCrudWriteScope,
  resolveRequestOrganizationId,
} from '../lib/requestOrganization'

const resolveScope = jest.fn()
const isSelectionRejectedByFeatureScope = jest.fn(() => false)

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => resolveScope(...args),
  isSelectionRejectedByFeatureScope: (...args: unknown[]) => isSelectionRejectedByFeatureScope(...args),
}))

const TENANT = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT = '99999999-9999-4999-8999-999999999999'
const HOME_ORG = '22222222-2222-4222-8222-222222222222'
const SELECTED_ORG = '33333333-3333-4333-8333-333333333333'
const OTHER_ORG = '44444444-4444-4444-8444-444444444444'

const auth = { sub: 'user-1', tenantId: TENANT, orgId: HOME_ORG }
const container = {} as AwilixContainer
const req = new Request('http://localhost/api/agent_orchestrator/runs')

beforeEach(() => {
  resolveScope.mockReset()
  isSelectionRejectedByFeatureScope.mockReset()
  isSelectionRejectedByFeatureScope.mockReturnValue(false)
})

describe('resolveRequestOrganizationId', () => {
  it('returns the organization selected in the switcher instead of the home organization', async () => {
    resolveScope.mockResolvedValue({ selectedId: SELECTED_ORG, filterIds: [SELECTED_ORG], allowedIds: [HOME_ORG, SELECTED_ORG], tenantId: TENANT })
    await expect(resolveRequestOrganizationId({ req, auth, container })).resolves.toBe(SELECTED_ORG)
    expect(resolveScope).toHaveBeenCalledWith({ container, auth, request: req })
  })

  it('falls back to the home organization when no single organization is selected', async () => {
    resolveScope.mockResolvedValue({ selectedId: null, filterIds: null, allowedIds: null, tenantId: TENANT })
    await expect(resolveRequestOrganizationId({ req, auth, container })).resolves.toBe(HOME_ORG)
  })

  it('returns null without falling back to auth.orgId when om_selected_org=__all__ is explicitly selected', async () => {
    resolveScope.mockResolvedValue({ selectedId: null, filterIds: null, allowedIds: null, tenantId: TENANT })
    const allOrgsReq = new Request('http://localhost/api/agent_orchestrator/runs', {
      method: 'POST',
      headers: { cookie: 'om_selected_org=__all__' },
    })
    await expect(resolveRequestOrganizationId({ req: allOrgsReq, auth, container })).resolves.toBeNull()
  })

  it('returns null under explicit om_selected_org=__all__ when role is limited to org B without throwing 403 or falling back to home org A', async () => {
    resolveScope.mockResolvedValue({
      selectedId: null,
      filterIds: [SELECTED_ORG],
      allowedIds: [SELECTED_ORG],
      tenantId: TENANT,
    })
    const allOrgsReq = new Request('http://localhost/api/agent_orchestrator/runs', {
      method: 'POST',
      headers: { cookie: 'om_selected_org=__all__' },
    })
    await expect(resolveRequestOrganizationId({ req: allOrgsReq, auth, container })).resolves.toBeNull()
  })

  it('returns null without a selection or a home organization', async () => {
    resolveScope.mockResolvedValue({ selectedId: null, filterIds: null, allowedIds: null, tenantId: TENANT })
    await expect(resolveRequestOrganizationId({ req, auth: { ...auth, orgId: null }, container })).resolves.toBeNull()
  })

  it('denies with a 403 when the organization scope is explicitly empty', async () => {
    resolveScope.mockResolvedValue({ selectedId: null, filterIds: [], allowedIds: [], tenantId: TENANT })
    const error = await resolveRequestOrganizationId({ req, auth, container }).catch((err: unknown) => err)
    expect(isCrudHttpError(error)).toBe(true)
    expect((error as { status: number }).status).toBe(403)
  })

  it('denies with a 403 when home org A is outside a role limited to org B and nothing is selected (#13898)', async () => {
    resolveScope.mockResolvedValue({ selectedId: null, filterIds: [SELECTED_ORG], allowedIds: [SELECTED_ORG], tenantId: TENANT })
    const error = await resolveRequestOrganizationId({ req, auth, container }).catch((err: unknown) => err)
    expect(isCrudHttpError(error)).toBe(true)
    expect((error as { status: number }).status).toBe(403)
  })

  it('rejects with 422 organization_selection_invalid when selectionRejected is true (clearing cookie on GET only)', async () => {
    resolveScope.mockResolvedValue({
      selectedId: HOME_ORG,
      filterIds: [HOME_ORG],
      allowedIds: null,
      tenantId: TENANT,
      selectionRejected: true,
    })

    const getError = await resolveRequestOrganizationId({ req, auth, container }).catch((err: unknown) => err)
    expect(isCrudHttpError(getError)).toBe(true)
    expect((getError as { status: number; body: { code?: string }; headers?: Record<string, string> }).status).toBe(422)
    expect((getError as { body: { code?: string } }).body.code).toBe('organization_selection_invalid')
    expect((getError as { headers?: Record<string, string> }).headers?.['set-cookie']).toContain('om_selected_org=')

    const postReq = new Request('http://localhost/api/agent_orchestrator/runs', { method: 'POST' })
    const postError = await resolveRequestOrganizationId({ req: postReq, auth, container }).catch((err: unknown) => err)
    expect(isCrudHttpError(postError)).toBe(true)
    expect((postError as { status: number }).status).toBe(422)
    expect((postError as { headers?: Record<string, string> }).headers).toBeUndefined()
  })

  it('rejects with 403 when selectionRejected is caused by feature scope or empty allowedIds', async () => {
    isSelectionRejectedByFeatureScope.mockReturnValue(true)
    resolveScope.mockResolvedValue({
      selectedId: null,
      filterIds: [],
      allowedIds: [SELECTED_ORG],
      tenantId: TENANT,
      selectionRejected: true,
    })
    const error = await resolveRequestOrganizationId({ req, auth, container }).catch((err: unknown) => err)
    expect(isCrudHttpError(error)).toBe(true)
    expect((error as { status: number }).status).toBe(403)
  })

  it('rejects with 403 on non-superadmin cross-tenant scope mismatch (even when selectionRejected is also true) and allows verified superadmin cross-tenant scope', async () => {
    resolveScope.mockResolvedValue({
      selectedId: SELECTED_ORG,
      filterIds: [SELECTED_ORG],
      allowedIds: [SELECTED_ORG],
      tenantId: OTHER_TENANT,
    })
    const error = await resolveRequestOrganizationId({ req, auth, container }).catch((err: unknown) => err)
    expect(isCrudHttpError(error)).toBe(true)
    expect((error as { status: number }).status).toBe(403)

    resolveScope.mockResolvedValueOnce({
      selectedId: HOME_ORG,
      filterIds: [HOME_ORG],
      allowedIds: null,
      tenantId: OTHER_TENANT,
      selectionRejected: true,
    })
    const crossTenantRejectedError = await resolveRequestOrganizationId({ req, auth, container }).catch((err: unknown) => err)
    expect(isCrudHttpError(crossTenantRejectedError)).toBe(true)
    expect((crossTenantRejectedError as { status: number }).status).toBe(403)

    await expect(
      resolveRequestOrganizationId({ req, auth: { ...auth, isSuperAdmin: true }, container }),
    ).resolves.toBe(SELECTED_ORG)
  })
})

describe('resolveAuthorizedCrudWriteScope', () => {
  function makeCrudCtx(overrides: Partial<CrudCtx> = {}): CrudCtx {
    return {
      container,
      auth,
      organizationScope: {
        selectedId: SELECTED_ORG,
        filterIds: [SELECTED_ORG],
        allowedIds: [SELECTED_ORG],
        tenantId: TENANT,
      },
      selectedOrganizationId: SELECTED_ORG,
      organizationIds: [SELECTED_ORG],
      request: new Request('http://localhost/api/agent_orchestrator/eval-assertions', { method: 'POST' }),
      ...overrides,
    }
  }

  it('returns the authorized selected organization without touching auth.orgId', () => {
    expect(resolveAuthorizedCrudWriteScope(makeCrudCtx())).toEqual({
      tenantId: TENANT,
      organizationId: SELECTED_ORG,
    })
  })

  it('fails closed with 400 organization_scope_required when selectedOrganizationId is null even if auth.orgId is set', () => {
    const ctx = makeCrudCtx({
      selectedOrganizationId: null,
      organizationScope: {
        selectedId: null,
        filterIds: [SELECTED_ORG],
        allowedIds: [SELECTED_ORG],
        tenantId: TENANT,
      },
      organizationIds: [SELECTED_ORG],
    })
    let caught: unknown
    try {
      resolveAuthorizedCrudWriteScope(ctx)
    } catch (err) {
      caught = err
    }
    expect(isCrudHttpError(caught)).toBe(true)
    expect((caught as { status: number; body: { code?: string } }).status).toBe(400)
    expect((caught as { body: { code?: string } }).body.code).toBe('organization_scope_required')
  })

  it('fails closed with 403 when organizationScope is missing or empty or excludes selectedOrganizationId', () => {
    for (const ctx of [
      makeCrudCtx({ organizationScope: null }),
      makeCrudCtx({
        organizationScope: { selectedId: null, filterIds: [], allowedIds: [], tenantId: TENANT },
        selectedOrganizationId: null,
        organizationIds: [],
      }),
      makeCrudCtx({
        selectedOrganizationId: HOME_ORG,
        organizationScope: { selectedId: HOME_ORG, filterIds: [SELECTED_ORG], allowedIds: [SELECTED_ORG], tenantId: TENANT },
        organizationIds: [SELECTED_ORG],
      }),
    ]) {
      let caught: unknown
      try {
        resolveAuthorizedCrudWriteScope(ctx)
      } catch (err) {
        caught = err
      }
      expect(isCrudHttpError(caught)).toBe(true)
      expect((caught as { status: number }).status).toBe(403)
    }
  })

  it('fails closed with 422 when selectionRejected is true on write and 403 when rejected by feature scope', () => {
    const ctx = makeCrudCtx({
      organizationScope: {
        selectedId: HOME_ORG,
        filterIds: [HOME_ORG],
        allowedIds: null,
        tenantId: TENANT,
        selectionRejected: true,
      },
      selectedOrganizationId: HOME_ORG,
      organizationIds: [HOME_ORG],
    })
    let caught: unknown
    try {
      resolveAuthorizedCrudWriteScope(ctx)
    } catch (err) {
      caught = err
    }
    expect(isCrudHttpError(caught)).toBe(true)
    expect((caught as { status: number; body: { code?: string } }).status).toBe(422)
    expect((caught as { body: { code?: string } }).body.code).toBe('organization_selection_invalid')

    isSelectionRejectedByFeatureScope.mockReturnValue(true)
    let featureCaught: unknown
    try {
      resolveAuthorizedCrudWriteScope(
        makeCrudCtx({
          organizationScope: {
            selectedId: null,
            filterIds: [],
            allowedIds: [SELECTED_ORG],
            tenantId: TENANT,
            selectionRejected: true,
          },
          selectedOrganizationId: null,
          organizationIds: [],
        }),
      )
    } catch (err) {
      featureCaught = err
    }
    expect(isCrudHttpError(featureCaught)).toBe(true)
    expect((featureCaught as { status: number }).status).toBe(403)
  })

  it('allows unrestricted scope with valid selectedOrganizationId and enforces null scope.tenantId only for non-superadmins', () => {
    expect(
      resolveAuthorizedCrudWriteScope(
        makeCrudCtx({
          organizationScope: { selectedId: SELECTED_ORG, filterIds: null, allowedIds: null, tenantId: TENANT },
          selectedOrganizationId: SELECTED_ORG,
          organizationIds: null,
        }),
      ),
    ).toEqual({ tenantId: TENANT, organizationId: SELECTED_ORG })

    const nullTenantCtx = makeCrudCtx({
      organizationScope: { selectedId: SELECTED_ORG, filterIds: [SELECTED_ORG], allowedIds: [SELECTED_ORG], tenantId: null },
    })
    let nonSuperErr: unknown
    try {
      resolveAuthorizedCrudWriteScope(nullTenantCtx)
    } catch (err) {
      nonSuperErr = err
    }
    expect(isCrudHttpError(nonSuperErr)).toBe(true)
    expect((nonSuperErr as { status: number }).status).toBe(403)

    expect(
      resolveAuthorizedCrudWriteScope({
        ...nullTenantCtx,
        auth: { ...auth, isSuperAdmin: true },
      }),
    ).toEqual({ tenantId: TENANT, organizationId: SELECTED_ORG })
  })
})

describe('resolveAuthorizedCrudListItemOrganizationId', () => {
  it('returns the item organization_id when authorized under multi-org All organizations and never falls back to auth.orgId', () => {
    const ctx: CrudCtx = {
      container,
      auth,
      organizationScope: {
        selectedId: null,
        filterIds: [SELECTED_ORG, OTHER_ORG],
        allowedIds: [SELECTED_ORG, OTHER_ORG],
        tenantId: TENANT,
      },
      selectedOrganizationId: null,
      organizationIds: [SELECTED_ORG, OTHER_ORG],
    }
    expect(resolveAuthorizedCrudListItemOrganizationId(ctx, { organization_id: SELECTED_ORG })).toBe(SELECTED_ORG)
    expect(resolveAuthorizedCrudListItemOrganizationId(ctx, { organization_id: OTHER_ORG })).toBe(OTHER_ORG)
    expect(resolveAuthorizedCrudListItemOrganizationId(ctx, { organization_id: HOME_ORG })).toBeNull()
    expect(resolveAuthorizedCrudListItemOrganizationId(ctx, {})).toBeNull()
  })

  it('allows superadmin cross-tenant/null-tenant scope items while denying non-superadmin cross-tenant scope', () => {
    const crossTenantCtx: CrudCtx = {
      container,
      auth,
      organizationScope: {
        selectedId: null,
        filterIds: null,
        allowedIds: null,
        tenantId: OTHER_TENANT,
      },
      selectedOrganizationId: null,
      organizationIds: null,
    }
    expect(resolveAuthorizedCrudListItemOrganizationId(crossTenantCtx, { organization_id: SELECTED_ORG })).toBeNull()
    expect(
      resolveAuthorizedCrudListItemOrganizationId(
        { ...crossTenantCtx, auth: { ...auth, isSuperAdmin: true } },
        { organization_id: SELECTED_ORG },
      ),
    ).toBe(SELECTED_ORG)
  })
})
