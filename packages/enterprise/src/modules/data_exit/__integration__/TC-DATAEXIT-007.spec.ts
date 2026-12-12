import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { cleanupRun, createExportOrganization, createRun, futureIso, removeFixtures, runAction } from './helpers/dataExit'

export const integrationMeta = { dependsOnModules: ['dictionaries'] }

test('TC-DATAEXIT-007: resume rechecks a worker lease refreshed by a concurrent transaction', async ({ request }) => {
  expect(process.env.DATABASE_URL?.trim(), 'The integration runner must provide its database').toBeTruthy()
  const token = await getAuthToken(request, 'superadmin')
  const organization = await createExportOrganization(request, token)
  const cleanup: Array<() => Promise<unknown>> = [organization.remove]
  try {
    const created = await createRun(request, token, {
      organizationId: organization.id,
      includeFiles: false,
      moduleIds: ['dictionaries'],
      scheduledFor: futureIso(),
    })
    const runId = created.body?.runId
    if (runId) {
      cleanup.unshift(async () => {
        await withClient((client) => client.query(
          "update data_exit_runs set status = 'completed', lease_id = null where id = $1 and status = 'running'",
          [runId],
        ))
        await cleanupRun(request, token, runId)
      })
    }
    expect(created.status).toBe(202)
    if (!runId) throw new Error('[internal] Expected a data exit run ID')

    const refreshedLeaseId = randomUUID()
    const response = await withClient(async (worker) => {
      await worker.query(
        `update data_exit_runs
         set status = 'running', last_heartbeat_at = now() - interval '2 minutes', lease_id = $2, attempt = 1
         where id = $1`,
        [runId, randomUUID()],
      )
      await worker.query('begin')
      let settled: Promise<unknown> | undefined
      let committed = false
      try {
        await worker.query(
          'update data_exit_runs set last_heartbeat_at = clock_timestamp(), lease_id = $2, attempt = 2 where id = $1',
          [runId, refreshedLeaseId],
        )
        const resume = runAction(request, token, runId, 'resume')
        settled = Promise.allSettled([resume])
        await expect.poll(async () => {
          const result = await worker.query<{ blocked: boolean }>(
            `select exists (
               select 1 from pg_locks
               where not granted and pg_backend_pid() = any(pg_blocking_pids(pid))
             ) as blocked`,
          )
          return result.rows[0]?.blocked
        }, { timeout: 5000 }).toBe(true)
        await worker.query('commit')
        committed = true
        return await resume
      } finally {
        if (!committed) await worker.query('rollback')
        await settled
      }
    })

    expect(response.status).toBe(409)
    expect(response.body?.code).toBe('not_resumable')
    const saved = await withClient((client) => client.query(
      'select status, lease_id, attempt from data_exit_runs where id = $1',
      [runId],
    ))
    expect(saved.rows).toEqual([{ status: 'running', lease_id: refreshedLeaseId, attempt: 2 }])
  } finally {
    await removeFixtures(cleanup)
  }
})
