import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { apiRequestWithSelectedOrg } from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import { createExportOrganization, removeFixtures } from './helpers/dataExit'

export const integrationMeta = {
  dependsOnModules: ['data_exit', 'customers'],
}

test('TC-DXERASURE-007: incomplete erasure exposes interim summary, returns 409 on certificate, and completes on retry', async ({
  request,
}) => {
  expect(process.env.DATABASE_URL?.trim()).toBeTruthy()
  const token = await getAuthToken(request, 'superadmin')
  const cleanup: Array<() => Promise<unknown>> = []

  try {
    const org = await createExportOrganization(request, token)
    cleanup.unshift(org.remove)
    const suffix = randomUUID().replaceAll('-', '').slice(0, 10)
    const personId = (
      await readJsonSafe<{ id?: string }>(
        await apiRequestWithSelectedOrg(request, 'POST', '/api/customers/people', {
          token,
          selectedOrgId: org.id,
          data: { firstName: 'Retry', lastName: 'User', displayName: `Retry User ${suffix}`, primaryEmail: `retry.${suffix}@example.com` },
        }),
      )
    )?.id!

    const preview = (
      await readJsonSafe<{ planHash: string; confirmationPhrase: string }>(
        await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure/preview', {
          token,
          data: {
            organizationId: org.id,
            mode: 'anonymize',
            target: { subjects: [{ kind: 'customers:person', id: personId }] },
          },
        }),
      )
    )!
    const { runId } = (await readJsonSafe<{ runId: string }>(
      await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure', {
        token,
        data: {
          organizationId: org.id,
          mode: 'anonymize',
          target: { subjects: [{ kind: 'customers:person', id: personId }] },
          planHash: preview.planHash,
          confirmationText: preview.confirmationPhrase,
        },
      }),
    ))!
    cleanup.unshift(() =>
      withClient(async (c) => {
        await c.query('delete from data_exit_run_items where run_id = $1', [runId])
        await c.query('delete from data_exit_runs where id = $1', [runId])
      }),
    )

    await drainIntegrationQueue('data-exit-run')

    // Simulate an incomplete post-erase item to exercise interim summary + retry convergence
    await withClient(async (c) => {
      await c.query(
        `update data_exit_runs set status = 'incomplete', erasure_report = null where id = $1`,
        [runId],
      )
      await c.query(
        `update data_exit_run_items set status = 'incomplete' where run_id = $1 and strategy_id = 'privacy:audit_logs.action_logs'`,
        [runId],
      )
    })

    const detailRes = await apiRequest(request, 'GET', `/api/data_exit/runs/${runId}`, { token })
    expect(detailRes.status()).toBe(200)
    const detailBody = await readJsonSafe<{ interimErasureSummary?: unknown }>(detailRes)
    expect(detailBody?.interimErasureSummary).toBeTruthy()

    const certBefore = await apiRequest(request, 'GET', `/api/data_exit/runs/${runId}/certificate`, { token })
    expect(certBefore.status()).toBe(409)

    const retryRes = await apiRequest(request, 'POST', `/api/data_exit/runs/${runId}/retry`, { token, data: {} })
    expect(retryRes.status()).toBe(202)
    await drainIntegrationQueue('data-exit-run')

    const certAfter = await apiRequest(request, 'GET', `/api/data_exit/runs/${runId}/certificate`, { token })
    expect(certAfter.status()).toBe(200)
  } finally {
    await removeFixtures(cleanup)
  }
})
