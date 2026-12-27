import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { createPersonFixture, deletePersonIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import {
  cleanupRun,
  createIsolatedErasureOrganization,
  getRunDetail,
  removeFixtures,
  requireTwoPersonErasureApproval,
} from '../../data_exit/__integration__/helpers/dataExit'

export const integrationMeta = {
  dependsOnModules: ['privacy', 'data_exit', 'customers', 'configs', 'auth'],
}

test.describe.configure({ timeout: 90_000 })

type Cleanup = Array<() => Promise<unknown>>

async function createMultiRoleUser(
  request: APIRequestContext,
  superToken: string,
  input: {
    tenantId: string
    homeOrganizationId: string
    roleSpecs: Array<{ features: string[]; organizations: string[] }>
  },
  cleanup: Cleanup,
) {
  const suffix = randomUUID().slice(0, 10)
  const email = `qa-prv-13934-${suffix}@example.com`
  const password = `Aa123!${randomUUID()}`
  const roleIds: string[] = []

  for (const [index, spec] of input.roleSpecs.entries()) {
    const roleId = await createRoleFixture(request, superToken, {
      name: `qa-prv-13934-${suffix}-r${index}`,
      tenantId: input.tenantId,
    })
    cleanup.unshift(() => deleteRoleIfExists(request, superToken, roleId))
    await setRoleAclFeatures(request, superToken, {
      roleId,
      features: spec.features,
      organizations: spec.organizations,
    })
    roleIds.push(roleId)
  }

  const userId = await createUserFixture(request, superToken, {
    email,
    password,
    organizationId: input.homeOrganizationId,
    roles: roleIds,
  })
  cleanup.unshift(() => deleteUserIfExists(request, superToken, userId))
  const token = await getAuthToken(request, email, password)
  return { userId, token }
}

async function createVerifiedRemovalRequest(input: {
  request: APIRequestContext
  token: string
  organizationId: string
  personId: string
  cleanup: Cleanup
}): Promise<{ requestId: string; updatedAt: string }> {
  const reference = randomUUID()
  const intakeRes = await apiRequest(input.request, 'POST', '/api/privacy/requests', {
    token: input.token,
    headers: { 'Idempotency-Key': reference },
    data: {
      organizationId: input.organizationId,
      requestedRight: 'removal',
      controllerReference: reference,
    },
  })
  expect(intakeRes.status()).toBe(201)
  const intakeBody = (await readJsonSafe<{ id?: string; updatedAt?: string }>(intakeRes))!
  const requestId = expectId(intakeBody.id, 'Expected privacy request ID')
  input.cleanup.unshift(() =>
    withClient(async (client) => {
      await client.query('delete from privacy_request_events where request_id = $1', [requestId])
      await client.query('delete from privacy_request_actions where request_id = $1', [requestId])
      await client.query('delete from privacy_requests where id = $1', [requestId])
    }),
  )

  const verifyRes = await apiRequest(input.request, 'POST', `/api/privacy/requests/${requestId}/verify`, {
    token: input.token,
    headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: intakeBody.updatedAt! },
    data: {
      subjectRef: { kind: 'customers:person', id: input.personId },
      verificationMethod: 'controller_attestation',
    },
  })
  expect(verifyRes.status()).toBe(200)
  const verified = (await readJsonSafe<{ updatedAt: string }>(verifyRes))!
  return { requestId, updatedAt: verified.updatedAt }
}

