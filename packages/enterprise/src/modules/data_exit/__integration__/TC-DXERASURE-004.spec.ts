import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { apiRequestWithSelectedOrg } from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import { createExportOrganization, getRunDetail, removeFixtures } from './helpers/dataExit'

export const integrationMeta = {
  dependsOnModules: ['data_exit', 'customers'],
}

test('TC-DXERASURE-004: fallback_anonymize unblocks hard delete when a person shares a deal while hard-deleting an unblocked sibling', async ({
  request,
}) => {
  expect(process.env.DATABASE_URL?.trim()).toBeTruthy()
  const token = await getAuthToken(request, 'superadmin')
  const cleanup: Array<() => Promise<unknown>> = []

  try {
    const org = await createExportOrganization(request, token)
    cleanup.unshift(org.remove)
    const suffix = randomUUID().replaceAll('-', '').slice(0, 10)

    const pShared = (
      await readJsonSafe<{ id?: string }>(
        await apiRequestWithSelectedOrg(request, 'POST', '/api/customers/people', {
          token,
          selectedOrgId: org.id,
          data: { firstName: 'Fallback', lastName: 'Shared', displayName: `Fallback Shared ${suffix}`, primaryEmail: `fb1.${suffix}@example.com` },
        }),
      )
    )?.id!
    const pOther = (
      await readJsonSafe<{ id?: string }>(
        await apiRequestWithSelectedOrg(request, 'POST', '/api/customers/people', {
          token,
          selectedOrgId: org.id,
          data: { firstName: 'Counter', lastName: 'Party', displayName: `Counter Party ${suffix}`, primaryEmail: `fb2.${suffix}@example.com` },
        }),
      )
    )?.id!
    const pClean = (
      await readJsonSafe<{ id?: string }>(
        await apiRequestWithSelectedOrg(request, 'POST', '/api/customers/people', {
          token,
          selectedOrgId: org.id,
          data: { firstName: 'Clean', lastName: 'Target', displayName: `Clean Target ${suffix}`, primaryEmail: `fb3.${suffix}@example.com` },
        }),
      )
    )?.id!

    await apiRequestWithSelectedOrg(request, 'POST', '/api/customers/deals', {
      token,
      selectedOrgId: org.id,
      data: { title: `Fallback Deal ${suffix}`, personIds: [pShared, pOther] },
    })

    const previewRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure/preview', {
      token,
      data: {
        organizationId: org.id,
        mode: 'hard_delete',
        hardDeletePolicy: 'fallback_anonymize',
        target: {
          subjects: [
            { kind: 'customers:person', id: pShared },
            { kind: 'customers:person', id: pClean },
          ],
        },
      },
    })
    expect(previewRes.status()).toBe(200)
    const preview = (await readJsonSafe<{ canApply: boolean; planHash: string; confirmationPhrase: string }>(
      previewRes,
    ))!
    expect(preview.canApply).toBe(true)

    const submitRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure', {
      token,
      data: {
        organizationId: org.id,
        mode: 'hard_delete',
        hardDeletePolicy: 'fallback_anonymize',
        target: {
          subjects: [
            { kind: 'customers:person', id: pShared },
            { kind: 'customers:person', id: pClean },
          ],
        },
        planHash: preview.planHash,
        confirmationText: preview.confirmationPhrase,
      },
    })
    expect(submitRes.status()).toBe(202)
    const { runId } = (await readJsonSafe<{ runId: string }>(submitRes))!
    cleanup.unshift(() =>
      withClient(async (c) => {
        await c.query('delete from data_exit_run_items where run_id = $1', [runId])
        await c.query('delete from data_exit_runs where id = $1', [runId])
      }),
    )

    await drainIntegrationQueue('data-exit-run')
    expect((await getRunDetail(request, token, runId)).body?.run.status).toBe('completed')

    await withClient(async (c) => {
      const cleanCount = await c.query('select count(*)::int as c from customer_entities where id = $1', [pClean])
      expect(cleanCount.rows[0]?.c).toBe(0)
      const otherCount = await c.query('select count(*)::int as c from customer_entities where id = $1', [pOther])
      expect(otherCount.rows[0]?.c).toBe(1)
    })
  } finally {
    await removeFixtures(cleanup)
  }
})
