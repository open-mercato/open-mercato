import { commandRegistry, evaluateCommandReplayAuthorization } from '@open-mercato/shared/lib/commands'
import type { CommandRuntimeContext, CommandUndoLogEntry } from '@open-mercato/shared/lib/commands'
import '@open-mercato/enterprise/modules/agent_orchestrator/commands/pricing'

const loadInvokerAclMock = jest.fn()
const hasTenantWideFeaturesMock = jest.fn()

jest.mock('../lib/access/agentInvokeAccess', () => ({
  loadInvokerAcl: (...args: unknown[]) => loadInvokerAclMock(...args),
}))

jest.mock('../lib/access/invokeDenial', () => ({
  invokerFromAuth: (auth: unknown) => auth,
}))

jest.mock('../lib/access/tenantWideAuthority', () => ({
  hasTenantWideFeatures: (...args: unknown[]) => hasTenantWideFeaturesMock(...args),
}))

const TENANT_A = '11111111-1111-4111-8111-111111111111'
const OVERRIDE_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'

function makeCtx(isSuperAdmin: boolean): CommandRuntimeContext {
  const rbacService = {
    resolveFeatureOrganizationAccess: jest.fn(async () => ({
      unrestricted: true,
      filterOrganizationIds: () => [],
    })),
    resolveFeatureOrganizationAccessWithEntityManager: jest.fn(async () => ({
      unrestricted: true,
      filterOrganizationIds: () => [],
    })),
  }
  return {
    container: {
      resolve: (token: string) => {
        if (token === 'rbacService') return rbacService
        if (token === 'em') return { fork: () => ({}) }
        throw new Error(`Unexpected token: ${token}`)
      },
    } as never,
    auth: {
      sub: USER_ID,
      tenantId: TENANT_A,
      orgId: null,
      isSuperAdmin,
    } as never,
    organizationScope: { tenantId: TENANT_A, selectedId: null, filterIds: null, allowedIds: null },
    selectedOrganizationId: null,
    organizationIds: null,
  }
}

describe('agent_orchestrator pricing replay authorization', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    hasTenantWideFeaturesMock.mockResolvedValue(true)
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
    const nonSuperAdminCtx = makeCtx(false)
    await expect(
      handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload, ctx: nonSuperAdminCtx, logEntry }),
    ).rejects.toMatchObject({ status: 403 })
    const previewDenied = await evaluateCommandReplayAuthorization({
      handler,
      operation: 'undo',
      logEntry,
      ctx: nonSuperAdminCtx,
      em: {},
      mode: 'preview',
    })
    expect(previewDenied.allowed).toBe(false)

    loadInvokerAclMock.mockResolvedValue({ isSuperAdmin: true, features: ['*'], organizations: null })
    const superAdminCtx = makeCtx(true)
    await expect(
      handler.authorizeReplay!({ operation: 'undo', input: logEntry.commandPayload, ctx: superAdminCtx, logEntry }),
    ).resolves.toBeUndefined()
    const previewAllowed = await evaluateCommandReplayAuthorization({
      handler,
      operation: 'undo',
      logEntry,
      ctx: superAdminCtx,
      em: {},
      mode: 'preview',
    })
    expect(previewAllowed.allowed).toBe(true)
  })
})
