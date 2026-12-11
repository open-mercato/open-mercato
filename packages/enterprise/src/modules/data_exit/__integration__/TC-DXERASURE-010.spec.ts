import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { apiRequestWithSelectedOrg } from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import { createExportOrganization, createScopedUser, getRunDetail, removeFixtures } from './helpers/dataExit'

export const integrationMeta = {
  dependsOnModules: ['data_exit', 'customers', 'configs', 'auth'],
}

test('TC-DXERASURE-010: two-person approval holds run in pending_approval, blocks self-approval, and executes upon second admin approval', async ({
  request,
}) => {
  expect(process.env.DATABASE_URL?.trim()).toBeTruthy()
  const superToken = await getAuthToken(request, 'superadmin')
  const cleanup: Array<() => Promise<unknown>> = []

  try {
    const org = await createExportOrganization(request, superToken)
    cleanup.unshift(org.remove)

    // Enable two-person erasure approval for this tenant
    await withClient(async (c) => {
      await c.query(
        `insert into module_configs (id, module_id, name, value_json, tenant_id, created_at, updated_at)
         values ($1, 'data_exit', 'requireTwoPersonErasureApproval', 'true'::jsonb, $2, now(), now())
         on conflict do nothing`,
        [randomUUID(), org.tenantId],
      )
    })
    cleanup.unshift(() =>
      withClient((c) =>
        c.query(
          `delete from module_configs where module_id = 'data_exit' and name = 'requireTwoPersonErasureApproval' and tenant_id = $1`,
          [org.tenantId],
        ),
      ),
    )

    const requesterToken = await createScopedUser(
      request,
      superToken,
      org,
      ['data_exit.view', 'data_exit.subject_anonymize', 'data_exit.subject_erasure_approve'],
      cleanup,
    )
    const approverToken = await createScopedUser(
      request,
      superToken,
      org,
      ['data_exit.view', 'data_exit.subject_anonymize', 'data_exit.subject_erasure_approve'],
      cleanup,
    )

    const suffix = randomUUID().replaceAll('-', '').slice(0, 10)
    const personId = (
      await readJsonSafe<{ id?: string }>(
        await apiRequestWithSelectedOrg(request, 'POST', '/api/customers/people', {
          token: superToken,
          selectedOrgId: org.id,
          data: { firstName: 'Two', lastName: 'Person', displayName: `Two Person ${suffix}`, primaryEmail: `2p.${suffix}@example.com` },
        }),
      )
    )?.id!

    const preview = (
      await readJsonSafe<{ planHash: string; confirmationPhrase: string }>(
        await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure/preview', {
          token: requesterToken,
          data: {
            organizationId: org.id,
            mode: 'anonymize',
            target: { subjects: [{ kind: 'customers:person', id: personId }] },
          },
        }),
      )
    )!

    const submit = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure', {
      token: requesterToken,
      data: {
        organizationId: org.id,
        mode: 'anonymize',
        target: { subjects: [{ kind: 'customers:person', id: personId }] },
        planHash: preview.planHash,
        confirmationText: preview.confirmationPhrase,
      },
    })
    expect(submit.status()).toBe(202)
    const { runId, status } = (await readJsonSafe<{ runId: string; status: string }>(submit))!
    expect(status).toBe('pending_approval')
    cleanup.unshift(() =>
      withClient(async (c) => {
        await c.query('delete from data_exit_run_items where run_id = $1', [runId])
        await c.query('delete from data_exit_runs where id = $1', [runId])
      }),
    )

    // Self-approval is rejected with 403
    const selfPreview = await apiRequest(request, 'POST', `/api/data_exit/runs/${runId}/approval-preview`, {
      token: requesterToken,
      data: {},
    })
    expect(selfPreview.status()).toBe(403)

    // Second admin previews fresh impact and approves
    const approverPreviewRes = await apiRequest(request, 'POST', `/api/data_exit/runs/${runId}/approval-preview`, {
      token: approverToken,
      data: {},
    })
    expect(approverPreviewRes.status()).toBe(200)
    const approverPreview = (await readJsonSafe<{ planHash: string; confirmationPhrase: string }>(
      approverPreviewRes,
    ))!

    const approveRes = await apiRequest(request, 'POST', `/api/data_exit/runs/${runId}/approve`, {
      token: approverToken,
      data: {
        freshPlanHash: approverPreview.planHash,
        confirmationText: approverPreview.confirmationPhrase,
      },
    })
    expect(approveRes.status()).toBe(202)

    await drainIntegrationQueue('data-exit-run')
    expect((await getRunDetail(request, approverToken, runId)).body?.run.status).toBe('completed')
  } finally {
    await removeFixtures(cleanup)
  }
})
