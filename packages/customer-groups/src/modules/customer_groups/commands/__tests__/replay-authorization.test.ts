import { commandRegistry } from '@open-mercato/shared/lib/commands'
import type { CommandRuntimeContext, CommandUndoLogEntry } from '@open-mercato/shared/lib/commands'
import '@open-mercato/customer-groups/modules/customer_groups/commands/groups'
import '@open-mercato/customer-groups/modules/customer_groups/commands/groupMemberships'
import '@open-mercato/customer-groups/modules/customer_groups/commands/groupTerms'
import '@open-mercato/customer-groups/modules/customer_groups/commands/adjustCredit'

const TENANT_A = '11111111-1111-4111-8111-111111111111'
const ORG_A = '22222222-2222-4222-8222-222222222222'
const ORG_B = '33333333-3333-4333-8333-333333333333'
const USER_ID = '44444444-4444-4444-8444-444444444444'

describe('customer_groups authorizeReplay target-scope resolution', () => {
  it.each([
    ['customer_groups.groups.create', 'customer_groups.groups.manage'],
    ['customer_group.memberships.create', 'customer_groups.memberships.manage'],
    ['customer_groups.terms.upsert', 'customer_groups.terms.manage'],
  ])('%s checks RBAC on logEntry.organizationId (ORG_A) instead of home org (ORG_B) when selectedOrganizationId is null', async (commandId, feature) => {
    const handler = commandRegistry.get(commandId)!
    expect(handler).toBeDefined()
    const userHasAllFeaturesWithEntityManager = jest.fn(
      async (_em: unknown, _sub: string, required: string[], scope: { organizationId: string | null }) =>
        scope.organizationId === ORG_A && required.includes(feature),
    )
    const ctx: CommandRuntimeContext = {
      container: {
        resolve: (token: string) => {
          if (token === 'rbacService') return { userHasAllFeaturesWithEntityManager }
          if (token === 'em') return {}
          throw new Error(`Unexpected token: ${token}`)
        },
      } as never,
      auth: {
        sub: USER_ID,
        tenantId: TENANT_A,
        orgId: ORG_B,
        isSuperAdmin: false,
      } as never,
      organizationScope: { tenantId: TENANT_A, selectedId: null, filterIds: [ORG_A, ORG_B], allowedIds: [ORG_A, ORG_B] },
      selectedOrganizationId: null,
      organizationIds: [ORG_A, ORG_B],
      transactionalEm: {} as never,
    }
    const logEntry: CommandUndoLogEntry = {
      resourceId: '55555555-5555-4555-8555-555555555555',
      tenantId: TENANT_A,
      organizationId: ORG_A,
      actorUserId: USER_ID,
      commandPayload: {},
    }

    await expect(
      handler.authorizeReplay!({ operation: 'undo', input: {}, ctx, logEntry }),
    ).resolves.toBeUndefined()
    expect(userHasAllFeaturesWithEntityManager).toHaveBeenCalledWith(
      expect.anything(),
      USER_ID,
      [feature],
      { tenantId: TENANT_A, organizationId: ORG_A },
    )
  })

  it.each([
    'customer_groups.groups.create',
    'customer_group.memberships.create',
    'customer_groups.terms.upsert',
    'customer_groups.credit.adjust',
  ])('%s allows pure systemActor (ctx.systemActor === true && !ctx.auth) without resolving rbacService', async (commandId) => {
    const handler = commandRegistry.get(commandId)!
    expect(handler).toBeDefined()
    const systemCtx: CommandRuntimeContext = {
      container: {
        resolve: () => { throw new Error('should not resolve rbacService for systemActor') },
      } as never,
      auth: null,
      systemActor: true,
      organizationScope: null,
      selectedOrganizationId: null,
      organizationIds: null,
    }
    const logEntry: CommandUndoLogEntry = {
      resourceId: '55555555-5555-4555-8555-555555555555',
      tenantId: TENANT_A,
      organizationId: ORG_A,
      commandPayload: {},
    }

    await expect(
      handler.authorizeReplay!({ operation: 'undo', input: {}, ctx: systemCtx, logEntry }),
    ).resolves.toBeUndefined()
  })
})
