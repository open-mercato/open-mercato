import { evaluateCommandReplayAuthorization } from '@open-mercato/shared/lib/commands/replay-authorization'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { reorderCustomerGroupsCommand } from '../reorderGroups'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const SELECTED_ORG_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'

function makeContext(rbacService: Record<string, unknown>, em: Record<string, unknown> = {}): CommandRuntimeContext {
  return {
    container: {
      resolve: (name: string) => {
        if (name === 'rbacService') return rbacService
        if (name === 'em') return { fork: () => em }
        throw new Error(`Unexpected resolve: ${name}`)
      },
    },
    auth: {
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: SELECTED_ORG_ID,
      isSuperAdmin: false,
    },
    organizationScope: {
      tenantId: TENANT_ID,
      selectedId: SELECTED_ORG_ID,
      allowedIds: [SELECTED_ORG_ID],
      filterIds: [SELECTED_ORG_ID],
    },
    selectedOrganizationId: SELECTED_ORG_ID,
    organizationIds: [SELECTED_ORG_ID],
    transactionalEm: em,
  } as unknown as CommandRuntimeContext
}

describe('customer_groups.groups.reorder replay authorization', () => {
  it('declares tenantWide: true with customer_groups.groups.manage', () => {
    expect(reorderCustomerGroupsCommand.replayAuthorization).toEqual({
      features: ['customer_groups.groups.manage'],
      tenantWide: true,
    })
  })

  it.each(['undo', 'redo'] as const)(
    'denies an org-restricted caller on %s',
    async (operation) => {
      const em = {}
      const resolveFeatureOrganizationAccessWithEntityManager = jest.fn(async () => ({
        unrestricted: false,
        filterOrganizationIds: () => [SELECTED_ORG_ID],
      }))
      const userHasAllFeaturesWithEntityManager = jest.fn(async () => true)
      const rbacService = {
        resolveFeatureOrganizationAccessWithEntityManager,
        userHasAllFeaturesWithEntityManager,
      }
      const ctx = makeContext(rbacService, em)
      const logEntry = {
        tenantId: TENANT_ID,
        organizationId: SELECTED_ORG_ID,
      }

      const evaluation = await evaluateCommandReplayAuthorization({
        handler: {
          id: reorderCustomerGroupsCommand.id,
          replayAuthorization: reorderCustomerGroupsCommand.replayAuthorization,
        },
        operation,
        logEntry,
        ctx,
        em,
      })

      expect(evaluation.allowed).toBe(false)
      expect(evaluation.reason).toBe('missing_features')
      expect(evaluation.resolvedScope?.isTenantWide).toBe(true)
      expect(resolveFeatureOrganizationAccessWithEntityManager).toHaveBeenCalledWith(
        em,
        USER_ID,
        ['customer_groups.groups.manage'],
        { tenantId: TENANT_ID },
      )
      expect(userHasAllFeaturesWithEntityManager).not.toHaveBeenCalled()

      await expect(
        reorderCustomerGroupsCommand.authorizeReplay!({
          operation,
          input: { tenantId: TENANT_ID, ids: [] },
          ctx,
          logEntry,
        }),
      ).rejects.toMatchObject({ status: 403 })
    },
  )

  it.each(['undo', 'redo'] as const)(
    'allows an unrestricted tenant caller on %s even when a concrete organization is selected',
    async (operation) => {
      const em = {}
      const resolveFeatureOrganizationAccessWithEntityManager = jest.fn(async () => ({
        unrestricted: true,
        filterOrganizationIds: () => [SELECTED_ORG_ID],
      }))
      const rbacService = {
        resolveFeatureOrganizationAccessWithEntityManager,
      }
      const ctx = makeContext(rbacService, em)
      const logEntry = {
        tenantId: TENANT_ID,
        organizationId: SELECTED_ORG_ID,
      }

      const evaluation = await evaluateCommandReplayAuthorization({
        handler: {
          id: reorderCustomerGroupsCommand.id,
          replayAuthorization: reorderCustomerGroupsCommand.replayAuthorization,
        },
        operation,
        logEntry,
        ctx,
        em,
      })

      expect(evaluation.allowed).toBe(true)
      expect(evaluation.resolvedScope?.isTenantWide).toBe(true)
      expect(resolveFeatureOrganizationAccessWithEntityManager).toHaveBeenCalledWith(
        em,
        USER_ID,
        ['customer_groups.groups.manage'],
        { tenantId: TENANT_ID },
      )

      await expect(
        reorderCustomerGroupsCommand.authorizeReplay!({
          operation,
          input: { tenantId: TENANT_ID, ids: [] },
          ctx,
          logEntry,
        }),
      ).resolves.toBeUndefined()
    },
  )
})
