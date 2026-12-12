import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createPersonFixture, deletePersonIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import { cleanupRun, createIsolatedErasureOrganization, createScopedUser, getRunDetail, removeFixtures } from './helpers/dataExit'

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
    const org = await createIsolatedErasureOrganization(request, superToken, cleanup)
    const policyId = randomUUID()
    await withClient((client) =>
      client.query(
        `insert into module_configs (id, module_id, name, value_json, tenant_id, created_at, updated_at)
         values ($1, 'data_exit', 'requireTwoPersonErasureApproval', 'true'::jsonb, $2, now(), now())`,
        [policyId, org.tenantId],
      ),
    )
    cleanup.unshift(() =>
      withClient((client) => client.query('delete from module_configs where id = $1', [policyId])),
    )

    const requesterToken = await createScopedUser(
      request,
      superToken,
      org,
      [
        'data_exit.view',
        'data_exit.subject_anonymize',
        'data_exit.subject_erasure_approve',
        'customers.people.view',
        'customers.people.manage',
      ],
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
    const personId = await createPersonFixture(request, requesterToken, {
      firstName: 'Two',
      lastName: 'Person',
      displayName: `Two Person ${suffix}`,
      primaryEmail: `2p.${suffix}@example.com`,
    })
    cleanup.unshift(() => deletePersonIfExists(request, requesterToken, personId))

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
    cleanup.unshift(() => cleanupRun(request, requesterToken, runId))

    expect(status).toBe('pending_approval')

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
