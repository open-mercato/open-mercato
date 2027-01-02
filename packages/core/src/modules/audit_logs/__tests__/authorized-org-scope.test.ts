/** @jest-environment node */
import { beforeEach, describe, expect, it, jest } from '@jest/globals'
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
const API_KEY_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'

const mockRbac = {
  userHasAllFeatures: jest.fn<(...args: unknown[]) => Promise<boolean>>(),
  userHasAllFeaturesWithEntityManager: jest.fn<(...args: unknown[]) => Promise<boolean>>(),
  resolveFeatureOrganizationAccess: jest.fn<(...args: unknown[]) => Promise<unknown>>(),
  resolveFeatureOrganizationAccessWithEntityManager: jest.fn<(...args: unknown[]) => Promise<unknown>>(),
  loadAcl: jest.fn<(...args: unknown[]) => Promise<unknown>>(),
  loadAclWithEntityManager: jest.fn<(...args: unknown[]) => Promise<unknown>>(),
  getGrantedFeatures: jest.fn<(...args: unknown[]) => Promise<string[]>>(),
}

const mockActionLogs = {
  list: jest.fn<(...args: unknown[]) => Promise<unknown>>(),
  listScoped: jest.fn<(...args: unknown[]) => Promise<unknown>>(),
  log: jest.fn<(...args: unknown[]) => Promise<unknown>>(),
  findByUndoToken: jest.fn<(...args: unknown[]) => Promise<unknown>>(),
  latestUndoableForResource: jest.fn<(...args: unknown[]) => Promise<unknown>>(),
  latestUndoableForActor: jest.fn<(...args: unknown[]) => Promise<unknown>>(),
  findById: jest.fn<(...args: unknown[]) => Promise<unknown>>(),
  latestUndoneForActor: jest.fn<(...args: unknown[]) => Promise<unknown>>(),
  markRedone: jest.fn<(...args: unknown[]) => Promise<unknown>>(),
}

const mockAccessLogs = {
  list: jest.fn<(...args: unknown[]) => Promise<unknown>>(),
  listScoped: jest.fn<(...args: unknown[]) => Promise<unknown>>(),
}

