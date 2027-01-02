/** @jest-environment node */
import type { EntityManager } from '@mikro-orm/postgresql'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { unsafeCreateReadScope } from '@open-mercato/shared/lib/auth/readScopeUnsafe'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import {
  isSelectionRejectedByFeatureScope,
  resolveFeatureCheckContext,
  resolveOrganizationScope,
  type FeatureCheckContext,
  type OrganizationScope,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import {
  CLEAR_SELECTED_ORG_COOKIE,
  assertAuthorizedTenantId,
  buildCrudErrorResponse,
  isUnresolvedScopeSentinel,
  resolveAuthorizedAuditReadScope,
  resolveAuthorizedAuditReplayScope,
  throwIfSelectionRejected,
} from '@open-mercato/core/modules/audit_logs/lib/authorizedOrgScope'
import { authorizeAuditReplayWithEntityManager } from '@open-mercato/core/modules/audit_logs/lib/replayAuthorization'
import { GET as actionsGET } from '@open-mercato/core/modules/audit_logs/api/audit-logs/actions/route'
import { GET as exportGET } from '@open-mercato/core/modules/audit_logs/api/audit-logs/actions/export/route'
import { GET as accessGET } from '@open-mercato/core/modules/audit_logs/api/audit-logs/access/route'
import { POST as undoPOST } from '@open-mercato/core/modules/audit_logs/api/audit-logs/actions/undo/route'
import { POST as redoPOST } from '@open-mercato/core/modules/audit_logs/api/audit-logs/actions/redo/route'

const TENANT_1 = '11111111-1111-4111-8111-111111111111'
const TENANT_2 = '11111111-1111-4111-8111-111111111112'
const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ORG_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const ORG_C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const USER_1 = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'

const mockRbac = {
  userHasAllFeatures: jest.fn(),
  userHasAllFeaturesWithEntityManager: jest.fn(),
  resolveFeatureOrganizationAccess: jest.fn(),
  resolveFeatureOrganizationAccessWithEntityManager: jest.fn(),
  loadAcl: jest.fn(),
  loadAclWithEntityManager: jest.fn(),
  getGrantedFeatures: jest.fn(),
}

const mockActionLogs = {
  list: jest.fn(),
  listScoped: jest.fn(),
  log: jest.fn(),
  findByUndoToken: jest.fn(),
  latestUndoableForResource: jest.fn(),
  latestUndoableForActor: jest.fn(),
  findById: jest.fn(),
  latestUndoneForActor: jest.fn(),
  markRedone: jest.fn(),
}

const mockAccessLogs = {
  list: jest.fn(),
  listScoped: jest.fn(),
}

const mockCommandBus = {
  undo: jest.fn(),
  execute: jest.fn(),
}

const mockEm = {
  find: jest.fn(async () => []),
  findOne: jest.fn(async () => null),
}

const mockReplayEm = {
  find: jest.fn(async () => []),
  findOne: jest.fn(async () => null),
}

const mockLogDataExport = jest.fn(async () => undefined)

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    hasRegistration: (token: string) => token !== 'actionLogRedactors',
    resolve: (token: string) => {
      if (token === 'rbacService') return mockRbac
      if (token === 'actionLogService') return mockActionLogs
      if (token === 'accessLogService') return mockAccessLogs
      if (token === 'commandBus') return mockCommandBus
      if (token === 'em') return mockEm
      return null
    },
  })),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => {
  const actual = jest.requireActual('@open-mercato/core/modules/directory/utils/organizationScope')
  return {
    ...actual,
    resolveFeatureCheckContext: jest.fn(),
    resolveOrganizationScope: jest.fn(),
    isSelectionRejectedByFeatureScope: jest.fn(() => false),
  }
})

jest.mock('@open-mercato/core/modules/audit_logs/api/audit-logs/display', () => ({
  loadAuditLogDisplayMaps: jest.fn(async () => ({ actors: {}, tenants: {}, organizations: {} })),
}))

jest.mock('@open-mercato/shared/lib/crud/export-audit', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/crud/export-audit')
  return {
    ...actual,
    logDataExport: (...args: unknown[]) => mockLogDataExport(...args),
  }
})

function makeGetRequest(path: string, cookie?: string) {
  return new Request(`http://localhost/api/audit_logs/audit-logs/${path}`, {
    method: 'GET',
    headers: cookie ? { cookie } : {},
  })
}

