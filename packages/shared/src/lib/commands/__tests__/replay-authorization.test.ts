import {
  enforceCommandReplayAuthorization,
  evaluateCommandReplayAuthorization,
  normalizeReplayFeatureRequirement,
  resolveEffectiveReplayScope,
  type ReplayRbacService,
} from '../replay-authorization'
import type { CommandHandler, CommandRuntimeContext, CommandUndoLogEntry } from '../types'
import { CrudHttpError } from '../../crud/errors'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_A_ID = '22222222-2222-4222-8222-222222222222'
const ORG_B_ID = '33333333-3333-4333-8333-333333333333'
const PARENT_ORG_ID = '44444444-4444-4444-8444-444444444444'
const USER_ID = '55555555-5555-4555-8555-555555555555'
const OTHER_USER_ID = '66666666-6666-4666-8666-666666666666'
const API_KEY_ID = '77777777-7777-4777-8777-777777777777'

function makeContext(overrides: Partial<CommandRuntimeContext> = {}, rbacService?: ReplayRbacService): CommandRuntimeContext {
  const container = {
    resolve: (name: string) => {
      if (name === 'rbacService' && rbacService) return rbacService
      throw new Error(`Not registered: ${name}`)
    },
  } as unknown as CommandRuntimeContext['container']

  return {
    container,
    auth: {
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: ORG_A_ID,
    } as CommandRuntimeContext['auth'],
    organizationScope: null,
    selectedOrganizationId: ORG_A_ID,
    organizationIds: [ORG_A_ID],
    ...overrides,
  }
}

function makeLog(overrides: Partial<CommandUndoLogEntry> = {}): CommandUndoLogEntry {
  return {
    id: '88888888-8888-4888-8888-888888888888',
    commandId: 'test.entity.create',
    tenantId: TENANT_ID,
    organizationId: ORG_A_ID,
    actorUserId: USER_ID,
    ...overrides,
  }
}

