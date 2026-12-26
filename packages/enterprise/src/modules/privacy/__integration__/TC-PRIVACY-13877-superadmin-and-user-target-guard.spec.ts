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
  dependsOnModules: ['privacy', 'data_exit', 'configs', 'auth'],
}

test.describe.configure({ timeout: 120_000 })

type Cleanup = Array<() => Promise<unknown>>

async function createSuperAdminRoleFixture(
  request: APIRequestContext,
  superToken: string,
  tenantId: string,
  cleanup: Cleanup,
): Promise<string> {
  const roleId = await createRoleFixture(request, superToken, {
    name: `qa-prv-sa-13877-${randomUUID().slice(0, 12)}`,
    tenantId,
  })
  cleanup.unshift(() => deleteRoleIfExists(request, superToken, roleId))
  const aclRes = await apiRequest(request, 'PUT', '/api/auth/roles/acl', {
    token: superToken,
    data: { roleId, tenantId, isSuperAdmin: true, features: ['*'], organizations: null },
  })
  expect(aclRes.status()).toBe(200)
  return roleId
}

async function createOrgAdminActor(
  request: APIRequestContext,
  superToken: string,
  org: { id: string; tenantId: string },
  features: string[],
  cleanup: Cleanup,
) {
  const roleName = `qa-prv-13877-${randomUUID().slice(0, 12)}`
  const email = `${roleName}@example.com`
  const password = `Aa123!${randomUUID()}`
  const roleId = await createRoleFixture(request, superToken, { name: roleName, tenantId: org.tenantId })
  cleanup.unshift(() => deleteRoleIfExists(request, superToken, roleId))
  await setRoleAclFeatures(request, superToken, { roleId, features, organizations: [org.id] })
  const userId = await createUserFixture(request, superToken, {
    email,
    password,
    organizationId: org.id,
    roles: [roleId],
  })
  cleanup.unshift(() => deleteUserIfExists(request, superToken, userId))
  const token = await getAuthToken(request, email, password)
  return { userId, roleId, token }
}

async function createVerifiedPrivacyRemovalRequest(input: {
  request: APIRequestContext
  token: string
  tenantId?: string
  organizationId: string
  targetUserId: string
  cleanup: Cleanup
}): Promise<{ requestId: string; updatedAt: string }> {
  const reference = randomUUID()
  const intakeRes = await apiRequest(input.request, 'POST', '/api/privacy/requests', {
    token: input.token,
    headers: { 'Idempotency-Key': reference },
    data: {
      ...(input.tenantId ? { tenantId: input.tenantId } : {}),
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
      subjectRef: { kind: 'auth:user', id: input.targetUserId },
      verificationMethod: 'controller_attestation',
    },
  })
  expect(verifyRes.status()).toBe(200)
  const verified = (await readJsonSafe<{ updatedAt: string }>(verifyRes))!
  return { requestId, updatedAt: verified.updatedAt }
}

