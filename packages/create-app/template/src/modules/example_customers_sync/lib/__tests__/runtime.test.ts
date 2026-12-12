import { ensureOrganizationScope, ensureTenantScope } from '@open-mercato/shared/lib/commands/scope'
import {
  buildExampleCustomersSyncCommandOptions,
  EXAMPLE_CUSTOMERS_SYNC_INBOUND_ORIGIN,
  EXAMPLE_CUSTOMERS_SYNC_OUTBOUND_ORIGIN,
} from '../runtime'

const TENANT_ID = '22222222-2222-4222-8222-222222222222'
const ORG_ID = '33333333-3333-4333-8333-333333333333'
const OTHER_ID = '44444444-4444-4444-8444-444444444444'

const container = { resolve: <T = unknown>(name: string): T => { throw new Error(`Unexpected resolve: ${name}`) } }
const scope = { tenantId: TENANT_ID, organizationId: ORG_ID }

describe('buildExampleCustomersSyncCommandOptions', () => {
  it.each([EXAMPLE_CUSTOMERS_SYNC_INBOUND_ORIGIN, EXAMPLE_CUSTOMERS_SYNC_OUTBOUND_ORIGIN])(
    'runs %s commands as a trusted system actor instead of a synthetic user',
    (origin) => {
      const { ctx, metadata } = buildExampleCustomersSyncCommandOptions(container, scope, origin)

      expect(ctx.auth).toBeNull()
      expect(ctx.systemActor).toBe(true)
      expect(ctx.tenantId).toBe(TENANT_ID)
      expect(ctx.selectedOrganizationId).toBe(ORG_ID)
      expect(ctx.organizationScope).toEqual({
        selectedId: ORG_ID,
        filterIds: [ORG_ID],
        allowedIds: [ORG_ID],
        tenantId: TENANT_ID,
      })
      expect(ctx.syncOrigin).toBe(origin)
      expect(ctx.container).toBe(container)
      expect(metadata).toEqual({
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        actorUserId: null,
        context: { systemActor: 'system:trusted-context', reason: origin },
      })
    },
  )

  it('keeps the sync confined to its own tenant and organization', () => {
    const { ctx } = buildExampleCustomersSyncCommandOptions(container, scope, EXAMPLE_CUSTOMERS_SYNC_INBOUND_ORIGIN)

    expect(() => ensureTenantScope(ctx, TENANT_ID)).not.toThrow()
    expect(() => ensureOrganizationScope(ctx, ORG_ID)).not.toThrow()
    expect(() => ensureTenantScope(ctx, OTHER_ID)).toThrow()
    expect(() => ensureOrganizationScope(ctx, OTHER_ID)).toThrow()
  })
})