describe('replay-authorization evaluator', () => {
  const fakeEm = { id: 'fake-em' }

  test('normalizeReplayFeatureRequirement validates AND and OR-of-ANDs shapes', () => {
    expect(normalizeReplayFeatureRequirement(['a.manage', 'b.manage'])).toEqual([['a.manage', 'b.manage']])
    expect(normalizeReplayFeatureRequirement([['a.manage'], ['b.manage', 'c.manage']])).toEqual([
      ['a.manage'],
      ['b.manage', 'c.manage'],
    ])
    expect(normalizeReplayFeatureRequirement([])).toBeNull()
    expect(normalizeReplayFeatureRequirement([''])).toBeNull()
    expect(normalizeReplayFeatureRequirement(['   '])).toBeNull()
    expect(normalizeReplayFeatureRequirement([[]])).toBeNull()
    expect(normalizeReplayFeatureRequirement([['a.manage'], ['']])).toBeNull()
  })

  test('allows systemActor: true when auth is null even without policy or with deny policy', async () => {
    const noPolicyHandler: Pick<CommandHandler, 'id' | 'replayAuthorization'> = { id: 'test.missing' }
    const denyHandler: Pick<CommandHandler, 'id' | 'replayAuthorization'> = {
      id: 'test.denied',
      replayAuthorization: { deny: true },
    }
    const ctx = makeContext({ systemActor: true, auth: null })

    expect((await evaluateCommandReplayAuthorization({
      handler: noPolicyHandler,
      operation: 'undo',
      logEntry: makeLog(),
      ctx,
      em: fakeEm,
    })).allowed).toBe(true)

    expect((await evaluateCommandReplayAuthorization({
      handler: denyHandler,
      operation: 'redo',
      logEntry: makeLog(),
      ctx,
      em: fakeEm,
    })).allowed).toBe(true)
  })

  test('does NOT bypass when systemActor: true is combined with a real auth actor', async () => {
    const denyHandler: Pick<CommandHandler, 'id' | 'replayAuthorization'> = {
      id: 'test.denied',
      replayAuthorization: { deny: true },
    }
    const ctx = makeContext({ systemActor: true })
    const result = await evaluateCommandReplayAuthorization({
      handler: denyHandler,
      operation: 'undo',
      logEntry: makeLog(),
      ctx,
      em: fakeEm,
    })
    expect(result.allowed).toBe(false)
    expect(result.reason).toBe('denied_policy')
  })

  test('fails closed when auth is missing or auth.sub is blank', async () => {
    const handler: Pick<CommandHandler, 'id' | 'replayAuthorization'> = {
      id: 'test.ok',
      replayAuthorization: { features: ['test.manage'] },
    }
    const noAuth = await evaluateCommandReplayAuthorization({
      handler,
      operation: 'undo',
      logEntry: makeLog(),
      ctx: makeContext({ auth: null }),
      em: fakeEm,
    })
    expect(noAuth).toEqual({ allowed: false, reason: 'missing_auth' })

    const blankSub = await evaluateCommandReplayAuthorization({
      handler,
      operation: 'undo',
      logEntry: makeLog(),
      ctx: makeContext({ auth: { sub: '   ', tenantId: TENANT_ID, orgId: ORG_A_ID } as CommandRuntimeContext['auth'] }),
      em: fakeEm,
    })
    expect(blankSub).toEqual({ allowed: false, reason: 'missing_auth' })
  })

  test('fails closed with 403 when replayAuthorization is omitted', async () => {
    const handler: Pick<CommandHandler, 'id' | 'replayAuthorization'> = { id: 'test.unannotated' }
    await expect(enforceCommandReplayAuthorization({
      handler,
      operation: 'undo',
      logEntry: makeLog(),
      ctx: makeContext(),
      em: fakeEm,
    })).rejects.toMatchObject({ status: 403 })
  })

  test('denies authenticated users, API keys, and superadmins on { deny: true }', async () => {
    const handler: Pick<CommandHandler, 'id' | 'replayAuthorization'> = {
      id: 'ledger_dimensions.dimensions.set',
      replayAuthorization: { deny: true },
    }
    const rbac: ReplayRbacService = {
      loadAclWithEntityManager: jest.fn().mockResolvedValue({ isSuperAdmin: true, features: ['*'], organizations: null }),
      userHasAllFeaturesWithEntityManager: jest.fn().mockResolvedValue(true),
    }
    const superAdminResult = await evaluateCommandReplayAuthorization({
      handler,
      operation: 'undo',
      logEntry: makeLog(),
      ctx: makeContext({}, rbac),
      em: fakeEm,
    })
    expect(superAdminResult).toEqual({ allowed: false, reason: 'denied_policy' })
    expect(rbac.loadAclWithEntityManager).not.toHaveBeenCalled()
  })

  test('enforces AND and OR-of-ANDs feature requirements with live EM', async () => {
    const userHasAllFeaturesWithEntityManager = jest.fn(async (_em, _userId, required: string[]) => (
      required.length === 1 && required[0] === 'customers.activities.manage'
    ))
    const rbac: ReplayRbacService = { userHasAllFeaturesWithEntityManager }
    const handler: Pick<CommandHandler, 'id' | 'replayAuthorization'> = {
      id: 'customers.interactions.create',
      replayAuthorization: {
        features: [['customers.interactions.manage'], ['customers.activities.manage']],
      },
    }

    const res = await evaluateCommandReplayAuthorization({
      handler,
      operation: 'undo',
      logEntry: makeLog(),
      ctx: makeContext({}, rbac),
      em: fakeEm,
    })
    expect(res.allowed).toBe(true)
    expect(userHasAllFeaturesWithEntityManager).toHaveBeenCalledWith(
      fakeEm,
      USER_ID,
      ['customers.activities.manage'],
      { tenantId: TENANT_ID, organizationId: ORG_A_ID },
    )
  })

  test('fails closed when rbacService defines *WithEntityManager but em is missing', async () => {
    const rbac: ReplayRbacService = {
      userHasAllFeaturesWithEntityManager: jest.fn().mockResolvedValue(true),
      userHasAllFeatures: jest.fn().mockResolvedValue(true),
    }
    const handler: Pick<CommandHandler, 'id' | 'replayAuthorization'> = {
      id: 'test.em.required',
      replayAuthorization: { features: ['test.manage'] },
    }
    const res = await evaluateCommandReplayAuthorization({
      handler,
      operation: 'undo',
      logEntry: makeLog(),
      ctx: makeContext({}, rbac),
      em: undefined,
    })
    expect(res.allowed).toBe(false)
    expect(rbac.userHasAllFeatures).not.toHaveBeenCalled()
  })

  test('supports selfUndoFeatures vs undoFeatures vs redoFeatures for split create/delete', async () => {
    const granted = new Set<string>(['warranty_claims.claim.create'])
    const rbac: ReplayRbacService = {
      userHasAllFeaturesWithEntityManager: jest.fn(async (_em, _u, req: string[]) => req.every((f) => granted.has(f))),
    }
    const handler: Pick<CommandHandler, 'id' | 'replayAuthorization'> = {
      id: 'warranty_claims.claim.create',
      replayAuthorization: {
        selfUndoFeatures: ['warranty_claims.claim.create'],
        undoFeatures: ['warranty_claims.claim.delete'],
        redoFeatures: ['warranty_claims.claim.create'],
      },
    }

    // Own create undo -> allowed with .create
    const ownUndo = await evaluateCommandReplayAuthorization({
      handler,
      operation: 'undo',
      logEntry: makeLog({ actorUserId: USER_ID }),
      ctx: makeContext({}, rbac),
      em: fakeEm,
    })
    expect(ownUndo.allowed).toBe(true)

    // Someone else's create undo -> denied without .delete
    const otherUndo = await evaluateCommandReplayAuthorization({
      handler,
      operation: 'undo',
      logEntry: makeLog({ actorUserId: OTHER_USER_ID }),
      ctx: makeContext({}, rbac),
      em: fakeEm,
    })
    expect(otherUndo.allowed).toBe(false)

    // Redo -> allowed with .create
    const redo = await evaluateCommandReplayAuthorization({
      handler,
      operation: 'redo',
      logEntry: makeLog({ actorUserId: OTHER_USER_ID }),
      ctx: makeContext({}, rbac),
      em: fakeEm,
    })
    expect(redo.allowed).toBe(true)
  })

  test('passes api_key:<uuid> subjects directly to RBAC and supports selfUndoFeatures for API keys', async () => {
    const apiKeySub = `api_key:${API_KEY_ID}`
    const userHasAllFeaturesWithEntityManager = jest.fn().mockResolvedValue(true)
    const rbac: ReplayRbacService = { userHasAllFeaturesWithEntityManager }
    const handler: Pick<CommandHandler, 'id' | 'replayAuthorization'> = {
      id: 'warranty_claims.claim.create',
      replayAuthorization: {
        selfUndoFeatures: ['warranty_claims.claim.create'],
        undoFeatures: ['warranty_claims.claim.delete'],
        redoFeatures: ['warranty_claims.claim.create'],
      },
    }
    const ctx = makeContext({
      auth: {
        sub: apiKeySub,
        isApiKey: true,
        keyId: API_KEY_ID,
        tenantId: TENANT_ID,
        orgId: ORG_A_ID,
      } as CommandRuntimeContext['auth'],
    }, rbac)
    const log = makeLog({
      actorUserId: API_KEY_ID,
      contextJson: { actorSubject: apiKeySub },
    })

    const res = await evaluateCommandReplayAuthorization({
      handler,
      operation: 'undo',
      logEntry: log,
      ctx,
      em: fakeEm,
    })
    expect(res.allowed).toBe(true)
    expect(userHasAllFeaturesWithEntityManager).toHaveBeenCalledWith(
      fakeEm,
      apiKeySub,
      ['warranty_claims.claim.create'],
      { tenantId: TENANT_ID, organizationId: ORG_A_ID },
    )
  })

  test('enforces tenantWide via resolveFeatureOrganizationAccessWithEntityManager.unrestricted', async () => {
    const resolveFeatureOrganizationAccessWithEntityManager = jest.fn()
      .mockResolvedValueOnce({ unrestricted: false, filterOrganizationIds: () => [ORG_B_ID] })
      .mockResolvedValueOnce({ unrestricted: true, filterOrganizationIds: (c: Array<{ id: string }>) => c.map((x) => x.id) })
    const rbac: ReplayRbacService = {
      resolveFeatureOrganizationAccessWithEntityManager,
      userHasAllFeaturesWithEntityManager: jest.fn().mockResolvedValue(true),
    }
    const handler: Pick<CommandHandler, 'id' | 'replayAuthorization'> = {
      id: 'catalog.priceKinds.update',
      replayAuthorization: {
        features: ['catalog.settings.manage'],
        tenantWide: true,
      },
    }

    // A caller without unrestricted access is denied
    const denied = await evaluateCommandReplayAuthorization({
      handler,
      operation: 'undo',
      logEntry: makeLog({ organizationId: ORG_B_ID }),
      ctx: makeContext({}, rbac),
      em: fakeEm,
    })
    expect(denied.allowed).toBe(false)
    expect(rbac.userHasAllFeaturesWithEntityManager).not.toHaveBeenCalled()

    // Unrestricted tenant admin passes
    const allowed = await evaluateCommandReplayAuthorization({
      handler,
      operation: 'undo',
      logEntry: makeLog({ organizationId: ORG_B_ID }),
      ctx: makeContext({}, rbac),
      em: fakeEm,
    })
    expect(allowed.allowed).toBe(true)
  })

  test('treats organization_id = null as tenantWide unless personalNullOrgSelfReplay applies (I2)', async () => {
    const resolveFeatureOrganizationAccessWithEntityManager = jest.fn().mockResolvedValue({
      unrestricted: false,
      filterOrganizationIds: () => [ORG_A_ID],
    })
    const userHasAllFeaturesWithEntityManager = jest.fn().mockResolvedValue(true)
    const rbac: ReplayRbacService = {
      resolveFeatureOrganizationAccessWithEntityManager,
      userHasAllFeaturesWithEntityManager,
    }

    const normalNullOrgHandler: Pick<CommandHandler, 'id' | 'replayAuthorization'> = {
      id: 'test.null_org',
      replayAuthorization: { features: ['test.manage'] },
    }
    const deniedNormal = await evaluateCommandReplayAuthorization({
      handler: normalNullOrgHandler,
      operation: 'undo',
      logEntry: makeLog({ organizationId: null }),
      ctx: makeContext({}, rbac),
      em: fakeEm,
    })
    expect(deniedNormal.allowed).toBe(false)

    const personalCalendarHandler: Pick<CommandHandler, 'id' | 'replayAuthorization'> = {
      id: 'communication_channels.channel.delete',
      replayAuthorization: {
        features: ['communication_channels.connect_user_channel'],
        resolveScope: () => ({
          tenantId: TENANT_ID,
          organizationId: null,
          personalNullOrgSelfReplay: true,
        }),
      },
    }
    // Own log -> personalNullOrgSelfReplay allowed for org-restricted owner
    const allowedSelf = await evaluateCommandReplayAuthorization({
      handler: personalCalendarHandler,
      operation: 'undo',
      logEntry: makeLog({ organizationId: null, actorUserId: USER_ID }),
      ctx: makeContext({ selectedOrganizationId: ORG_A_ID }, rbac),
      em: fakeEm,
    })
    expect(allowedSelf.allowed).toBe(true)
    expect(userHasAllFeaturesWithEntityManager).toHaveBeenCalledWith(
      fakeEm,
      USER_ID,
      ['communication_channels.connect_user_channel'],
      { tenantId: TENANT_ID, organizationId: ORG_A_ID },
    )

    // Another user's log -> personalNullOrgSelfReplay ignored, falls back to tenantWide (denied)
    const deniedOther = await evaluateCommandReplayAuthorization({
      handler: personalCalendarHandler,
      operation: 'undo',
      logEntry: makeLog({ organizationId: null, actorUserId: OTHER_USER_ID }),
      ctx: makeContext({ selectedOrganizationId: ORG_A_ID }, rbac),
      em: fakeEm,
    })
    expect(deniedOther.allowed).toBe(false)
  })

  test('supports requireSuperAdmin with and without features, including tenant-less global superadmin (I1)', async () => {
    const loadAclWithEntityManager = jest.fn(async (_em, userId: string) => ({
      isSuperAdmin: userId === USER_ID,
      features: userId === USER_ID ? ['*'] : [],
      organizations: null,
    }))
    const userHasAllFeaturesWithEntityManager = jest.fn(async (_em, userId: string) => userId === USER_ID)
    const resolveFeatureOrganizationAccessWithEntityManager = jest.fn().mockResolvedValue({
      unrestricted: false,
      filterOrganizationIds: () => [],
    })
    const rbac: ReplayRbacService = {
      loadAclWithEntityManager,
      userHasAllFeaturesWithEntityManager,
      resolveFeatureOrganizationAccessWithEntityManager,
    }

    // Feature-less requireSuperAdmin (directory.tenants.delete)
    const tenantDeleteHandler: Pick<CommandHandler, 'id' | 'replayAuthorization'> = {
      id: 'directory.tenants.delete',
      replayAuthorization: { requireSuperAdmin: true, tenantWide: true },
    }
    expect((await evaluateCommandReplayAuthorization({
      handler: tenantDeleteHandler,
      operation: 'undo',
      logEntry: makeLog({ tenantId: null, organizationId: null }),
      ctx: makeContext({ auth: { sub: USER_ID, tenantId: null, orgId: null } as CommandRuntimeContext['auth'] }, rbac),
      em: fakeEm,
    })).allowed).toBe(true)

    expect((await evaluateCommandReplayAuthorization({
      handler: tenantDeleteHandler,
      operation: 'undo',
      logEntry: makeLog({ tenantId: null, organizationId: null }),
      ctx: makeContext({ auth: { sub: OTHER_USER_ID, tenantId: null, orgId: null } as CommandRuntimeContext['auth'] }, rbac),
      em: fakeEm,
    })).allowed).toBe(false)

    // Tenant-less global superadmin with features (feature_toggles.global.create) skips resolveFeatureOrganizationAccess*
    const globalToggleHandler: Pick<CommandHandler, 'id' | 'replayAuthorization'> = {
      id: 'feature_toggles.global.create',
      replayAuthorization: {
        requireSuperAdmin: true,
        features: ['feature_toggles.global.manage'],
        tenantWide: true,
      },
    }
    const globalRes = await evaluateCommandReplayAuthorization({
      handler: globalToggleHandler,
      operation: 'undo',
      logEntry: makeLog({ tenantId: null, organizationId: null }),
      ctx: makeContext({ auth: { sub: USER_ID, tenantId: null, orgId: null } as CommandRuntimeContext['auth'] }, rbac),
      em: fakeEm,
    })
    expect(globalRes.allowed).toBe(true)
    expect(resolveFeatureOrganizationAccessWithEntityManager).not.toHaveBeenCalled()
  })

  test('supports includeDeletedOrganization with recordedParentOrganizationId fallback', async () => {
    const loadAclWithEntityManager = jest.fn(async (_em, _userId, scope: { organizationId: string | null; includeDeletedOrganization?: boolean }) => {
      if (scope.organizationId === PARENT_ORG_ID && scope.includeDeletedOrganization === true) {
        return { isSuperAdmin: false, features: ['directory.organizations.manage'], organizations: [PARENT_ORG_ID] }
      }
      return { isSuperAdmin: false, features: [], organizations: [PARENT_ORG_ID] }
    })
    const rbac: ReplayRbacService = { loadAclWithEntityManager }
    const handler: Pick<CommandHandler, 'id' | 'replayAuthorization'> = {
      id: 'directory.organizations.delete',
      replayAuthorization: {
        features: ['directory.organizations.manage'],
        resolveScope: () => ({
          tenantId: TENANT_ID,
          organizationId: ORG_B_ID,
          includeDeletedOrganization: true,
          recordedParentOrganizationId: PARENT_ORG_ID,
        }),
      },
    }
    const res = await evaluateCommandReplayAuthorization({
      handler,
      operation: 'undo',
      logEntry: makeLog({ organizationId: ORG_B_ID }),
      ctx: makeContext({}, rbac),
      em: fakeEm,
    })
    expect(res.allowed).toBe(true)
    expect(loadAclWithEntityManager).toHaveBeenCalledWith(fakeEm, USER_ID, {
      tenantId: TENANT_ID,
      organizationId: ORG_B_ID,
      includeDeletedOrganization: true,
    })
    expect(loadAclWithEntityManager).toHaveBeenCalledWith(fakeEm, USER_ID, {
      tenantId: TENANT_ID,
      organizationId: PARENT_ORG_ID,
      includeDeletedOrganization: true,
    })
  })

  test('validates { custom: true } requires authorizeReplay in enforce mode and canReplay in preview mode', async () => {
    const missingHook: Pick<CommandHandler, 'id' | 'replayAuthorization'> = {
      id: 'test.custom.bad',
      replayAuthorization: { custom: true },
    }
    expect((await evaluateCommandReplayAuthorization({
      handler: missingHook,
      operation: 'undo',
      logEntry: makeLog(),
      ctx: makeContext(),
      em: fakeEm,
    }))).toEqual({ allowed: false, reason: 'missing_custom_hook' })

    const withHookNoCanReplay: Pick<CommandHandler, 'id' | 'replayAuthorization' | 'authorizeReplay'> = {
      id: 'test.custom.ok',
      replayAuthorization: { custom: true },
      authorizeReplay: jest.fn(),
    }
    expect((await evaluateCommandReplayAuthorization({
      handler: withHookNoCanReplay,
      operation: 'undo',
      logEntry: makeLog(),
      ctx: makeContext(),
      em: fakeEm,
      mode: 'enforce',
    })).allowed).toBe(true)
    expect((await evaluateCommandReplayAuthorization({
      handler: withHookNoCanReplay,
      operation: 'undo',
      logEntry: makeLog(),
      ctx: makeContext(),
      em: fakeEm,
      mode: 'preview',
    })).allowed).toBe(false)

    const withCanReplay: Pick<CommandHandler, 'id' | 'replayAuthorization' | 'authorizeReplay'> = {
      id: 'test.custom.preview',
      replayAuthorization: {
        custom: true,
        canReplay: jest.fn().mockResolvedValue(true),
      },
      authorizeReplay: jest.fn(),
    }
    expect((await evaluateCommandReplayAuthorization({
      handler: withCanReplay,
      operation: 'redo',
      logEntry: makeLog(),
      ctx: makeContext(),
      em: fakeEm,
      mode: 'preview',
    })).allowed).toBe(true)
  })

  test('runs canReplay in preview mode on declarative policies and skips it in enforce mode', async () => {
    const canReplay = jest.fn().mockResolvedValue(false)
    const rbac: ReplayRbacService = {
      userHasAllFeaturesWithEntityManager: jest.fn().mockResolvedValue(true),
    }
    const handler: Pick<CommandHandler, 'id' | 'replayAuthorization'> = {
      id: 'messages.messages.compose',
      replayAuthorization: {
        features: ['messages.compose'],
        canReplay,
      },
    }

    const enforceRes = await evaluateCommandReplayAuthorization({
      handler,
      operation: 'undo',
      logEntry: makeLog(),
      ctx: makeContext({}, rbac),
      em: fakeEm,
      mode: 'enforce',
    })
    expect(enforceRes.allowed).toBe(true)
    expect(canReplay).not.toHaveBeenCalled()

    const previewRes = await evaluateCommandReplayAuthorization({
      handler,
      operation: 'undo',
      logEntry: makeLog(),
      ctx: makeContext({}, rbac),
      em: fakeEm,
      mode: 'preview',
    })
    expect(previewRes.allowed).toBe(false)
    expect(previewRes.reason).toBe('can_replay_denied')
    expect(canReplay).toHaveBeenCalledTimes(1)
  })

  test('enforceCommandReplayAuthorization throws CrudHttpError(403) on denial', async () => {
    const rbac: ReplayRbacService = {
      userHasAllFeaturesWithEntityManager: jest.fn().mockResolvedValue(false),
    }
    const handler: Pick<CommandHandler, 'id' | 'replayAuthorization'> = {
      id: 'sales.orders.update',
      replayAuthorization: { features: ['sales.orders.manage'] },
    }
    try {
      await enforceCommandReplayAuthorization({
        handler,
        operation: 'undo',
        logEntry: makeLog(),
        ctx: makeContext({}, rbac),
        em: fakeEm,
      })
      fail('Expected CrudHttpError')
    } catch (err) {
      expect(err).toBeInstanceOf(CrudHttpError)
      expect((err as CrudHttpError).status).toBe(403)
    }
  })

  test('includeDeletedOrganization enforces acl.organizations for UserAcl-restricted users, deny-all allowlists, and org-pinned API keys', async () => {
    const handler: Pick<CommandHandler, 'id' | 'replayAuthorization'> = {
      id: 'directory.organizations.delete',
      replayAuthorization: {
        features: ['directory.organizations.manage'],
        resolveScope: () => ({
          tenantId: TENANT_ID,
          organizationId: ORG_B_ID,
          includeDeletedOrganization: true,
          recordedParentOrganizationId: PARENT_ORG_ID,
        }),
      },
    }

    // UserAcl restricted to ORG_A_ID must be denied on ORG_B_ID / PARENT_ORG_ID even when acl.features includes the feature
    const restrictedRbac: ReplayRbacService = {
      loadAclWithEntityManager: jest.fn().mockResolvedValue({
        isSuperAdmin: false,
        features: ['directory.organizations.manage'],
        organizations: [ORG_A_ID],
      }),
    }
    expect((await evaluateCommandReplayAuthorization({
      handler,
      operation: 'undo',
      logEntry: makeLog({ organizationId: null }),
      ctx: makeContext({}, restrictedRbac),
      em: fakeEm,
    })).allowed).toBe(false)

    // Explicit empty deny-all allowlist (`organizations: []`) must be denied
    const emptyOrgRbac: ReplayRbacService = {
      loadAclWithEntityManager: jest.fn().mockResolvedValue({
        isSuperAdmin: false,
        features: ['directory.organizations.manage'],
        organizations: [],
      }),
    }
    expect((await evaluateCommandReplayAuthorization({
      handler,
      operation: 'undo',
      logEntry: makeLog({ organizationId: null }),
      ctx: makeContext({}, emptyOrgRbac),
      em: fakeEm,
    })).allowed).toBe(false)

    // Org-pinned non-delegated API key scoped to ORG_A_ID must be denied on ORG_B_ID
    expect((await evaluateCommandReplayAuthorization({
      handler,
      operation: 'undo',
      logEntry: makeLog({ organizationId: null, actorUserId: `api_key:${API_KEY_ID}` }),
      ctx: makeContext({ auth: { sub: `api_key:${API_KEY_ID}`, tenantId: TENANT_ID, orgId: ORG_A_ID, isApiKey: true } as CommandRuntimeContext['auth'] }, restrictedRbac),
      em: fakeEm,
    })).allowed).toBe(false)

    // Allowed when recordedParentOrganizationId is within acl.organizations
    const parentAllowedRbac: ReplayRbacService = {
      loadAclWithEntityManager: jest.fn().mockResolvedValue({
        isSuperAdmin: false,
        features: ['directory.organizations.manage'],
        organizations: [PARENT_ORG_ID],
      }),
    }
    expect((await evaluateCommandReplayAuthorization({
      handler,
      operation: 'undo',
      logEntry: makeLog({ organizationId: null }),
      ctx: makeContext({}, parentAllowedRbac),
      em: fakeEm,
    })).allowed).toBe(true)
  })

  test('personalNullOrgSelfReplay is ignored when resolveScope returns a non-null organizationId', async () => {
    const scope = await resolveEffectiveReplayScope({
      policy: {
        features: ['communication_channels.manage'],
        resolveScope: () => ({
          tenantId: TENANT_ID,
          organizationId: ORG_B_ID,
          personalNullOrgSelfReplay: true,
        }),
      },
      operation: 'undo',
      ctx: makeContext({ selectedOrganizationId: ORG_A_ID }),
      logEntry: makeLog({ organizationId: ORG_B_ID }),
    })
    expect(scope.personalNullOrgSelfReplay).toBe(false)
    expect(scope.effectiveOrganizationId).toBe(ORG_B_ID)
  })

  test('selfUndoFeatures unions with undoFeatures so delete-only callers can undo their own creation log', async () => {
    const handler: CommandHandler = {
      id: 'warranty_claims.claim.create',
      execute: async () => ({}),
      replayAuthorization: {
        features: ['warranty_claims.claim.create'],
        selfUndoFeatures: ['warranty_claims.claim.create'],
        undoFeatures: ['warranty_claims.claim.delete'],
      },
    }
    const deleteOnlyRbac: ReplayRbacService = {
      userHasAllFeaturesWithEntityManager: jest.fn(async (_em, _u, required) =>
        required.every((f) => f === 'warranty_claims.claim.delete'),
      ),
    }
    const res = await evaluateCommandReplayAuthorization({
      handler,
      operation: 'undo',
      logEntry: makeLog({ actorUserId: USER_ID }),
      ctx: makeContext({}, deleteOnlyRbac),
      em: fakeEm,
    })
    expect(res.allowed).toBe(true)
  })

  test('explicit logEntry.tenantId: null is not coerced to ctx.auth.tenantId and hits I1 global superadmin guard', async () => {
    const handler: CommandHandler = {
      id: 'feature_toggles.global.update',
      execute: async () => ({}),
      replayAuthorization: { features: ['feature_toggles.manage'] },
    }
    const nonSuperAdminRbac: ReplayRbacService = {
      loadAclWithEntityManager: jest.fn().mockResolvedValue({
        isSuperAdmin: false,
        features: ['feature_toggles.manage'],
        organizations: null,
      }),
      resolveFeatureOrganizationAccessWithEntityManager: jest.fn().mockResolvedValue({
        unrestricted: true,
        filterOrganizationIds: () => [],
      }),
    }
    const res = await evaluateCommandReplayAuthorization({
      handler,
      operation: 'undo',
      logEntry: makeLog({ tenantId: null, organizationId: null }),
      ctx: makeContext({}, nonSuperAdminRbac),
      em: fakeEm,
    })
    expect(res.allowed).toBe(false)
    expect(res.resolvedScope?.tenantId).toBeNull()
  })

  test('includeDeletedOrganization skips recordedParentOrganizationId fallback when targetDeleted is explicitly false', async () => {
    const handler: CommandHandler = {
      id: 'directory.organizations.update',
      execute: async () => ({}),
      replayAuthorization: {
        features: ['directory.organizations.manage'],
        resolveScope: () => ({
          tenantId: TENANT_ID,
          organizationId: ORG_B_ID,
          includeDeletedOrganization: true,
          recordedParentOrganizationId: PARENT_ORG_ID,
          targetDeleted: false,
        }),
      },
    }
    const parentOnlyRbac: ReplayRbacService = {
      loadAclWithEntityManager: jest.fn(async (_em, _u, scope) => ({
        isSuperAdmin: false,
        features: scope.organizationId === PARENT_ORG_ID ? ['directory.organizations.manage'] : [],
        organizations: [PARENT_ORG_ID],
      })),
    }
    const res = await evaluateCommandReplayAuthorization({
      handler,
      operation: 'undo',
      logEntry: makeLog({ organizationId: null }),
      ctx: makeContext({}, parentOnlyRbac),
      em: fakeEm,
    })
    expect(res.allowed).toBe(false)
  })
})
