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
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import {
  cleanupRun,
  createIsolatedErasureOrganization,
  getRunDetail,
  removeFixtures,
  requireTwoPersonErasureApproval,
} from '../../data_exit/__integration__/helpers/dataExit'

export const integrationMeta = {
  dependsOnModules: ['privacy', 'data_exit', 'customers', 'configs', 'auth', 'api_keys'],
}

test.describe.configure({ timeout: 90_000 })

type Cleanup = Array<() => Promise<unknown>>

async function createScopedActor(
  request: APIRequestContext,
  superToken: string,
  organization: { id: string; tenantId: string },
  features: string[],
  cleanup: Cleanup,
) {
  const roleName = `qa-prv-13876-${randomUUID().slice(0, 12)}`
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
  cleanup: Cleanup,
): Promise<{ id: string; secret: string }> {
  const response = await apiRequest(request, 'POST', '/api/api_keys/keys', {
    token: ownerToken,
    data: {
      name: `qa-prv-13876-key-${randomUUID().slice(0, 8)}`,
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
  extraHeaders: Record<string, string> = {},
): Promise<{ status: number; body: T | null }> {
  return withCredentialIsolatedRequest(async (isolated) => {
    const response = await retryApiKeyVerification(() =>
      isolated.post(path, {
        headers: {
          'x-api-key': apiKeySecret,
          'content-type': 'application/json',
          ...extraHeaders,
        },
        data,
      }),
    )
    return { status: response.status(), body: await readJsonSafe<T>(response) }
  })
}

async function createPendingPrivacyRemovalViaApiKey(input: {
  request: APIRequestContext
  requesterToken: string
  requesterKeySecret: string
  organizationId: string
  personId: string
  cleanup: Cleanup
}): Promise<{ requestId: string; runId: string }> {
  const reference = randomUUID()
  const intakeRes = await apiKeyPost<{ id?: string; updatedAt?: string }>(
    input.requesterKeySecret,
    '/api/privacy/requests',
    {
      organizationId: input.organizationId,
      requestedRight: 'removal',
      controllerReference: reference,
    },
    { 'Idempotency-Key': reference },
  )
  expect(intakeRes.status).toBe(201)
  const intakeBody = intakeRes.body!
  const requestId = expectId(intakeBody.id, 'Expected privacy request ID')
  input.cleanup.unshift(() =>
    withClient(async (client) => {
      await client.query('delete from privacy_request_events where request_id = $1', [requestId])
      await client.query('delete from privacy_request_actions where request_id = $1', [requestId])
      await client.query('delete from privacy_requests where id = $1', [requestId])
    }),
  )

  const verifyRes = await apiKeyPost<{ updatedAt: string }>(
    input.requesterKeySecret,
    `/api/privacy/requests/${requestId}/verify`,
    {
      subjectRef: { kind: 'customers:person', id: input.personId },
      verificationMethod: 'controller_attestation',
    },
    { [OPTIMISTIC_LOCK_HEADER_NAME]: intakeBody.updatedAt! },
  )
  expect(verifyRes.status).toBe(200)
  const verified = verifyRes.body!

  const previewRes = await apiKeyPost<{ planReference: string; requiresIndependentApproval: boolean }>(
    input.requesterKeySecret,
    `/api/privacy/requests/${requestId}/actions/preview`,
    { action: 'anonymize' },
  )
  expect(previewRes.status).toBe(200)
  const preview = previewRes.body!
  expect(preview.requiresIndependentApproval).toBe(true)

  const reviewRes = await apiKeyPost<{ reviewToken: string; phrase: string; requestVersion: string }>(
    input.requesterKeySecret,
    `/api/privacy/requests/${requestId}/actions/review`,
    { action: 'anonymize', planReference: preview.planReference },
    { [OPTIMISTIC_LOCK_HEADER_NAME]: verified.updatedAt },
  )
  expect(reviewRes.status).toBe(200)
  const reviewed = reviewRes.body!

  const confirmRes = await apiKeyPost<{ runId?: string; status?: string; linkedRunStatus?: string }>(
    input.requesterKeySecret,
    `/api/privacy/requests/${requestId}/actions/confirm`,
    { reviewToken: reviewed.reviewToken, confirmation: reviewed.phrase },
    { [OPTIMISTIC_LOCK_HEADER_NAME]: reviewed.requestVersion },
  )
  expect(confirmRes.status).toBe(202)
  const confirmed = confirmRes.body!
  const runId = expectId(confirmed.runId, 'Expected linked erasure run ID')
  input.cleanup.unshift(() => cleanupRun(input.request, input.requesterToken, runId))
  expect(confirmed.linkedRunStatus).toBe('pending_approval')
  return { requestId, runId }
}

test('TC-PRIVACY-13876: privacy erasure approval preserves API-key owner requester, blocks self/API-key/unknown-requester approval, and allows a second human', async ({
  request,
}) => {
  expect(process.env.DATABASE_URL?.trim()).toBeTruthy()
  const superToken = await getAuthToken(request, 'superadmin')
  const cleanup: Cleanup = []

  try {
    const org = await createIsolatedErasureOrganization(request, superToken, cleanup)
    await requireTwoPersonErasureApproval(org.tenantId, cleanup)

    const sharedFeatures = [
      'privacy.requests.view',
      'privacy.requests.intake',
      'privacy.requests.review',
      'privacy.requests.execute',
      'data_exit.view',
      'data_exit.subject_anonymize',
      'data_exit.subject_erasure_approve',
      'api_keys.view',
      'api_keys.create',
      'customers.people.view',
      'customers.people.manage',
    ]

    const requester = await createScopedActor(request, superToken, org, sharedFeatures, cleanup)
    const approver = await createScopedActor(request, superToken, org, sharedFeatures, cleanup)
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
        displayName: `Privacy ${label} ${suffix}`,
        primaryEmail: `qa-prv-13876-${label.toLowerCase()}-${suffix}@example.com`,
      })
      cleanup.unshift(() => deletePersonIfExists(request, requester.token, id))
      return id
    }

    // 1. Privacy erasure admitted via Requester's API key stores requester.userId on the linked Data Exit run
    const person1Id = await createSubject('First')
    const { requestId, runId } = await createPendingPrivacyRemovalViaApiKey({
      request,
      requesterToken: requester.token,
      requesterKeySecret: requesterKey.secret,
      organizationId: org.id,
      personId: person1Id,
      cleanup,
    })

    const runDetail = await getRunDetail(request, requester.token, runId)
    expect(runDetail.status).toBe(200)
    expect(runDetail.body?.run).toMatchObject({
      status: 'pending_approval',
      requestedByUserId: requester.userId,
    })

    // Same user via human session is refused by /api/privacy/requests/[id]/actions/approve
    const selfApproveRes = await apiRequest(request, 'POST', `/api/privacy/requests/${requestId}/actions/approve`, {
      token: requester.token,
      data: { runId, approvalProof: 'v1.forged.proof' },
    })
    expect(selfApproveRes.status()).toBe(403)
    expect(await readJsonSafe(selfApproveRes)).toMatchObject({ code: 'approval_forbidden' })

    // Second admin via API key is refused by /api/privacy/requests/[id]/actions/approve
    const apiKeyApproveRes = await apiKeyPost(
      approverKey.secret,
      `/api/privacy/requests/${requestId}/actions/approve`,
      { runId, approvalProof: 'v1.forged.proof' },
    )
    expect(apiKeyApproveRes.status).toBe(403)
    expect(apiKeyApproveRes.body).toMatchObject({ code: 'approval_forbidden' })

    // Second human admin via session generates fresh approval proof and approves successfully
    const approverPreviewRes = await apiRequest(
      request,
      'POST',
      `/api/data_exit/runs/${runId}/approval-preview`,
      { token: approver.token, data: {} },
    )
    expect(approverPreviewRes.status()).toBe(200)
    const approverPreview = (await readJsonSafe<{ planHash: string }>(approverPreviewRes))!

    const approvedRes = await apiRequest(request, 'POST', `/api/privacy/requests/${requestId}/actions/approve`, {
      token: approver.token,
      data: { runId, approvalProof: approverPreview.planHash },
    })
    expect(approvedRes.status()).toBe(200)
    await drainIntegrationQueue('data-exit-run')
    expect((await getRunDetail(request, approver.token, runId)).body?.run).toMatchObject({
      status: 'completed',
      requestedByUserId: requester.userId,
      approvedByUserId: approver.userId,
    })

    // 2. Legacy / unknown-requester linked run (requested_by_user_id = null) is refused with 403 approval_forbidden
    const person2Id = await createSubject('Legacy')
    const legacy = await createPendingPrivacyRemovalViaApiKey({
      request,
      requesterToken: requester.token,
      requesterKeySecret: requesterKey.secret,
      organizationId: org.id,
      personId: person2Id,
      cleanup,
    })
    await withClient((client) =>
      client.query('update data_exit_runs set requested_by_user_id = null where id = $1', [legacy.runId]),
    )

    const unknownApproveRes = await apiRequest(
      request,
      'POST',
      `/api/privacy/requests/${legacy.requestId}/actions/approve`,
      {
        token: approver.token,
        data: { runId: legacy.runId, approvalProof: 'v1.any.proof' },
      },
    )
    expect(unknownApproveRes.status()).toBe(403)
    expect(await readJsonSafe(unknownApproveRes)).toMatchObject({ code: 'approval_forbidden' })
    expect((await getRunDetail(request, approver.token, legacy.runId)).body?.run).toMatchObject({
      status: 'pending_approval',
      approvedByUserId: null,
    })
  } finally {
    await removeFixtures(cleanup)
  }
})