function makePostRequest(path: string, body: unknown, cookie?: string) {
  return new Request(`http://localhost/api/audit_logs/audit-logs/${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(cookie ? { cookie } : {}),
    },
    body: JSON.stringify(body),
  })
}

const homeOrgAAuth = {
  sub: USER_1,
  tenantId: TENANT_1,
  orgId: ORG_A,
  roles: [],
  isSuperAdmin: false,
}

describe('audit_logs authorizedOrgScope helper', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    ;(isSelectionRejectedByFeatureScope as jest.Mock).mockReturnValue(false)
  })

  describe('isUnresolvedScopeSentinel', () => {
    it('detects missing scope, empty/whitespace tenantId, and null tenantId for tenant-bound callers', () => {
      expect(isUnresolvedScopeSentinel(null)).toBe(true)
      expect(isUnresolvedScopeSentinel(undefined)).toBe(true)
      expect(isUnresolvedScopeSentinel({ selectedId: null, filterIds: null, allowedIds: null, tenantId: '' })).toBe(true)
      expect(isUnresolvedScopeSentinel({ selectedId: null, filterIds: null, allowedIds: null, tenantId: '   ' })).toBe(true)
      expect(isUnresolvedScopeSentinel(
        { selectedId: null, filterIds: null, allowedIds: null, tenantId: null },
        { allowTenantlessSuperAdmin: true, auth: homeOrgAAuth },
      )).toBe(true)
      expect(isUnresolvedScopeSentinel(
        { selectedId: null, filterIds: null, allowedIds: null, tenantId: null },
        { allowTenantlessSuperAdmin: true, auth: { ...homeOrgAAuth, isSuperAdmin: true } },
      )).toBe(true)
    })

    it('allows null tenantId strictly for tenant-less superadmins when opted in', () => {
      expect(isUnresolvedScopeSentinel(
        { selectedId: null, filterIds: null, allowedIds: null, tenantId: null },
        { allowTenantlessSuperAdmin: true, auth: { sub: USER_1, tenantId: null, orgId: null, isSuperAdmin: true } },
      )).toBe(false)
    })
  })

  describe('throwIfSelectionRejected', () => {
    it('throws 422 with Set-Cookie clear header on GET', () => {
      const scope: OrganizationScope = {
        selectedId: null,
        filterIds: [],
        allowedIds: [ORG_B],
        tenantId: TENANT_1,
        selectionRejected: true,
      }
      let caught: unknown
      try {
        throwIfSelectionRejected(scope, makeGetRequest('actions', `om_selected_org=${ORG_C}`))
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(CrudHttpError)
      const httpErr = caught as CrudHttpError
      expect(httpErr.status).toBe(422)
      expect(httpErr.body.code).toBe('organization_selection_invalid')
      expect(new Headers(httpErr.headers).get('set-cookie')).toBe(CLEAR_SELECTED_ORG_COOKIE)
    })

    it('throws 422 without Set-Cookie clear header on POST', () => {
      const scope: OrganizationScope = {
        selectedId: null,
        filterIds: [],
        allowedIds: [ORG_B],
        tenantId: TENANT_1,
        selectionRejected: true,
      }
      let caught: unknown
      try {
        throwIfSelectionRejected(scope, makePostRequest('actions/undo', { undoToken: 'tk' }, `om_selected_org=${ORG_C}`))
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(CrudHttpError)
      const httpErr = caught as CrudHttpError
      expect(httpErr.status).toBe(422)
      expect(httpErr.body.code).toBe('organization_selection_invalid')
      expect(httpErr.headers).toBeUndefined()
    })

    it('throws 403 without clearing cookie when rejected by feature scope', () => {
      ;(isSelectionRejectedByFeatureScope as jest.Mock).mockReturnValue(true)
      const scope: OrganizationScope = {
        selectedId: null,
        filterIds: [],
        allowedIds: [ORG_B],
        tenantId: TENANT_1,
        selectionRejected: true,
      }
      let caught: unknown
      try {
        throwIfSelectionRejected(scope, makeGetRequest('actions', `om_selected_org=${ORG_A}`))
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(CrudHttpError)
      const httpErr = caught as CrudHttpError
      expect(httpErr.status).toBe(403)
      expect(httpErr.headers).toBeUndefined()
    })
  })

  describe('assertAuthorizedTenantId', () => {
    it('throws 403 on cross-tenant scope mismatch for non-superadmin', () => {
      expect(() =>
        assertAuthorizedTenantId(
          { selectedId: ORG_B, filterIds: [ORG_B], allowedIds: [ORG_B], tenantId: TENANT_2 },
          homeOrgAAuth,
        ),
      ).toThrow(expect.objectContaining({ status: 403 }))
    })

    it('allows superadmin tenant override', () => {
      const resolved = assertAuthorizedTenantId(
        { selectedId: ORG_B, filterIds: [ORG_B], allowedIds: null, tenantId: TENANT_2 },
        { ...homeOrgAAuth, isSuperAdmin: true },
      )
      expect(resolved).toBe(TENANT_2)
    })
  })

  describe('resolveAuthorizedAuditReadScope & resolveAuthorizedAuditReplayScope', () => {
    it('binds scopedAuth.orgId to authorized org B and never falls back to home org A', () => {
      const scope: OrganizationScope = {
        selectedId: ORG_B,
        filterIds: [ORG_B],
        allowedIds: [ORG_B],
        tenantId: TENANT_1,
      }
      const featureContext: FeatureCheckContext = {
        organizationId: ORG_B,
        scope,
        allowedOrganizationIds: [ORG_B],
      }
      const readScope = unsafeCreateReadScope({
        kind: 'tenant',
        tenantId: TENANT_1,
        organizations: { kind: 'some', ids: [ORG_B] },
      })

      const resolvedRead = resolveAuthorizedAuditReadScope({
        auth: homeOrgAAuth,
        featureContext,
        readScope,
        organizationId: ORG_B,
        request: makeGetRequest('actions', `om_selected_org=${ORG_B}`),
        emptyScopeBehavior: 'forbid',
      })
      expect(resolvedRead.scopedAuth.orgId).toBe(ORG_B)
      expect(resolvedRead.scopedAuth.tenantId).toBe(TENANT_1)

      const resolvedReplay = resolveAuthorizedAuditReplayScope({
        auth: homeOrgAAuth,
        scope,
        organizationId: ORG_B,
        request: makePostRequest('actions/undo', { undoToken: 'tk' }, `om_selected_org=${ORG_B}`),
      })
      expect(resolvedReplay.scopedAuth.orgId).toBe(ORG_B)
      expect(resolvedReplay.selectedOrganizationId).toBe(ORG_B)
      expect(resolvedReplay.singleOrganizationId).toBe(ORG_B)
      expect(resolvedReplay.organizationIds).toEqual([ORG_B])
    })

    it('sets scopedAuth.orgId and singleOrganizationId to null on All organizations instead of home org A', () => {
      const scope: OrganizationScope = {
        selectedId: null,
        filterIds: [ORG_B],
        allowedIds: [ORG_B],
        tenantId: TENANT_1,
      }
      const resolvedReplay = resolveAuthorizedAuditReplayScope({
        auth: homeOrgAAuth,
        scope,
        organizationId: ORG_A, // stale/unauthorized home org outside allowedIds
        request: makePostRequest('actions/undo', { undoToken: 'tk' }, 'om_selected_org=__all__'),
      })
      expect(resolvedReplay.scopedAuth.orgId).toBeNull()
      expect(resolvedReplay.featureOrganizationId).toBeNull()
      expect(resolvedReplay.singleOrganizationId).toBeNull()
      expect(resolvedReplay.selectedOrganizationId).toBeNull()
      expect(resolvedReplay.allOrganizationsSelected).toBe(true)
      expect(resolvedReplay.organizationIds).toEqual([ORG_B])
    })

    it('preserves Set-Cookie headers in buildCrudErrorResponse', async () => {
      const err = new CrudHttpError(
        422,
        { error: 'Invalid selection', code: 'organization_selection_invalid' },
        { headers: { 'set-cookie': CLEAR_SELECTED_ORG_COOKIE } },
      )
      const res = buildCrudErrorResponse(err)
      expect(res.status).toBe(422)
      expect(res.headers.get('set-cookie')).toBe(CLEAR_SELECTED_ORG_COOKIE)
      await expect(res.json()).resolves.toEqual({
        error: 'Invalid selection',
        code: 'organization_selection_invalid',
      })
    })
  })
})

describe('audit_logs routes authorized org scope hardening (GHSA-gc7f-6wj9-chc2)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    ;(isSelectionRejectedByFeatureScope as jest.Mock).mockReturnValue(false)
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue(homeOrgAAuth)
    mockRbac.userHasAllFeatures.mockResolvedValue(false)
    mockRbac.userHasAllFeaturesWithEntityManager.mockImplementation(
      async (_em, _userId, features: string[]) => features.every((feature) => feature.endsWith('_self')),
    )
    mockRbac.resolveFeatureOrganizationAccess.mockResolvedValue({
      unrestricted: false,
      filterOrganizationIds: (orgs: readonly { id: string }[]) => orgs.filter((o) => o.id === ORG_B).map((o) => o.id),
    })
    mockRbac.resolveFeatureOrganizationAccessWithEntityManager.mockResolvedValue({
      unrestricted: false,
      filterOrganizationIds: (orgs: readonly { id: string }[]) => orgs.filter((o) => o.id === ORG_B).map((o) => o.id),
    })
    mockRbac.loadAcl.mockResolvedValue({ isSuperAdmin: false, features: [], organizations: [ORG_B] })
    mockRbac.loadAclWithEntityManager.mockResolvedValue({ isSuperAdmin: false, features: [], organizations: [ORG_B] })
    mockActionLogs.listScoped.mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 50, totalPages: 1 })
    mockAccessLogs.listScoped.mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 50, totalPages: 1 })
    mockActionLogs.findByUndoToken.mockResolvedValue(null)
    mockActionLogs.findById.mockResolvedValue(null)
    mockActionLogs.latestUndoableForResource.mockResolvedValue(null)
    mockActionLogs.latestUndoableForActor.mockResolvedValue(null)
    mockActionLogs.latestUndoneForActor.mockResolvedValue(null)
    mockCommandBus.undo.mockImplementation(async (_token, ctx) => {
      await ctx.replayTransactionGuard?.({
        operation: 'undo',
        logEntry: await mockActionLogs.findByUndoToken(_token),
        transactionalEm: mockReplayEm,
      })
    })
    mockCommandBus.execute.mockImplementation(async (_cmd, options) => {
      await options.ctx.replayTransactionGuard?.({
        operation: 'redo',
        logEntry: options.redoLogEntry,
        transactionalEm: mockReplayEm,
      })
      return { logEntry: null, replaySourceFinalized: true }
    })
  })

  describe.each([
    ['GET /actions', actionsGET, 'actions', mockActionLogs],
    ['GET /actions/export', exportGET, 'actions/export', mockActionLogs],
    ['GET /access', accessGET, 'access', mockAccessLogs],
  ] as const)('%s read-route fail-closed guarantees', (_label, handler, path, serviceMock) => {
    it('returns 422 + Set-Cookie clear header on stale selectionRejected before querying RBAC or logs', async () => {
      ;(resolveFeatureCheckContext as jest.Mock).mockResolvedValue({
        organizationId: ORG_B,
        scope: {
          selectedId: null,
          filterIds: [],
          allowedIds: [ORG_B],
          tenantId: TENANT_1,
          selectionRejected: true,
        },
      })

      const res = await handler(makeGetRequest(path, `om_selected_org=${ORG_C}`))

      expect(res.status).toBe(422)
      expect(res.headers.get('set-cookie')).toBe(CLEAR_SELECTED_ORG_COOKIE)
      await expect(res.json()).resolves.toMatchObject({ code: 'organization_selection_invalid' })
      expect(mockRbac.userHasAllFeatures).not.toHaveBeenCalled()
      expect(serviceMock.listScoped).not.toHaveBeenCalled()
      expect(serviceMock.list).not.toHaveBeenCalled()
    })

    it('returns 403 without clearing cookie when selectionRejected is caused by feature scope', async () => {
      ;(isSelectionRejectedByFeatureScope as jest.Mock).mockReturnValue(true)
      ;(resolveFeatureCheckContext as jest.Mock).mockResolvedValue({
        organizationId: ORG_A,
        scope: {
          selectedId: null,
          filterIds: [],
          allowedIds: [ORG_B],
          tenantId: TENANT_1,
          selectionRejected: true,
        },
      })

      const res = await handler(makeGetRequest(path, `om_selected_org=${ORG_A}`))

      expect(res.status).toBe(403)
      expect(res.headers.get('set-cookie')).toBeNull()
      expect(mockRbac.userHasAllFeatures).not.toHaveBeenCalled()
      expect(serviceMock.listScoped).not.toHaveBeenCalled()
    })

    it('rejects unresolved scope sentinel (tenantId: null) for tenant-bound caller', async () => {
      ;(resolveFeatureCheckContext as jest.Mock).mockResolvedValue({
        organizationId: null,
        scope: {
          selectedId: null,
          filterIds: null,
          allowedIds: null,
          tenantId: null,
        },
      })

      const res = await handler(makeGetRequest(path))

      expect(res.status).toBe(400)
      await expect(res.json()).resolves.toMatchObject({ code: 'organization_scope_required' })
      expect(serviceMock.listScoped).not.toHaveBeenCalled()
    })

    it('rejects cross-tenant scope mismatch with 403', async () => {
      ;(resolveFeatureCheckContext as jest.Mock).mockResolvedValue({
        organizationId: ORG_B,
        scope: {
          selectedId: ORG_B,
          filterIds: [ORG_B],
          allowedIds: [ORG_B],
          tenantId: TENANT_2,
        },
      })

      const res = await handler(makeGetRequest(path, `om_selected_org=${ORG_B}`))

      expect(res.status).toBe(403)
      expect(serviceMock.listScoped).not.toHaveBeenCalled()
    })
  })

  it('GET /actions/export passes scopedAuth with authorized org B (not home org A) to logDataExport', async () => {
    ;(resolveFeatureCheckContext as jest.Mock).mockResolvedValue({
      organizationId: ORG_B,
      scope: {
        selectedId: ORG_B,
        filterIds: [ORG_B],
        allowedIds: [ORG_B],
        tenantId: TENANT_1,
      },
    })

    const res = await exportGET(makeGetRequest('actions/export', `om_selected_org=${ORG_B}`))

    expect(res.status).toBe(200)
    expect(mockLogDataExport).toHaveBeenCalledWith(expect.objectContaining({
      auth: expect.objectContaining({ sub: USER_1, tenantId: TENANT_1, orgId: ORG_B }),
      tenantId: TENANT_1,
      organizationId: ORG_B,
    }))
  })

  describe('POST /actions/undo authorized organization scope', () => {
    it('returns 422 without Set-Cookie clear on stale selectionRejected even when organizationId is non-null', async () => {
      ;(resolveFeatureCheckContext as jest.Mock).mockResolvedValue({
        organizationId: ORG_B,
        scope: {
          selectedId: null,
          filterIds: [],
          allowedIds: [ORG_B],
          tenantId: TENANT_1,
          selectionRejected: true,
        },
      })

      const res = await undoPOST(makePostRequest('actions/undo', { undoToken: 'tk-1' }, `om_selected_org=${ORG_C}`))

      expect(res.status).toBe(422)
      expect(res.headers.get('set-cookie')).toBeNull()
      await expect(res.json()).resolves.toMatchObject({ code: 'organization_selection_invalid' })
      expect(mockRbac.userHasAllFeatures).not.toHaveBeenCalled()
      expect(mockActionLogs.findByUndoToken).not.toHaveBeenCalled()
      expect(mockCommandBus.undo).not.toHaveBeenCalled()
    })

    it('returns 403 on feature-rejected selectionRejected before RBAC or log access', async () => {
      ;(isSelectionRejectedByFeatureScope as jest.Mock).mockReturnValue(true)
      ;(resolveFeatureCheckContext as jest.Mock).mockResolvedValue({
        organizationId: ORG_A,
        scope: {
          selectedId: null,
          filterIds: [],
          allowedIds: [ORG_B],
          tenantId: TENANT_1,
          selectionRejected: true,
        },
      })

      const res = await undoPOST(makePostRequest('actions/undo', { undoToken: 'tk-1' }, `om_selected_org=${ORG_A}`))

      expect(res.status).toBe(403)
      expect(res.headers.get('set-cookie')).toBeNull()
      expect(mockActionLogs.findByUndoToken).not.toHaveBeenCalled()
      expect(mockCommandBus.undo).not.toHaveBeenCalled()
    })

    it('rejects unresolved scope sentinel and cross-tenant scope mismatch before log access', async () => {
      ;(resolveFeatureCheckContext as jest.Mock).mockResolvedValueOnce({
        organizationId: null,
        scope: { selectedId: null, filterIds: null, allowedIds: null, tenantId: null },
      })
      const sentinelRes = await undoPOST(makePostRequest('actions/undo', { undoToken: 'tk-1' }))
      expect(sentinelRes.status).toBe(400)
      await expect(sentinelRes.json()).resolves.toMatchObject({ code: 'organization_scope_required' })

      ;(resolveFeatureCheckContext as jest.Mock).mockResolvedValueOnce({
        organizationId: ORG_B,
        scope: { selectedId: ORG_B, filterIds: [ORG_B], allowedIds: [ORG_B], tenantId: TENANT_2 },
      })
      const crossTenantRes = await undoPOST(makePostRequest('actions/undo', { undoToken: 'tk-1' }))
      expect(crossTenantRes.status).toBe(403)
      expect(mockActionLogs.findByUndoToken).not.toHaveBeenCalled()
    })

    it('passes scopedAuth with authorized org B (not home org A) downstream and rejects home org A target', async () => {
      const orgBScope: OrganizationScope = {
        selectedId: ORG_B,
        filterIds: [ORG_B],
        allowedIds: [ORG_B],
        tenantId: TENANT_1,
      }
      ;(resolveFeatureCheckContext as jest.Mock).mockResolvedValue({
        organizationId: ORG_B,
        scope: orgBScope,
      })
      ;(resolveOrganizationScope as jest.Mock).mockResolvedValue(orgBScope)
      mockRbac.userHasAllFeatures.mockImplementation(
        async (_sub, features: string[], scopeArg?: { organizationId?: string | null }) =>
          features.every((f) => f === 'audit_logs.undo_self') && scopeArg?.organizationId === ORG_B,
      )
      mockRbac.userHasAllFeaturesWithEntityManager.mockImplementation(
        async (_em, _sub, features: string[], scopeArg?: { organizationId?: string | null }) =>
          features.every((f) => f === 'audit_logs.undo_self') && scopeArg?.organizationId === ORG_B,
      )

      const homeOrgTarget = {
        id: 'log-org-a',
        commandId: 'dictionaries.entries.create',
        actorUserId: USER_1,
        tenantId: TENANT_1,
        organizationId: ORG_A,
        resourceKind: 'dictionaries.entry',
        resourceId: 'entry-a',
        executionState: 'done',
      }
      mockActionLogs.findByUndoToken.mockResolvedValueOnce(homeOrgTarget)
      const deniedHomeRes = await undoPOST(makePostRequest('actions/undo', { undoToken: 'tk-a' }, `om_selected_org=${ORG_B}`))
      expect(deniedHomeRes.status).toBe(400)
      expect(mockCommandBus.undo).not.toHaveBeenCalled()

      const orgBTarget = {
        ...homeOrgTarget,
        id: 'log-org-b',
        organizationId: ORG_B,
        resourceId: 'entry-b',
      }
      mockActionLogs.findByUndoToken.mockResolvedValue(orgBTarget)
      mockActionLogs.latestUndoableForResource.mockResolvedValue(orgBTarget)

      const okRes = await undoPOST(makePostRequest('actions/undo', { undoToken: 'tk-b' }, `om_selected_org=${ORG_B}`))
      expect(okRes.status).toBe(200)
      expect(mockCommandBus.undo).toHaveBeenCalledWith('tk-b', expect.objectContaining({
        auth: expect.objectContaining({ sub: USER_1, tenantId: TENANT_1, orgId: ORG_B }),
        selectedOrganizationId: ORG_B,
        organizationIds: [ORG_B],
      }))
    })

    it('never falls back to home auth.orgId when selectedId is null and organizationId is null', async () => {
      ;(resolveFeatureCheckContext as jest.Mock).mockResolvedValue({
        organizationId: null,
        scope: { selectedId: null, filterIds: null, allowedIds: null, tenantId: TENANT_1 },
      })
      const homeOrgTarget = {
        id: 'log-org-a',
        commandId: 'dictionaries.entries.create',
        actorUserId: USER_1,
        tenantId: TENANT_1,
        organizationId: ORG_A,
        resourceKind: 'dictionaries.entry',
        resourceId: 'entry-a',
        executionState: 'done',
      }
      mockActionLogs.findByUndoToken.mockResolvedValue(homeOrgTarget)
      mockActionLogs.latestUndoableForResource.mockResolvedValue(homeOrgTarget)

      const res = await undoPOST(makePostRequest('actions/undo', { undoToken: 'tk-a' }))
      expect(res.status).toBe(400)
      expect(mockCommandBus.undo).not.toHaveBeenCalled()
    })
  })

  describe('POST /actions/redo authorized organization scope', () => {
    it('returns 422 without Set-Cookie clear on stale selectionRejected even when organizationId is non-null', async () => {
      ;(resolveFeatureCheckContext as jest.Mock).mockResolvedValue({
        organizationId: ORG_B,
        scope: {
          selectedId: null,
          filterIds: [],
          allowedIds: [ORG_B],
          tenantId: TENANT_1,
          selectionRejected: true,
        },
      })

      const res = await redoPOST(makePostRequest('actions/redo', { logId: 'log-1' }, `om_selected_org=${ORG_C}`))

      expect(res.status).toBe(422)
      expect(res.headers.get('set-cookie')).toBeNull()
      await expect(res.json()).resolves.toMatchObject({ code: 'organization_selection_invalid' })
      expect(mockRbac.userHasAllFeatures).not.toHaveBeenCalled()
      expect(mockActionLogs.findById).not.toHaveBeenCalled()
      expect(mockCommandBus.execute).not.toHaveBeenCalled()
    })

    it('returns 403 on feature-rejected selectionRejected before RBAC or log access', async () => {
      ;(isSelectionRejectedByFeatureScope as jest.Mock).mockReturnValue(true)
      ;(resolveFeatureCheckContext as jest.Mock).mockResolvedValue({
        organizationId: ORG_A,
        scope: {
          selectedId: null,
          filterIds: [],
          allowedIds: [ORG_B],
          tenantId: TENANT_1,
          selectionRejected: true,
        },
      })

      const res = await redoPOST(makePostRequest('actions/redo', { logId: 'log-1' }, `om_selected_org=${ORG_A}`))

      expect(res.status).toBe(403)
      expect(res.headers.get('set-cookie')).toBeNull()
      expect(mockActionLogs.findById).not.toHaveBeenCalled()
      expect(mockCommandBus.execute).not.toHaveBeenCalled()
    })

    it('passes scopedAuth with authorized org B (not home org A) downstream and rejects home org A target', async () => {
      const orgBScope: OrganizationScope = {
        selectedId: ORG_B,
        filterIds: [ORG_B],
        allowedIds: [ORG_B],
        tenantId: TENANT_1,
      }
      ;(resolveFeatureCheckContext as jest.Mock).mockResolvedValue({
        organizationId: ORG_B,
        scope: orgBScope,
      })
      ;(resolveOrganizationScope as jest.Mock).mockResolvedValue(orgBScope)
      mockRbac.userHasAllFeatures.mockImplementation(
        async (_sub, features: string[], scopeArg?: { organizationId?: string | null }) =>
          features.every((f) => f === 'audit_logs.redo_self') && scopeArg?.organizationId === ORG_B,
      )
      mockRbac.userHasAllFeaturesWithEntityManager.mockImplementation(
        async (_em, _sub, features: string[], scopeArg?: { organizationId?: string | null }) =>
          features.every((f) => f === 'audit_logs.redo_self') && scopeArg?.organizationId === ORG_B,
      )

      const homeOrgLog = {
        id: 'log-org-a',
        commandId: 'dictionaries.entries.create',
        actorUserId: USER_1,
        tenantId: TENANT_1,
        organizationId: ORG_A,
        resourceKind: 'dictionaries.entry',
        resourceId: 'entry-a',
        executionState: 'undone',
        commandPayload: { __redoInput: { value: 'a' } },
        contextJson: null,
      }
      mockActionLogs.findById.mockResolvedValueOnce(homeOrgLog)
      const deniedRes = await redoPOST(makePostRequest('actions/redo', { logId: 'log-org-a' }, `om_selected_org=${ORG_B}`))
      expect(deniedRes.status).toBe(400)
      expect(mockCommandBus.execute).not.toHaveBeenCalled()

      const orgBLog = {
        ...homeOrgLog,
        id: 'log-org-b',
        organizationId: ORG_B,
        resourceId: 'entry-b',
      }
      mockActionLogs.findById.mockResolvedValue(orgBLog)
      mockActionLogs.latestUndoneForActor.mockResolvedValue(orgBLog)

      const okRes = await redoPOST(makePostRequest('actions/redo', { logId: 'log-org-b' }, `om_selected_org=${ORG_B}`))
      expect(okRes.status).toBe(200)
      expect(mockCommandBus.execute).toHaveBeenCalledWith(
        'dictionaries.entries.create',
        expect.objectContaining({
          ctx: expect.objectContaining({
            auth: expect.objectContaining({ sub: USER_1, tenantId: TENANT_1, orgId: ORG_B }),
            selectedOrganizationId: ORG_B,
            organizationIds: [ORG_B],
          }),
        }),
      )
    })

    it('never falls back to home auth.orgId when selectedId is null and organizationId is null', async () => {
      ;(resolveFeatureCheckContext as jest.Mock).mockResolvedValue({
        organizationId: null,
        scope: { selectedId: null, filterIds: null, allowedIds: null, tenantId: TENANT_1 },
      })
      const homeOrgLog = {
        id: 'log-org-a',
        commandId: 'dictionaries.entries.create',
        actorUserId: USER_1,
        tenantId: TENANT_1,
        organizationId: ORG_A,
        resourceKind: 'dictionaries.entry',
        resourceId: 'entry-a',
        executionState: 'undone',
        commandPayload: { __redoInput: { value: 'a' } },
        contextJson: null,
      }
      mockActionLogs.findById.mockResolvedValue(homeOrgLog)
      mockActionLogs.latestUndoneForActor.mockResolvedValue(homeOrgLog)

      const res = await redoPOST(makePostRequest('actions/redo', { logId: 'log-org-a' }))
      expect(res.status).toBe(400)
      expect(mockCommandBus.execute).not.toHaveBeenCalled()
    })
  })

  describe('authorizeAuditReplayWithEntityManager fail-closed guards', () => {
    it('rejects selectionRejected returned by transactional resolveOrganizationScope', async () => {
      ;(resolveOrganizationScope as jest.Mock).mockResolvedValue({
        selectedId: null,
        filterIds: [ORG_B],
        allowedIds: [ORG_B],
        tenantId: TENANT_1,
        selectionRejected: true,
      })
      const rbac = {
        userHasAllFeaturesWithEntityManager: jest.fn(async () => true),
        loadAclWithEntityManager: jest.fn(async () => ({ isSuperAdmin: false, features: [], organizations: [ORG_B] })),
        resolveFeatureOrganizationAccessWithEntityManager: jest.fn(async () => ({
          unrestricted: false,
          filterOrganizationIds: () => [ORG_B],
        })),
      } as unknown as RbacService

      await expect(
        authorizeAuditReplayWithEntityManager(
          mockReplayEm as unknown as EntityManager,
          rbac,
          { actorUserId: USER_1, tenantId: TENANT_1, organizationId: ORG_B },
          {
            auth: homeOrgAAuth,
            organizationId: ORG_B,
            selectedOrganizationId: ORG_B,
            selfFeature: 'audit_logs.undo_self',
            tenantFeature: 'audit_logs.undo_tenant',
            unavailableMessage: 'Undo token not available',
          },
        ),
      ).rejects.toMatchObject({ status: 400 })
    })

    it('does not fall back to raw input.auth.orgId when organizationId is null', async () => {
      ;(resolveOrganizationScope as jest.Mock).mockResolvedValue({
        selectedId: null,
        filterIds: null,
        allowedIds: null,
        tenantId: TENANT_1,
      })
      const rbac = {
        userHasAllFeaturesWithEntityManager: jest.fn(async (_em, _sub, features: string[]) =>
          features[0] === 'audit_logs.undo_self',
        ),
        loadAclWithEntityManager: jest.fn(async () => ({ isSuperAdmin: false, features: [], organizations: null })),
        resolveFeatureOrganizationAccessWithEntityManager: jest.fn(async () => ({
          unrestricted: false,
          filterOrganizationIds: () => [],
        })),
      } as unknown as RbacService

      await expect(
        authorizeAuditReplayWithEntityManager(
          mockReplayEm as unknown as EntityManager,
          rbac,
          { actorUserId: USER_1, tenantId: TENANT_1, organizationId: ORG_A },
          {
            auth: homeOrgAAuth,
            organizationId: null,
            selfFeature: 'audit_logs.undo_self',
            tenantFeature: 'audit_logs.undo_tenant',
            unavailableMessage: 'Undo token not available',
          },
        ),
      ).rejects.toMatchObject({ status: 400 })
    })
  })
})
