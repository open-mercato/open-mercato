/** @jest-environment node */
import { POST } from '@open-mercato/core/modules/audit_logs/api/audit-logs/actions/undo/route'
import { buildActionLogQueryHarness } from '@open-mercato/core/modules/audit_logs/services/__tests__/actionLogServiceQueryHarness'
import { CommandInterceptorError } from '@open-mercato/shared/lib/commands/errors'
import * as i18nServer from '@open-mercato/shared/lib/i18n/server'
import * as telemetry from '@open-mercato/shared/lib/telemetry/runtime'

const mockReplayEm = {
  find: jest.fn(async () => []),
  findOne: jest.fn(async () => null),
}
const mockRbac = {
  userHasAllFeatures: jest.fn(),
  userHasAllFeaturesWithEntityManager: jest.fn(),
  resolveFeatureOrganizationAccess: jest.fn(),
  resolveFeatureOrganizationAccessWithEntityManager: jest.fn(),
  loadAcl: jest.fn(),
  loadAclWithEntityManager: jest.fn(),
}
const mockLogs = {
  findByUndoToken: jest.fn(),
  latestUndoableForResource: jest.fn(),
  latestUndoableForActor: jest.fn(),
}
const mockCommandBus = { undo: jest.fn() }

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (token: string) => {
      if (token === 'rbacService') return mockRbac
      if (token === 'actionLogService') return mockLogs
      if (token === 'commandBus') return mockCommandBus
      return null
    },
  })),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => {
  const actual = jest.requireActual('@open-mercato/core/modules/directory/utils/organizationScope')
  return {
    ...actual,
    resolveOrganizationScope: jest.fn(),
    resolveFeatureCheckContext: jest.fn(),
    resolveOrganizationScopeForRequest: jest.fn(),
  }
})

