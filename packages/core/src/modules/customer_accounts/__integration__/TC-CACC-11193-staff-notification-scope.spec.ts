import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { asValue } from 'awilix'
import { resolveAppRoot } from '@open-mercato/core/helpers/integration/appRoot'
import { importFromAppRuntime } from '@open-mercato/core/helpers/integration/appRuntime'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { withNextRuntime } from '@open-mercato/core/helpers/integration/nextRuntime'

export const integrationMeta = {
  dependsOnModules: ['auth', 'directory', 'notifications'],
}

const signupGrant = 'customer_accounts.manage'
const domainGrant = 'customer_accounts.domain.manage'

test('TC-CACC-11193: persists signup and domain notifications only for authorized staff in scope', async () => {
  test.slow()
  const tenantId = randomUUID()
  const organizationId = randomUUID()
  const siblingOrganizationId = randomUUID()
  const otherTenantId = randomUUID()
  const otherTenantOrganizationId = randomUUID()
  const signupStaffId = randomUUID()
  const domainStaffId = randomUUID()
  const team = [
    { id: signupStaffId, tenantId, organizationId, grants: [signupGrant] },
    { id: domainStaffId, tenantId, organizationId, grants: [domainGrant] },
    { id: randomUUID(), tenantId, organizationId, grants: ['customer_accounts.view'] },
    { id: randomUUID(), tenantId, organizationId: siblingOrganizationId, grants: [signupGrant, domainGrant] },
    { id: randomUUID(), tenantId: otherTenantId, organizationId: otherTenantOrganizationId, grants: [signupGrant, domainGrant] },
  ]
  const organizations = [
    { id: organizationId, tenantId },
    { id: siblingOrganizationId, tenantId },
    { id: otherTenantOrganizationId, tenantId: otherTenantId },
  ]
  const scope = { tenantId, organizationId }
  const deliveries = [
    { event: 'customer_accounts.user.created', type: 'customer_accounts.user.signup', recipientId: signupStaffId },
    { event: 'customer_accounts.domain_mapping.verified', type: 'customer_accounts.domain_mapping.verified', recipientId: domainStaffId },
    { event: 'customer_accounts.domain_mapping.activated', type: 'customer_accounts.domain_mapping.activated', recipientId: domainStaffId },
    { event: 'customer_accounts.domain_mapping.dns_failed', type: 'customer_accounts.domain_mapping.dns_failed', recipientId: domainStaffId },
    { event: 'customer_accounts.domain_mapping.tls_failed', type: 'customer_accounts.domain_mapping.tls_failed', recipientId: domainStaffId },
  ].map((delivery) => ({ ...delivery, sourceId: randomUUID() }))
  const sourceIds = deliveries.map(({ sourceId }) => sourceId)
  const userIds = team.map(({ id }) => id)
  const marker = `qa-account-notify-${tenantId}`

  try {
    await withClient(async (client) => {
      for (const id of [tenantId, otherTenantId]) {
        await client.query(
          'insert into tenants (id, name, is_active, created_at, updated_at) values ($1, $2, true, now(), now())',
          [id, `${marker}-${id}`],
        )
      }
      for (const org of organizations) {
        await client.query(
          `insert into organizations
            (id, tenant_id, name, is_active, ancestor_ids, child_ids, descendant_ids, depth, created_at, updated_at)
           values ($1, $2, $3, true, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, 0, now(), now())`,
          [org.id, org.tenantId, `${marker}-${org.id}`],
        )
      }
      for (const staff of team) {
        await client.query(
          'insert into users (id, tenant_id, organization_id, email, created_at) values ($1, $2, $3, $4, now())',
          [staff.id, staff.tenantId, staff.organizationId, `staff-${staff.id}@example.test`],
        )
        await client.query(
          `insert into user_acls (id, user_id, tenant_id, features_json, organizations_json, is_super_admin, created_at)
           values (gen_random_uuid(), $1, $2, $3::jsonb, $4::jsonb, false, now())`,
          [staff.id, staff.tenantId, JSON.stringify(staff.grants), JSON.stringify([staff.organizationId])],
        )
      }
    })

    await withNextRuntime(async () => {
      const { bootstrapFromAppRoot } = await importFromAppRuntime<typeof import('@open-mercato/shared/lib/bootstrap/dynamicLoader')>(
        '@open-mercato/shared/lib/bootstrap/dynamicLoader',
      )
      await bootstrapFromAppRoot(resolveAppRoot())

      const [{ createRequestContainer }, { createEventBus }, ...subscribers] = await Promise.all([
        importFromAppRuntime<typeof import('@open-mercato/shared/lib/di/container')>('@open-mercato/shared/lib/di/container'),
        importFromAppRuntime<typeof import('@open-mercato/events/bus')>('@open-mercato/events/bus'),
        importFromAppRuntime<typeof import('../subscribers/notifyStaffOnSignup')>('@open-mercato/core/modules/customer_accounts/subscribers/notifyStaffOnSignup'),
        importFromAppRuntime<typeof import('../subscribers/notifyDomainVerified')>('@open-mercato/core/modules/customer_accounts/subscribers/notifyDomainVerified'),
        importFromAppRuntime<typeof import('../subscribers/notifyDomainActivated')>('@open-mercato/core/modules/customer_accounts/subscribers/notifyDomainActivated'),
        importFromAppRuntime<typeof import('../subscribers/notifyDomainDnsFailed')>('@open-mercato/core/modules/customer_accounts/subscribers/notifyDomainDnsFailed'),
        importFromAppRuntime<typeof import('../subscribers/notifyDomainTlsFailed')>('@open-mercato/core/modules/customer_accounts/subscribers/notifyDomainTlsFailed'),
      ])
      const container = await createRequestContainer()
      const subscriberContainer = container.createScope()
      try {
        const bus = createEventBus({ resolve: subscriberContainer.resolve.bind(subscriberContainer), container: subscriberContainer })
        if (!bus.dispatchQueued) throw new Error('[internal] Queued event delivery is unavailable')
        subscriberContainer.register({
          eventBus: asValue({ ...bus, emit: async () => undefined, emitEvent: async () => undefined }),
        })
        bus.registerModuleSubscribers(subscribers.map(({ metadata, default: handler }) => ({ ...metadata, handler })))
        for (const delivery of deliveries) {
          const subscriberId = subscribers.find(({ metadata }) => metadata.event === delivery.event)?.metadata.id
          expect(subscriberId).toBeDefined()
          expect(await bus.dispatchQueued(delivery.event, {
            ...scope,
            id: delivery.sourceId,
            email: `${marker}@example.test`,
            hostname: `${marker}.example.test`,
            reason: 'No matching DNS record',
          }, scope)).toEqual([{ subscriberId, ok: true }])
        }
      } finally {
        try {
          await subscriberContainer.dispose()
        } finally {
          await container.dispose()
        }
      }
    })

    const { rows } = await withClient((client) => client.query<{
      source_entity_id: string | null
      recipient_user_id: string
      tenant_id: string
      organization_id: string | null
      type: string
    }>(
      `select source_entity_id, recipient_user_id, tenant_id, organization_id, type
       from notifications where source_entity_id = any($1::uuid[]) or recipient_user_id = any($2::uuid[])`,
      [sourceIds, userIds],
    ))
    expect(rows).toHaveLength(deliveries.length)
    for (const { sourceId, recipientId, type } of deliveries) {
      expect(rows.filter(({ source_entity_id }) => source_entity_id === sourceId)).toEqual([{
        source_entity_id: sourceId,
        recipient_user_id: recipientId,
        tenant_id: tenantId,
        organization_id: organizationId,
        type,
      }])
    }
  } finally {
    await withClient(async (client) => {
      await client.query(
        'delete from notifications where source_entity_id = any($1::uuid[]) or recipient_user_id = any($2::uuid[])',
        [sourceIds, userIds],
      )
      await client.query('delete from user_acls where user_id = any($1::uuid[])', [userIds])
      await client.query('delete from users where id = any($1::uuid[])', [userIds])
      await client.query('delete from organizations where id = any($1::uuid[])', [organizations.map(({ id }) => id)])
      await client.query('delete from tenants where id = any($1::uuid[])', [[tenantId, otherTenantId]])
    })
  }
})