const mockCommandBus = {
  undo: jest.fn<(...args: unknown[]) => Promise<unknown>>(),
  execute: jest.fn<(...args: unknown[]) => Promise<unknown>>(),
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
const mockRedactor = {
  redact: jest.fn(async (entries: unknown[]) => entries),
}
let enableMockRedactor = false

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    hasRegistration: (token: string) =>
      token === 'actionLogRedactors' ? enableMockRedactor : true,
    resolve: (token: string) => {
      if (token === 'rbacService') return mockRbac
      if (token === 'actionLogService') return mockActionLogs
      if (token === 'accessLogService') return mockAccessLogs
      if (token === 'commandBus') return mockCommandBus
      if (token === 'em') return mockEm
      if (token === 'actionLogRedactors') return enableMockRedactor ? [mockRedactor] : null
      return null
    },
  })),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => {
  const actual = jest.requireActual<typeof import('@open-mercato/core/modules/directory/utils/organizationScope')>(
    '@open-mercato/core/modules/directory/utils/organizationScope',
  )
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
  const actual = jest.requireActual<typeof import('@open-mercato/shared/lib/crud/export-audit')>(
    '@open-mercato/shared/lib/crud/export-audit',
  )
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

const apiKeyHomeOrgAAuth = {
  sub: `api_key:${API_KEY_ID}`,
  keyId: API_KEY_ID,
  isApiKey: true,
  tenantId: TENANT_1,
  orgId: ORG_A,
  roles: [],
  isSuperAdmin: false,
}

const superAdminAuth = {
  sub: USER_1,
  tenantId: TENANT_1,
  orgId: ORG_A,
  roles: [],
  isSuperAdmin: true,
}

const tenantlessSuperAdminAuth = {
  sub: USER_1,
  tenantId: null,
  orgId: null,
  roles: [],
  isSuperAdmin: true,
}

describe('audit_logs authorizedOrgScope helper', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    enableMockRedactor = false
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
        { allowTenantlessSuperAdmin: true, auth: superAdminAuth },
      )).toBe(true)
    })

    it('allows null tenantId strictly for tenant-less superadmins when opted in', () => {
      expect(isUnresolvedScopeSentinel(
        { selectedId: null, filterIds: null, allowedIds: null, tenantId: null },
        { allowTenantlessSuperAdmin: true, auth: tenantlessSuperAdminAuth },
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
        superAdminAuth,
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
      expect(resolvedRead.authorizedOrganizationId).toBe(ORG_B)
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

    it('rejects concrete selectedId outside allowedIds with 403 even without selectionRejected', () => {
      const invalidScope: OrganizationScope = {
        selectedId: ORG_A,
        filterIds: [ORG_B],
        allowedIds: [ORG_B],
        tenantId: TENANT_1,
      }
      const featureContext: FeatureCheckContext = {
        organizationId: ORG_B,
        scope: invalidScope,
        allowedOrganizationIds: [ORG_B],
      }
      const readScope = unsafeCreateReadScope({ kind: 'none' })
      expect(() =>
        resolveAuthorizedAuditReadScope({
          auth: homeOrgAAuth,
          featureContext,
          readScope,
          organizationId: ORG_B,
          request: makeGetRequest('actions'),
          emptyScopeBehavior: 'forbid',
        }),
      ).toThrow(expect.objectContaining({ status: 403 }))

      expect(() =>
        resolveAuthorizedAuditReplayScope({
          auth: homeOrgAAuth,
          scope: invalidScope,
          organizationId: ORG_B,
          request: makePostRequest('actions/undo', { undoToken: 'tk' }),
        }),
      ).toThrow(expect.objectContaining({ status: 403 }))
    })

    it('keeps effectiveTenantId locked to readScope tenant on superadmin tenant mismatch and honors ?organizationId within allowedIds', () => {
      const multiOrgScope: OrganizationScope = {
        selectedId: ORG_B,
        filterIds: [ORG_B],
        allowedIds: [ORG_A, ORG_B],
        tenantId: TENANT_2,
      }
      const featureContext: FeatureCheckContext = {
        organizationId: ORG_B,
        scope: multiOrgScope,
        allowedOrganizationIds: [ORG_A, ORG_B],
      }
      const readScope = unsafeCreateReadScope({
        kind: 'tenant',
        tenantId: TENANT_1,
        organizations: { kind: 'some', ids: [ORG_A] },
      })
      const resolved = resolveAuthorizedAuditReadScope({
        auth: superAdminAuth,
        featureContext,
        readScope,
        organizationId: ORG_A,
        request: makeGetRequest(`actions?organizationId=${ORG_A}`, `om_selected_org=${ORG_B}`),
        emptyScopeBehavior: 'forbid',
      })
      expect(resolved.tenantId).toBe(TENANT_1)
      expect(resolved.scopedAuth.tenantId).toBe(TENANT_1)
      expect(resolved.authorizedOrganizationId).toBe(ORG_A)
      expect(resolved.scopedAuth.orgId).toBe(ORG_A)
    })

    it('forces authorizedOrganizationId to null when readScope collapses to none (R4b)', () => {
      const scope: OrganizationScope = {
        selectedId: null,
        filterIds: [ORG_A],
        allowedIds: [ORG_A],
        tenantId: TENANT_1,
      }
      const featureContext: FeatureCheckContext = {
        organizationId: ORG_B,
        scope,
        allowedOrganizationIds: [ORG_A],
      }
      const resolved = resolveAuthorizedAuditReadScope({
        auth: homeOrgAAuth,
        featureContext,
        readScope: unsafeCreateReadScope({ kind: 'none' }),
        organizationId: ORG_B,
        request: makeGetRequest('actions/export'),
        emptyScopeBehavior: 'forbid',
      })
      expect(resolved.authorizedOrganizationId).toBeNull()
      expect(resolved.scopedAuth.orgId).toBeNull()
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
        organizationId: ORG_A,
        request: makePostRequest('actions/undo', { undoToken: 'tk' }, 'om_selected_org=__all__'),
      })
      expect(resolvedReplay.scopedAuth.orgId).toBeNull()
      expect(resolvedReplay.featureOrganizationId).toBeNull()
      expect(resolvedReplay.singleOrganizationId).toBeNull()
      expect(resolvedReplay.selectedOrganizationId).toBeNull()
      expect(resolvedReplay.allOrganizationsSelected).toBe(true)
      expect(resolvedReplay.organizationIds).toEqual([ORG_B])
    })

    it('preserves multiple Set-Cookie headers in buildCrudErrorResponse', async () => {
      const headers = new Headers()
      headers.append('set-cookie', CLEAR_SELECTED_ORG_COOKIE)
      headers.append('set-cookie', 'other_cookie=1; Path=/')
      const err = new CrudHttpError(
        422,
        { error: 'Invalid selection', code: 'organization_selection_invalid' },
        { headers },
      )
      const res = buildCrudErrorResponse(err)
      expect(res.status).toBe(422)
      const setCookies = typeof res.headers.getSetCookie === 'function'
        ? res.headers.getSetCookie()
        : [res.headers.get('set-cookie') ?? '']
      expect(setCookies).toContain(CLEAR_SELECTED_ORG_COOKIE)
      expect(setCookies).toContain('other_cookie=1; Path=/')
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
    enableMockRedactor = false
    ;(isSelectionRejectedByFeatureScope as jest.Mock).mockReturnValue(false)
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue(homeOrgAAuth)
    mockRbac.userHasAllFeatures.mockResolvedValue(false)
    mockRbac.userHasAllFeaturesWithEntityManager.mockImplementation(
      async (_em, _userId, features) =>
        Array.isArray(features) && features.every((feature) => String(feature).endsWith('_self')),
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
      const runtimeCtx = ctx as { replayTransactionGuard?: (arg: unknown) => Promise<unknown> }
      await runtimeCtx.replayTransactionGuard?.({
        operation: 'undo',
        logEntry: await mockActionLogs.findByUndoToken(_token),
        transactionalEm: mockReplayEm,
      })
    })
    mockCommandBus.execute.mockImplementation(async (_cmd, options) => {
      const opts = options as {
        ctx: { replayTransactionGuard?: (arg: unknown) => Promise<unknown> }
        redoLogEntry: unknown
      }
      await opts.ctx.replayTransactionGuard?.({
        operation: 'redo',
        logEntry: opts.redoLogEntry,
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

    it('preserves tenant-less superadmin cross-tenant read (allTenants)', async () => {
      ;(getAuthFromRequest as jest.Mock).mockResolvedValue(tenantlessSuperAdminAuth)
      ;(resolveFeatureCheckContext as jest.Mock).mockResolvedValue({
        organizationId: null,
        scope: {
          selectedId: null,
          filterIds: null,
          allowedIds: null,
          tenantId: null,
        },
      })
      mockRbac.userHasAllFeatures.mockResolvedValue(true)

      const res = await handler(makeGetRequest(path))

      expect(res.status).toBe(200)
      expect(serviceMock.listScoped).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'allTenants' }),
        expect.anything(),
      )
      expect(mockRbac.userHasAllFeatures).toHaveBeenCalledWith(
        USER_1,
        ['audit_logs.view_tenant'],
        { tenantId: null, organizationId: null },
      )
    })

    it('keeps superadmin RBAC tenant aligned with readScope when scope.tenantId differs from auth.tenantId', async () => {
      ;(getAuthFromRequest as jest.Mock).mockResolvedValue(superAdminAuth)
      ;(resolveFeatureCheckContext as jest.Mock).mockResolvedValue({
        organizationId: ORG_B,
        scope: {
          selectedId: ORG_B,
          filterIds: [ORG_B],
          allowedIds: null,
          tenantId: TENANT_2,
        },
      })
      mockRbac.userHasAllFeatures.mockResolvedValue(true)

      const res = await handler(makeGetRequest(path, `om_selected_org=${ORG_B}`))

      expect(res.status).toBe(200)
      expect(serviceMock.listScoped).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'tenant', tenantId: TENANT_1 }),
        expect.anything(),
      )
      expect(mockRbac.userHasAllFeatures).toHaveBeenCalledWith(
        USER_1,
        ['audit_logs.view_tenant'],
        { tenantId: TENANT_1, organizationId: ORG_B },
      )
    })
  })

  it('GET /actions and GET /access stay strictly isolated to authorized Org B even with ?organizationId=ORG_A and home auth.orgId=ORG_A', async () => {
    enableMockRedactor = true
    ;(resolveFeatureCheckContext as jest.Mock).mockResolvedValue({
      organizationId: ORG_B,
      scope: {
        selectedId: ORG_B,
        filterIds: [ORG_B],
        allowedIds: [ORG_B],
        tenantId: TENANT_1,
      },
    })
    mockRbac.userHasAllFeatures.mockResolvedValue(true)
    mockActionLogs.listScoped.mockResolvedValue({
      items: [{
        id: 'log-b',
        commandId: 'dictionaries.entries.update',
        actionLabel: 'Update entry',
        executionState: 'done',
        actorUserId: USER_1,
        tenantId: TENANT_1,
        organizationId: ORG_B,
        resourceKind: 'dictionaries.entry',
        resourceId: 'entry-b',
        undoToken: 'tk-b',
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        updatedAt: new Date('2026-01-01T00:00:00.000Z'),
        snapshotBefore: null,
        snapshotAfter: null,
        changesJson: null,
        contextJson: null,
      }],
      total: 1,
      page: 1,
      pageSize: 50,
      totalPages: 1,
    })

    const actionsRes = await actionsGET(makeGetRequest(`actions?organizationId=${ORG_A}`, `om_selected_org=${ORG_B}`))
    expect(actionsRes.status).toBe(200)
    expect(mockActionLogs.listScoped).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'tenant',
        tenantId: TENANT_1,
        organizations: { kind: 'some', ids: [ORG_B] },
      }),
      expect.anything(),
    )
    expect(mockRedactor.redact).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ tenantId: TENANT_1, organizationId: ORG_B, viewerUserId: USER_1 }),
    )

    const accessRes = await accessGET(makeGetRequest(`access?organizationId=${ORG_A}&actorScope=all`, `om_selected_org=${ORG_B}`))
    expect(accessRes.status).toBe(200)
    expect(mockAccessLogs.listScoped).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'tenant',
        tenantId: TENANT_1,
        organizations: { kind: 'some', ids: [ORG_B] },
      }),
      expect.anything(),
    )
  })

  it('enforces emptyScopeBehavior: 403 on GET /actions & GET /actions/export vs fail-closed 200 empty on GET /access', async () => {
    ;(resolveFeatureCheckContext as jest.Mock).mockResolvedValue({
      organizationId: null,
      scope: {
        selectedId: null,
        filterIds: [],
        allowedIds: [],
        tenantId: TENANT_1,
      },
    })

    expect((await actionsGET(makeGetRequest('actions'))).status).toBe(403)
    expect((await exportGET(makeGetRequest('actions/export'))).status).toBe(403)
    const accessRes = await accessGET(makeGetRequest('access'))
    expect(accessRes.status).toBe(200)
    await expect(accessRes.json()).resolves.toMatchObject({ items: [] })
  })

  it('GET /actions/export passes authorized Org B (not home Org A) to logDataExport, and passes null on R4b none readScope', async () => {
    ;(resolveFeatureCheckContext as jest.Mock).mockResolvedValueOnce({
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

    mockLogDataExport.mockClear()
    ;(resolveFeatureCheckContext as jest.Mock).mockResolvedValueOnce({
      organizationId: ORG_B,
      scope: {
        selectedId: null,
        filterIds: [ORG_A],
        allowedIds: [ORG_A],
        tenantId: TENANT_1,
      },
    })
    const r4bRes = await exportGET(makeGetRequest('actions/export'))
    expect(r4bRes.status).toBe(200)
    expect(mockLogDataExport).toHaveBeenCalledWith(expect.objectContaining({
      auth: expect.objectContaining({ orgId: null }),
      organizationId: null,
    }))
  })

  it('preserves API key canonical subject when authorized Org B differs from home Org A', async () => {
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue(apiKeyHomeOrgAAuth)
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
      async (_sub, features, scopeArg) =>
        Array.isArray(features)
        && features.every((f) => String(f).endsWith('_self'))
        && (scopeArg as { organizationId?: string | null } | undefined)?.organizationId === ORG_B,
    )
    mockRbac.userHasAllFeaturesWithEntityManager.mockImplementation(
      async (_em, _sub, features, scopeArg) =>
        Array.isArray(features)
        && features.every((f) => String(f).endsWith('_self'))
        && (scopeArg as { organizationId?: string | null } | undefined)?.organizationId === ORG_B,
    )

    const actionsRes = await actionsGET(makeGetRequest('actions', `om_selected_org=${ORG_B}`))
    expect(actionsRes.status).toBe(200)
    expect(mockActionLogs.listScoped).toHaveBeenCalledWith(
      expect.objectContaining({ organizations: { kind: 'some', ids: [ORG_B] } }),
      expect.objectContaining({ actorSubject: `api_key:${API_KEY_ID}` }),
    )

    const target = {
      id: 'api-key-log-b',
      commandId: 'dictionaries.entries.update',
      actorUserId: API_KEY_ID,
      contextJson: { actorSubject: `api_key:${API_KEY_ID}` },
      tenantId: TENANT_1,
      organizationId: ORG_B,
      resourceKind: 'dictionaries.entry',
      resourceId: 'entry-b',
      executionState: 'done',
    }
    mockActionLogs.findByUndoToken.mockResolvedValue(target)
    mockActionLogs.latestUndoableForResource.mockResolvedValue(target)
    const undoRes = await undoPOST(makePostRequest('actions/undo', { undoToken: 'tk-key-b' }, `om_selected_org=${ORG_B}`))
    expect(undoRes.status).toBe(200)
    expect(mockCommandBus.undo).toHaveBeenCalledWith('tk-key-b', expect.objectContaining({
      auth: expect.objectContaining({ sub: `api_key:${API_KEY_ID}`, orgId: ORG_B }),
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
        async (_sub, features, scopeArg) =>
          Array.isArray(features)
          && features.every((f) => f === 'audit_logs.undo_self')
          && (scopeArg as { organizationId?: string | null } | undefined)?.organizationId === ORG_B,
      )
      mockRbac.userHasAllFeaturesWithEntityManager.mockImplementation(
        async (_em, _sub, features, scopeArg) =>
          Array.isArray(features)
          && features.every((f) => f === 'audit_logs.undo_self')
          && (scopeArg as { organizationId?: string | null } | undefined)?.organizationId === ORG_B,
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

    it('aligns preflight and transactional replay guard under om_selected_org=__all__ when organizationId is null', async () => {
      const unrestrictedAllOrgsScope: OrganizationScope = {
        selectedId: null,
        filterIds: null,
        allowedIds: null,
        tenantId: TENANT_1,
      }
      ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
        sub: USER_1,
        tenantId: TENANT_1,
        orgId: null,
        roles: [],
        isSuperAdmin: false,
      })
      ;(resolveFeatureCheckContext as jest.Mock).mockResolvedValue({
        organizationId: null,
        scope: unrestrictedAllOrgsScope,
      })
      ;(resolveOrganizationScope as jest.Mock).mockResolvedValue(unrestrictedAllOrgsScope)
      mockRbac.userHasAllFeatures.mockImplementation(
        async (_sub, features) => Array.isArray(features) && features.every((f) => f === 'audit_logs.undo_self'),
      )
      mockRbac.userHasAllFeaturesWithEntityManager.mockImplementation(
        async (_em, _sub, features) => Array.isArray(features) && features.every((f) => f === 'audit_logs.undo_self'),
      )

      const target = {
        id: 'log-all-orgs-null-home',
        commandId: 'dictionaries.entries.update',
        actorUserId: USER_1,
        tenantId: TENANT_1,
        organizationId: ORG_B,
        resourceKind: 'dictionaries.entry',
        resourceId: 'entry-b',
        executionState: 'done',
      }
      mockActionLogs.findByUndoToken.mockResolvedValue(target)
      mockActionLogs.latestUndoableForResource.mockResolvedValue(target)

      const res = await undoPOST(makePostRequest('actions/undo', { undoToken: 'tk-all' }, 'om_selected_org=__all__'))
      expect(res.status).toBe(200)
      expect(mockCommandBus.undo).toHaveBeenCalledWith('tk-all', expect.objectContaining({
        auth: expect.objectContaining({ orgId: null }),
        selectedOrganizationId: null,
      }))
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
        async (_sub, features, scopeArg) =>
          Array.isArray(features)
          && features.every((f) => f === 'audit_logs.redo_self')
          && (scopeArg as { organizationId?: string | null } | undefined)?.organizationId === ORG_B,
      )
      mockRbac.userHasAllFeaturesWithEntityManager.mockImplementation(
        async (_em, _sub, features, scopeArg) =>
          Array.isArray(features)
          && features.every((f) => f === 'audit_logs.redo_self')
          && (scopeArg as { organizationId?: string | null } | undefined)?.organizationId === ORG_B,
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

    it('aligns preflight and transactional replay guard under om_selected_org=__all__ when organizationId is null', async () => {
      const unrestrictedAllOrgsScope: OrganizationScope = {
        selectedId: null,
        filterIds: null,
        allowedIds: null,
        tenantId: TENANT_1,
      }
      ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
        sub: USER_1,
        tenantId: TENANT_1,
        orgId: null,
        roles: [],
        isSuperAdmin: false,
      })
      ;(resolveFeatureCheckContext as jest.Mock).mockResolvedValue({
        organizationId: null,
        scope: unrestrictedAllOrgsScope,
      })
      ;(resolveOrganizationScope as jest.Mock).mockResolvedValue(unrestrictedAllOrgsScope)
      mockRbac.userHasAllFeatures.mockImplementation(
        async (_sub, features) => Array.isArray(features) && features.every((f) => f === 'audit_logs.redo_self'),
      )
      mockRbac.userHasAllFeaturesWithEntityManager.mockImplementation(
        async (_em, _sub, features) => Array.isArray(features) && features.every((f) => f === 'audit_logs.redo_self'),
      )

      const log = {
        id: 'log-redo-all-orgs',
        commandId: 'dictionaries.entries.update',
        actorUserId: USER_1,
        tenantId: TENANT_1,
        organizationId: ORG_B,
        resourceKind: 'dictionaries.entry',
        resourceId: 'entry-b',
        executionState: 'undone',
        commandPayload: { __redoInput: { id: 'entry-b', label: 'Updated' } },
        contextJson: null,
      }
      mockActionLogs.findById.mockResolvedValue(log)
      mockActionLogs.latestUndoneForActor.mockResolvedValue(log)

      const res = await redoPOST(makePostRequest('actions/redo', { logId: log.id }, 'om_selected_org=__all__'))
      expect(res.status).toBe(200)
      expect(mockCommandBus.execute).toHaveBeenCalledWith(
        'dictionaries.entries.update',
        expect.objectContaining({
          ctx: expect.objectContaining({
            auth: expect.objectContaining({ orgId: null }),
            selectedOrganizationId: null,
          }),
        }),
      )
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
        userHasAllFeaturesWithEntityManager: jest.fn(async (_em: unknown, _sub: unknown, features: string[]) =>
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