function makeRequest(body: unknown) {
  return new Request('http://localhost/api/audit_logs/audit-logs/actions/undo', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

describe('POST /api/audit_logs/audit-logs/actions/undo', () => {
  beforeEach(async () => {
    jest.clearAllMocks()
    const { resolveFeatureCheckContext, resolveOrganizationScopeForRequest, resolveOrganizationScope } = await import('@open-mercato/core/modules/directory/utils/organizationScope')
    ;(resolveFeatureCheckContext as jest.Mock).mockResolvedValue({
      organizationId: 'org-1',
      scope: { allowedIds: null },
    })
    ;(resolveOrganizationScopeForRequest as jest.Mock).mockResolvedValue({
      selectedId: 'org-1',
      filterIds: ['org-1'],
      allowedIds: null,
    })
    ;(resolveOrganizationScope as jest.Mock).mockImplementation(async () => ({
      selectedId: 'org-1', filterIds: ['org-1'], allowedIds: null, tenantId: 'tenant-1',
    }))
    mockRbac.userHasAllFeaturesWithEntityManager.mockImplementation(
      async (_em, _userId, features: string[]) => features.every((feature) => feature.endsWith('_self')),
    )
    mockRbac.userHasAllFeatures.mockImplementation(
      async (_userId, features: string[]) => features.every((feature) => feature.endsWith('_self')),
    )
    mockRbac.resolveFeatureOrganizationAccess.mockResolvedValue({
      unrestricted: true,
      filterOrganizationIds: (orgs: readonly { id: string }[]) => orgs.map((org) => org.id),
    })
    mockRbac.resolveFeatureOrganizationAccessWithEntityManager.mockResolvedValue({
      unrestricted: true,
      filterOrganizationIds: (orgs: readonly { id: string }[]) => orgs.map((org) => org.id),
    })
    mockRbac.loadAcl.mockResolvedValue({ isSuperAdmin: false, features: ['audit_logs.undo_self'], organizations: null })
    mockRbac.loadAclWithEntityManager.mockResolvedValue({ isSuperAdmin: false, features: ['audit_logs.undo_self'], organizations: null })
    mockLogs.findByUndoToken.mockResolvedValue(null)
    mockLogs.latestUndoableForResource.mockResolvedValue(null)
    mockLogs.latestUndoableForActor.mockResolvedValue(null)
    mockCommandBus.undo.mockImplementation(async (_undoToken, ctx) => {
      await ctx.replayTransactionGuard?.({
        operation: 'undo',
        logEntry: await mockLogs.findByUndoToken(_undoToken),
        transactionalEm: mockReplayEm,
      })
    })
  })


  it('replays an own child-organization action while the parent stays selected (#7370)', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    const { resolveFeatureCheckContext, resolveOrganizationScopeForRequest, resolveOrganizationScope } = await import('@open-mercato/core/modules/directory/utils/organizationScope')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-parent' })
    const scope = { selectedId: 'org-parent', filterIds: ['org-parent', 'org-child'], allowedIds: ['org-parent', 'org-child'], tenantId: 'tenant-1' }
    ;(resolveFeatureCheckContext as jest.Mock).mockResolvedValue({ organizationId: 'org-parent', scope })
    ;(resolveOrganizationScopeForRequest as jest.Mock).mockResolvedValue(scope)
    ;(resolveOrganizationScope as jest.Mock).mockResolvedValue(scope)
    const target = {
      id: 'child-log', actorUserId: 'user-1', tenantId: 'tenant-1', organizationId: 'org-child',
      commandId: 'auth.users.update', commandPayload: { __redoInput: { id: 'child-user', name: 'Updated' } },
      resourceKind: 'auth.user', resourceId: 'child-user', executionState: 'done',
    }
    mockLogs.findByUndoToken.mockResolvedValue(target)
    mockLogs.latestUndoableForResource.mockResolvedValue(target)

    const response = await POST(makeRequest({ undoToken: 'child-token' }))

    expect(response.status).toBe(200)
    expect(mockLogs.latestUndoableForResource).toHaveBeenCalledWith(expect.objectContaining({ organizationId: 'org-child' }))
  })


  describe('child replay isolation (#7370)', () => {
    const target = {
      id: 'child-log', actorUserId: 'user-1', tenantId: 'tenant-1', organizationId: 'org-child',
      commandId: 'auth.users.update', commandPayload: { __redoInput: { id: 'child-user', name: 'Updated' } },
      resourceKind: 'auth.user', resourceId: 'child-user', executionState: 'done',
    }
    beforeEach(async () => {
      const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
      const { resolveFeatureCheckContext, resolveOrganizationScope } = await import('@open-mercato/core/modules/directory/utils/organizationScope')
      ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-parent' })
      const scope = { selectedId: 'org-parent', filterIds: ['org-parent', 'org-child'], allowedIds: ['org-parent', 'org-child'], tenantId: 'tenant-1' }
      ;(resolveFeatureCheckContext as jest.Mock).mockResolvedValue({ organizationId: 'org-parent', scope })
      ;(resolveOrganizationScope as jest.Mock).mockResolvedValue(scope)
      mockLogs.findByUndoToken.mockResolvedValue(target)
      mockLogs.latestUndoableForResource.mockResolvedValue(target)
    })

    it.each([
      ['another actor', { actorUserId: 'user-2' }],
      ['another tenant', { tenantId: 'tenant-other' }],
      ['a sibling organization', { organizationId: 'org-sibling' }],
      ['an already consumed replay', { executionState: 'undone' }],
    ])('rejects %s before dispatch', async (_label, overrides) => {
      mockLogs.findByUndoToken.mockResolvedValue({ ...target, ...overrides })
      const response = await POST(makeRequest({ undoToken: 'child-token' }))
      expect(response.status).toBe(400)
      expect(mockCommandBus.undo).not.toHaveBeenCalled()
    })

    it('rejects a sibling even with tenant replay permission', async () => {
      mockRbac.userHasAllFeatures.mockResolvedValue(true)
      mockLogs.findByUndoToken.mockResolvedValue({ ...target, organizationId: 'org-sibling' })
      const response = await POST(makeRequest({ undoToken: 'child-token' }))
      expect(response.status).toBe(400)
      expect(mockCommandBus.undo).not.toHaveBeenCalled()
    })

    it('rejects a stale token when a newer action exists in the child', async () => {
      mockLogs.latestUndoableForResource.mockResolvedValue({ ...target, id: 'newer-child-log' })
      const response = await POST(makeRequest({ undoToken: 'child-token' }))
      expect(response.status).toBe(400)
      expect(mockCommandBus.undo).not.toHaveBeenCalled()
    })

    it('rechecks revoked organization scope inside replay', async () => {
      const { resolveOrganizationScope } = await import('@open-mercato/core/modules/directory/utils/organizationScope')
      ;(resolveOrganizationScope as jest.Mock).mockResolvedValue({ selectedId: null, filterIds: [], allowedIds: [], tenantId: 'tenant-1' })
      const response = await POST(makeRequest({ undoToken: 'child-token' }))
      expect(response.status).toBe(400)
      expect(mockCommandBus.undo).toHaveBeenCalled()
    })

    it('rechecks revoked features inside replay', async () => {
      mockRbac.userHasAllFeaturesWithEntityManager.mockResolvedValue(false)
      const response = await POST(makeRequest({ undoToken: 'child-token' }))
      expect(response.status).toBe(400)
      expect(mockCommandBus.undo).toHaveBeenCalled()
    })
  })

  it('returns 401 when unauthenticated', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue(null)

    const res = await POST(makeRequest({ undoToken: 'tk' }))
    expect(res.status).toBe(401)
  })

  it('returns 400 when token missing', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ sub: 'user-1' })

    const res = await POST(makeRequest({}))
    expect(res.status).toBe(400)
  })

  it('denies an explicit empty organization scope before RBAC or action-log access', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    const { resolveFeatureCheckContext } = await import('@open-mercato/core/modules/directory/utils/organizationScope')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-home',
    })
    ;(resolveFeatureCheckContext as jest.Mock).mockResolvedValue({
      organizationId: null,
      scope: { selectedId: null, filterIds: [], allowedIds: [], tenantId: 'tenant-1' },
    })

    const res = await POST(makeRequest({ undoToken: 'token-1' }))
    expect(res.status).toBe(403)
    expect(mockRbac.userHasAllFeatures).not.toHaveBeenCalled()
    expect(mockLogs.findByUndoToken).not.toHaveBeenCalled()
    expect(mockCommandBus.undo).not.toHaveBeenCalled()
  })

  it('undoes latest action and returns ok', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
    })
    const target = {
      id: 'log-1',
      actorUserId: 'user-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      resourceKind: 'auth.user',
      resourceId: 'user-42',
      executionState: 'done',
    }
    mockLogs.findByUndoToken.mockResolvedValue(target)
    mockLogs.latestUndoableForResource.mockResolvedValue(target)

    const res = await POST(makeRequest({ undoToken: 'token-1' }))
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({ ok: true, logId: 'log-1' })
    expect(mockCommandBus.undo).toHaveBeenCalledWith('token-1', expect.objectContaining({
      auth: expect.objectContaining({ sub: 'user-1' }),
      selectedOrganizationId: 'org-1',
    }))
  })

  it('allows an API key with only undo_self to undo its canonical action log', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    const keyId = '22222222-2222-4222-8222-222222222222'
    const subject = `api_key:${keyId}`
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: subject,
      keyId,
      isApiKey: true,
      tenantId: 'tenant-1',
      orgId: 'org-1',
    })
    const target = {
      id: 'api-key-log',
      actorUserId: keyId,
      commandId: 'auth.users.update',
      contextJson: { actorSubject: subject },
      createdAt: new Date('2026-10-04T10:00:00.000Z'),
      deletedAt: null,
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      resourceKind: 'auth.user',
      resourceId: 'user-42',
      executionState: 'done',
      undoToken: 'api-key-token',
      updatedAt: new Date('2026-10-04T10:00:00.000Z'),
    }
    mockLogs.findByUndoToken.mockResolvedValue(target)
    const { service } = buildActionLogQueryHarness([
      target,
      {
        ...target,
        id: 'same-uuid-user-log',
        contextJson: { actorSubject: keyId },
        createdAt: new Date('2026-10-04T10:02:00.000Z'),
        undoToken: 'same-uuid-user-token',
        updatedAt: new Date('2026-10-04T10:02:00.000Z'),
      },
      {
        ...target,
        id: 'malformed-key-log',
        contextJson: { actorSubject: `${subject}:malformed` },
        createdAt: new Date('2026-10-04T10:01:00.000Z'),
        undoToken: 'malformed-key-token',
        updatedAt: new Date('2026-10-04T10:01:00.000Z'),
      },
    ])
    mockLogs.latestUndoableForResource.mockImplementation((params) => (
      service.latestUndoableForResource(params)
    ))

    const res = await POST(makeRequest({ undoToken: 'api-key-token' }))

    expect(res.status).toBe(200)
    expect(mockRbac.userHasAllFeatures).toHaveBeenCalledWith(
      subject,
      ['audit_logs.undo_tenant'],
      expect.anything(),
    )
    expect(mockRbac.userHasAllFeaturesWithEntityManager).toHaveBeenCalledWith(
      mockReplayEm,
      subject,
      ['audit_logs.undo_self'],
      expect.anything(),
    )
    expect(mockLogs.latestUndoableForResource).toHaveBeenCalledWith(
      expect.objectContaining({ actorUserId: subject }),
    )
  })

  it('accepts a coherent legacy bare-UUID API-key log but rejects a mismatched tuple', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    const keyId = '33333333-3333-4333-8333-333333333333'
    const target = {
      id: 'legacy-key-log',
      actorUserId: keyId,
      contextJson: null,
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      resourceKind: 'auth.user',
      resourceId: 'user-42',
      executionState: 'done',
    }
    mockLogs.findByUndoToken.mockResolvedValue(target)
    mockLogs.latestUndoableForResource.mockResolvedValue(target)
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: `api_key:${keyId}`,
      keyId,
      isApiKey: true,
      tenantId: 'tenant-1',
      orgId: 'org-1',
    })
    expect((await POST(makeRequest({ undoToken: 'legacy-key-token' }))).status).toBe(200)

    jest.clearAllMocks()
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: `api_key:${keyId}`,
      keyId: '44444444-4444-4444-8444-444444444444',
      isApiKey: true,
      tenantId: 'tenant-1',
      orgId: 'org-1',
    })
    expect((await POST(makeRequest({ undoToken: 'legacy-key-token' }))).status).toBe(401)
    expect(mockCommandBus.undo).not.toHaveBeenCalled()
  })

  // A command can refuse an undo for a reason the operator can act on — reverting a
  // role grant that would drop a tenant below a protected role's active-holder floor.
  // Flattening that to a generic "Undo failed" leaves them with no idea why.
  it.each([
    ['localized text', 'Cannot remove the last active holder of role "admin"', 'Cannot remove the last active holder of role "admin"'],
    ['translation key', 'warranty_claims.errors.replacementOrderChangedUndoAborted', 'Replacement order changed. Undo was aborted.'],
  ])('surfaces a command CrudHttpError with %s and preserves its status and details', async (_label, error, expected) => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
    })
    const target = {
      id: 'log-1',
      actorUserId: 'user-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      resourceKind: 'auth.user',
      resourceId: 'user-42',
      executionState: 'done',
    }
    mockLogs.findByUndoToken.mockResolvedValue(target)
    mockLogs.latestUndoableForResource.mockResolvedValue(target)
    const { CrudHttpError } = await import('@open-mercato/shared/lib/crud/errors')
    mockCommandBus.undo.mockRejectedValue(
      new CrudHttpError(409, { error, code: 'record_modified', details: { resourceId: 'order-42' } }),
    )
    const i18n = await import('@open-mercato/shared/lib/i18n/server')
    const translateSpy = jest.spyOn(i18n, 'resolveTranslations').mockResolvedValue({
      translate: (key: string, fallback?: string) => key === 'warranty_claims.errors.replacementOrderChangedUndoAborted'
        ? 'Replacement order changed. Undo was aborted.' : fallback ?? key,
    } as Awaited<ReturnType<typeof i18n.resolveTranslations>>)
    try {
      const res = await POST(makeRequest({ undoToken: 'token-1' }))
      expect(res.status).toBe(409)
      await expect(res.json()).resolves.toEqual({ error: expected, code: 'record_modified', details: { resourceId: 'order-42' } })
    } finally {
      translateSpy.mockRestore()
    }
  })

  it('translates generic 403 Forbidden command rejections into audit_logs.error.undo_forbidden', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
    })
    const target = {
      id: 'log-1',
      actorUserId: 'user-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      resourceKind: 'customers.company',
      resourceId: 'company-1',
      executionState: 'done',
    }
    mockLogs.findByUndoToken.mockResolvedValue(target)
    mockLogs.latestUndoableForResource.mockResolvedValue(target)
    const { CrudHttpError } = await import('@open-mercato/shared/lib/crud/errors')
    mockCommandBus.undo.mockRejectedValue(new CrudHttpError(403, { error: 'Forbidden' }))
    const i18n = await import('@open-mercato/shared/lib/i18n/server')
    const translateSpy = jest.spyOn(i18n, 'resolveTranslations').mockResolvedValue({
      translate: (key: string, fallback?: string) => key === 'audit_logs.error.undo_forbidden'
        ? 'Nie masz uprawnień do cofnięcia tej zmiany.'
        : fallback ?? key,
    } as Awaited<ReturnType<typeof i18n.resolveTranslations>>)
    try {
      const res = await POST(makeRequest({ undoToken: 'token-1' }))
      expect(res.status).toBe(403)
      await expect(res.json()).resolves.toEqual({ error: 'Nie masz uprawnień do cofnięcia tej zmiany.' })
    } finally {
      translateSpy.mockRestore()
    }
  })

  it('keeps unexpected failures generic so internals are not leaked', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
    })
    const target = {
      id: 'log-1',
      actorUserId: 'user-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      resourceKind: 'auth.user',
      resourceId: 'user-42',
      executionState: 'done',
    }
    mockLogs.findByUndoToken.mockResolvedValue(target)
    mockLogs.latestUndoableForResource.mockResolvedValue(target)
    mockCommandBus.undo.mockRejectedValue(new Error('connection terminated: relation "users" does not exist'))

    const res = await POST(makeRequest({ undoToken: 'token-1' }))
    expect(res.status).toBe(400)
    await expect(res.json()).resolves.toEqual({ error: 'Undo failed' })
  })

  // Regression for issue #2398 — org create/update/delete/reparent log rows are
  // tenant-level (organization_id = NULL). A super-admin resolves to a concrete
  // home org, so the old code re-looked-up the latest undoable action with that
  // home org and never matched the null-org row, returning 400. The lookup must
  // be scoped to the target row's own organization instead of the caller's.
  it('undoes a tenant-level org action when the caller resolves to a different home org', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    const { resolveFeatureCheckContext } = await import('@open-mercato/core/modules/directory/utils/organizationScope')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'admin-1',
      tenantId: 'tenant-1',
      orgId: 'org-home',
      isSuperAdmin: true,
    })
    // Super-admin browsing the global directory resolves to their home org.
    ;(resolveFeatureCheckContext as jest.Mock).mockResolvedValue({
      organizationId: 'org-home',
      scope: { allowedIds: null },
    })
    // Super-admin has audit_logs.undo_tenant via the wildcard grant.
    mockRbac.userHasAllFeatures.mockResolvedValue(true)
    mockRbac.userHasAllFeaturesWithEntityManager.mockResolvedValue(true)

    const target = {
      id: 'log-org-1',
      actorUserId: 'admin-1',
      tenantId: 'tenant-1',
      organizationId: null,
      resourceKind: 'directory.organization',
      resourceId: 'new-org-1',
      executionState: 'done',
    }
    mockLogs.findByUndoToken.mockResolvedValue(target)
    // Mirror the DB filter: the row is only returned when the lookup is NOT
    // over-scoped to a concrete org it does not belong to.
    mockLogs.latestUndoableForResource.mockImplementation(
      async ({ organizationId }: { organizationId: string | null }) =>
        organizationId == null ? target : null,
    )
    mockLogs.latestUndoableForActor.mockImplementation(
      async (_actorUserId: string, { organizationId }: { organizationId: string | null }) =>
        organizationId == null ? target : null,
    )

    const res = await POST(makeRequest({ undoToken: 'token-org-1' }))
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({ ok: true, logId: 'log-org-1' })
    expect(mockLogs.latestUndoableForResource).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: null, resourceId: 'new-org-1' }),
    )
    expect(mockCommandBus.undo).toHaveBeenCalledWith('token-org-1', expect.anything())
  })

  // Regression for issue #2685 — a caller with a null tenantId (tenant-less global
  // account or unscoped API key) must NOT undo a tenant-scoped row. The old guard
  // (`target.tenantId && auth.tenantId && ...`) short-circuited to "allow" whenever
  // auth.tenantId was null, leaking cross-tenant undo.
  it('rejects a tenant-less caller undoing a tenant-scoped row', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1',
      tenantId: null,
      orgId: null,
    })
    const target = {
      id: 'log-1',
      actorUserId: 'user-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      resourceKind: 'auth.user',
      resourceId: 'user-42',
      executionState: 'done',
    }
    mockLogs.findByUndoToken.mockResolvedValue(target)
    mockLogs.latestUndoableForResource.mockResolvedValue(target)
    mockLogs.latestUndoableForActor.mockResolvedValue(target)

    const res = await POST(makeRequest({ undoToken: 'token-1' }))
    expect(res.status).toBe(400)
    expect(mockCommandBus.undo).not.toHaveBeenCalled()
  })

  // Regression for issue #2685 — a regular caller (no audit_logs.undo_tenant) whose
  // organization scope resolves to null must NOT undo an org-scoped row. The old org
  // guard (`target.organizationId && scopedOrgId && ...`) skipped rejection when
  // scopedOrgId was null; only tenant-level undoers may legitimately leave org null.
  it('rejects a regular caller with null org scope undoing an org-scoped row', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    const { resolveFeatureCheckContext } = await import('@open-mercato/core/modules/directory/utils/organizationScope')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: null,
    })
    ;(resolveFeatureCheckContext as jest.Mock).mockResolvedValue({
      organizationId: null,
      scope: { allowedIds: null },
    })
    const target = {
      id: 'log-2',
      actorUserId: 'user-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      resourceKind: 'auth.user',
      resourceId: 'user-42',
      executionState: 'done',
    }
    mockLogs.findByUndoToken.mockResolvedValue(target)
    mockLogs.latestUndoableForResource.mockResolvedValue(target)
    mockLogs.latestUndoableForActor.mockResolvedValue(target)

    const res = await POST(makeRequest({ undoToken: 'token-2' }))
    expect(res.status).toBe(400)
    expect(mockCommandBus.undo).not.toHaveBeenCalled()
    expect(mockRbac.userHasAllFeaturesWithEntityManager).not.toHaveBeenCalled()
  })

  // Issue #5045 — a beforeUndo interceptor that blocks with an explicit status is a deliberate
  // business rejection, so the route must answer with that status instead of a flat 400.
  describe('beforeUndo interceptor rejections', () => {
    const authorizeUndo = async () => {
      const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
      ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
        sub: 'user-1',
        tenantId: 'tenant-1',
        orgId: 'org-1',
      })
      const target = {
        id: 'log-1',
        actorUserId: 'user-1',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        resourceKind: 'auth.user',
        resourceId: 'user-42',
        executionState: 'done',
      }
      mockLogs.findByUndoToken.mockResolvedValue(target)
      mockLogs.latestUndoableForResource.mockResolvedValue(target)
    }

    it('surfaces the interceptor status and message', async () => {
      await authorizeUndo()
      mockCommandBus.undo.mockRejectedValue(
        new CommandInterceptorError('Period already closed', { status: 409 }),
      )

      const res = await POST(makeRequest({ undoToken: 'token-1' }))
      expect(res.status).toBe(409)
      await expect(res.json()).resolves.toEqual({ error: 'Period already closed' })
    })

    it('surfaces an explicit interceptor body verbatim', async () => {
      await authorizeUndo()
      mockCommandBus.undo.mockRejectedValue(
        new CommandInterceptorError('Blocked', { status: 422, body: { error: 'Blocked', reason: 'locked-period' } }),
      )

      const res = await POST(makeRequest({ undoToken: 'token-1' }))
      expect(res.status).toBe(422)
      await expect(res.json()).resolves.toEqual({ error: 'Blocked', reason: 'locked-period' })
    })

    it('keeps the generic 400 when the rejection carries no status', async () => {
      await authorizeUndo()
      mockCommandBus.undo.mockRejectedValue(new CommandInterceptorError('Blocked'))

      const res = await POST(makeRequest({ undoToken: 'token-1' }))
      expect(res.status).toBe(400)
      await expect(res.json()).resolves.toEqual({ error: 'Undo failed' })
    })

    it('translates the generic failure message for the caller locale', async () => {
      await authorizeUndo()
      mockCommandBus.undo.mockRejectedValue(new Error('duplicate key value violates unique constraint'))
      const translateSpy = jest.spyOn(i18nServer, 'resolveTranslations').mockResolvedValue({
        translate: (key: string, fallback?: string) =>
          key === 'audit_logs.error.undo_failed' ? 'Nie udało się cofnąć operacji' : fallback ?? key,
      } as Awaited<ReturnType<typeof i18nServer.resolveTranslations>>)

      try {
        const res = await POST(makeRequest({ undoToken: 'token-1' }))
        expect(res.status).toBe(400)
        await expect(res.json()).resolves.toEqual({ error: 'Nie udało się cofnąć operacji' })
      } finally {
        translateSpy.mockRestore()
      }
    })

    it('translates undo token unavailable and invalid token errors for the caller locale (#7010)', async () => {
      const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
      ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' })
      mockLogs.findByUndoToken.mockResolvedValue(null)
      const translateSpy = jest.spyOn(i18nServer, 'resolveTranslations').mockResolvedValue({
        translate: (key: string, fallback?: string) => {
          if (key === 'audit_logs.error.undo_token_unavailable') return 'Token cofania jest niedostępny'
          if (key === 'audit_logs.error.invalid_undo_token') return 'Nieprawidłowy token cofania'
          return fallback ?? key
        },
      } as Awaited<ReturnType<typeof i18nServer.resolveTranslations>>)

      try {
        const missingRes = await POST(makeRequest({ undoToken: 'missing-token' }))
        expect(missingRes.status).toBe(400)
        await expect(missingRes.json()).resolves.toEqual({ error: 'Token cofania jest niedostępny' })

        const emptyRes = await POST(makeRequest({ undoToken: '   ' }))
        expect(emptyRes.status).toBe(400)
        await expect(emptyRes.json()).resolves.toEqual({ error: 'Nieprawidłowy token cofania' })
      } finally {
        translateSpy.mockRestore()
      }
    })

    it('reports a translation failure and keeps the invalid token fallback', async () => {
      const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
      ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' })
      const error = new Error('Translation resolver unavailable')
      const translateSpy = jest.spyOn(i18nServer, 'resolveTranslations').mockRejectedValue(error)
      const reportSpy = jest.spyOn(telemetry, 'reportTelemetryError').mockImplementation(() => {})

      try {
        const response = await POST(makeRequest({ undoToken: '   ' }))
        expect(response.status).toBe(400)
        await expect(response.json()).resolves.toEqual({ error: 'Invalid undo token' })
        expect(reportSpy).toHaveBeenCalledWith(error, {
          module: 'audit_logs',
          code: 'audit_logs.undo_error_translation_failed',
        })
      } finally {
        reportSpy.mockRestore()
        translateSpy.mockRestore()
      }
    })

    it('keeps the generic 400 for an unrelated undo failure', async () => {
      await authorizeUndo()
      mockCommandBus.undo.mockRejectedValue(new Error('boom'))

      const res = await POST(makeRequest({ undoToken: 'token-1' }))
      expect(res.status).toBe(400)
      await expect(res.json()).resolves.toEqual({ error: 'Undo failed' })
    })
  })

  it('rejects a tenantWide command when the caller lacks unrestricted access', async () => {
    const { commandRegistry } = await import('@open-mercato/shared/lib/commands')
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    const testCommandId = 'test.undo.tenant_wide'
    commandRegistry.register({
      id: testCommandId,
      execute: async () => undefined,
      undo: async () => undefined,
      replayAuthorization: { features: ['test.manage'], tenantWide: true },
    })
    try {
      ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
        sub: 'user-1',
        tenantId: 'tenant-1',
        orgId: 'org-1',
      })
      mockRbac.resolveFeatureOrganizationAccess.mockResolvedValue({
        unrestricted: false,
        filterOrganizationIds: () => ['org-1'],
      })
      const target = {
        id: 'log-tenant-wide',
        commandId: testCommandId,
        actorUserId: 'user-1',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        resourceKind: 'test.setting',
        resourceId: 'setting-1',
        executionState: 'done',
      }
      mockLogs.findByUndoToken.mockResolvedValue(target)
      mockLogs.latestUndoableForResource.mockResolvedValue(target)

      const res = await POST(makeRequest({ undoToken: 'token-tenant-wide' }))
      expect(res.status).toBe(400)
      expect(mockCommandBus.undo).not.toHaveBeenCalled()
    } finally {
      commandRegistry.unregister(testCommandId)
    }
  })

  it('translates CrudHttpError and fails closed with telemetry on unexpected resolveScope errors during preflight', async () => {
    const { commandRegistry } = await import('@open-mercato/shared/lib/commands')
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    const { CrudHttpError } = await import('@open-mercato/shared/lib/crud/errors')
    const telemetry = await import('@open-mercato/shared/lib/telemetry/runtime')
    const crudCommandId = 'test.undo.preflight_crud_error'
    const unexpectedCommandId = 'test.undo.preflight_unexpected_error'
    const dbFailure = new Error('transient db failure')

    commandRegistry.register({
      id: crudCommandId,
      execute: async () => undefined,
      undo: async () => undefined,
      replayAuthorization: {
        features: ['test.manage'],
        resolveScope: () => {
          throw new CrudHttpError(403, { error: 'Forbidden' })
        },
      },
    })
    commandRegistry.register({
      id: unexpectedCommandId,
      execute: async () => undefined,
      undo: async () => undefined,
      replayAuthorization: {
        features: ['test.manage'],
        resolveScope: () => {
          throw dbFailure
        },
      },
    })
    const reportSpy = jest.spyOn(telemetry, 'reportTelemetryError').mockImplementation(() => undefined)
    try {
      ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
        sub: 'user-1',
        tenantId: 'tenant-1',
        orgId: 'org-1',
      })
      mockLogs.findByUndoToken.mockResolvedValue({
        id: 'log-crud-err',
        commandId: crudCommandId,
        actorUserId: 'user-1',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        resourceKind: 'test.item',
        resourceId: 'item-1',
        executionState: 'done',
      })
      const crudRes = await POST(makeRequest({ undoToken: 'token-crud-err' }))
      expect(crudRes.status).toBe(403)
      await expect(crudRes.json()).resolves.toMatchObject({
        error: "You don't have permission to undo this change.",
      })
      expect(mockCommandBus.undo).not.toHaveBeenCalled()
      expect(reportSpy).not.toHaveBeenCalled()

      mockLogs.findByUndoToken.mockResolvedValue({
        id: 'log-db-err',
        commandId: unexpectedCommandId,
        actorUserId: 'user-1',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        resourceKind: 'test.item',
        resourceId: 'item-1',
        executionState: 'done',
      })
      const dbRes = await POST(makeRequest({ undoToken: 'token-db-err' }))
      expect(dbRes.status).toBe(400)
      expect(mockCommandBus.undo).not.toHaveBeenCalled()
      expect(reportSpy).toHaveBeenCalledWith(dbFailure, {
        module: 'audit_logs',
        code: 'audit_logs.undo_preflight_scope_failed',
        attributes: { commandId: unexpectedCommandId },
      })
    } finally {
      reportSpy.mockRestore()
      commandRegistry.unregister(crudCommandId)
      commandRegistry.unregister(unexpectedCommandId)
    }
  })

  it('rejects a null-log.tenantId row whose resolveScope returns a cross-tenant targetTenantId (M2)', async () => {
    const { commandRegistry } = await import('@open-mercato/shared/lib/commands')
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    const commandId = 'test.undo.cross_tenant_resolved_scope'
    commandRegistry.register({
      id: commandId,
      execute: async () => undefined,
      undo: async () => undefined,
      replayAuthorization: {
        features: ['test.manage'],
        resolveScope: () => ({ tenantId: 'tenant-other', organizationId: null, tenantWide: true }),
      },
    })
    try {
      ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
        sub: 'user-1',
        tenantId: 'tenant-1',
        orgId: 'org-1',
        isSuperAdmin: true,
      })
      mockLogs.findByUndoToken.mockResolvedValue({
        id: 'log-null-tenant',
        commandId,
        actorUserId: 'user-1',
        tenantId: null,
        organizationId: null,
        resourceKind: 'test.item',
        resourceId: 'item-1',
        executionState: 'done',
      })

      const res = await POST(makeRequest({ undoToken: 'token-cross-tenant' }))
      expect(res.status).toBe(400)
      expect(mockCommandBus.undo).not.toHaveBeenCalled()
    } finally {
      commandRegistry.unregister(commandId)
    }
  })

  it('requires live global superadmin when resolveScope returns tenantId: null on a backfilled tenant row and returns resolvedScope from replayTransactionGuard (M2, m5)', async () => {
    const { commandRegistry } = await import('@open-mercato/shared/lib/commands')
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    const commandId = 'test.undo.global_resolved_scope'
    commandRegistry.register({
      id: commandId,
      execute: async () => undefined,
      undo: async () => undefined,
      replayAuthorization: {
        features: ['test.manage'],
        resolveScope: () => ({ tenantId: null, organizationId: null, tenantWide: true }),
      },
    })
    try {
      ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
        sub: 'user-1',
        tenantId: 'tenant-1',
        orgId: 'org-1',
      })
      const target = {
        id: 'log-backfilled',
        commandId,
        actorUserId: 'user-1',
        tenantId: 'tenant-1',
        organizationId: null,
        resourceKind: 'test.global',
        resourceId: 'global-1',
        executionState: 'done',
      }
      mockLogs.findByUndoToken.mockResolvedValue(target)
      mockLogs.latestUndoableForResource.mockResolvedValue(target)
      mockRbac.loadAcl.mockResolvedValue({ isSuperAdmin: false, features: ['audit_logs.undo_self'], organizations: null })

      const deniedRes = await POST(makeRequest({ undoToken: 'token-global' }))
      expect(deniedRes.status).toBe(403)
      await expect(deniedRes.json()).resolves.toMatchObject({
        error: "You don't have permission to undo this change.",
      })
      expect(mockCommandBus.undo).not.toHaveBeenCalled()

      // Live global superadmin passes and replayTransactionGuard returns { resolvedScope }
      mockRbac.loadAcl.mockResolvedValue({ isSuperAdmin: true, features: ['*'], organizations: null })
      mockRbac.loadAclWithEntityManager.mockResolvedValue({ isSuperAdmin: true, features: ['*'], organizations: null })
      let guardOutput: unknown
      mockCommandBus.undo.mockImplementationOnce(async (_tok, ctx) => {
        guardOutput = await ctx.replayTransactionGuard?.({
          operation: 'undo',
          logEntry: target,
          transactionalEm: mockReplayEm,
        })
      })
      const okRes = await POST(makeRequest({ undoToken: 'token-global' }))
      expect(okRes.status).toBe(200)
      expect(guardOutput).toEqual({
        resolvedScope: expect.objectContaining({
          tenantId: null,
          organizationId: null,
          isTenantWide: true,
        }),
      })
    } finally {
      commandRegistry.unregister(commandId)
    }
  })

  it('passes tenantId: null to latest-undoable lookups when target.tenantId is null even if auth.tenantId is non-null', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'superadmin-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
      isSuperAdmin: true,
    })
    mockRbac.loadAcl.mockResolvedValue({ isSuperAdmin: true, features: ['*'], organizations: null })
    mockRbac.loadAclWithEntityManager.mockResolvedValue({ isSuperAdmin: true, features: ['*'], organizations: null })
    mockRbac.userHasAllFeatures.mockResolvedValue(true)
    mockRbac.userHasAllFeaturesWithEntityManager.mockResolvedValue(true)

    const target = {
      id: 'log-global-1',
      commandId: 'feature_toggles.global.update',
      actorUserId: 'superadmin-1',
      tenantId: null,
      organizationId: null,
      resourceKind: 'feature_toggles.global',
      resourceId: 'toggle-1',
      executionState: 'done',
    }
    mockLogs.findByUndoToken.mockResolvedValue(target)
    mockLogs.latestUndoableForResource.mockResolvedValue(null)
    mockLogs.latestUndoableForActor.mockResolvedValue(target)

    const res = await POST(makeRequest({ undoToken: 'token-global-null-tenant' }))
    expect(res.status).toBe(200)
    expect(mockLogs.latestUndoableForResource).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: null, organizationId: null }),
    )
    expect(mockLogs.latestUndoableForActor).toHaveBeenCalledWith(
      'superadmin-1',
      expect.objectContaining({ tenantId: null, organizationId: null }),
    )
  })

  it('preserves selectedOrganizationId: null when All organizations is selected even if feature check falls back to home org', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    const { resolveFeatureCheckContext, resolveOrganizationScope } = await import('@open-mercato/core/modules/directory/utils/organizationScope')
    const { ALL_ORGANIZATIONS_COOKIE_VALUE } = await import('@open-mercato/core/modules/directory/constants')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-multi-org',
      tenantId: 'tenant-1',
      orgId: 'org-home',
    })
    const allOrgsScope = {
      selectedId: null,
      filterIds: ['org-home', 'org-other'],
      allowedIds: ['org-home', 'org-other'],
      tenantId: 'tenant-1',
    }
    ;(resolveFeatureCheckContext as jest.Mock).mockResolvedValue({
      organizationId: 'org-home',
      scope: allOrgsScope,
    })
    ;(resolveOrganizationScope as jest.Mock).mockImplementation(async (args: { selectedId?: string | null }) => {
      if (args.selectedId === ALL_ORGANIZATIONS_COOKIE_VALUE) return allOrgsScope
      return {
        selectedId: args.selectedId ?? 'org-home',
        filterIds: [args.selectedId ?? 'org-home'],
        allowedIds: ['org-home', 'org-other'],
        tenantId: 'tenant-1',
      }
    })
    mockRbac.userHasAllFeatures.mockResolvedValue(true)
    mockRbac.userHasAllFeaturesWithEntityManager.mockResolvedValue(true)

    const target = {
      id: 'log-org-other',
      commandId: 'auth.users.update',
      actorUserId: 'user-multi-org',
      tenantId: 'tenant-1',
      organizationId: 'org-other',
      resourceKind: 'auth.user',
      resourceId: 'user-99',
      executionState: 'done',
    }
    mockLogs.findByUndoToken.mockResolvedValue(target)
    mockLogs.latestUndoableForResource.mockResolvedValue(target)

    const res = await POST(makeRequest({ undoToken: 'token-all-orgs' }))
    expect(res.status).toBe(200)
    expect(resolveOrganizationScope).toHaveBeenCalledWith(
      expect.objectContaining({
        selectedId: ALL_ORGANIZATIONS_COOKIE_VALUE,
      }),
    )
    expect(mockCommandBus.undo).toHaveBeenCalledWith(
      'token-all-orgs',
      expect.objectContaining({
        selectedOrganizationId: null,
        organizationIds: ['org-home', 'org-other'],
      }),
    )
  })

  it('allows unrestricted tenant admin under All organizations (allowedIds: null, selectedId: null) to undo action in another org', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    const { resolveFeatureCheckContext, resolveOrganizationScope } = await import('@open-mercato/core/modules/directory/utils/organizationScope')
    const { ALL_ORGANIZATIONS_COOKIE_VALUE } = await import('@open-mercato/core/modules/directory/constants')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'tenant-admin',
      tenantId: 'tenant-1',
      orgId: 'org-home',
    })
    const unrestrictedAllOrgsScope = {
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: 'tenant-1',
    }
    ;(resolveFeatureCheckContext as jest.Mock).mockResolvedValue({
      organizationId: 'org-home',
      scope: unrestrictedAllOrgsScope,
    })
    ;(resolveOrganizationScope as jest.Mock).mockImplementation(async (args: { selectedId?: string | null }) => {
      if (args.selectedId === ALL_ORGANIZATIONS_COOKIE_VALUE) return unrestrictedAllOrgsScope
      return {
        selectedId: args.selectedId ?? 'org-home',
        filterIds: [args.selectedId ?? 'org-home'],
        allowedIds: null,
        tenantId: 'tenant-1',
      }
    })
    mockRbac.userHasAllFeatures.mockResolvedValue(true)
    mockRbac.userHasAllFeaturesWithEntityManager.mockResolvedValue(true)

    const target = {
      id: 'log-admin-other-org',
      commandId: 'auth.users.update',
      actorUserId: 'other-user',
      tenantId: 'tenant-1',
      organizationId: 'org-other',
      resourceKind: 'auth.user',
      resourceId: 'user-99',
      executionState: 'done',
    }
    mockLogs.findByUndoToken.mockResolvedValue(target)
    mockLogs.latestUndoableForResource.mockResolvedValue(target)

    const res = await POST(makeRequest({ undoToken: 'token-admin-all-orgs' }))
    expect(res.status).toBe(200)
    expect(resolveOrganizationScope).toHaveBeenCalledWith(
      expect.objectContaining({
        selectedId: ALL_ORGANIZATIONS_COOKIE_VALUE,
      }),
    )
    expect(mockCommandBus.undo).toHaveBeenCalledWith(
      'token-admin-all-orgs',
      expect.objectContaining({
        selectedOrganizationId: null,
        organizationIds: null,
      }),
    )
  })
})