async function admitPendingRemoval(input: {
  request: APIRequestContext
  token: string
  organizationId: string
  personId: string
  action: 'anonymize' | 'hard_delete'
  cleanup: Cleanup
}): Promise<{ requestId: string; runId: string }> {
  const { requestId, updatedAt } = await createVerifiedRemovalRequest(input)

  const previewRes = await apiRequest(input.request, 'POST', `/api/privacy/requests/${requestId}/actions/preview`, {
    token: input.token,
    data: { action: input.action },
  })
  expect(previewRes.status()).toBe(200)
  const preview = (await readJsonSafe<{ planReference: string; requiresIndependentApproval: boolean }>(previewRes))!
  expect(preview.requiresIndependentApproval).toBe(true)

  const reviewRes = await apiRequest(input.request, 'POST', `/api/privacy/requests/${requestId}/actions/review`, {
    token: input.token,
    headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: updatedAt },
    data: { action: input.action, planReference: preview.planReference },
  })
  expect(reviewRes.status()).toBe(200)
  const reviewed = (await readJsonSafe<{ reviewToken: string; phrase: string; requestVersion: string }>(reviewRes))!

  const confirmRes = await apiRequest(input.request, 'POST', `/api/privacy/requests/${requestId}/actions/confirm`, {
    token: input.token,
    headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: reviewed.requestVersion },
    data: { reviewToken: reviewed.reviewToken, confirmation: reviewed.phrase },
  })
  expect(confirmRes.status()).toBe(202)
  const confirmed = (await readJsonSafe<{ runId?: string; linkedRunStatus?: string }>(confirmRes))!
  const runId = expectId(confirmed.runId, 'Expected linked erasure run ID')
  input.cleanup.unshift(() => cleanupRun(input.request, input.token, runId))
  expect(confirmed.linkedRunStatus).toBe('pending_approval')
  return { requestId, runId }
}

