import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import type { EntityManager } from '@mikro-orm/postgresql'
import { resolveAppRoot } from '@open-mercato/core/helpers/integration/appRoot'
import { importFromAppRuntime } from '@open-mercato/core/helpers/integration/appRuntime'
import { withNextRuntime } from '@open-mercato/core/helpers/integration/nextRuntime'

test('TC-CHANNEL-SYSEMAIL-002: historical cleanup is tenant-scoped, terminal-only and idempotent', async () => {
  test.setTimeout(90_000)
  return withNextRuntime(async () => {
  const [{ bootstrapFromAppRoot }, { createRequestContainer }, { default: action }] = await Promise.all([
    importFromAppRuntime<typeof import('@open-mercato/shared/lib/bootstrap/dynamicLoader')>('@open-mercato/shared/lib/bootstrap/dynamicLoader'),
    importFromAppRuntime<typeof import('@open-mercato/shared/lib/di/container')>('@open-mercato/shared/lib/di/container'),
    importFromAppRuntime<typeof import('../upgrades/0.11.0-purge-terminal-system-email-errors')>('@open-mercato/core/modules/communication_channels/upgrades/0.11.0-purge-terminal-system-email-errors'),
  ])
  await bootstrapFromAppRoot(resolveAppRoot())
  const container = await createRequestContainer()
  const tenantId = randomUUID()
  const organizationId = randomUUID()
  const otherOrganizationId = randomUUID()
  const otherTenantId = randomUUID()
  const fixtures = [
    { tenantId, organizationId, status: 'sent', lastError: 'fixture historical diagnostic' },
    { tenantId, organizationId: otherOrganizationId, status: 'failed', lastError: 'fixture historical diagnostic' },
    { tenantId, organizationId: null, status: 'failed', lastError: 'fixture historical diagnostic' },
    { tenantId, organizationId, status: 'pending', lastError: 'fixture retry diagnostic' },
    { tenantId, organizationId, status: 'sent', lastError: null },
    { tenantId: otherTenantId, organizationId, status: 'failed', lastError: 'fixture other tenant diagnostic' },
  ].map((row) => ({ ...row, id: randomUUID() }))
  const em = container.resolve<EntityManager>('em').fork()
  try {
    await em.transactional(async (transaction) => {
      try {
        for (const row of fixtures) {
          await transaction.execute(
            'insert into system_email_deliveries (id, tenant_id, organization_id, status, last_error, recipient, from_address, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?, now(), now())',
            [row.id, row.tenantId, row.organizationId, row.status, row.lastError, 'fixture content', 'fixture@example.com'],
          )
        }
        const context = { em: transaction, container, tenantId, organizationId }
        await action.run(context)
        const readFixtures = () => transaction.execute<Array<{ id: string; last_error: string | null; status: string; recipient: string }>>(
          'select id, last_error, status, recipient from system_email_deliveries where tenant_id in (?, ?) order by id',
          [tenantId, otherTenantId],
        )
        const cleaned = await readFixtures()
        for (const fixture of fixtures) {
          expect(cleaned.find((row) => row.id === fixture.id)).toMatchObject({
            last_error: fixture.tenantId === tenantId && fixture.status !== 'pending' ? null : fixture.lastError,
            status: fixture.status,
            recipient: 'fixture content',
          })
        }
        await action.run(context)
        expect(await readFixtures()).toEqual(cleaned)
      } finally {
        await transaction.execute('delete from system_email_deliveries where tenant_id in (?, ?)', [tenantId, otherTenantId])
      }
    })
  } finally {
    await container.dispose()
  }
  })
})
