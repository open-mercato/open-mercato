import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import {
  acquireRaisedEmailBudget,
  BUDGET_LEASES_NAME,
  DAILY_LIMIT_NAME,
  releaseRaisedEmailBudget,
} from './externalEmailBudgetLease'

export const integrationMeta = { dependsOnModules: ['messages', 'configs'] }

async function readBudget(tenantId: string) {
  return withClient(async (client) => {
    const configs = await client.query<{ name: string; value_json: unknown }>(
      'select name, value_json from module_configs where tenant_id = $1',
      [tenantId],
    )
    const windows = await client.query<{ count: number }>(
      'select count from message_external_email_windows where tenant_id = $1',
      [tenantId],
    )
    const values = new Map(configs.rows.map((row) => [row.name, row.value_json]))
    return {
      limit: values.get(DAILY_LIMIT_NAME) ?? null,
      hasLeases: values.has(BUDGET_LEASES_NAME),
      counters: windows.rows.map((row) => row.count),
    }
  })
}

async function seedBudget(tenantId: string, limit: number | null, count: number): Promise<void> {
  await withClient(async (client) => {
    if (limit !== null) {
      await client.query(
        `insert into module_configs (id, module_id, name, value_json, tenant_id, organization_id, created_at, updated_at)
         values ($1, 'messages', $2, $3::jsonb, $4, null, now(), now())`,
        [randomUUID(), DAILY_LIMIT_NAME, JSON.stringify(limit), tenantId],
      )
    }
    await client.query(
      `insert into message_external_email_windows (id, scope, tenant_id, subject_id, window_start, count, created_at, updated_at)
       values ($1, 'tenant', $2, $2, 0, $3, now(), now())`,
      [randomUUID(), tenantId, count],
    )
  })
}

async function removeBudget(tenantId: string): Promise<void> {
  await withClient(async (client) => {
    await client.query('delete from module_configs where tenant_id = $1', [tenantId])
    await client.query('delete from message_external_email_windows where tenant_id = $1', [tenantId])
  })
}

/**
 * TC-MSG-EMAIL-008: runs that share a tenant do not undo each other's raised external email budget.
 * Works on the budget rows of a tenant id no other spec uses.
 */
test.describe('TC-MSG-EMAIL-008: raised external email budget leases', () => {
  for (const originalLimit of [7, null]) {
    test(`overlapping runs keep the budget raised until the last release (original limit: ${originalLimit})`, async () => {
      const tenantId = randomUUID()
      try {
        await seedBudget(tenantId, originalLimit, 5)
        const [first, second] = await Promise.all([
          acquireRaisedEmailBudget(tenantId, 1000),
          acquireRaisedEmailBudget(tenantId, 1000),
        ])
        expect(await readBudget(tenantId)).toEqual({ limit: 1000, hasLeases: true, counters: [] })

        await releaseRaisedEmailBudget(tenantId, first)
        expect(await readBudget(tenantId)).toEqual({ limit: 1000, hasLeases: true, counters: [] })

        await releaseRaisedEmailBudget(tenantId, second)
        expect(await readBudget(tenantId)).toEqual({ limit: originalLimit, hasLeases: false, counters: [5] })
      } finally {
        await removeBudget(tenantId)
      }
    })
  }

  test('a killed run does not leave its raised limit as the original budget', async () => {
    const tenantId = randomUUID()
    try {
      await seedBudget(tenantId, 7, 5)
      await acquireRaisedEmailBudget(tenantId, 1000, -1)
      const next = await acquireRaisedEmailBudget(tenantId, 1000)
      await releaseRaisedEmailBudget(tenantId, next)
      expect(await readBudget(tenantId)).toEqual({ limit: 7, hasLeases: false, counters: [5] })
    } finally {
      await removeBudget(tenantId)
    }
  })
})
