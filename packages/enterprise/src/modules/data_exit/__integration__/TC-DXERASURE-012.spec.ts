import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createPersonFixture, deletePersonIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  cleanupRun, createIsolatedErasureOrganization, createScopedUser, getRunDetail, removeFixtures,
  requireTwoPersonErasureApproval,
} from './helpers/dataExit'

export const integrationMeta = {
  dependsOnModules: ['data_exit', 'customers', 'configs', 'auth'],
}

test('TC-DXERASURE-012: a distinct approver can reject an erasure without applying it', async ({ request }) => {
  expect(process.env.DATABASE_URL?.trim()).toBeTruthy()
  const superToken = await getAuthToken(request, 'superadmin')
  const cleanup: Array<() => Promise<unknown>> = []

  try {
    const org = await createIsolatedErasureOrganization(request, superToken, cleanup)
    await requireTwoPersonErasureApproval(org.tenantId, cleanup)
    const approvalFeatures = ['data_exit.view', 'data_exit.subject_anonymize', 'data_exit.subject_erasure_approve']
    const requester = await createScopedUser(request, superToken, org, [
      ...approvalFeatures, 'customers.people.view', 'customers.people.manage',
    ], cleanup)
    const approver = await createScopedUser(request, superToken, org, approvalFeatures, cleanup)
    const suffix = randomUUID()
    const email = `qa-rejection-${suffix}@example.com`
    const personId = await createPersonFixture(request, requester, {
      firstName: 'Reject',
      lastName: 'Subject',
      displayName: `Reject Subject ${suffix}`,
      primaryEmail: email,
    })
    cleanup.unshift(() => deletePersonIfExists(request, requester, personId))

    const erasurePath = '/api/data_exit/subjects/erasure'
    const data = {
      organizationId: org.id,
      mode: 'anonymize',
      target: {
        subjects: [{ kind: 'customers:person', id: personId }],
        verifiedIdentifiers: [{ kind: 'email', value: email }],
      },
    }
    const preview = await apiRequest(request, 'POST', `${erasurePath}/preview`, { token: requester, data })
    expect(preview.status()).toBe(200)
    const plan = await readJsonSafe<{ canApply: boolean; planHash: string; confirmationPhrase: string }>(preview)
    expect(plan).toMatchObject({ canApply: true })
    const submit = await apiRequest(request, 'POST', erasurePath, {
      token: requester,
      data: { ...data, planHash: plan!.planHash, confirmationText: plan!.confirmationPhrase },
    })
    expect(submit.status()).toBe(202)
    const submitted = await readJsonSafe<{ runId: string; status: string }>(submit)
    const runId = expectId(submitted?.runId, 'Expected requested erasure run ID')
    cleanup.unshift(() => cleanupRun(request, requester, runId))
    expect(submitted?.status).toBe('pending_approval')

    const rejectPath = `/api/data_exit/runs/${runId}/reject`
    const rejection = { reasonCode: 'wrong_subject' }
    const selfRejected = await apiRequest(request, 'POST', rejectPath, { token: requester, data: rejection })
    expect(selfRejected.status()).toBe(403)
    expect(await readJsonSafe(selfRejected)).toMatchObject({ code: 'self_approval_forbidden' })
    expect((await getRunDetail(request, requester, runId)).body?.run).toMatchObject({
      status: 'pending_approval',
      rejectedByUserId: null,
      rejectedAt: null,
      approvalExpiresAt: expect.any(String),
      domainEffectsCommitted: false,
    })

    const rejected = await apiRequest(request, 'POST', rejectPath, { token: approver, data: rejection })
    expect(rejected.status()).toBe(200)
    expect(await readJsonSafe(rejected)).toEqual({ runId, status: 'cancelled' })
    const detail = await getRunDetail(request, approver, runId)
    expect(detail.status).toBe(200)
    expect(detail.body?.run).toMatchObject({
      status: 'cancelled',
      requestedByUserId: getTokenScope(requester).userId,
      rejectedByUserId: getTokenScope(approver).userId,
      rejectedAt: expect.any(String),
      finishedAt: expect.any(String),
      approvalExpiresAt: null,
      approvedByUserId: null,
      errorCode: rejection.reasonCode,
      domainEffectsCommitted: false,
      hasCertificate: false,
    })
    const repeated = await apiRequest(request, 'POST', rejectPath, { token: approver, data: rejection })
    expect(repeated.status()).toBe(409)
    expect(await readJsonSafe(repeated)).toMatchObject({ code: 'not_pending_approval' })

    const subject = await withClient((client) => client.query<{
      anonymized_at: Date | null
      deleted_at: Date | null
    }>(
      'select anonymized_at, deleted_at from customer_entities where id = $1 and tenant_id = $2 and organization_id = $3',
      [personId, org.tenantId, org.id],
    ))
    expect(subject.rows).toEqual([{ anonymized_at: null, deleted_at: null }])
  } finally {
    await removeFixtures(cleanup)
  }
})