test('TC-PRIVACY-13877: privacy module erasure returns 403 for org admin targeting superadmin or org-less/out-of-org user across preview, confirm, approve, and retry', async ({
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

    const sharedFeatures = [
      'privacy.requests.view',
      'privacy.requests.intake',
      'privacy.requests.review',
      'privacy.requests.execute',
      'data_exit.view',
      'data_exit.subject_anonymize',
      'data_exit.subject_delete',
      'data_exit.subject_erasure_approve',
      'auth.users.delete',
    ]
    const orgAdmin = await createOrgAdminActor(request, superToken, orgA, sharedFeatures, cleanup)

    const superAdminRoleId = await createSuperAdminRoleFixture(request, superToken, orgA.tenantId, cleanup)
    const targetSuperAdminId = await createUserFixture(request, superToken, {
      email: `qa-prv-13877-sa-${randomUUID().slice(0, 8)}@example.com`,
      password: `Aa123!${randomUUID()}`,
      organizationId: orgA.id,
      roles: [superAdminRoleId],
    })
    cleanup.unshift(() => deleteUserIfExists(request, superToken, targetSuperAdminId))

    const secondSuperEmail = `qa-prv-13877-sa2-${randomUUID().slice(0, 8)}@example.com`
    const secondSuperPassword = `Aa123!${randomUUID()}`
    const secondSuperId = await createUserFixture(request, superToken, {
      email: secondSuperEmail,
      password: secondSuperPassword,
      organizationId: orgA.id,
      roles: [superAdminRoleId],
    })
    cleanup.unshift(() => deleteUserIfExists(request, superToken, secondSuperId))
    const secondSuperToken = await getAuthToken(request, secondSuperEmail, secondSuperPassword)

    const basicRoleId = await createRoleFixture(request, superToken, {
      name: `qa-prv-13877-basic-${randomUUID().slice(0, 12)}`,
      tenantId: orgA.tenantId,
    })
    cleanup.unshift(() => deleteRoleIfExists(request, superToken, basicRoleId))

    const inOrgUserId = await createUserFixture(request, superToken, {
      email: `qa-prv-13877-orga-${randomUUID().slice(0, 8)}@example.com`,
      password: `Aa123!${randomUUID()}`,
      organizationId: orgA.id,
      roles: [basicRoleId],
    })
    cleanup.unshift(() => deleteUserIfExists(request, superToken, inOrgUserId))

    const promotedAfterReviewUserId = await createUserFixture(request, superToken, {
      email: `qa-prv-13877-promoted-${randomUUID().slice(0, 8)}@example.com`,
      password: `Aa123!${randomUUID()}`,
      organizationId: orgA.id,
      roles: [basicRoleId],
    })
    cleanup.unshift(() => deleteUserIfExists(request, superToken, promotedAfterReviewUserId))

    const orglessUserId = await createUserFixture(request, superToken, {
      email: `qa-prv-13877-orgless-${randomUUID().slice(0, 8)}@example.com`,
      password: `Aa123!${randomUUID()}`,
      organizationId: orgA.id,
      roles: [basicRoleId],
    })
    cleanup.unshift(() => deleteUserIfExists(request, superToken, orglessUserId))
    await withClient((client) =>
      client.query('update users set organization_id = null where id = $1', [orglessUserId]),
    )

    const movedToOrgBUserId = await createUserFixture(request, superToken, {
      email: `qa-prv-13877-orgb-${randomUUID().slice(0, 8)}@example.com`,
      password: `Aa123!${randomUUID()}`,
      organizationId: orgA.id,
      roles: [basicRoleId],
    })
    cleanup.unshift(() => deleteUserIfExists(request, superToken, movedToOrgBUserId))

    // 1. Privacy preview for superadmin in orgA returns 403 for org admin
    const superAdminReq = await createVerifiedPrivacyRemovalRequest({
      request,
      token: orgAdmin.token,
      organizationId: orgA.id,
      targetUserId: targetSuperAdminId,
      cleanup,
    })
    for (const action of ['anonymize', 'hard_delete'] as const) {
      const previewRes = await apiRequest(
        request,
        'POST',
        `/api/privacy/requests/${superAdminReq.requestId}/actions/preview`,
        { token: orgAdmin.token, data: { action } },
      )
      expect(previewRes.status()).toBe(403)
    }

    // 2. Privacy preview for org-less user returns 403 for org admin
    const orglessReq = await createVerifiedPrivacyRemovalRequest({
      request,
      token: orgAdmin.token,
      organizationId: orgA.id,
      targetUserId: orglessUserId,
      cleanup,
    })
    const orglessPreviewRes = await apiRequest(
      request,
      'POST',
      `/api/privacy/requests/${orglessReq.requestId}/actions/preview`,
      { token: orgAdmin.token, data: { action: 'anonymize' } },
    )
    expect(orglessPreviewRes.status()).toBe(403)

    // 2b. Privacy preview for a user moved outside caller's organizations (orgB) returns 403 for org admin
    const movedReq = await createVerifiedPrivacyRemovalRequest({
      request,
      token: orgAdmin.token,
      organizationId: orgA.id,
      targetUserId: movedToOrgBUserId,
      cleanup,
    })
    await withClient((client) =>
      client.query('update users set organization_id = $1 where id = $2', [orgBId, movedToOrgBUserId]),
    )
    const movedPreviewRes = await apiRequest(
      request,
      'POST',
      `/api/privacy/requests/${movedReq.requestId}/actions/preview`,
      { token: orgAdmin.token, data: { action: 'anonymize' } },
    )
    expect(movedPreviewRes.status()).toBe(403)

    // 3. Target promoted to superadmin AFTER preview + review -> confirm returns 403 and creates no run
    const promotedReq = await createVerifiedPrivacyRemovalRequest({
      request,
      token: orgAdmin.token,
      organizationId: orgA.id,
      targetUserId: promotedAfterReviewUserId,
      cleanup,
    })
    const prePromoPreviewRes = await apiRequest(
      request,
      'POST',
      `/api/privacy/requests/${promotedReq.requestId}/actions/preview`,
      { token: orgAdmin.token, data: { action: 'anonymize' } },
    )
    expect(prePromoPreviewRes.status()).toBe(200)
    const prePromoPreview = (await readJsonSafe<{ planReference: string }>(prePromoPreviewRes))!

    const prePromoReviewRes = await apiRequest(
      request,
      'POST',
      `/api/privacy/requests/${promotedReq.requestId}/actions/review`,
      {
        token: orgAdmin.token,
        headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: promotedReq.updatedAt },
        data: { action: 'anonymize', planReference: prePromoPreview.planReference },
      },
    )
    expect(prePromoReviewRes.status()).toBe(200)
    const prePromoReview = (await readJsonSafe<{ reviewToken: string; phrase: string; requestVersion: string }>(
      prePromoReviewRes,
    ))!

    // Promote user to superadmin before org admin confirms
    const grantSaRes = await apiRequest(request, 'PUT', '/api/auth/users/acl', {
      token: superToken,
      data: {
        userId: promotedAfterReviewUserId,
        tenantId: orgA.tenantId,
        isSuperAdmin: true,
        features: ['*'],
        organizations: null,
      },
    })
    expect(grantSaRes.status()).toBe(200)

    const postPromoConfirmRes = await apiRequest(
      request,
      'POST',
      `/api/privacy/requests/${promotedReq.requestId}/actions/confirm`,
      {
        token: orgAdmin.token,
        headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: prePromoReview.requestVersion },
        data: { reviewToken: prePromoReview.reviewToken, confirmation: prePromoReview.phrase },
      },
    )
    expect(postPromoConfirmRes.status()).toBe(403)

    // 4. Valid control: org admin completes privacy anonymization for an in-org non-superadmin user
    const validReq = await createVerifiedPrivacyRemovalRequest({
      request,
      token: orgAdmin.token,
      organizationId: orgA.id,
      targetUserId: inOrgUserId,
      cleanup,
    })
    const validPreviewRes = await apiRequest(
      request,
      'POST',
      `/api/privacy/requests/${validReq.requestId}/actions/preview`,
      { token: orgAdmin.token, data: { action: 'anonymize' } },
    )
    expect(validPreviewRes.status()).toBe(200)
    const validPreview = (await readJsonSafe<{ planReference: string }>(validPreviewRes))!

    const validReviewRes = await apiRequest(
      request,
      'POST',
      `/api/privacy/requests/${validReq.requestId}/actions/review`,
      {
        token: orgAdmin.token,
        headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: validReq.updatedAt },
        data: { action: 'anonymize', planReference: validPreview.planReference },
      },
    )
    expect(validReviewRes.status()).toBe(200)
    const validReview = (await readJsonSafe<{ reviewToken: string; phrase: string; requestVersion: string }>(
      validReviewRes,
    ))!

    const validConfirmRes = await apiRequest(
      request,
      'POST',
      `/api/privacy/requests/${validReq.requestId}/actions/confirm`,
      {
        token: orgAdmin.token,
        headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: validReview.requestVersion },
        data: { reviewToken: validReview.reviewToken, confirmation: validReview.phrase },
      },
    )
    expect(validConfirmRes.status()).toBe(202)
    const validRunId = expectId(
      (await readJsonSafe<{ runId?: string }>(validConfirmRes))?.runId,
      'Expected valid privacy erasure run ID',
    )
    cleanup.unshift(() => cleanupRun(request, superToken, validRunId))
    await drainIntegrationQueue('data-exit-run')
    expect((await getRunDetail(request, superToken, validRunId)).body?.run.status).toBe('completed')

    // 5. Approve & retry parity in privacy module: superadmin submits pending removal of targetSuperAdminId,
    //    org admin gets 403 on /actions/approve and /actions/retry, second superadmin approves cleanly
    await requireTwoPersonErasureApproval(orgA.tenantId, cleanup)

    const saPreviewRes = await apiRequest(
      request,
      'POST',
      `/api/privacy/requests/${superAdminReq.requestId}/actions/preview`,
      { token: superToken, data: { action: 'anonymize' } },
    )
    expect(saPreviewRes.status()).toBe(200)
    const saPreview = (await readJsonSafe<{ planReference: string }>(saPreviewRes))!

    const saReviewRes = await apiRequest(
      request,
      'POST',
      `/api/privacy/requests/${superAdminReq.requestId}/actions/review`,
      {
        token: superToken,
        headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: superAdminReq.updatedAt },
        data: { action: 'anonymize', planReference: saPreview.planReference },
      },
    )
    expect(saReviewRes.status()).toBe(200)
    const saReview = (await readJsonSafe<{ reviewToken: string; phrase: string; requestVersion: string }>(
      saReviewRes,
    ))!

    const saConfirmRes = await apiRequest(
      request,
      'POST',
      `/api/privacy/requests/${superAdminReq.requestId}/actions/confirm`,
      {
        token: superToken,
        headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: saReview.requestVersion },
        data: { reviewToken: saReview.reviewToken, confirmation: saReview.phrase },
      },
    )
    expect(saConfirmRes.status()).toBe(202)
    const saRunId = expectId(
      (await readJsonSafe<{ runId?: string }>(saConfirmRes))?.runId,
      'Expected superadmin privacy erasure run ID',
    )
    cleanup.unshift(() => cleanupRun(request, superToken, saRunId))

    // Org admin cannot approve linked superadmin erasure run
    const orgApproveRes = await apiRequest(
      request,
      'POST',
      `/api/privacy/requests/${superAdminReq.requestId}/actions/approve`,
      { token: orgAdmin.token, data: { runId: saRunId, approvalProof: 'v1.any.proof' } },
    )
    expect(orgApproveRes.status()).toBe(403)
    expect(await readJsonSafe(orgApproveRes)).toMatchObject({ code: 'approval_forbidden' })

    // Simulate incomplete linked run and verify org admin cannot retry it through privacy module either
    await withClient(async (client) => {
      await client.query("update data_exit_runs set status = 'incomplete' where id = $1", [saRunId])
      await client.query("update privacy_requests set linked_run_status = 'incomplete' where id = $1", [
        superAdminReq.requestId,
      ])
    })
    const orgRetryRes = await apiRequest(
      request,
      'POST',
      `/api/privacy/requests/${superAdminReq.requestId}/actions/retry`,
      { token: orgAdmin.token, data: { runId: saRunId } },
    )
    expect(orgRetryRes.status()).toBe(403)
    expect(await readJsonSafe(orgRetryRes)).toMatchObject({ code: 'forbidden' })

    // Restore pending_approval and verify second superadmin approves cleanly through privacy module
    await withClient(async (client) => {
      await client.query("update data_exit_runs set status = 'pending_approval' where id = $1", [saRunId])
      await client.query("update privacy_requests set linked_run_status = 'pending_approval' where id = $1", [
        superAdminReq.requestId,
      ])
    })
    const secondSaPreviewRes = await apiRequest(
      request,
      'POST',
      `/api/data_exit/runs/${saRunId}/approval-preview`,
      { token: secondSuperToken, data: {} },
    )
    expect(secondSaPreviewRes.status()).toBe(200)
    const secondSaPreview = (await readJsonSafe<{ planHash: string }>(secondSaPreviewRes))!

    const secondSaApproveRes = await apiRequest(
      request,
      'POST',
      `/api/privacy/requests/${superAdminReq.requestId}/actions/approve`,
      { token: secondSuperToken, data: { runId: saRunId, approvalProof: secondSaPreview.planHash } },
    )
    expect(secondSaApproveRes.status()).toBe(200)
    await drainIntegrationQueue('data-exit-run')
    expect((await getRunDetail(request, superToken, saRunId)).body?.run.status).toBe('completed')
  } finally {
    await removeFixtures(cleanup)
  }
})
