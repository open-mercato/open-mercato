import { commandRegistry, evaluateCommandReplayAuthorization } from '@open-mercato/shared/lib/commands'
import type { CommandRuntimeContext, CommandUndoLogEntry } from '@open-mercato/shared/lib/commands'
import '@open-mercato/enterprise/modules/agent_orchestrator/commands/pricing'
import { fakeOrganizationsConnection, fakeResolveFeatureOrganizationAccess } from './support/tenantWideRbac'

const loadInvokerAclMock = jest.fn()

jest.mock('../lib/access/agentInvokeAccess', () => ({
  loadInvokerAcl: (...args: unknown[]) => loadInvokerAclMock(...args),
}))

jest.mock('../lib/access/invokeDenial', () => ({
  invokerFromAuth: (auth: unknown) => auth,
}))

const TENANT_A = '11111111-1111-4111-8111-111111111111'
const ORG_A = '44444444-4444-4444-8444-444444444444'
const ORG_B = '55555555-5555-4555-8555-555555555555'
const OVERRIDE_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'

function makeCtx(options: {
  isSuperAdmin?: boolean
  features?: string[]
  grantedOrganizationIds?: string[] | null
  orgId?: string | null
  selectedOrganizationId?: string | null
  liveOrganizations?: string[]
}): CommandRuntimeContext {
  const isSuperAdmin = options.isSuperAdmin === true
  const features = options.features ?? (isSuperAdmin ? ['*'] : ['agent_orchestrator.pricing.manage'])
  const grantedOrganizationIds = options.grantedOrganizationIds === undefined ? null : options.grantedOrganizationIds
  const resolveFeatureOrganizationAccess = fakeResolveFeatureOrganizationAccess({
    features,
    isSuperAdmin,
    organizationIds: grantedOrganizationIds,
  })
  const userHasAllFeatures = jest.fn(async (_userId: string, required: string[], scope: { organizationId: string | null }) => {
    if (isSuperAdmin) return true
    const hasAll = required.every((feature) => features.includes('*') || features.includes(feature))
    if (!hasAll) return false
    if (grantedOrganizationIds === null) return true
    return scope.organizationId !== null && grantedOrganizationIds.includes(scope.organizationId)
  })
  const rbacService = {
    resolveFeatureOrganizationAccess,
    resolveFeatureOrganizationAccessWithEntityManager: jest.fn(async (_em: unknown, userId: string, required: readonly string[], input: { tenantId: string | null }) =>
      resolveFeatureOrganizationAccess(userId, required, input),
    ),
    userHasAllFeatures,
    userHasAllFeaturesWithEntityManager: jest.fn(async (_em: unknown, userId: string, required: string[], scope: { organizationId: string | null }) =>
      userHasAllFeatures(userId, required, scope),
    ),
  }
  const em = {
    fork: () => em,
    getConnection: () => fakeOrganizationsConnection(options.liveOrganizations ?? [ORG_A, ORG_B]),
  }
  return {
    container: {
      resolve: (token: string) => {
        if (token === 'rbacService') return rbacService
        if (token === 'em') return em
        throw new Error(`Unexpected token: ${token}`)
      },
    } as never,
    auth: {
      sub: USER_ID,
      tenantId: TENANT_A,
      orgId: options.orgId ?? null,
      isSuperAdmin,
    } as never,
    organizationScope: {
      tenantId: TENANT_A,
      selectedId: options.selectedOrganizationId ?? options.orgId ?? null,
      filterIds: grantedOrganizationIds,
      allowedIds: grantedOrganizationIds,
    },
    selectedOrganizationId: options.selectedOrganizationId ?? options.orgId ?? null,
    organizationIds: grantedOrganizationIds,
  }
}

