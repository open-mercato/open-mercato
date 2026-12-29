import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { apiRequestWithSelectedOrg } from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import { createExportOrganization, createRun, getRunDetail, removeFixtures } from './helpers/dataExit'

export const integrationMeta = {
  dependsOnModules: ['data_exit', 'customers'],
}

test('TC-DXERASURE-006: dataExitPrivacyHandler purges prior subject export ZIPs immediately on erasure', async ({
  request,
}) => {
  expect(process.env.DATABASE_URL?.trim()).toBeTruthy()
  const token = await getAuthToken(request, 'superadmin')
  const cleanup: Array<() => Promise<unknown>> = []

  try {
    const org = await createExportOrganization(request, token)
    cleanup.unshift(org.remove)
    const suffix = randomUUID().replaceAll('-', '').slice(0, 10)
    const email = `zip.purge.${suffix}@example.com`

    const personId = (
      await readJsonSafe<{ id?: string }>(
        await apiRequestWithSelectedOrg(request, 'POST', '/api/customers/people', {
          token,
          selectedOrgId: org.id,
          data: { firstName: 'Zip', lastName: 'Purge', displayName: `Zip Purge ${suffix}`, primaryEmail: email },
        }),
      )
    )?.id!

    // 1. Create and run a prior GDPR subject export
    const exportCreated = await createRun(request, token, {
      kind: 'subject',
      organizationId: org.id,
      subjects: [{ kind: 'customers:person', id: personId, maskedLabel: 'Z*** P***' }],
      identifiers: [{ kind: 'email', value: email }],
      includeFiles: false,
    })
    expect(exportCreated.status).toBe(202)
    const exportRunId = exportCreated.body!.runId!
    cleanup.unshift(() =>
      withClient(async (c) => {
        await c.query('delete from data_exit_parts where run_id = $1', [exportRunId])
        await c.query('delete from data_exit_run_items where run_id = $1', [exportRunId])
        await c.query('delete from data_exit_runs where id = $1', [exportRunId])
      }),
    )
    await drainIntegrationQueue('data-exit-run')
    expect((await getRunDetail(request, token, exportRunId)).body?.run.status).toBe('completed')
    const downloadPath = `/api/data_exit/runs/${exportRunId}/parts/1`
    expect((await apiRequest(request, 'GET', downloadPath, { token })).status()).toBe(200)

    // 2. Erase the subject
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
    const eraseRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure', {
      token,
      data: {
        organizationId: org.id,
        mode: 'anonymize',
        target: { subjects: [{ kind: 'customers:person', id: personId }] },
        planHash: preview.planHash,
        confirmationText: preview.confirmationPhrase,
      },
    })
    expect(eraseRes.status()).toBe(202)
    const { runId: eraseRunId } = (await readJsonSafe<{ runId: string }>(eraseRes))!
    cleanup.unshift(() =>
      withClient(async (c) => {
        await c.query('delete from data_exit_run_items where run_id = $1', [eraseRunId])
        await c.query('delete from data_exit_runs where id = $1', [eraseRunId])
      }),
    )

    await drainIntegrationQueue('data-exit-run')
    expect((await getRunDetail(request, token, eraseRunId)).body?.run.status).toBe('completed')

    // 3. Prior subject export parts are deleted immediately
    expect((await apiRequest(request, 'GET', downloadPath, { token })).status()).toBe(410)
    await withClient(async (c) => {
      const liveParts = await c.query(
        'select count(*)::int as c from data_exit_parts where run_id = $1 and deleted_at is null',
        [exportRunId],
      )
      expect(liveParts.rows[0]?.c).toBe(0)
    })
  } finally {
    await removeFixtures(cleanup)
  }
})
