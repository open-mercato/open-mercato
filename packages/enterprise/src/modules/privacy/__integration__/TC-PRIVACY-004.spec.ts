import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { apiRequestWithSelectedOrg } from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  cleanupRun,
  createExportOrganization,
  createScopedUser,
  removeFixtures,
} from '../../data_exit/__integration__/helpers/dataExit'

export const integrationMeta = {
  dependsOnModules: ['privacy', 'data_exit', 'customers', 'auth'],
}

type Cleanup = Array<() => Promise<unknown>>

async function intake(
  request: APIRequestContext,
  token: string,
  organizationId: string,
  requestedRight: 'access_export' | 'removal',
  cleanup: Cleanup,
) {
  const reference = randomUUID()
  const response = await apiRequest(request, 'POST', '/api/privacy/requests', {
    token,
    headers: { 'Idempotency-Key': reference },
    data: { organizationId, requestedRight, controllerReference: reference },
  })
  expect(response.status()).toBe(201)
  const { id } = await response.json() as { id: string }
  cleanup.unshift(() => withClient(async (client) => {
    await client.query('delete from privacy_request_events where request_id = $1', [id])
    await client.query('delete from privacy_request_actions where request_id = $1', [id])
    await client.query('delete from privacy_requests where id = $1', [id])
  }))
  return id
}

test('TC-PRIVACY-004: erasure approval requires both approval and mode permissions and the linked run', async ({ request }) => {
  expect(process.env.DATABASE_URL?.trim(), 'The integration runner must provide its database').toBeTruthy()
  const superToken = await getAuthToken(request, 'superadmin')
  const organization = await createExportOrganization(request, superToken)
  const cleanup: Cleanup = [organization.remove]

  try {
    const operator = await createScopedUser(request, superToken, organization, [
      'privacy.requests.view',
      'privacy.requests.intake',
      'privacy.requests.execute',
      'data_exit.subject_anonymize',
    ], cleanup)
    const approvalOnly = await createScopedUser(request, superToken, organization, [
      'privacy.requests.view',
      'data_exit.subject_erasure_approve',
    ], cleanup)

    const requestId = await intake(request, operator, organization.id, 'removal', cleanup)
    const linkedRunId = randomUUID()
    await withClient((client) => client.query(
      `update privacy_requests
         set linked_run_id = $2, linked_run_action = 'anonymize', linked_run_status = 'pending_approval'
       where id = $1`,
      [requestId, linkedRunId],
    ))

    const approvePath = `/api/privacy/requests/${requestId}/actions/approve`
    const approvalProof = 'fixture-proof'
    const missingApproval = await apiRequest(request, 'POST', approvePath, {
      token: operator,
      data: { runId: linkedRunId, approvalProof },
    })
    expect(missingApproval.status()).toBe(403)

    const missingMode = await apiRequest(request, 'POST', approvePath, {
      token: approvalOnly,
      data: { runId: linkedRunId, approvalProof },
    })
    expect(missingMode.status()).toBe(403)
    expect(await missingMode.json()).toMatchObject({ code: 'approval_forbidden' })

    const wrongRun = await apiRequest(request, 'POST', approvePath, {
      token: superToken,
      data: { runId: randomUUID(), approvalProof },
    })
    expect(wrongRun.status()).toBe(422)
    expect(await wrongRun.json()).toMatchObject({ code: 'approval_invalid' })

    const missingProof = await apiRequest(request, 'POST', approvePath, {
      token: superToken,
      data: { runId: linkedRunId },
    })
    expect(missingProof.status()).toBe(422)
    expect(await missingProof.json()).toMatchObject({ code: 'validation_failed' })

    const list = await apiRequest(request, 'GET', `/api/privacy/requests?organizationId=${organization.id}&pageSize=1`, {
      token: superToken,
    })
    expect(list.status()).toBe(200)
    const { dataExitCapabilities } = await list.json() as { dataExitCapabilities: { actions: { anonymize: boolean } } }
    if (!dataExitCapabilities.actions.anonymize) {
      const unavailable = await apiRequest(request, 'POST', approvePath, {
        token: superToken,
        data: { runId: linkedRunId, approvalProof },
      })
      expect(unavailable.status()).toBe(503)
      expect(await unavailable.json()).toMatchObject({ code: 'erasure_runner_unavailable' })
    }

    const persisted = await withClient(async (client) => {
      const row = await client.query(
        'select linked_run_status, approved_by_user_id from privacy_requests where id = $1',
        [requestId],
      )
      const events = await client.query(
        "select id from privacy_request_events where request_id = $1 and decision_code = 'action_approved'",
        [requestId],
      )
      return { request: row.rows[0], approvals: events.rowCount }
    })
    expect(persisted).toEqual({
      request: { linked_run_status: 'pending_approval', approved_by_user_id: null },
      approvals: 0,
    })
  } finally {
    await removeFixtures(cleanup)
  }
})

