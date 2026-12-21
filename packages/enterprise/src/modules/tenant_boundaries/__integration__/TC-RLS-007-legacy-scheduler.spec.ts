import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { setUserAclInDb, withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { startRlsLiveRuntime, type RlsLiveRuntime } from './helpers/liveRuntime'

export const integrationMeta = { dependsOnModules: ['scheduler'] }

test.describe('TC-RLS-007: local scheduled jobs with legacy IDs under RLS', () => {
  let runtime: RlsLiveRuntime

  test.beforeAll(async () => {
    test.setTimeout(90_000)
    runtime = await startRlsLiveRuntime({ localScheduler: true, poolMax: 3 })
  })

  test.afterAll(async () => {
    await runtime?.stop()
  })

  test('advances a due module-owned legacy schedule and shows both dates in Settings', async ({ page }, testInfo) => {
    test.slow()
    const generatedId = randomUUID()
    const scheduleId = `${generatedId.slice(0, 14)}a${generatedId.slice(15)}`
    const scheduleName = `RLS legacy schedule ${scheduleId.slice(0, 8)}`
    const { first } = runtime

    try {
      await setUserAclInDb({
        userId: first.userId, tenantId: first.tenantId,
        features: ['scheduler.jobs.view'], organizations: [first.orgId],
      })
      // Backdate next_run_at well behind any schedules seeded by earlier tests in
      // shared ephemeral CI shards so ORDER BY next_run_at ASC claims this fixture first.
      await withClient((database) => database.query(
        `insert into scheduled_jobs
           (id, tenant_id, scope_type, name, schedule_type, schedule_value, timezone, target_type,
            target_queue, source_type, source_module, is_enabled, next_run_at)
         values ($1, $2, 'tenant', $3, 'interval', '1h', 'UTC', 'queue',
                 'scheduler-test', 'module', 'scheduler', true, now() - interval '1 day')`,
        [scheduleId, first.tenantId, scheduleName],
      ))
      await expect.poll(async () => withClient(async (database) => {
        const result = await database.query<{ advanced: boolean }>(
          `select last_run_at is not null and next_run_at > now() as advanced
           from scheduled_jobs where id = $1 and tenant_id = $2`,
          [scheduleId, first.tenantId],
        )
        return result.rows[0]?.advanced
      }), { timeout: 12_000 }).toBe(true)

      await page.context().addCookies([{ name: 'auth_token', value: first.token, url: runtime.baseUrl }])
      await page.goto(`${runtime.baseUrl}/backend/config/scheduled-jobs/${scheduleId}`)
      await expect(page.getByRole('heading', { name: scheduleName })).toBeVisible()
      await expect(page.getByText('Last Run', { exact: true })).toBeVisible()
      await expect(page.getByText('Next Run', { exact: true })).toBeVisible()
      await testInfo.attach('rls-legacy-scheduler-run.png', {
        body: await page.screenshot({ fullPage: true }), contentType: 'image/png',
      })
    } catch (error) {
      await testInfo.attach('restricted-scheduler-log', { body: await runtime.serverLog(), contentType: 'text/plain' })
      throw error
    } finally {
      await withClient((database) => database.query(
        'delete from scheduled_jobs where id = $1 and tenant_id = $2', [scheduleId, first.tenantId],
      ))
    }
  })
})