test('TC-PRIVACY-13934: erasure approve, retry, and preview resolve delete permission in the request organization, not caller organization', async ({
  request,
}) => {
  expect(process.env.DATABASE_URL?.trim()).toBeTruthy()
  const superToken = await getAuthToken(request, 'superadmin')
  const cleanup: Cleanup = []

  try {
    const orgA = await createIsolatedErasureOrganization(request, superToken, cleanup)
    const orgBId = await createOrganizationFixture(request, superToken, {
      name: `QA Privacy Org B ${randomUUID()}`,
      tenantId: orgA.tenantId,
    })
    cleanup.unshift(() => deleteOrganizationIfExists(request, superToken, orgBId))
    await requireTwoPersonErasureApproval(orgA.tenantId, cleanup)

    // Requester operates strictly in org B and creates removal requests + linked erasure runs there
    const requesterB = await createMultiRoleUser(
      request,
      superToken,
      {
        tenantId: orgA.tenantId,
        homeOrganizationId: orgBId,
        roleSpecs: [
          {
            features: [
              'privacy.requests.view',
              'privacy.requests.intake',
              'privacy.requests.review',
              'privacy.requests.execute',
              'data_exit.view',
              'data_exit.subject_anonymize',
              'data_exit.subject_delete',
              'customers.people.view',
              'customers.people.manage',
            ],
            organizations: [orgBId],
          },
        ],
      },
      cleanup,
    )

    // Negative actor: logged into org A, holds view/execute/approve in A & B, but erasure mode permissions ONLY in org A
    const orgAOnlyApprover = await createMultiRoleUser(
      request,
      superToken,
      {
        tenantId: orgA.tenantId,
        homeOrganizationId: orgA.id,
        roleSpecs: [
          {
            features: [
              'privacy.requests.view',
              'privacy.requests.execute',
              'data_exit.view',
              'data_exit.subject_erasure_approve',
            ],
            organizations: [orgA.id, orgBId],
          },
          {
            features: ['data_exit.subject_anonymize', 'data_exit.subject_delete'],
            organizations: [orgA.id],
          },
        ],
      },
      cleanup,
    )

    // Positive control actor: logged into org A, holds view/execute/approve in A & B, and erasure mode permissions ONLY in org B
    const orgBApprover = await createMultiRoleUser(
      request,
      superToken,
      {
        tenantId: orgA.tenantId,
        homeOrganizationId: orgA.id,
        roleSpecs: [
          {
            features: [
              'privacy.requests.view',
              'privacy.requests.execute',
              'data_exit.view',
              'data_exit.subject_erasure_approve',
            ],
            organizations: [orgA.id, orgBId],
          },
          {
            features: ['data_exit.subject_anonymize', 'data_exit.subject_delete'],
            organizations: [orgBId],
          },
        ],
      },
      cleanup,
    )

    const createOrgBPerson = async (label: string): Promise<string> => {
      const suffix = randomUUID().replaceAll('-', '').slice(0, 8)
      const id = await createPersonFixture(request, requesterB.token, {
        firstName: label,
        lastName: suffix,
        displayName: `Privacy13934 ${label} ${suffix}`,
        primaryEmail: `qa-prv-13934-${label.toLowerCase()}-${suffix}@example.com`,
      })
      cleanup.unshift(() => deletePersonIfExists(request, requesterB.token, id))
      return id
    }

    // Fixture 1: pending_approval removal request in org B (tests approve — anonymize completes end-to-end without open-case hard_delete blocker)
    const personApprove = await createOrgBPerson('Approve')
    const pending = await admitPendingRemoval({
      request,
      token: requesterB.token,
      organizationId: orgBId,
      personId: personApprove,
      action: 'anonymize',
      cleanup,
    })

    // Fixture 1b: pending_approval hard_delete linked run in org B (specifically exercises data_exit.subject_delete refusal on approve)
    const personHardDelete = await createOrgBPerson('HardDelete')
    const pendingDelete = await admitPendingRemoval({
      request,
      token: requesterB.token,
      organizationId: orgBId,
      personId: personHardDelete,
      action: 'anonymize',
      cleanup,
    })
    await withClient(async (client) => {
      await client.query(`update data_exit_runs set kind = 'subject_delete' where id = $1`, [pendingDelete.runId])
      await client.query(`update privacy_requests set linked_run_action = 'hard_delete' where id = $1`, [pendingDelete.requestId])
    })

    // Fixture 2: verified removal request in org B (tests preview for both hard_delete and anonymize)
    const personPreview = await createOrgBPerson('Preview')
    const previewCase = await createVerifiedRemovalRequest({
      request,
      token: requesterB.token,
      organizationId: orgBId,
      personId: personPreview,
      cleanup,
    })

    // Fixture 3: incomplete erasure linked run in org B (tests retry)
    const personRetry = await createOrgBPerson('Retry')
    const retryCase = await admitPendingRemoval({
      request,
      token: requesterB.token,
      organizationId: orgBId,
      personId: personRetry,
      action: 'anonymize',
      cleanup,
    })
    await withClient(async (client) => {
      await client.query(
        `update data_exit_runs set status = 'incomplete', error_code = 'erasure_incomplete' where id = $1`,
        [retryCase.runId],
      )
      await client.query(
        `update privacy_requests set state = 'attention_required', linked_run_status = 'incomplete' where id = $1`,
        [retryCase.requestId],
      )
      await client.query(
        `update privacy_request_actions set confirmation_state = 'incomplete', linked_run_status = 'incomplete' where request_id = $1`,
        [retryCase.requestId],
      )
    })

    // --- NEGATIVE ASSERTIONS: orgAOnlyApprover (erasure perms only in org A) MUST get 403 on all org B actions ---
    const crossOrgApproveAnonRes = await apiRequest(
      request,
      'POST',
      `/api/privacy/requests/${pending.requestId}/actions/approve`,
      {
        token: orgAOnlyApprover.token,
        data: { runId: pending.runId, approvalProof: 'v1.forged.proof' },
      },
    )
    expect(crossOrgApproveAnonRes.status()).toBe(403)
    expect(await readJsonSafe(crossOrgApproveAnonRes)).toMatchObject({ code: 'approval_forbidden' })
    expect((await getRunDetail(request, requesterB.token, pending.runId)).body?.run).toMatchObject({
      status: 'pending_approval',
      approvedByUserId: null,
    })

    const crossOrgApproveDeleteRes = await apiRequest(
      request,
      'POST',
      `/api/privacy/requests/${pendingDelete.requestId}/actions/approve`,
      {
        token: orgAOnlyApprover.token,
        data: { runId: pendingDelete.runId, approvalProof: 'v1.forged.proof' },
      },
    )
    expect(crossOrgApproveDeleteRes.status()).toBe(403)
    expect(await readJsonSafe(crossOrgApproveDeleteRes)).toMatchObject({ code: 'approval_forbidden' })
    expect((await getRunDetail(request, requesterB.token, pendingDelete.runId)).body?.run).toMatchObject({
      status: 'pending_approval',
      approvedByUserId: null,
    })

    const directApproveRes = await apiRequest(
      request,
      'POST',
      `/api/data_exit/runs/${pendingDelete.runId}/approve`,
      {
        token: orgAOnlyApprover.token,
        data: { freshPlanHash: 'v1.forged.proof', confirmationText: 'PERMANENTLY DELETE 1 SUBJECT' },
      },
    )
    expect([403, 404]).toContain(directApproveRes.status())

    const crossOrgRetryRes = await apiRequest(
      request,
      'POST',
      `/api/privacy/requests/${retryCase.requestId}/actions/retry`,
      {
        token: orgAOnlyApprover.token,
        data: { runId: retryCase.runId },
      },
    )
    expect(crossOrgRetryRes.status()).toBe(403)
    expect(await readJsonSafe(crossOrgRetryRes)).toMatchObject({ code: 'forbidden' })
    expect((await getRunDetail(request, requesterB.token, retryCase.runId)).body?.run).toMatchObject({
      status: 'incomplete',
    })

    const crossOrgPreviewDeleteRes = await apiRequest(
      request,
      'POST',
      `/api/privacy/requests/${previewCase.requestId}/actions/preview`,
      {
        token: orgAOnlyApprover.token,
        data: { action: 'hard_delete' },
      },
    )
    expect(crossOrgPreviewDeleteRes.status()).toBe(403)
    expect(await readJsonSafe(crossOrgPreviewDeleteRes)).toMatchObject({
      code: 'forbidden',
      missingFeature: 'data_exit.subject_delete',
    })

    const crossOrgPreviewAnonRes = await apiRequest(
      request,
      'POST',
      `/api/privacy/requests/${previewCase.requestId}/actions/preview`,
      {
        token: orgAOnlyApprover.token,
        data: { action: 'anonymize' },
      },
    )
    expect(crossOrgPreviewAnonRes.status()).toBe(403)
    expect(await readJsonSafe(crossOrgPreviewAnonRes)).toMatchObject({
      code: 'forbidden',
      missingFeature: 'data_exit.subject_anonymize',
    })

    // --- POSITIVE CONTROLS: orgBApprover (session in org A, erasure perms in org B) succeeds on preview, approve, and retry ---
    const allowedPreviewDeleteRes = await apiRequest(
      request,
      'POST',
      `/api/privacy/requests/${previewCase.requestId}/actions/preview`,
      {
        token: orgBApprover.token,
        data: { action: 'hard_delete' },
      },
    )
    expect(allowedPreviewDeleteRes.status()).toBe(200)
    expect(await readJsonSafe(allowedPreviewDeleteRes)).toMatchObject({
      action: 'hard_delete',
      scope: { tenantId: orgA.tenantId, organizationId: orgBId },
    })

    const allowedPreviewAnonRes = await apiRequest(
      request,
      'POST',
      `/api/privacy/requests/${previewCase.requestId}/actions/preview`,
      {
        token: orgBApprover.token,
        data: { action: 'anonymize' },
      },
    )
    expect(allowedPreviewAnonRes.status()).toBe(200)
    expect(await readJsonSafe(allowedPreviewAnonRes)).toMatchObject({
      action: 'anonymize',
      scope: { tenantId: orgA.tenantId, organizationId: orgBId },
    })

    const approverPreviewRes = await apiRequest(
      request,
      'POST',
      `/api/data_exit/runs/${pending.runId}/approval-preview`,
      { token: orgBApprover.token, data: {} },
    )
    expect(approverPreviewRes.status()).toBe(200)
    const approverPreview = (await readJsonSafe<{ planHash: string }>(approverPreviewRes))!

    const allowedApproveRes = await apiRequest(
      request,
      'POST',
      `/api/privacy/requests/${pending.requestId}/actions/approve`,
      {
        token: orgBApprover.token,
        data: { runId: pending.runId, approvalProof: approverPreview.planHash },
      },
    )
    expect(allowedApproveRes.status()).toBe(200)
    await drainIntegrationQueue('data-exit-run')
    expect((await getRunDetail(request, requesterB.token, pending.runId)).body?.run).toMatchObject({
      status: 'completed',
      approvedByUserId: orgBApprover.userId,
    })

    const allowedRetryRes = await apiRequest(
      request,
      'POST',
      `/api/privacy/requests/${retryCase.requestId}/actions/retry`,
      {
        token: orgBApprover.token,
        data: { runId: retryCase.runId },
      },
    )
    expect(allowedRetryRes.status()).toBe(200)
    await drainIntegrationQueue('data-exit-run')
    expect((await getRunDetail(request, requesterB.token, retryCase.runId)).body?.run).toMatchObject({
      status: 'completed',
    })
  } finally {
    await removeFixtures(cleanup)
  }
})