test('TC-PRIVACY-004: only the linked resumable export is retried and audited once', async ({ request }) => {
  expect(process.env.DATABASE_URL?.trim(), 'The integration runner must provide its database').toBeTruthy()
  const token = await getAuthToken(request, 'superadmin')
  const organization = await createExportOrganization(request, token)
  const cleanup: Cleanup = [organization.remove]

  try {
    const createdPerson = await apiRequestWithSelectedOrg(request, 'POST', '/api/customers/people', {
      token,
      selectedOrgId: organization.id,
      data: { firstName: 'Privacy', lastName: 'Retry', displayName: 'Privacy retry subject' },
    })
    expect(createdPerson.status()).toBe(201)
    const person = await readJsonSafe<{ id?: string; entityId?: string }>(createdPerson)
    const personId = person?.id ?? person?.entityId
    expect(personId).toBeTruthy()
    cleanup.unshift(() => apiRequestWithSelectedOrg(request, 'DELETE', `/api/customers/people?id=${personId}`, {
      token,
      selectedOrgId: organization.id,
    }))

    const requestId = await intake(request, token, organization.id, 'access_export', cleanup)
    const runId = randomUUID()
    cleanup.unshift(async () => {
      const stored = await withClient((client) => client.query('select id from data_exit_runs where id = $1', [runId]))
      if (stored.rowCount) await cleanupRun(request, token, runId)
    })
    await withClient(async (client) => {
      await client.query(
        `insert into data_exit_runs
           (id, tenant_id, organization_id, kind, mode, include_files, part_size_bytes, status,
            subject_request, resumable, error_code, created_at, updated_at, finished_at)
         values ($1, $2, $3, 'subject', 'plain', false, 67108864, 'incomplete', $4::jsonb,
                 false, 'fixture_incomplete', now(), now(), now())`,
        [runId, organization.tenantId, organization.id, JSON.stringify({
          subjects: [{ kind: 'customers:person', id: personId }],
        })],
      )
      await client.query(
        `update privacy_requests
           set linked_run_id = $2, linked_run_action = 'export', linked_run_status = 'incomplete',
               state = 'attention_required'
         where id = $1`,
        [requestId, runId],
      )
    })

    const retryPath = `/api/privacy/requests/${requestId}/actions/retry`
    const nonResumable = await apiRequest(request, 'POST', retryPath, { token, data: { runId } })
    expect(nonResumable.status()).toBe(422)
    expect(await nonResumable.json()).toMatchObject({ code: 'retry_unavailable' })

    await withClient((client) => client.query(
      'update data_exit_runs set resumable = true where id = $1',
      [runId],
    ))
    const wrongRun = await apiRequest(request, 'POST', retryPath, { token, data: { runId: randomUUID() } })
    expect(wrongRun.status()).toBe(422)
    expect(await wrongRun.json()).toMatchObject({ code: 'retry_unavailable' })

    const replies = await Promise.all([
      apiRequest(request, 'POST', retryPath, { token, data: { runId }, retryTransport: false }),
      apiRequest(request, 'POST', retryPath, { token, data: { runId }, retryTransport: false }),
    ])
    expect(replies.map((reply) => reply.status()).sort()).toEqual([200, 422])
    const accepted = replies.find((reply) => reply.ok())!
    expect(await accepted.json()).toMatchObject({ linkedRunId: runId })

    const persisted = await withClient(async (client) => {
      const run = await client.query('select error_code from data_exit_runs where id = $1', [runId])
      const audited = await client.query(
        `select linked_run_id from privacy_request_events
          where request_id = $1 and decision_code = 'action_retried'`,
        [requestId],
      )
      return { errorCode: run.rows[0]?.error_code, events: audited.rows }
    })
    expect(persisted.errorCode).not.toBe('fixture_incomplete')
    expect(persisted.events).toEqual([{ linked_run_id: runId }])
  } finally {
    await removeFixtures(cleanup)
  }
})
