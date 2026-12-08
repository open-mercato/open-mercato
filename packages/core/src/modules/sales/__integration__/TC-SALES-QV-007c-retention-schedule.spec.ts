import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { RETENTION_QUEUE, saveQuoteCustomerSettings, withQuoteCustomerSettings } from './helpers/quoteViews'

export const integrationMeta = { dependsOnModules: ['sales', 'scheduler'] }

/**
 * TC-SALES-QV-007c: saving the quote customer settings registers the daily retention schedule.
 * Spec: .ai/specs/2026-12-02-sales-quote-view-tracking-and-pdf.md (Privacy › Retention triggers)
 *
 * Covers: the first save registers exactly one system-scoped schedule targeting the
 * `sales-quote-view-retention` queue, and a second save does not register another one.
 * Split from TC-SALES-QV-007 because it needs the optional `scheduler` module.
 */
async function countRetentionSchedules(): Promise<number> {
  return withClient(async (client) => {
    const result = await client.query<{ count: string }>(
      `select count(*)::text as count from scheduled_jobs
        where target_queue = $1 and deleted_at is null`,
      [RETENTION_QUEUE],
    )
    return Number(result.rows[0]?.count ?? 0)
  })
}

async function deleteRetentionSchedules(): Promise<void> {
  await withClient(async (client) => {
    await client.query(
      `delete from scheduled_job_runs
        where scheduled_job_id in (select id from scheduled_jobs where target_queue = $1)`,
      [RETENTION_QUEUE],
    )
    await client.query('delete from scheduled_jobs where target_queue = $1', [RETENTION_QUEUE])
  })
}

test.describe('TC-SALES-QV-007c: retention schedule registration', () => {
  test('saving the settings registers the system schedule once', async ({ request }) => {
    const scheduleExistedBefore = (await countRetentionSchedules()) > 0
    try {
      const adminToken = await getAuthToken(request, 'admin')
      await withQuoteCustomerSettings(request, adminToken, { trackingMode: 'notice' }, async (settings) => {
        expect(await countRetentionSchedules(), 'one system schedule after the first save').toBe(1)
        await saveQuoteCustomerSettings(request, adminToken, { retentionDays: settings.retentionDays === 180 ? 181 : 180 })
        expect(await countRetentionSchedules(), 'a second save does not register another schedule').toBe(1)
        const schedule = await withClient(async (client) => {
          const result = await client.query<{ scope_type: string; is_enabled: boolean; source_module: string | null }>(
            'select scope_type, is_enabled, source_module from scheduled_jobs where target_queue = $1 and deleted_at is null',
            [RETENTION_QUEUE],
          )
          return result.rows[0]
        })
        expect(schedule).toMatchObject({ scope_type: 'system', is_enabled: true })
      })
    } finally {
      if (!scheduleExistedBefore) await deleteRetentionSchedules()
    }
  })
})
