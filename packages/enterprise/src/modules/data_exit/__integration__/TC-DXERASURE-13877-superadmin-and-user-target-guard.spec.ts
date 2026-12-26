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
import {
  cleanupRun,
  createIsolatedErasureOrganization,
  getRunDetail,
  removeFixtures,
  requireTwoPersonErasureApproval,
} from './helpers/dataExit'

export const integrationMeta = {
  dependsOnModules: ['data_exit', 'configs', 'auth'],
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
    name: `qa-sa-13877-${randomUUID().slice(0, 12)}`,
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
): Promise<{ userId: string; roleId: string; token: string }> {
  const roleName = `qa-dx-13877-${randomUUID().slice(0, 12)}`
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

test('TC-DXERASURE-13877: org admin gets 403 erasing superadmin or out-of-org/org-less users across preview, submit, approve, and retry while valid controls succeed', async ({
  request,
}) => {
  expect(process.env.DATABASE_URL?.trim()).toBeTruthy()
  const superToken = await getAuthToken(request, 'superadmin')
  const cleanup: Cleanup = []

  try {
    const orgA = await createIsolatedErasureOrganization(request, superToken, cleanup)
    const orgBId = await createOrganizationFixture(request, superToken, {
      name: `QA Data Exit Org B ${randomUUID()}`,
      tenantId: orgA.tenantId,
    })
    cleanup.unshift(() => deleteOrganizationIfExists(request, superToken, orgBId))

    const orgAdminFeatures = [
      'data_exit.view',
      'data_exit.subject_anonymize',
      'data_exit.subject_delete',
      'data_exit.subject_erasure_approve',
      'auth.users.view',
      'auth.users.delete',
    ]
    const orgAdmin = await createOrgAdminActor(request, superToken, orgA, orgAdminFeatures, cleanup)

    // Disposable superadmin in orgA (and a second superadmin so two-person approval can also be tested)
    const superAdminRoleId = await createSuperAdminRoleFixture(request, superToken, orgA.tenantId, cleanup)
    const targetSuperAdminEmail = `qa-13877-sa-target-${randomUUID().slice(0, 8)}@example.com`
    const targetSuperAdminPassword = `Aa123!${randomUUID()}`
    const targetSuperAdminId = await createUserFixture(request, superToken, {
      email: targetSuperAdminEmail,
      password: targetSuperAdminPassword,
      organizationId: orgA.id,
      roles: [superAdminRoleId],
    })
    cleanup.unshift(() => deleteUserIfExists(request, superToken, targetSuperAdminId))

    const secondSuperAdminEmail = `qa-13877-sa-approver-${randomUUID().slice(0, 8)}@example.com`
    const secondSuperAdminPassword = `Aa123!${randomUUID()}`
    const secondSuperAdminId = await createUserFixture(request, superToken, {
      email: secondSuperAdminEmail,
      password: secondSuperAdminPassword,
      organizationId: orgA.id,
      roles: [superAdminRoleId],
    })
    cleanup.unshift(() => deleteUserIfExists(request, superToken, secondSuperAdminId))
    const secondSuperToken = await getAuthToken(request, secondSuperAdminEmail, secondSuperAdminPassword)

    // Regular non-superadmin users: in orgA, in orgB, and org-less tenant-wide (organization_id = null)
    const basicRoleId = await createRoleFixture(request, superToken, {
      name: `qa-13877-basic-${randomUUID().slice(0, 12)}`,
      tenantId: orgA.tenantId,
    })
    cleanup.unshift(() => deleteRoleIfExists(request, superToken, basicRoleId))

    const inOrgUserId = await createUserFixture(request, superToken, {
      email: `qa-13877-orga-${randomUUID().slice(0, 8)}@example.com`,
      password: `Aa123!${randomUUID()}`,
      organizationId: orgA.id,
      roles: [basicRoleId],
    })
    cleanup.unshift(() => deleteUserIfExists(request, superToken, inOrgUserId))

    const otherOrgUserId = await createUserFixture(request, superToken, {
      email: `qa-13877-orgb-${randomUUID().slice(0, 8)}@example.com`,
      password: `Aa123!${randomUUID()}`,
      organizationId: orgBId,
      roles: [basicRoleId],
    })
    cleanup.unshift(() => deleteUserIfExists(request, superToken, otherOrgUserId))

    const orglessUserId = await createUserFixture(request, superToken, {
      email: `qa-13877-orgless-${randomUUID().slice(0, 8)}@example.com`,
      password: `Aa123!${randomUUID()}`,
      organizationId: orgA.id,
      roles: [basicRoleId],
    })
    cleanup.unshift(() => deleteUserIfExists(request, superToken, orglessUserId))
    await withClient((client) =>
      client.query('update users set organization_id = null where id = $1', [orglessUserId]),
    )

    // 1. Control: DELETE /api/auth/users?id=<superadmin> returns 403
    const controlDeleteRes = await apiRequest(request, 'DELETE', `/api/auth/users?id=${targetSuperAdminId}`, {
      token: orgAdmin.token,
    })
    expect(controlDeleteRes.status()).toBe(403)
    expect((await readJsonSafe<{ error?: string }>(controlDeleteRes))?.error).toMatch(
      /Only super administrators can modify super administrator accounts/i,
    )

    // 2. Org admin gets 403 on preview, submit, batch preview, and batch submit for superadmin, other-org, and org-less users
    for (const targetId of [targetSuperAdminId, otherOrgUserId, orglessUserId]) {
      for (const mode of ['anonymize', 'hard_delete'] as const) {
        const previewRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure/preview', {
          token: orgAdmin.token,
          data: {
            organizationId: orgA.id,
            mode,
            target: { subjects: [{ kind: 'auth:user', id: targetId }] },
          },
        })
        expect(previewRes.status()).toBe(403)

        const submitRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure', {
          token: orgAdmin.token,
          data: {
            organizationId: orgA.id,
            mode,
            target: { subjects: [{ kind: 'auth:user', id: targetId }] },
            planHash: 'v1.forged.sig',
            confirmationText: mode === 'hard_delete' ? 'PERMANENTLY DELETE 1 SUBJECT' : 'ANONYMIZE 1 SUBJECT',
          },
        })
        expect(submitRes.status()).toBe(403)
      }

      const batchPreviewRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure/batch/preview', {
        token: orgAdmin.token,
        data: {
          organizationId: orgA.id,
          mode: 'anonymize',
          subjects: [
            { kind: 'auth:user', id: inOrgUserId },
            { kind: 'auth:user', id: targetId },
          ],
        },
      })
      expect(batchPreviewRes.status()).toBe(403)

      const batchSubmitRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure/batch', {
        token: orgAdmin.token,
        data: {
          organizationId: orgA.id,
          mode: 'anonymize',
          subjects: [
            { kind: 'auth:user', id: inOrgUserId },
            { kind: 'auth:user', id: targetId },
          ],
          planHash: 'v1.forged.sig',
          confirmationText: 'ANONYMIZE 2 SUBJECTS',
        },
      })
      expect(batchSubmitRes.status()).toBe(403)
    }

    // 3. Organization-scoped erasure run by superadmin does NOT match organizationId:null user
    const orgScopedOrglessPreviewRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure/preview', {
      token: superToken,
      data: {
        tenantId: orgA.tenantId,
        organizationId: orgA.id,
        mode: 'anonymize',
        target: { subjects: [{ kind: 'auth:user', id: orglessUserId }] },
      },
    })
    expect(orgScopedOrglessPreviewRes.status()).toBe(200)
    const orgScopedOrglessPreview = await readJsonSafe<{
      classes: Array<{ classId: string; status: string; anonymized: number; deleted: number }>
    }>(orgScopedOrglessPreviewRes)
    const authClass = orgScopedOrglessPreview?.classes.find((entry) => entry.classId === 'auth.users')
    expect(authClass).toMatchObject({ status: 'zero_match', anonymized: 0, deleted: 0 })

    // 4. Valid control: org admin CAN preview & anonymize an in-org non-superadmin user
    const validOrgPreviewRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure/preview', {
      token: orgAdmin.token,
      data: {
        organizationId: orgA.id,
        mode: 'anonymize',
        target: { subjects: [{ kind: 'auth:user', id: inOrgUserId }] },
      },
    })
    expect(validOrgPreviewRes.status()).toBe(200)
    const validOrgPreview = (await readJsonSafe<{ planHash: string; confirmationPhrase: string; canApply: boolean }>(
      validOrgPreviewRes,
    ))!
    expect(validOrgPreview.canApply).toBe(true)

    const validOrgSubmitRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure', {
      token: orgAdmin.token,
      data: {
        organizationId: orgA.id,
        mode: 'anonymize',
        target: { subjects: [{ kind: 'auth:user', id: inOrgUserId }] },
        planHash: validOrgPreview.planHash,
        confirmationText: validOrgPreview.confirmationPhrase,
      },
    })
    expect(validOrgSubmitRes.status()).toBe(202)
    const validOrgRunId = expectId(
      (await readJsonSafe<{ runId?: string }>(validOrgSubmitRes))?.runId,
      'Expected valid org admin erasure run ID',
    )
    cleanup.unshift(() => cleanupRun(request, superToken, validOrgRunId))
    await drainIntegrationQueue('data-exit-run')
    expect((await getRunDetail(request, superToken, validOrgRunId)).body?.run.status).toBe('completed')

    // 5. Two-person approval & retry: superadmin submits pending erasure of targetSuperAdminId in orgA,
    //    org admin gets 403 on approval-preview, approve, and retry; second superadmin succeeds.
    await requireTwoPersonErasureApproval(orgA.tenantId, cleanup)

    const saPreviewRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure/preview', {
      token: superToken,
      data: {
        tenantId: orgA.tenantId,
        organizationId: orgA.id,
        mode: 'anonymize',
        target: { subjects: [{ kind: 'auth:user', id: targetSuperAdminId }] },
      },
    })
    expect(saPreviewRes.status()).toBe(200)
    const saPreview = (await readJsonSafe<{ planHash: string; confirmationPhrase: string; canApply: boolean }>(
      saPreviewRes,
    ))!
    expect(saPreview.canApply).toBe(true)

    const saSubmitRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure', {
      token: superToken,
      data: {
        tenantId: orgA.tenantId,
        organizationId: orgA.id,
        mode: 'anonymize',
        target: { subjects: [{ kind: 'auth:user', id: targetSuperAdminId }] },
        planHash: saPreview.planHash,
        confirmationText: saPreview.confirmationPhrase,
      },
    })
    expect(saSubmitRes.status()).toBe(202)
    const saRunId = expectId(
      (await readJsonSafe<{ runId?: string }>(saSubmitRes))?.runId,
      'Expected superadmin erasure run ID',
    )
    cleanup.unshift(() => cleanupRun(request, superToken, saRunId))

    // Org admin cannot approval-preview or approve the pending superadmin erasure run
    const orgApprovalPreviewRes = await apiRequest(
      request,
      'POST',
      `/api/data_exit/runs/${saRunId}/approval-preview`,
      { token: orgAdmin.token, data: {} },
    )
    expect(orgApprovalPreviewRes.status()).toBe(403)

    const orgApproveRes = await apiRequest(request, 'POST', `/api/data_exit/runs/${saRunId}/approve`, {
      token: orgAdmin.token,
      data: { freshPlanHash: saPreview.planHash, confirmationText: saPreview.confirmationPhrase },
    })
    expect(orgApproveRes.status()).toBe(403)

    // Simulate incomplete state and verify org admin cannot retry the superadmin erasure run either
    await withClient((client) =>
      client.query("update data_exit_runs set status = 'incomplete' where id = $1", [saRunId]),
    )
    const orgRetryRes = await apiRequest(request, 'POST', `/api/data_exit/runs/${saRunId}/retry`, {
      token: orgAdmin.token,
      data: {},
    })
    expect(orgRetryRes.status()).toBe(403)

    // Restore pending_approval and verify a second superadmin CAN preview & approve
    await withClient((client) =>
      client.query("update data_exit_runs set status = 'pending_approval' where id = $1", [saRunId]),
    )
    const secondSaApprovalPreviewRes = await apiRequest(
      request,
      'POST',
      `/api/data_exit/runs/${saRunId}/approval-preview`,
      { token: secondSuperToken, data: {} },
    )
    expect(secondSaApprovalPreviewRes.status()).toBe(200)
    const secondSaApprovalPreview = (await readJsonSafe<{ planHash: string; confirmationPhrase: string }>(
      secondSaApprovalPreviewRes,
    ))!

    const secondSaApproveRes = await apiRequest(request, 'POST', `/api/data_exit/runs/${saRunId}/approve`, {
      token: secondSuperToken,
      data: {
        freshPlanHash: secondSaApprovalPreview.planHash,
        confirmationText: secondSaApprovalPreview.confirmationPhrase,
      },
    })
    expect(secondSaApproveRes.status()).toBe(202)
    await drainIntegrationQueue('data-exit-run')
    expect((await getRunDetail(request, superToken, saRunId)).body?.run.status).toBe('completed')

    // Target superadmin account was anonymized only by authorized superadmins, never by org admin
    const targetRow = await withClient((client) =>
      client.query<{ anonymized_at: Date | null }>(
        'select anonymized_at from users where id = $1',
        [targetSuperAdminId],
      ),
    )
    expect(targetRow.rows[0]?.anonymized_at).not.toBeNull()

    // Ensure other-org and org-less targets remain completely untouched
    const untouchedRows = await withClient((client) =>
      client.query<{ id: string; anonymized_at: Date | null; deleted_at: Date | null }>(
        'select id, anonymized_at, deleted_at from users where id = any($1::uuid[])',
        [[otherOrgUserId, orglessUserId]],
      ),
    )
    for (const row of untouchedRows.rows) {
      expect(row.anonymized_at).toBeNull()
      expect(row.deleted_at).toBeNull()
    }
  } finally {
    await removeFixtures(cleanup)
  }
})
