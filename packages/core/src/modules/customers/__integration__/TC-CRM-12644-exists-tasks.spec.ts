import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { expect, test } from '@playwright/test'
import { asValue, createContainer } from 'awilix'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { resolveAppRoot } from '@open-mercato/core/helpers/integration/appRoot'
import { importFromAppRuntime } from '@open-mercato/core/helpers/integration/appRuntime'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenScope } from '@open-mercato/core/helpers/integration/generalFixtures'
import { withNextRuntime } from '@open-mercato/core/helpers/integration/nextRuntime'
import type { AccessScopeQueryHook } from '@open-mercato/shared/lib/access/types'

export const integrationMeta = { dependsOnModules: ['customers'] }

test('an exists rule restricts the total before paginating and only hydrates a page', async ({ request }) => {
  test.setTimeout(90_000)
  const { tenantId, organizationId, userId } = getTokenScope(await getAuthToken(request))
  const source = `qa-${randomUUID()}`
  const queryHook: AccessScopeQueryHook = {
    governs: (entityId) => entityId === 'customers:customer_interaction',
    async decide() {
      return {
        kind: 'terms',
        fingerprint: source,
        terms: [{
          op: 'exists',
          table: 'customer_interactions',
          joinColumn: 'id',
          where: [
            { op: 'eq', column: 'tenant_id', value: tenantId },
            { op: 'eq', column: 'organization_id', value: organizationId },
            { op: 'eq', column: 'status', value: 'planned' },
          ],
        }],
      }
    },
  }
  await withNextRuntime(async () => {
    const { bootstrapFromAppRoot } = await importFromAppRuntime<
      typeof import('@open-mercato/shared/lib/bootstrap/dynamicLoader')
    >('@open-mercato/shared/lib/bootstrap/dynamicLoader')
    await bootstrapFromAppRoot(resolveAppRoot())
    const { createRequestContainer } = await importFromAppRuntime<
      typeof import('@open-mercato/shared/lib/di/container')
    >('@open-mercato/shared/lib/di/container')
    const { createRecordReadGuard } = await importFromAppRuntime<
      typeof import('@open-mercato/shared/lib/access/route')
    >('@open-mercato/shared/lib/access/route')
    const { listCanonicalTodoRows } = await importFromAppRuntime<
      typeof import('@open-mercato/core/modules/customers/lib/todoCompatibility')
    >('@open-mercato/core/modules/customers/lib/todoCompatibility')
    const container = await createRequestContainer()
    try {
      await withClient((client) => client.query(
        `insert into customer_interactions
           (tenant_id, organization_id, interaction_type, source, title, status, created_at, updated_at)
         select $1, $2, 'task', $3, seq::text, case when seq % 2 = 0 then 'planned' else 'done' end,
                now() - seq * interval '1 second', now()
         from generate_series(1, 200) seq`,
        [tenantId, organizationId, source],
      ))
      const em = container.resolve<EntityManager>('em').fork()
      const guardContainer = createContainer().register({ accessScopeQueryHook: asValue(queryHook), em: asValue(em) })
      const recordAccess = createRecordReadGuard(guardContainer, {
        kind: 'principal', tenantId, userId, effectiveOrganizationId: organizationId,
        requiredFeatures: ['customers.interactions.view'],
      })
      expect(recordAccess.isActive).toBe(true)
      const result = await listCanonicalTodoRows(
        em, container, { tenantId, orgId: organizationId, sub: userId }, organizationId, [organizationId],
        { source, pagination: { page: 2, pageSize: 2 }, recordAccess },
      )
      expect(result.total).toBe(100)
      expect(result.items.map((row) => row.todoTitle)).toEqual(['6', '8'])
      const managed = em.getUnitOfWork().getIdentityMap().values()
      expect(managed.filter((row) => 'source' in row && row.source === source)).toHaveLength(2)
    } finally {
      await withClient((client) => client.query(
        'delete from customer_interactions where tenant_id = $1 and organization_id = $2 and source = $3',
        [tenantId, organizationId, source],
      ))
      await container.dispose()
    }
  })
})
