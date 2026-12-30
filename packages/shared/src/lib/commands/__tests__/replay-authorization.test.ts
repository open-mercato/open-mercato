import {
  enforceCommandReplayAuthorization,
  evaluateCommandReplayAuthorization,
  normalizeReplayFeatureRequirement,
  resolveEffectiveReplayScope,
  type ReplayRbacService,
} from '../replay-authorization'
import { CommandBus } from '../command-bus'
import { commandRegistry } from '../registry'
import type { CommandHandler, CommandRuntimeContext, CommandUndoLogEntry } from '../types'
import { CrudHttpError } from '../../crud/errors'
import {
  applyAclFeatureOverrides,
  resetModuleContractOverridesForTests,
} from '../../../modules/overrides'
import type { EntityManager } from '@mikro-orm/postgresql'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT_ID = '99999999-9999-4999-8999-999999999999'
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
          targetDeleted: true,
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

  test('validates { custom: true } requires authorizeReplay hook', async () => {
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

    const withHook: Pick<CommandHandler, 'id' | 'replayAuthorization' | 'authorizeReplay'> = {
      id: 'test.custom.ok',
      replayAuthorization: { custom: true },
      authorizeReplay: jest.fn(),
    }
    expect((await evaluateCommandReplayAuthorization({
      handler: withHook,
      operation: 'undo',
      logEntry: makeLog(),
      ctx: makeContext(),
      em: fakeEm,
    }))).toEqual({ allowed: true, reason: 'custom' })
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
          targetDeleted: true,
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

    // Org-pinned API key pinned to PARENT_ORG_ID must NOT bypass single-org restriction via recordedParentOrganizationId fallback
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
      logEntry: makeLog({ organizationId: null, actorUserId: `api_key:${API_KEY_ID}` }),
      ctx: makeContext({ auth: { sub: `api_key:${API_KEY_ID}`, tenantId: TENANT_ID, orgId: PARENT_ORG_ID, isApiKey: true } as CommandRuntimeContext['auth'] }, parentAllowedRbac),
      em: fakeEm,
    })).allowed).toBe(false)

    // Org-pinned API key with resolveFeatureOrganizationAccessWithEntityManager (even without auth.orgId) must also be denied
    const pinnedFeatureAccessRbac: ReplayRbacService = {
      loadAclWithEntityManager: jest.fn().mockResolvedValue({
        isSuperAdmin: false,
        features: ['directory.organizations.manage'],
        organizations: [PARENT_ORG_ID],
      }),
      resolveFeatureOrganizationAccessWithEntityManager: jest.fn().mockResolvedValue({
        unrestricted: false,
        filterOrganizationIds: (orgs) => orgs.filter((o) => o.id === PARENT_ORG_ID).map((o) => o.id),
      }),
    }
    expect((await evaluateCommandReplayAuthorization({
      handler,
      operation: 'undo',
      logEntry: makeLog({ organizationId: null, actorUserId: `api_key:${API_KEY_ID}` }),
      ctx: makeContext({ auth: { sub: `api_key:${API_KEY_ID}`, tenantId: TENANT_ID, orgId: null, isApiKey: true } as CommandRuntimeContext['auth'] }, pinnedFeatureAccessRbac),
      em: fakeEm,
    })).allowed).toBe(false)

    // Normal org-restricted user is allowed when recordedParentOrganizationId is within acl.organizations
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

    // Also fails closed when targetDeleted is omitted (undefined)
    const omittedTargetDeletedHandler: CommandHandler = {
      id: 'directory.organizations.update',
      execute: async () => ({}),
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
    const omittedRes = await evaluateCommandReplayAuthorization({
      handler: omittedTargetDeletedHandler,
      operation: 'undo',
      logEntry: makeLog({ organizationId: null }),
      ctx: makeContext({}, parentOnlyRbac),
      em: fakeEm,
    })
    expect(omittedRes.allowed).toBe(false)
  })

  test('supports module.* and * wildcard grants and respects removed-feature overrides in ACL fallback paths', async () => {
    const handler: CommandHandler = {
      id: 'directory.organizations.delete',
      execute: async () => ({}),
      replayAuthorization: {
        features: ['directory.organizations.manage'],
        resolveScope: () => ({
          tenantId: TENANT_ID,
          organizationId: ORG_B_ID,
          includeDeletedOrganization: true,
        }),
      },
    }

    const moduleWildcardRbac: ReplayRbacService = {
      loadAclWithEntityManager: jest.fn(async () => ({
        isSuperAdmin: false,
        features: ['directory.*'],
        organizations: [ORG_B_ID],
      })),
    }
    const globalWildcardRbac: ReplayRbacService = {
      loadAclWithEntityManager: jest.fn(async () => ({
        isSuperAdmin: false,
        features: ['*'],
        organizations: [ORG_B_ID],
      })),
    }
    const directFeatureRbac: ReplayRbacService = {
      loadAclWithEntityManager: jest.fn(async () => ({
        isSuperAdmin: false,
        features: ['directory.organizations.manage'],
        organizations: [ORG_B_ID],
      })),
    }
    const superAdminRbac: ReplayRbacService = {
      loadAclWithEntityManager: jest.fn(async () => ({
        isSuperAdmin: true,
        features: ['*'],
        organizations: null,
      })),
    }

    expect((await evaluateCommandReplayAuthorization({
      handler,
      operation: 'undo',
      logEntry: makeLog({ organizationId: ORG_B_ID }),
      ctx: makeContext({}, moduleWildcardRbac),
      em: fakeEm,
    })).allowed).toBe(true)

    expect((await evaluateCommandReplayAuthorization({
      handler,
      operation: 'undo',
      logEntry: makeLog({ organizationId: ORG_B_ID }),
      ctx: makeContext({}, globalWildcardRbac),
      em: fakeEm,
    })).allowed).toBe(true)

    try {
      applyAclFeatureOverrides({ 'directory.organizations.manage': null })

      for (const rbac of [globalWildcardRbac, moduleWildcardRbac, directFeatureRbac, superAdminRbac]) {
        const result = await evaluateCommandReplayAuthorization({
          handler,
          operation: 'undo',
          logEntry: makeLog({ organizationId: ORG_B_ID }),
          ctx: makeContext({}, rbac),
          em: fakeEm,
        })
        expect(result.allowed).toBe(false)
        expect(result.reason).toBe('missing_features')
      }
    } finally {
      resetModuleContractOverridesForTests()
    }
  })

  test('denies cross-tenant replay with tenant_mismatch for global superadmins, tenant-less superadmins, and multi-tenant callers (B1)', async () => {
    const rbac: ReplayRbacService = {
      loadAclWithEntityManager: jest.fn(async () => ({
        isSuperAdmin: true,
        features: ['*'],
        organizations: null,
      })),
      userHasAllFeaturesWithEntityManager: jest.fn(async () => true),
      resolveFeatureOrganizationAccessWithEntityManager: jest.fn(async () => ({
        unrestricted: true,
        filterOrganizationIds: (orgs: readonly { id: string }[]) => orgs.map((o) => o.id),
      })),
    }
    const handler: Pick<CommandHandler, 'id' | 'replayAuthorization'> = {
      id: 'auth.roles.update',
      replayAuthorization: {
        features: ['auth.roles.manage'],
        tenantWide: true,
      },
    }
    const tenantBLog = makeLog({ tenantId: OTHER_TENANT_ID, organizationId: null })

    // (a) Global superadmin signed into TENANT_A replaying a TENANT_B log
    const superAdminTenantA = await evaluateCommandReplayAuthorization({
      handler,
      operation: 'undo',
      logEntry: tenantBLog,
      ctx: makeContext({
        auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_A_ID, isSuperAdmin: true } as CommandRuntimeContext['auth'],
      }, rbac),
      em: fakeEm,
    })
    expect(superAdminTenantA.allowed).toBe(false)
    expect(superAdminTenantA.reason).toBe('tenant_mismatch')

    // (b) Tenant-less superadmin (auth.tenantId: null) replaying a TENANT_B log
    const tenantlessSuperAdmin = await evaluateCommandReplayAuthorization({
      handler,
      operation: 'undo',
      logEntry: tenantBLog,
      ctx: makeContext({
        auth: { sub: USER_ID, tenantId: null, orgId: null, isSuperAdmin: true } as CommandRuntimeContext['auth'],
      }, rbac),
      em: fakeEm,
    })
    expect(tenantlessSuperAdmin.allowed).toBe(false)
    expect(tenantlessSuperAdmin.reason).toBe('tenant_mismatch')

    // (c) Multi-tenant caller signed into TENANT_A replaying a TENANT_B log
    const multiTenantCaller = await evaluateCommandReplayAuthorization({
      handler,
      operation: 'redo',
      logEntry: tenantBLog,
      ctx: makeContext({
        auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_A_ID, isSuperAdmin: false } as CommandRuntimeContext['auth'],
      }, rbac),
      em: fakeEm,
    })
    expect(multiTenantCaller.allowed).toBe(false)
    expect(multiTenantCaller.reason).toBe('tenant_mismatch')
    expect(rbac.loadAclWithEntityManager).not.toHaveBeenCalled()
    expect(rbac.userHasAllFeaturesWithEntityManager).not.toHaveBeenCalled()
  })

  test('enforces live global superadmin whenever resolvedScope.tenantId is null, even with non-null organizationId or personalNullOrgSelfReplay (M1)', async () => {
    const loadAclWithEntityManager = jest.fn(async () => ({
      isSuperAdmin: false,
      features: ['test.manage', 'communication_channels.connect_user_channel'],
      organizations: [ORG_A_ID],
    }))
    const userHasAllFeaturesWithEntityManager = jest.fn(async () => true)
    const rbac: ReplayRbacService = {
      loadAclWithEntityManager,
      userHasAllFeaturesWithEntityManager,
    }

    // (a) resolvedScope.tenantId === null paired with non-null organizationId
    const nullTenantWithOrgHandler: Pick<CommandHandler, 'id' | 'replayAuthorization'> = {
      id: 'test.global.with_org',
      replayAuthorization: {
        features: ['test.manage'],
        resolveScope: () => ({
          tenantId: null,
          organizationId: ORG_A_ID,
        }),
      },
    }
    const nullTenantWithOrgResult = await evaluateCommandReplayAuthorization({
      handler: nullTenantWithOrgHandler,
      operation: 'undo',
      logEntry: makeLog({ tenantId: null, organizationId: ORG_A_ID }),
      ctx: makeContext({}, rbac),
      em: fakeEm,
    })
    expect(nullTenantWithOrgResult.allowed).toBe(false)
    expect(nullTenantWithOrgResult.reason).toBe('missing_features')
    expect(nullTenantWithOrgResult.resolvedScope?.tenantId).toBeNull()
    expect(userHasAllFeaturesWithEntityManager).not.toHaveBeenCalled()
    expect(loadAclWithEntityManager).toHaveBeenCalledWith(fakeEm, USER_ID, {
      tenantId: null,
      organizationId: null,
      tenantWide: true,
    })

    // (b) resolvedScope.tenantId === null with personalNullOrgSelfReplay: true
    const nullTenantPersonalPolicy = {
      features: ['communication_channels.connect_user_channel'],
      resolveScope: () => ({
        tenantId: null,
        organizationId: null,
        personalNullOrgSelfReplay: true,
      }),
    }
    const effectiveScope = await resolveEffectiveReplayScope({
      policy: nullTenantPersonalPolicy,
      operation: 'undo',
      ctx: makeContext({}, rbac),
      logEntry: makeLog({ tenantId: null, organizationId: null, actorUserId: USER_ID }),
      em: fakeEm,
    })
    expect(effectiveScope.tenantId).toBeNull()
    expect(effectiveScope.personalNullOrgSelfReplay).toBe(false)
    expect(effectiveScope.isTenantWide).toBe(true)

    const nullTenantPersonalResult = await evaluateCommandReplayAuthorization({
      handler: {
        id: 'communication_channels.channel.delete',
        replayAuthorization: nullTenantPersonalPolicy,
      },
      operation: 'undo',
      logEntry: makeLog({ tenantId: null, organizationId: null, actorUserId: USER_ID }),
      ctx: makeContext({}, rbac),
      em: fakeEm,
    })
    expect(nullTenantPersonalResult.allowed).toBe(false)
    expect(nullTenantPersonalResult.reason).toBe('missing_features')
    expect(nullTenantPersonalResult.resolvedScope?.tenantId).toBeNull()
    expect(userHasAllFeaturesWithEntityManager).not.toHaveBeenCalled()
  })

  test('reuses replayTransactionGuard resolvedScope once on the same atomic replay transaction and re-resolves on legacy replay (m5)', async () => {
    const atomicCommandId = 'test.atomic.reuse_scope'
    const legacyCommandId = 'test.legacy.no_reuse_scope'
    const atomicResolveScope = jest.fn(() => ({ tenantId: TENANT_ID, organizationId: ORG_A_ID }))
    const legacyResolveScope = jest.fn(() => ({ tenantId: TENANT_ID, organizationId: ORG_A_ID }))

    const atomicHandler: CommandHandler = {
      id: atomicCommandId,
      atomicReplay: true,
      replayAuthorization: {
        features: ['test.manage'],
        resolveScope: atomicResolveScope,
      },
      execute: async () => ({ ok: true }),
      undo: async () => undefined,
      redo: async () => ({ ok: true }),
    }
    const legacyHandler: CommandHandler = {
      id: legacyCommandId,
      replayAuthorization: {
        features: ['test.manage'],
        resolveScope: legacyResolveScope,
      },
      execute: async () => ({ ok: true }),
      undo: async () => undefined,
      redo: async () => ({ ok: true }),
    }

    const createMockEm = () => {
      let activeTx = false
      const em = {
        isInTransaction: () => activeTx,
        begin: jest.fn(async () => {
          activeTx = true
        }),
        commit: jest.fn(async () => {
          activeTx = false
        }),
        rollback: jest.fn(async () => {
          activeTx = false
        }),
        flush: jest.fn(async () => undefined),
        fork: () => createMockEm(),
      }
      return em as unknown as EntityManager
    }

    const rbac: ReplayRbacService = {
      userHasAllFeaturesWithEntityManager: jest.fn(async () => true),
    }
    const atomicLog = makeLog({ id: 'log-atomic', commandId: atomicCommandId, undoToken: 'tok-atomic' })
    const legacyLog = makeLog({ id: 'log-legacy', commandId: legacyCommandId, undoToken: 'tok-legacy' })
    const actionLogService = {
      findByUndoToken: jest.fn(async (tok: string) => (tok === 'tok-atomic' ? atomicLog : legacyLog)),
      claimForUndo: jest.fn(async () => true),
      releaseUndoClaim: jest.fn(async () => true),
      markUndone: jest.fn(async () => undefined),
      claimForRedo: jest.fn(async () => true),
      releaseRedoClaim: jest.fn(async () => true),
      log: jest.fn(async () => ({ id: 'log-new', commandId: atomicCommandId, undoToken: 'tok-new' })),
    }

    const makeBusCtx = (handler: CommandHandler): CommandRuntimeContext => {
      const rootEm = createMockEm()
      const container = {
        hasRegistration: (name: string) => ['em', 'rbacService', 'actionLogService'].includes(name),
        resolve: (name: string, options?: { allowUnregistered?: boolean }) => {
          if (name === 'em') return rootEm
          if (name === 'rbacService') return rbac
          if (name === 'actionLogService') return actionLogService
          if (options?.allowUnregistered) return undefined
          throw new Error(`Not registered: ${name}`)
        },
      } as unknown as CommandRuntimeContext['container']
      const ctx: CommandRuntimeContext = {
        container,
        auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_A_ID } as CommandRuntimeContext['auth'],
        organizationScope: null,
        selectedOrganizationId: ORG_A_ID,
        organizationIds: [ORG_A_ID],
      }
      ctx.replayTransactionGuard = async ({ operation, logEntry, transactionalEm }) => {
        const resolvedScope = await resolveEffectiveReplayScope({
          policy: handler.replayAuthorization,
          operation,
          ctx,
          logEntry,
          em: transactionalEm,
        })
        return { resolvedScope }
      }
      return ctx
    }

    commandRegistry.register(atomicHandler)
    commandRegistry.register(legacyHandler)
    const bus = new CommandBus()
    try {
      await bus.undo('tok-atomic', makeBusCtx(atomicHandler))
      expect(atomicResolveScope).toHaveBeenCalledTimes(1)

      atomicResolveScope.mockClear()
      await bus.execute(atomicCommandId, {
        input: {},
        ctx: makeBusCtx(atomicHandler),
        redoLogEntry: atomicLog,
      })
      expect(atomicResolveScope).toHaveBeenCalledTimes(1)

      // Legacy replay runs replayTransactionGuard in its own transaction, so resolveScope
      // must NOT be reused across transactions (1 in guard + 1 in enforceReplayAuthorization).
      await bus.undo('tok-legacy', makeBusCtx(legacyHandler))
      expect(legacyResolveScope).toHaveBeenCalledTimes(2)
    } finally {
      commandRegistry.unregister(atomicCommandId)
      commandRegistry.unregister(legacyCommandId)
    }
  })

  it('rejects cross-tenant logEntry before calling resolveScope even if resolveScope returns actor tenant or null', async () => {
    const resolveScopeToActor = jest.fn(() => ({ tenantId: TENANT_ID, organizationId: ORG_A_ID }))
    const resolveScopeToNull = jest.fn(() => ({ tenantId: null, organizationId: null, tenantWide: true }))
    const rbac: ReplayRbacService = {
      userHasAllFeatures: jest.fn(async () => true),
      loadAcl: jest.fn(async () => ({ isSuperAdmin: true, features: ['*'], organizations: null })),
    }
    const ctx = makeContext({}, rbac)
    const crossTenantLog = makeLog({ tenantId: OTHER_TENANT_ID, organizationId: ORG_A_ID })

    const resActor = await evaluateCommandReplayAuthorization({
      handler: { id: 'test.cross_tenant.actor', replayAuthorization: { features: ['test.manage'], resolveScope: resolveScopeToActor } },
      operation: 'undo',
      ctx,
      logEntry: crossTenantLog,
      rbacService: rbac,
    })
    expect(resActor).toEqual({ allowed: false, reason: 'tenant_mismatch' })
    expect(resolveScopeToActor).not.toHaveBeenCalled()

    const resNull = await evaluateCommandReplayAuthorization({
      handler: { id: 'test.cross_tenant.null', replayAuthorization: { features: ['test.manage'], resolveScope: resolveScopeToNull } },
      operation: 'redo',
      ctx,
      logEntry: crossTenantLog,
      rbacService: rbac,
    })
    expect(resNull).toEqual({ allowed: false, reason: 'tenant_mismatch' })
    expect(resolveScopeToNull).not.toHaveBeenCalled()
  })

  it('fails closed in includeDeletedOrganization parent fallback when *WithEntityManager exists and em is missing/null', async () => {
    const resolveFeatureOrganizationAccess = jest.fn(async () => ({
      unrestricted: true,
      filterOrganizationIds: (orgs: readonly { id: string }[]) => orgs.map((org) => org.id),
    }))
    const resolveFeatureOrganizationAccessWithEntityManager = jest.fn(async () => ({
      unrestricted: true,
      filterOrganizationIds: (orgs: readonly { id: string }[]) => orgs.map((org) => org.id),
    }))
    const rbac: ReplayRbacService = {
      loadAclWithEntityManager: jest.fn(async () => ({ isSuperAdmin: false, features: [], organizations: [] })),
      resolveFeatureOrganizationAccess,
      resolveFeatureOrganizationAccessWithEntityManager,
    }
    const handler: Pick<CommandHandler, 'id' | 'replayAuthorization'> = {
      id: 'test.deleted_org.missing_em',
      replayAuthorization: {
        features: ['directory.organizations.manage'],
        resolveScope: () => ({
          tenantId: TENANT_ID,
          organizationId: ORG_B_ID,
          includeDeletedOrganization: true,
          targetDeleted: true,
          recordedParentOrganizationId: ORG_A_ID,
        }),
      },
    }
    const ctx = makeContext({}, rbac)
    const logEntry = makeLog({ organizationId: null })

    for (const missingEm of [undefined, null]) {
      const result = await evaluateCommandReplayAuthorization({
        handler,
        operation: 'undo',
        ctx,
        logEntry,
        em: missingEm,
        rbacService: rbac,
      })
      expect(result.allowed).toBe(false)
      expect(result.reason).toBe('missing_features')
    }
    expect(resolveFeatureOrganizationAccess).not.toHaveBeenCalled()
    expect(resolveFeatureOrganizationAccessWithEntityManager).not.toHaveBeenCalled()
  })
})