describe('agent_orchestrator pricing replay authorization', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it.each([
    'agent_orchestrator.pricing.overrides.create',
    'agent_orchestrator.pricing.overrides.retire',
  ])('%s allows an all-live-organizations admin (with or without default org) to undo and redo org-scoped overrides, and denies partial-org admins', async (commandId) => {
    const handler = commandRegistry.get(commandId)!
    expect(handler).toBeDefined()
    expect(handler.replayAuthorization && 'tenantWide' in handler.replayAuthorization ? handler.replayAuthorization.tenantWide : undefined).toBeUndefined()

    const logEntry: CommandUndoLogEntry = {
      resourceId: OVERRIDE_ID,
      tenantId: TENANT_A,
      organizationId: ORG_A,
      actorUserId: USER_ID,
      commandPayload: {
        undo: {
          id: OVERRIDE_ID,
          tenantId: TENANT_A,
          organizationId: ORG_A,
        },
      },
    }

    for (const orgId of [ORG_A, null]) {
      const allLiveOrgsCtx = makeCtx({
        grantedOrganizationIds: [ORG_A, ORG_B],
        orgId,
        selectedOrganizationId: orgId,
      })
      for (const operation of ['undo', 'redo'] as const) {
        const evaluated = await evaluateCommandReplayAuthorization({
          handler,
          operation,
          logEntry,
          ctx: allLiveOrgsCtx,
          em: {},
        })
        expect(evaluated.allowed).toBe(true)
        await expect(
          handler.authorizeReplay!({ operation, input: logEntry.commandPayload, ctx: allLiveOrgsCtx, logEntry }),
        ).resolves.toBeUndefined()
      }
    }

    const partialOrgCtx = makeCtx({
      grantedOrganizationIds: [ORG_A],
      orgId: ORG_A,
      selectedOrganizationId: ORG_A,
    })
    for (const operation of ['undo', 'redo'] as const) {
      await expect(
        handler.authorizeReplay!({ operation, input: logEntry.commandPayload, ctx: partialOrgCtx, logEntry }),
      ).rejects.toMatchObject({ status: 403 })
    }
  })

  it.each([
    'agent_orchestrator.pricing.overrides.create',
    'agent_orchestrator.pricing.overrides.retire',
  ])('%s enforces legacy superadmin check when payload.organizationId is undefined and logEntry.organizationId is null', async (commandId) => {
    const handler = commandRegistry.get(commandId)!
    expect(handler).toBeDefined()
    const logEntry: CommandUndoLogEntry = {
      resourceId: OVERRIDE_ID,
      tenantId: TENANT_A,
      organizationId: null,
      actorUserId: USER_ID,
      commandPayload: {
        undo: {
          id: OVERRIDE_ID,
          tenantId: TENANT_A,
          // organizationId intentionally omitted (legacy payload)
        },
      },
    }

    loadInvokerAclMock.mockResolvedValue({ isSuperAdmin: false, features: ['agent_orchestrator.pricing.manage'], organizations: null })
    const nonSuperAdminCtx = makeCtx({ isSuperAdmin: false, grantedOrganizationIds: null })
    await expect(
      handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload, ctx: nonSuperAdminCtx, logEntry }),
    ).rejects.toMatchObject({ status: 403 })

    const allLiveOrgsNonUnrestrictedCtx = makeCtx({ isSuperAdmin: false, grantedOrganizationIds: [ORG_A, ORG_B] })
    const evalDenied = await evaluateCommandReplayAuthorization({
      handler,
      operation: 'undo',
      logEntry,
      ctx: allLiveOrgsNonUnrestrictedCtx,
      em: {},
    })
    expect(evalDenied.allowed).toBe(false)

    loadInvokerAclMock.mockResolvedValue({ isSuperAdmin: true, features: ['*'], organizations: null })
    const superAdminCtx = makeCtx({ isSuperAdmin: true, grantedOrganizationIds: null })
    const evalAllowed = await evaluateCommandReplayAuthorization({
      handler,
      operation: 'undo',
      logEntry,
      ctx: superAdminCtx,
      em: {},
    })
    expect(evalAllowed.allowed).toBe(true)
    await expect(
      handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload, ctx: superAdminCtx, logEntry }),
    ).resolves.toBeUndefined()
  })
})
