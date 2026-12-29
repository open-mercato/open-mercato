import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import {
  apiRequest,
  getAuthToken,
  retryApiKeyVerification,
  withCredentialIsolatedRequest,
} from '@open-mercato/core/helpers/integration/api'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { createPersonFixture, deletePersonIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import {
  deleteGeneralEntityIfExists,
  expectId,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import {
  cleanupRun,
  createIsolatedErasureOrganization,
  getRunDetail,
  removeFixtures,
  requireTwoPersonErasureApproval,
} from './helpers/dataExit'

export const integrationMeta = {
  dependsOnModules: ['data_exit', 'customers', 'configs', 'auth', 'api_keys'],
}

test.describe.configure({ timeout: 90_000 })

type ScopedActor = {
  userId: string
  roleId: string
  token: string
}

async function createScopedActor(
  request: APIRequestContext,
  superToken: string,
  organization: { id: string; tenantId: string },
  features: string[],
  cleanup: Array<() => Promise<unknown>>,
): Promise<ScopedActor> {
  const roleName = `qa-dx-13876-${randomUUID().slice(0, 12)}`
  const email = `${roleName}@example.com`
  const password = `Aa123!${randomUUID()}`
  const roleId = await createRoleFixture(request, superToken, { name: roleName, tenantId: organization.tenantId })
  cleanup.unshift(() => deleteRoleIfExists(request, superToken, roleId))
  await setRoleAclFeatures(request, superToken, { roleId, features, organizations: [organization.id] })
  const userId = await createUserFixture(request, superToken, {
    email,
    password,
    organizationId: organization.id,
    roles: [roleId],
  })
  cleanup.unshift(() => deleteUserIfExists(request, superToken, userId))
  const token = await getAuthToken(request, email, password)
  return { userId, roleId, token }
}

async function createSelfOwnedApiKey(
  request: APIRequestContext,
  ownerToken: string,
  superToken: string,
  organizationId: string,
  roleId: string,
  cleanup: Array<() => Promise<unknown>>,
): Promise<{ id: string; secret: string }> {
  const response = await apiRequest(request, 'POST', '/api/api_keys/keys', {
    token: ownerToken,
    data: {
      name: `qa-13876-key-${randomUUID().slice(0, 8)}`,
      organizationId,
      roles: [roleId],
    },
  })
  expect(response.status()).toBe(201)
  const body = await readJsonSafe<{ id?: string; secret?: string }>(response)
  const id = expectId(body?.id, 'Expected created API key ID')
  expect(body?.secret).toBeTruthy()
  cleanup.unshift(() => deleteGeneralEntityIfExists(request, superToken, '/api/api_keys/keys', id))
  return { id, secret: body!.secret! }
}

async function apiKeyPost<T = unknown>(
  apiKeySecret: string,
  path: string,
  data: Record<string, unknown>,
): Promise<{ status: number; body: T | null }> {
  return withCredentialIsolatedRequest(async (isolated) => {
    const response = await retryApiKeyVerification(() =>
      isolated.post(path, {
        headers: {
          'x-api-key': apiKeySecret,
          'content-type': 'application/json',
        },
        data,
      }),
    )
    return { status: response.status(), body: await readJsonSafe<T>(response) }
  })
}

test('TC-DXERASURE-13876: API-key single & batch erasure requests preserve owner requester, block self/API-key/unknown-requester approval, and allow a second human', async ({
  request,
}) => {
  expect(process.env.DATABASE_URL?.trim()).toBeTruthy()
  const superToken = await getAuthToken(request, 'superadmin')
  const cleanup: Array<() => Promise<unknown>> = []

  try {
    const org = await createIsolatedErasureOrganization(request, superToken, cleanup)
    await requireTwoPersonErasureApproval(org.tenantId, cleanup)

    const requesterFeatures = [
      'data_exit.view',
      'data_exit.subject_anonymize',
      'data_exit.subject_erasure_approve',
      'api_keys.view',
      'api_keys.create',
      'customers.people.view',
      'customers.people.manage',
    ]
    const approverFeatures = [
      'data_exit.view',
      'data_exit.subject_anonymize',
      'data_exit.subject_erasure_approve',
      'api_keys.view',
      'api_keys.create',
    ]

    const requester = await createScopedActor(request, superToken, org, requesterFeatures, cleanup)
    const approver = await createScopedActor(request, superToken, org, approverFeatures, cleanup)
    const requesterKey = await createSelfOwnedApiKey(
      request,
      requester.token,
      superToken,
      org.id,
      requester.roleId,
      cleanup,
    )
    const approverKey = await createSelfOwnedApiKey(
      request,
      approver.token,
      superToken,
      org.id,
      approver.roleId,
      cleanup,
    )

    const createSubject = async (label: string): Promise<string> => {
      const suffix = randomUUID().replaceAll('-', '').slice(0, 8)
      const id = await createPersonFixture(request, requester.token, {
        firstName: label,
        lastName: suffix,
        displayName: `${label} ${suffix}`,
        primaryEmail: `qa-13876-${label.toLowerCase()}-${suffix}@example.com`,
      })
      cleanup.unshift(() => deletePersonIfExists(request, requester.token, id))
      return id
    }

    // 1. Single erasure requested via API key -> requestedByUserId is the key owner
    const singlePersonId = await createSubject('Single')
    const singlePayload = {
      organizationId: org.id,
      mode: 'anonymize',
      target: { subjects: [{ kind: 'customers:person', id: singlePersonId }] },
    }
    const singlePreviewRes = await apiKeyPost<{ planHash: string; confirmationPhrase: string }>(
      requesterKey.secret,
      '/api/data_exit/subjects/erasure/preview',
      singlePayload,
    )
    expect(singlePreviewRes.status).toBe(200)
    const singlePreview = singlePreviewRes.body!

    const singleSubmitRes = await apiKeyPost<{ runId?: string; status?: string }>(
      requesterKey.secret,
      '/api/data_exit/subjects/erasure',
      {
        ...singlePayload,
        planHash: singlePreview.planHash,
        confirmationText: singlePreview.confirmationPhrase,
      },
    )
    expect(singleSubmitRes.status).toBe(202)
    const singleSubmitted = singleSubmitRes.body!
    const singleRunId = expectId(singleSubmitted.runId, 'Expected single erasure run ID')
    cleanup.unshift(() => cleanupRun(request, requester.token, singleRunId))
    expect(singleSubmitted.status).toBe('pending_approval')

    const singleDetail = await getRunDetail(request, requester.token, singleRunId)
    expect(singleDetail.status).toBe(200)
    expect(singleDetail.body?.run).toMatchObject({
      status: 'pending_approval',
      requestedByUserId: requester.userId,
    })

    // Same person using their human session is blocked on approval-preview, approve, and reject
    const selfPreviewRes = await apiRequest(request, 'POST', `/api/data_exit/runs/${singleRunId}/approval-preview`, {
      token: requester.token,
      data: {},
    })
    expect(selfPreviewRes.status()).toBe(403)
    expect(await readJsonSafe(selfPreviewRes)).toMatchObject({ code: 'self_approval_forbidden' })

    const selfApproveRes = await apiRequest(request, 'POST', `/api/data_exit/runs/${singleRunId}/approve`, {
      token: requester.token,
      data: { freshPlanHash: singlePreview.planHash, confirmationText: singlePreview.confirmationPhrase },
    })
    expect(selfApproveRes.status()).toBe(403)
    expect(await readJsonSafe(selfApproveRes)).toMatchObject({ code: 'self_approval_forbidden' })

    const selfRejectRes = await apiRequest(request, 'POST', `/api/data_exit/runs/${singleRunId}/reject`, {
      token: requester.token,
      data: { reasonCode: 'other' },
    })
    expect(selfRejectRes.status()).toBe(403)
    expect(await readJsonSafe(selfRejectRes)).toMatchObject({ code: 'self_approval_forbidden' })

    // Distinct second admin using an API key is refused on approval-preview, approve, and reject
    const apiKeyPreviewRes = await apiKeyPost(
      approverKey.secret,
      `/api/data_exit/runs/${singleRunId}/approval-preview`,
      {},
    )
    expect(apiKeyPreviewRes.status).toBe(403)
    expect(apiKeyPreviewRes.body).toMatchObject({ code: 'api_key_approval_forbidden' })

    const apiKeyApproveRes = await apiKeyPost(approverKey.secret, `/api/data_exit/runs/${singleRunId}/approve`, {
      freshPlanHash: singlePreview.planHash,
      confirmationText: singlePreview.confirmationPhrase,
    })
    expect(apiKeyApproveRes.status).toBe(403)
    expect(apiKeyApproveRes.body).toMatchObject({ code: 'api_key_approval_forbidden' })

    const apiKeyRejectRes = await apiKeyPost(approverKey.secret, `/api/data_exit/runs/${singleRunId}/reject`, {
      reasonCode: 'other',
    })
    expect(apiKeyRejectRes.status).toBe(403)
    expect(apiKeyRejectRes.body).toMatchObject({ code: 'api_key_approval_forbidden' })

    // Distinct second human admin using their session CAN preview and approve
    const approverPreviewRes = await apiRequest(
      request,
      'POST',
      `/api/data_exit/runs/${singleRunId}/approval-preview`,
      { token: approver.token, data: {} },
    )
    expect(approverPreviewRes.status()).toBe(200)
    const approverPreview = (await readJsonSafe<{ planHash: string; confirmationPhrase: string }>(
      approverPreviewRes,
    ))!

    const approverApproveRes = await apiRequest(request, 'POST', `/api/data_exit/runs/${singleRunId}/approve`, {
      token: approver.token,
      data: { freshPlanHash: approverPreview.planHash, confirmationText: approverPreview.confirmationPhrase },
    })
    expect(approverApproveRes.status()).toBe(202)
    await drainIntegrationQueue('data-exit-run')
    expect((await getRunDetail(request, approver.token, singleRunId)).body?.run).toMatchObject({
      status: 'completed',
      requestedByUserId: requester.userId,
      approvedByUserId: approver.userId,
    })

    // 2. Batch erasure requested via API key -> child run stores owner as requestedByUserId
    const batchPersonId = await createSubject('Batch')
    const batchPayload = {
      organizationId: org.id,
      mode: 'anonymize',
      subjects: [{ kind: 'customers:person', id: batchPersonId }],
    }
    const batchPreviewRes = await apiKeyPost<{ planHash: string; confirmationPhrase: string }>(
      requesterKey.secret,
      '/api/data_exit/subjects/erasure/batch/preview',
      batchPayload,
    )
    expect(batchPreviewRes.status).toBe(200)
    const batchPreview = batchPreviewRes.body!

    const batchSubmitRes = await apiKeyPost<{
      pendingApprovalCount?: number
      items?: Array<{ status: string; runId?: string }>
    }>(requesterKey.secret, '/api/data_exit/subjects/erasure/batch', {
      ...batchPayload,
      planHash: batchPreview.planHash,
      confirmationText: batchPreview.confirmationPhrase,
    })
    expect(batchSubmitRes.status).toBe(202)
    const batchSubmitted = batchSubmitRes.body!
    expect(batchSubmitted.pendingApprovalCount).toBe(1)
    const batchRunId = expectId(batchSubmitted.items?.[0]?.runId, 'Expected batch child run ID')
    cleanup.unshift(() => cleanupRun(request, requester.token, batchRunId))

    expect((await getRunDetail(request, requester.token, batchRunId)).body?.run).toMatchObject({
      status: 'pending_approval',
      requestedByUserId: requester.userId,
    })

    // Same user session cannot approve batch child run
    const batchSelfPreview = await apiRequest(request, 'POST', `/api/data_exit/runs/${batchRunId}/approval-preview`, {
      token: requester.token,
      data: {},
    })
    expect(batchSelfPreview.status()).toBe(403)
    expect(await readJsonSafe(batchSelfPreview)).toMatchObject({ code: 'self_approval_forbidden' })

    // Second admin API key cannot approve batch child run
    const batchApiKeyApprove = await apiKeyPost(approverKey.secret, `/api/data_exit/runs/${batchRunId}/approve`, {
      freshPlanHash: batchPreview.planHash,
      confirmationText: batchPreview.confirmationPhrase,
    })
    expect(batchApiKeyApprove.status).toBe(403)
    expect(batchApiKeyApprove.body).toMatchObject({ code: 'api_key_approval_forbidden' })

    // Second human session can preview and approve batch child run
    const batchApproverPreviewRes = await apiRequest(
      request,
      'POST',
      `/api/data_exit/runs/${batchRunId}/approval-preview`,
      { token: approver.token, data: {} },
    )
    expect(batchApproverPreviewRes.status()).toBe(200)
    const batchApproverPreview = (await readJsonSafe<{ planHash: string; confirmationPhrase: string }>(
      batchApproverPreviewRes,
    ))!
    const batchApproveRes = await apiRequest(request, 'POST', `/api/data_exit/runs/${batchRunId}/approve`, {
      token: approver.token,
      data: {
        freshPlanHash: batchApproverPreview.planHash,
        confirmationText: batchApproverPreview.confirmationPhrase,
      },
    })
    expect(batchApproveRes.status()).toBe(202)
    await drainIntegrationQueue('data-exit-run')
    expect((await getRunDetail(request, approver.token, batchRunId)).body?.run).toMatchObject({
      status: 'completed',
      requestedByUserId: requester.userId,
      approvedByUserId: approver.userId,
    })

    // 3. Legacy / unknown-requester pending run (requested_by_user_id = null):
    //    approval-preview and approve are refused with 403, while a human approver can still reject (cancel) it safely
    const legacyPersonId = await createSubject('Legacy')
    const legacyPayload = {
      organizationId: org.id,
      mode: 'anonymize',
      target: { subjects: [{ kind: 'customers:person', id: legacyPersonId }] },
    }
    const legacyPreviewRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure/preview', {
      token: requester.token,
      data: legacyPayload,
    })
    expect(legacyPreviewRes.status()).toBe(200)
    const legacyPreview = (await readJsonSafe<{ planHash: string; confirmationPhrase: string }>(legacyPreviewRes))!
    const legacySubmitRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure', {
      token: requester.token,
      data: {
        ...legacyPayload,
        planHash: legacyPreview.planHash,
        confirmationText: legacyPreview.confirmationPhrase,
      },
    })
    expect(legacySubmitRes.status()).toBe(202)
    const legacyRunId = expectId(
      (await readJsonSafe<{ runId?: string }>(legacySubmitRes))?.runId,
      'Expected legacy run ID',
    )
    cleanup.unshift(() => cleanupRun(request, requester.token, legacyRunId))

    // Control: session-submitted erasure still blocks same-person approval before nulling requester
    const sessionControlSelfPreview = await apiRequest(
      request,
      'POST',
      `/api/data_exit/runs/${legacyRunId}/approval-preview`,
      { token: requester.token, data: {} },
    )
    expect(sessionControlSelfPreview.status()).toBe(403)
    expect(await readJsonSafe(sessionControlSelfPreview)).toMatchObject({ code: 'self_approval_forbidden' })

    await withClient((client) =>
      client.query('update data_exit_runs set requested_by_user_id = null where id = $1', [legacyRunId]),
    )

    const unknownPreviewRes = await apiRequest(
      request,
      'POST',
      `/api/data_exit/runs/${legacyRunId}/approval-preview`,
      { token: approver.token, data: {} },
    )
    expect(unknownPreviewRes.status()).toBe(403)
    expect(await readJsonSafe(unknownPreviewRes)).toMatchObject({ code: 'approval_requester_unknown' })

    const unknownApproveRes = await apiRequest(request, 'POST', `/api/data_exit/runs/${legacyRunId}/approve`, {
      token: approver.token,
      data: { freshPlanHash: legacyPreview.planHash, confirmationText: legacyPreview.confirmationPhrase },
    })
    expect(unknownApproveRes.status()).toBe(403)
    expect(await readJsonSafe(unknownApproveRes)).toMatchObject({ code: 'approval_requester_unknown' })

    const legacyRejectRes = await apiRequest(request, 'POST', `/api/data_exit/runs/${legacyRunId}/reject`, {
      token: approver.token,
      data: { reasonCode: 'other' },
    })
    expect(legacyRejectRes.status()).toBe(200)
    expect(await readJsonSafe(legacyRejectRes)).toEqual({ runId: legacyRunId, status: 'cancelled' })

    const legacySubjectRow = await withClient((client) =>
      client.query<{ anonymized_at: Date | null; deleted_at: Date | null }>(
        'select anonymized_at, deleted_at from customer_entities where id = $1 and tenant_id = $2 and organization_id = $3',
        [legacyPersonId, org.tenantId, org.id],
      ),
    )
    expect(legacySubjectRow.rows).toEqual([{ anonymized_at: null, deleted_at: null }])
  } finally {
    await removeFixtures(cleanup)
  }
})
