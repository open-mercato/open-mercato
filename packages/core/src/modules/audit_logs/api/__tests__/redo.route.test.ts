/** @jest-environment node */
import { CommandInterceptorError } from '@open-mercato/shared/lib/commands/errors'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { POST } from '@open-mercato/core/modules/audit_logs/api/audit-logs/actions/redo/route'
import { buildActionLogQueryHarness } from '@open-mercato/core/modules/audit_logs/services/__tests__/actionLogServiceQueryHarness'
import * as i18nServer from '@open-mercato/shared/lib/i18n/server'
import spanishTranslations from '../../i18n/es.json'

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
  findById: jest.fn(),
  latestUndoneForActor: jest.fn(),
  markRedone: jest.fn(),
}
const mockCommandBus = {
  execute: jest.fn(),
}

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (token: string) => {
      if (token === 'rbacService') return mockRbac
      if (token === 'actionLogService') return mockLogs
      if (token === 'commandBus') return mockCommandBus
      if (token === 'em') return {}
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
  return new Request('http://localhost/api/audit_logs/audit-logs/actions/redo', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

describe('POST /api/audit_logs/audit-logs/actions/redo', () => {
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
    mockRbac.loadAcl.mockResolvedValue({ isSuperAdmin: false, features: ['audit_logs.redo_self'], organizations: null })
    mockRbac.loadAclWithEntityManager.mockResolvedValue({ isSuperAdmin: false, features: ['audit_logs.redo_self'], organizations: null })
    mockLogs.findById.mockResolvedValue(null)
    mockLogs.latestUndoneForActor.mockResolvedValue(null)
    mockLogs.markRedone.mockResolvedValue(undefined)
    mockCommandBus.execute.mockImplementation(async (_commandId, options) => {
      await options.ctx.replayTransactionGuard?.({
        operation: 'redo',
        logEntry: options.redoLogEntry,
        transactionalEm: mockReplayEm,
      })
      return { logEntry: null }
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
      resourceKind: 'auth.user', resourceId: 'child-user', executionState: 'undone',
    }
    mockLogs.findById.mockResolvedValue(target)
    mockLogs.latestUndoneForActor.mockResolvedValue(target)

    const response = await POST(makeRequest({ logId: 'child-log' }))

    expect(response.status).toBe(200)
    expect(mockLogs.latestUndoneForActor).toHaveBeenCalledWith('user-1', expect.objectContaining({ organizationId: 'org-child' }))
  })


  describe('child replay isolation (#7370)', () => {
    const target = {
      id: 'child-log', actorUserId: 'user-1', tenantId: 'tenant-1', organizationId: 'org-child',
      commandId: 'auth.users.update', commandPayload: { __redoInput: { id: 'child-user', name: 'Updated' } },
      resourceKind: 'auth.user', resourceId: 'child-user', executionState: 'undone',
    }
    beforeEach(async () => {
      const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
      const { resolveFeatureCheckContext, resolveOrganizationScope } = await import('@open-mercato/core/modules/directory/utils/organizationScope')
      ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-parent' })
      const scope = { selectedId: 'org-parent', filterIds: ['org-parent', 'org-child'], allowedIds: ['org-parent', 'org-child'], tenantId: 'tenant-1' }
      ;(resolveFeatureCheckContext as jest.Mock).mockResolvedValue({ organizationId: 'org-parent', scope })
      ;(resolveOrganizationScope as jest.Mock).mockResolvedValue(scope)
      mockLogs.findById.mockResolvedValue(target)
      mockLogs.latestUndoneForActor.mockResolvedValue(target)
    })

    it.each([
      ['another actor', { actorUserId: 'user-2' }],
      ['another tenant', { tenantId: 'tenant-other' }],
      ['a sibling organization', { organizationId: 'org-sibling' }],
      ['an already consumed replay', { executionState: 'redone' }],
    ])('rejects %s before dispatch', async (_label, overrides) => {
      mockLogs.findById.mockResolvedValue({ ...target, ...overrides })
      const response = await POST(makeRequest({ logId: 'child-log' }))
      expect(response.status).toBe(400)
      expect(mockCommandBus.execute).not.toHaveBeenCalled()
    })

    it('rejects a sibling even with tenant replay permission', async () => {
      mockRbac.userHasAllFeatures.mockResolvedValue(true)
      mockLogs.findById.mockResolvedValue({ ...target, organizationId: 'org-sibling' })
      const response = await POST(makeRequest({ logId: 'child-log' }))
      expect(response.status).toBe(400)
      expect(mockCommandBus.execute).not.toHaveBeenCalled()
    })

    it('rejects a stale token when a newer action exists in the child', async () => {
      mockLogs.latestUndoneForActor.mockResolvedValue({ ...target, id: 'newer-child-log' })
      const response = await POST(makeRequest({ logId: 'child-log' }))
      expect(response.status).toBe(400)
      expect(mockCommandBus.execute).not.toHaveBeenCalled()
    })

    it('rechecks revoked organization scope inside replay', async () => {
      const { resolveOrganizationScope } = await import('@open-mercato/core/modules/directory/utils/organizationScope')
      ;(resolveOrganizationScope as jest.Mock).mockResolvedValue({ selectedId: null, filterIds: [], allowedIds: [], tenantId: 'tenant-1' })
      const response = await POST(makeRequest({ logId: 'child-log' }))
      expect(response.status).toBe(400)
      expect(mockCommandBus.execute).toHaveBeenCalled()
    })

    it('rechecks revoked features inside replay', async () => {
      mockRbac.userHasAllFeaturesWithEntityManager.mockResolvedValue(false)
      const response = await POST(makeRequest({ logId: 'child-log' }))
      expect(response.status).toBe(400)
      expect(mockCommandBus.execute).toHaveBeenCalled()
    })
  })

  it('returns 401 when unauthenticated', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue(null)

    const res = await POST(makeRequest({ logId: 'log-1' }))
    expect(res.status).toBe(401)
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

    const res = await POST(makeRequest({ logId: 'log-1' }))
    expect(res.status).toBe(403)
    expect(mockRbac.userHasAllFeatures).not.toHaveBeenCalled()
    expect(mockLogs.findById).not.toHaveBeenCalled()
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })

  it('replays latest undone log and returns undo metadata', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
    })
    const log = {
      id: 'log-undo',
      commandId: 'demo.command',
      actionLabel: 'Demo action',
      resourceKind: 'demo.resource',
      resourceId: 'res-1',
      executionState: 'undone',
      actorUserId: 'user-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      commandPayload: { __redoInput: { foo: 'bar' } },
      contextJson: { cacheAliases: ['demo.resource:res-1'] },
    }
    const newLog = {
      id: 'log-redo',
      undoToken: 'undo-new',
      commandId: 'demo.command',
      actionLabel: 'Redo action',
      resourceKind: 'demo.resource',
      resourceId: 'res-1',
      createdAt: new Date('2024-01-02T00:00:00.000Z'),
    }
    mockLogs.findById.mockResolvedValue(log)
    mockLogs.latestUndoneForActor.mockResolvedValue(log)
    mockCommandBus.execute.mockResolvedValue({ logEntry: newLog })

    const res = await POST(makeRequest({ logId: 'log-undo' }))
    expect(res.status).toBe(200)
    const data = await res.json()
    expect(data).toEqual({ ok: true, logId: 'log-redo', undoToken: 'undo-new' })
    expect(mockCommandBus.execute).toHaveBeenCalledWith('demo.command', expect.objectContaining({
      input: { foo: 'bar' },
      metadata: expect.objectContaining({
        actionLabel: 'Demo action',
        resourceId: 'res-1',
        context: expect.objectContaining({
          historyAction: 'redo',
          sourceLogId: 'log-undo',
          sourceCommandId: 'demo.command',
          cacheAliases: ['demo.resource:res-1'],
        }),
      }),
    }))
    const opHeader = res.headers.get('x-om-operation')
    expect(opHeader).toBe(
      'omop:' +
        encodeURIComponent(
          JSON.stringify({
            id: 'log-redo',
            undoToken: 'undo-new',
            commandId: 'demo.command',
            actionLabel: 'Redo action',
            resourceKind: 'demo.resource',
            resourceId: 'res-1',
            executedAt: '2024-01-02T00:00:00.000Z',
          }),
        ),
    )
    expect(mockLogs.markRedone).toHaveBeenCalledWith('log-undo')
  })

  it('skips legacy source finalization when atomic replay already finalized it', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
    })
    const log = {
      id: 'log-atomic',
      commandId: 'demo.command',
      executionState: 'undone',
      actorUserId: 'user-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      commandPayload: { __redoInput: { foo: 'bar' } },
      contextJson: null,
    }
    mockLogs.findById.mockResolvedValue(log)
    mockLogs.latestUndoneForActor.mockResolvedValue(log)
    mockLogs.markRedone.mockRejectedValue(new Error('legacy finalization must not run'))
    mockCommandBus.execute.mockResolvedValue({
      logEntry: null,
      replaySourceFinalized: true,
    })

    const res = await POST(makeRequest({ logId: log.id }))

    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({ ok: true, logId: null, undoToken: null })
    expect(mockLogs.markRedone).not.toHaveBeenCalled()
  })

  it('keeps legacy source finalization when atomic replay did not finalize it', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
    })
    const log = {
      id: 'log-legacy',
      commandId: 'demo.command',
      executionState: 'undone',
      actorUserId: 'user-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      commandPayload: { __redoInput: {} },
      contextJson: null,
    }
    mockLogs.findById.mockResolvedValue(log)
    mockLogs.latestUndoneForActor.mockResolvedValue(log)
    mockCommandBus.execute.mockResolvedValue({
      logEntry: null,
      replaySourceFinalized: false,
    })

    const res = await POST(makeRequest({ logId: log.id }))

    expect(res.status).toBe(200)
    expect(mockLogs.markRedone).toHaveBeenCalledWith(log.id)
  })

  it('allows an API key with only redo_self to replay its canonical action log', async () => {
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
    const log = {
      id: 'api-key-undone',
      commandId: 'demo.command',
      actorUserId: keyId,
      contextJson: { actorSubject: subject },
      createdAt: new Date('2026-10-04T10:00:00.000Z'),
      deletedAt: null,
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      resourceKind: 'demo.resource',
      resourceId: 'res-1',
      executionState: 'undone',
      commandPayload: { __redoInput: {} },
      undoToken: null,
      updatedAt: new Date('2026-10-04T10:00:00.000Z'),
    }
    mockLogs.findById.mockResolvedValue(log)
    const { service } = buildActionLogQueryHarness([
      log,
      {
        ...log,
        id: 'same-uuid-user-undone',
        contextJson: { actorSubject: keyId },
        updatedAt: new Date('2026-10-04T10:02:00.000Z'),
      },
      {
        ...log,
        id: 'malformed-key-undone',
        contextJson: { actorSubject: `${subject}:malformed` },
        updatedAt: new Date('2026-10-04T10:01:00.000Z'),
      },
    ])
    mockLogs.latestUndoneForActor.mockImplementation((actorUserId, scope) => (
      service.latestUndoneForActor(actorUserId, scope)
    ))

    const res = await POST(makeRequest({ logId: log.id }))

    expect(res.status).toBe(200)
    expect(mockRbac.userHasAllFeatures).toHaveBeenCalledWith(
      subject,
      ['audit_logs.redo_tenant'],
      expect.anything(),
    )
    expect(mockRbac.userHasAllFeaturesWithEntityManager).toHaveBeenCalledWith(
      mockReplayEm,
      subject,
      ['audit_logs.redo_self'],
      expect.anything(),
    )
    expect(mockLogs.latestUndoneForActor).toHaveBeenCalledWith(subject, expect.anything())
  })

  it('uses tenant-level latest-undone scope for logs without organization id', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
    })
    const log = {
      id: 'log-tenant',
      commandId: 'directory.organizations.create',
      actionLabel: 'Create organization',
      resourceKind: 'directory.organization',
      resourceId: 'org-created',
      executionState: 'undone',
      actorUserId: 'user-1',
      tenantId: 'tenant-1',
      organizationId: null,
      commandPayload: { __redoInput: {} },
      contextJson: null,
    }
    mockLogs.findById.mockResolvedValue(log)
    mockLogs.latestUndoneForActor.mockResolvedValue(log)

    const res = await POST(makeRequest({ logId: 'log-tenant' }))

    expect(res.status).toBe(200)
    expect(mockLogs.latestUndoneForActor).toHaveBeenCalledWith('user-1', {
      tenantId: 'tenant-1',
      organizationId: null,
    })
  })

  // Regression for issue #2931 — a caller with a null tenantId (tenant-less global
  // account or unscoped API key) must NOT redo a tenant-scoped row. The old guard
  // (`log.tenantId && auth.tenantId && ...`) short-circuited to "allow" whenever
  // auth.tenantId was null, mirroring the pre-#2685 undo defect.
  it('rejects a tenant-less caller redoing a tenant-scoped row', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1',
      tenantId: null,
      orgId: null,
    })
    const log = {
      id: 'log-1',
      commandId: 'demo.command',
      actorUserId: 'user-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      resourceKind: 'auth.user',
      resourceId: 'user-42',
      executionState: 'undone',
      commandPayload: { __redoInput: {} },
      contextJson: null,
    }
    mockLogs.findById.mockResolvedValue(log)
    mockLogs.latestUndoneForActor.mockResolvedValue(log)

    const res = await POST(makeRequest({ logId: 'log-1' }))
    expect(res.status).toBe(400)
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })

  // Regression for issue #2931 — a regular caller (no audit_logs.redo_tenant) whose
  // organization scope resolves to null must NOT redo an org-scoped row. The old org
  // guard (`log.organizationId && scopedOrgId && ...`) skipped rejection when
  // scopedOrgId was null; only tenant-level redoers may legitimately leave org null.
  it('rejects a regular caller with null org scope redoing an org-scoped row', async () => {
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
    const log = {
      id: 'log-2',
      commandId: 'demo.command',
      actorUserId: 'user-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      resourceKind: 'auth.user',
      resourceId: 'user-42',
      executionState: 'undone',
      commandPayload: { __redoInput: {} },
      contextJson: null,
    }
    mockLogs.findById.mockResolvedValue(log)
    mockLogs.latestUndoneForActor.mockResolvedValue(log)

    const res = await POST(makeRequest({ logId: 'log-2' }))
    expect(res.status).toBe(400)
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
    expect(mockRbac.userHasAllFeaturesWithEntityManager).not.toHaveBeenCalled()
  })
  it.each([
    ['warranty_claims.errors.receivingStatusInvalid', 'Cannot receive this claim line.'],
    ['An already localized refusal', 'An already localized refusal'],
  ])('translates the redo domain refusal %s and preserves conflict details', async (error, expected) => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' })
    const log = {
      id: 'log-undo', commandId: 'demo.command', actorUserId: 'user-1', tenantId: 'tenant-1', organizationId: 'org-1',
      resourceKind: 'demo.resource', resourceId: 'res-1', executionState: 'undone',
      commandPayload: { __redoInput: {} }, contextJson: null,
    }
    mockLogs.findById.mockResolvedValue(log)
    mockLogs.latestUndoneForActor.mockResolvedValue(log)
    mockCommandBus.execute.mockRejectedValueOnce(new CrudHttpError(409, { error, code: 'record_modified' }))
    const i18n = await import('@open-mercato/shared/lib/i18n/server')
    const translateSpy = jest.spyOn(i18n, 'resolveTranslations').mockResolvedValue({
      translate: (key: string, fallback?: string) => key === 'warranty_claims.errors.receivingStatusInvalid'
        ? 'Cannot receive this claim line.' : fallback ?? key,
    } as Awaited<ReturnType<typeof i18n.resolveTranslations>>)
    try {
      const res = await POST(makeRequest({ logId: 'log-undo' }))
      expect(res.status).toBe(409)
      await expect(res.json()).resolves.toEqual({ error: expected, code: 'record_modified' })
    } finally {
      translateSpy.mockRestore()
    }
  })

  it('surfaces the status and body of an interceptor rejection that carries one', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
    })
    const log = {
      id: 'log-undo',
      commandId: 'demo.command',
      actorUserId: 'user-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      resourceKind: 'demo.resource',
      resourceId: 'res-1',
      executionState: 'undone',
      commandPayload: { __redoInput: { foo: 'bar' } },
      contextJson: null,
    }
    mockLogs.findById.mockResolvedValue(log)
    mockLogs.latestUndoneForActor.mockResolvedValue(log)
    mockCommandBus.execute.mockRejectedValueOnce(
      new CommandInterceptorError('Redo blocked by policy', {
        status: 409,
        body: { error: 'Redo blocked by policy', reason: 'window-closed' },
      }),
    )

    const res = await POST(makeRequest({ logId: 'log-undo' }))

    expect(res.status).toBe(409)
    await expect(res.json()).resolves.toEqual({
      error: 'Redo blocked by policy',
      reason: 'window-closed',
    })
  })

  it('keeps the generic 400 when an interceptor rejection carries no status', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
    })
    const log = {
      id: 'log-undo',
      commandId: 'demo.command',
      actorUserId: 'user-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      resourceKind: 'demo.resource',
      resourceId: 'res-1',
      executionState: 'undone',
      commandPayload: { __redoInput: { foo: 'bar' } },
      contextJson: null,
    }
    mockLogs.findById.mockResolvedValue(log)
    mockLogs.latestUndoneForActor.mockResolvedValue(log)
    mockCommandBus.execute.mockRejectedValueOnce(new CommandInterceptorError('Blocked without a status'))

    const res = await POST(makeRequest({ logId: 'log-undo' }))

    expect(res.status).toBe(400)
    await expect(res.json()).resolves.toEqual({ error: 'Redo failed' })
  })

  it.each([
    ['pl', 'Nie udało się przywrócić operacji', { 'audit_logs.error.redo_failed': 'Nie udało się przywrócić operacji' }],
    ['es', 'Error al rehacer', spanishTranslations],
  ])('translates the generic failure message for the %s locale', async (_locale, expected, translations) => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
    })
    const log = {
      id: 'log-undo',
      commandId: 'demo.command',
      actorUserId: 'user-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      resourceKind: 'demo.resource',
      resourceId: 'res-1',
      executionState: 'undone',
      commandPayload: { __redoInput: { foo: 'bar' } },
      contextJson: null,
    }
    mockLogs.findById.mockResolvedValue(log)
    mockLogs.latestUndoneForActor.mockResolvedValue(log)
    mockCommandBus.execute.mockRejectedValue(new Error('boom'))
    const translateSpy = jest.spyOn(i18nServer, 'resolveTranslations').mockResolvedValue({
      translate: (key: string, fallback?: string) =>
        (translations as Record<string, string>)[key] ?? fallback ?? key,
    } as Awaited<ReturnType<typeof i18nServer.resolveTranslations>>)

    try {
      const res = await POST(makeRequest({ logId: 'log-undo' }))
      expect(res.status).toBe(400)
      await expect(res.json()).resolves.toEqual({ error: expected })
    } finally {
      translateSpy.mockRestore()
    }
  })

  it('returns 410 audit_logs.history_stripped for an authorized caller when the undone row has strippedAt set', async () => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
    })
    const strippedLog = {
      id: 'log-stripped',
      commandId: 'checkout.links.update',
      actorUserId: 'user-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      resourceKind: 'checkout.link',
      resourceId: 'link-1',
      executionState: 'undone',
      commandPayload: null,
      contextJson: null,
      strippedAt: new Date('2026-12-10T10:00:00.000Z'),
    }
    mockLogs.findById.mockResolvedValue(strippedLog)
    const translateSpy = jest.spyOn(i18nServer, 'resolveTranslations').mockResolvedValue({
      translate: (key: string, fallback?: string) =>
        key === 'audit_logs.error.history_stripped'
          ? 'Historia cofania dla tej akcji została usunięta.'
          : fallback ?? key,
    } as Awaited<ReturnType<typeof i18nServer.resolveTranslations>>)

    try {
      const res = await POST(makeRequest({ logId: 'log-stripped' }))
      expect(res.status).toBe(410)
      await expect(res.json()).resolves.toEqual({
        code: 'audit_logs.history_stripped',
        error: 'Historia cofania dla tej akcji została usunięta.',
      })
      expect(mockLogs.latestUndoneForActor).not.toHaveBeenCalled()
      expect(mockCommandBus.execute).not.toHaveBeenCalled()
    } finally {
      translateSpy.mockRestore()
    }
  })

  it.each([
    ['another actor without redo_tenant', { actorUserId: 'user-other' }],
    ['another tenant', { tenantId: 'tenant-other' }],
    ['another organization', { organizationId: 'org-other' }],
  ])('returns 400 before the 410 stripped check when the caller is not authorized (%s)', async (_label, overrides) => {
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
    })
    mockLogs.findById.mockResolvedValue({
      id: 'log-stripped',
      commandId: 'checkout.links.update',
      actorUserId: 'user-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      resourceKind: 'checkout.link',
      resourceId: 'link-1',
      executionState: 'undone',
      commandPayload: null,
      contextJson: null,
      strippedAt: new Date('2026-12-10T10:00:00.000Z'),
      ...overrides,
    })

    const res = await POST(makeRequest({ logId: 'log-stripped' }))
    expect(res.status).toBe(400)
    await expect(res.json()).resolves.toEqual({ error: 'Redo target not available' })
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })

  it('rejects a tenantWide command when the caller lacks unrestricted access', async () => {
    const { commandRegistry } = await import('@open-mercato/shared/lib/commands')
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    const testCommandId = 'test.redo.tenant_wide'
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
      const log = {
        id: 'log-tenant-wide',
        commandId: testCommandId,
        actorUserId: 'user-1',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        resourceKind: 'test.setting',
        resourceId: 'setting-1',
        executionState: 'undone',
        commandPayload: { __redoInput: {} },
        contextJson: null,
      }
      mockLogs.findById.mockResolvedValue(log)
      mockLogs.latestUndoneForActor.mockResolvedValue(log)

      const res = await POST(makeRequest({ logId: 'log-tenant-wide' }))
      expect(res.status).toBe(400)
      expect(mockCommandBus.execute).not.toHaveBeenCalled()
    } finally {
      commandRegistry.unregister(testCommandId)
    }
  })

  it('translates CrudHttpError and fails closed with telemetry on unexpected resolveScope errors during preflight', async () => {
    const { commandRegistry } = await import('@open-mercato/shared/lib/commands')
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    const { CrudHttpError } = await import('@open-mercato/shared/lib/crud/errors')
    const telemetry = await import('@open-mercato/shared/lib/telemetry/runtime')
    const crudCommandId = 'test.redo.preflight_crud_error'
    const unexpectedCommandId = 'test.redo.preflight_unexpected_error'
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
      mockLogs.findById.mockResolvedValue({
        id: 'log-crud-err',
        commandId: crudCommandId,
        actorUserId: 'user-1',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        resourceKind: 'test.item',
        resourceId: 'item-1',
        executionState: 'undone',
        commandPayload: { __redoInput: {} },
        contextJson: null,
      })
      const crudRes = await POST(makeRequest({ logId: 'log-crud-err' }))
      expect(crudRes.status).toBe(403)
      await expect(crudRes.json()).resolves.toMatchObject({
        error: "You don't have permission to redo this change.",
      })
      expect(mockCommandBus.execute).not.toHaveBeenCalled()
      expect(reportSpy).not.toHaveBeenCalled()

      mockLogs.findById.mockResolvedValue({
        id: 'log-db-err',
        commandId: unexpectedCommandId,
        actorUserId: 'user-1',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        resourceKind: 'test.item',
        resourceId: 'item-1',
        executionState: 'undone',
        commandPayload: { __redoInput: {} },
        contextJson: null,
      })
      const dbRes = await POST(makeRequest({ logId: 'log-db-err' }))
      expect(dbRes.status).toBe(400)
      expect(mockCommandBus.execute).not.toHaveBeenCalled()
      expect(reportSpy).toHaveBeenCalledWith(dbFailure, {
        module: 'audit_logs',
        code: 'audit_logs.redo_preflight_scope_failed',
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
    const commandId = 'test.redo.cross_tenant_resolved_scope'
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
      mockLogs.findById.mockResolvedValue({
        id: 'log-null-tenant',
        commandId,
        actorUserId: 'user-1',
        tenantId: null,
        organizationId: null,
        resourceKind: 'test.item',
        resourceId: 'item-1',
        executionState: 'undone',
        commandPayload: { __redoInput: {} },
        contextJson: null,
      })

      const res = await POST(makeRequest({ logId: 'log-null-tenant' }))
      expect(res.status).toBe(400)
      expect(mockCommandBus.execute).not.toHaveBeenCalled()
    } finally {
      commandRegistry.unregister(commandId)
    }
  })

  it('requires live global superadmin when resolveScope returns tenantId: null on a backfilled tenant row and returns resolvedScope from replayTransactionGuard (M2, m5)', async () => {
    const { commandRegistry } = await import('@open-mercato/shared/lib/commands')
    const { getAuthFromRequest } = await import('@open-mercato/shared/lib/auth/server')
    const commandId = 'test.redo.global_resolved_scope'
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
      const log = {
        id: 'log-backfilled',
        commandId,
        actorUserId: 'user-1',
        tenantId: 'tenant-1',
        organizationId: null,
        resourceKind: 'test.global',
        resourceId: 'global-1',
        executionState: 'undone',
        commandPayload: { __redoInput: {} },
        contextJson: null,
      }
      mockLogs.findById.mockResolvedValue(log)
      mockLogs.latestUndoneForActor.mockResolvedValue(log)
      mockRbac.loadAcl.mockResolvedValue({ isSuperAdmin: false, features: ['audit_logs.redo_self'], organizations: null })

      const deniedRes = await POST(makeRequest({ logId: 'log-backfilled' }))
      expect(deniedRes.status).toBe(403)
      await expect(deniedRes.json()).resolves.toMatchObject({
        error: "You don't have permission to redo this change.",
      })
      expect(mockCommandBus.execute).not.toHaveBeenCalled()

      // Live global superadmin passes and replayTransactionGuard returns { resolvedScope }
      mockRbac.loadAcl.mockResolvedValue({ isSuperAdmin: true, features: ['*'], organizations: null })
      mockRbac.loadAclWithEntityManager.mockResolvedValue({ isSuperAdmin: true, features: ['*'], organizations: null })
      let guardOutput: unknown
      mockCommandBus.execute.mockImplementationOnce(async (_cmd, options) => {
        guardOutput = await options.ctx.replayTransactionGuard?.({
          operation: 'redo',
          logEntry: options.redoLogEntry,
          transactionalEm: mockReplayEm,
        })
        return { logEntry: null }
      })
      const okRes = await POST(makeRequest({ logId: 'log-backfilled' }))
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

  it('passes tenantId: null to latestUndoneForActor when log.tenantId is null even if auth.tenantId is non-null', async () => {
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

    const log = {
      id: 'log-global-undone',
      commandId: 'feature_toggles.global.update',
      actorUserId: 'superadmin-1',
      tenantId: null,
      organizationId: null,
      resourceKind: 'feature_toggles.global',
      resourceId: 'toggle-1',
      executionState: 'undone',
      commandPayload: { __redoInput: {} },
      contextJson: null,
    }
    mockLogs.findById.mockResolvedValue(log)
    mockLogs.latestUndoneForActor.mockResolvedValue(log)

    const res = await POST(makeRequest({ logId: 'log-global-undone' }))
    expect(res.status).toBe(200)
    expect(mockLogs.latestUndoneForActor).toHaveBeenCalledWith('superadmin-1', {
      tenantId: null,
      organizationId: null,
    })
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

    const log = {
      id: 'log-org-other-undone',
      commandId: 'auth.users.update',
      actorUserId: 'user-multi-org',
      tenantId: 'tenant-1',
      organizationId: 'org-other',
      resourceKind: 'auth.user',
      resourceId: 'user-99',
      executionState: 'undone',
      commandPayload: { __redoInput: { id: 'user-99', name: 'Updated' } },
      contextJson: null,
    }
    mockLogs.findById.mockResolvedValue(log)
    mockLogs.latestUndoneForActor.mockResolvedValue(log)

    const res = await POST(makeRequest({ logId: 'log-org-other-undone' }))
    expect(res.status).toBe(200)
    expect(resolveOrganizationScope).toHaveBeenCalledWith(
      expect.objectContaining({
        selectedId: ALL_ORGANIZATIONS_COOKIE_VALUE,
      }),
    )
    expect(mockCommandBus.execute).toHaveBeenCalledWith(
      'auth.users.update',
      expect.objectContaining({
        ctx: expect.objectContaining({
          selectedOrganizationId: null,
          organizationIds: ['org-home', 'org-other'],
        }),
      }),
    )
  })

  it('allows unrestricted tenant admin under All organizations (allowedIds: null, selectedId: null) to redo action in another org', async () => {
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

    const log = {
      id: 'log-admin-other-org-undone',
      commandId: 'auth.users.update',
      actorUserId: 'other-user',
      tenantId: 'tenant-1',
      organizationId: 'org-other',
      resourceKind: 'auth.user',
      resourceId: 'user-99',
      executionState: 'undone',
      commandPayload: { __redoInput: { id: 'user-99', name: 'Updated' } },
      contextJson: null,
    }
    mockLogs.findById.mockResolvedValue(log)
    mockLogs.latestUndoneForActor.mockResolvedValue(log)

    const res = await POST(makeRequest({ logId: 'log-admin-other-org-undone' }))
    expect(res.status).toBe(200)
    expect(resolveOrganizationScope).toHaveBeenCalledWith(
      expect.objectContaining({
        selectedId: ALL_ORGANIZATIONS_COOKIE_VALUE,
      }),
    )
    expect(mockCommandBus.execute).toHaveBeenCalledWith(
      'auth.users.update',
      expect.objectContaining({
        ctx: expect.objectContaining({
          selectedOrganizationId: null,
          organizationIds: null,
        }),
      }),
    )
  })
})
