import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteUserIfExists,
  setUserAclVisibility,
} from '@open-mercato/core/helpers/integration/authFixtures'
import {
  createCompanyFixture,
  createDealFixture,
  createPipelineFixture,
  createPipelineStageFixture,
  deleteEntityByBody,
  deleteEntityIfExists,
} from '@open-mercato/core/helpers/integration/crmFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import {
  deleteEntityByPathIfExists,
  getTokenContext,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'

export const integrationMeta = {
  dependsOnModules: ['customers', 'audit_logs', 'example', 'progress', 'auth', 'directory'],
}

const POLL_INTERVAL_MS = 200
const POLL_TIMEOUT_MS = 30_000
const DEALS_PATH = '/api/customers/deals'
const DENIAL_HEADER = 'x-om-test-guard-deny'

async function waitForProgressJob(
  request: APIRequestContext,
  token: string,
  jobId: string,
  queueName: string,
): Promise<Record<string, unknown>> {
  await drainIntegrationQueue(queueName)
  const deadline = Date.now() + POLL_TIMEOUT_MS
  let last: Record<string, unknown> | null = null
  while (Date.now() < deadline) {
    const response = await apiRequest(request, 'GET', `/api/progress/jobs/${jobId}`, { token })
    if (response.ok()) {
      const body = (await response.json()) as Record<string, unknown>
      last = body
      const status = body.status as string | undefined
      if (status === 'completed' || status === 'failed' || status === 'cancelled') {
        return body
      }
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS))
  }
  throw new Error(
    `Progress job ${jobId} did not finish within ${POLL_TIMEOUT_MS}ms (last status: ${JSON.stringify(last)})`,
  )
}

async function listDealUpdateActionLogs(
  request: APIRequestContext,
  token: string,
  dealId: string,
): Promise<Array<{ id: string; commandId: string; actorUserId: string | null }>> {
  const response = await apiRequest(
    request,
    'GET',
    `/api/audit_logs/audit-logs/actions?resourceKind=customers.deal&resourceId=${encodeURIComponent(dealId)}&pageSize=50`,
    { token },
  )
  expect(response.status(), `GET /api/audit_logs/audit-logs/actions failed: ${response.status()}`).toBe(200)
  const body = await readJsonSafe<{
    canViewTenant?: boolean
    items?: Array<{ id: string; commandId: string; actorUserId: string | null }>
  }>(response)
  expect(body?.canViewTenant).toBe(false)
  return (body?.items ?? []).filter((item) => item.commandId === 'customers.deals.update')
}

async function queryStageTransitionAuthor(
  dealId: string,
  stageId: string,
  tenantId: string,
  organizationId: string,
): Promise<string | null> {
  return withClient(async (client) => {
    const result = await client.query<{ transitioned_by_user_id: string | null }>(
      `SELECT transitioned_by_user_id
         FROM customer_deal_stage_transitions
        WHERE deal_id = $1
          AND stage_id = $2
          AND tenant_id = $3
          AND organization_id = $4
        ORDER BY transitioned_at DESC
        LIMIT 1`,
      [dealId, stageId, tenantId, organizationId],
    )
    return result.rows[0]?.transitioned_by_user_id ?? null
  })
}

async function dictionaryEntries(request: APIRequestContext, token: string, apiPath: string) {
  const response = await apiRequest(request, 'GET', `${apiPath}?labels=base`, { token })
  if (!response.ok()) return []
  const body = await readJsonSafe<{ items: { id: string; value: string; label: string }[] }>(response)
  return body?.items ?? []
}

test.describe('TC-CRM-10944: Bulk deal updates propagate requester auth and enforce mutation guards', () => {
  test('propagates requester auth to audit logs and stage transitions across bulk stage and owner jobs', async ({ request }) => {
    test.slow()

    const adminToken = await getAuthToken(request, 'admin')
    const setupToken = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenContext(adminToken)
    const stamp = randomUUID()
    const email = `qa-10944-${stamp}@example.invalid`
    const password = `Qa1!${stamp}`
    const initialStageLabel = `Open ${stamp}`
    const targetStageLabel = `Qualified ${stamp}`

    let organizationId: string | null = null
    let actorUserId: string | null = null
    let token: string | null = null
    let companyId: string | null = null
    let pipelineId: string | null = null
    let initialStageId: string | null = null
    let targetStageId: string | null = null
    let dealAId: string | null = null
    let dealBId: string | null = null

    try {
      organizationId = await createOrganizationFixture(request, setupToken, {
        tenantId,
        name: `Bulk Auth Org ${stamp}`,
      })
      actorUserId = await createUserFixture(request, setupToken, {
        email,
        password,
        organizationId,
        roles: [],
      })
      // Intentionally grant only audit_logs.view_self (not audit_logs.view_tenant):
      // entries with actorUserId === null are invisible here, proving attribution works end-to-end.
      await setUserAclVisibility(request, setupToken, {
        userId: actorUserId,
        organizations: [organizationId],
        features: ['customers.*', 'progress.view', 'audit_logs.view_self'],
      })
      token = await getAuthToken(request, email, password)

      companyId = await createCompanyFixture(request, token, `Bulk Auth Co ${stamp}`)
      pipelineId = await createPipelineFixture(request, token, { name: `Bulk Auth Pipeline ${stamp}` })
      initialStageId = await createPipelineStageFixture(request, token, {
        pipelineId,
        label: initialStageLabel,
        order: 0,
      })
      targetStageId = await createPipelineStageFixture(request, token, {
        pipelineId,
        label: targetStageLabel,
        order: 1,
      })

      dealAId = await createDealFixture(request, token, {
        title: `Bulk Auth Deal A ${stamp}`,
        companyIds: [companyId],
        pipelineId,
        pipelineStageId: initialStageId,
      })
      dealBId = await createDealFixture(request, token, {
        title: `Bulk Auth Deal B ${stamp}`,
        companyIds: [companyId],
        pipelineId,
        pipelineStageId: initialStageId,
      })

      // 1. Bulk stage update records actorUserId on audit logs and transitioned_by_user_id on transitions.
      const stageEnqueue = await apiRequest(request, 'POST', `${DEALS_PATH}/bulk-update-stage`, {
        token,
        data: { ids: [dealAId, dealBId], pipelineStageId: targetStageId },
      })
      expect(stageEnqueue.status()).toBe(202)
      const stageBody = (await stageEnqueue.json()) as { ok?: boolean; progressJobId?: string }
      expect(stageBody.ok).toBe(true)

      const stageJob = await waitForProgressJob(
        request,
        token,
        stageBody.progressJobId!,
        'customers-deals-bulk-update-stage',
      )
      expect(stageJob.status).toBe('completed')
      expect(stageJob.resultSummary).toEqual({
        affectedCount: 2,
        failedCount: 0,
        failedItems: [],
      })

      const [authorA, authorB] = await Promise.all([
        queryStageTransitionAuthor(dealAId, targetStageId, tenantId, organizationId),
        queryStageTransitionAuthor(dealBId, targetStageId, tenantId, organizationId),
      ])
      expect(authorA).toBe(actorUserId)
      expect(authorB).toBe(actorUserId)

      const logsAfterStage = await listDealUpdateActionLogs(request, token, dealAId)
      expect(logsAfterStage.length).toBeGreaterThanOrEqual(1)
      expect(logsAfterStage.every((entry) => entry.actorUserId === actorUserId)).toBe(true)

      // 2. Bulk owner update records actorUserId on audit logs and updates deal ownership.
      const ownerEnqueue = await apiRequest(request, 'POST', `${DEALS_PATH}/bulk-update-owner`, {
        token,
        data: { ids: [dealAId], ownerUserId: actorUserId },
      })
      expect(ownerEnqueue.status()).toBe(202)
      const ownerBody = (await ownerEnqueue.json()) as { ok?: boolean; progressJobId?: string }
      expect(ownerBody.ok).toBe(true)

      const ownerJob = await waitForProgressJob(
        request,
        token,
        ownerBody.progressJobId!,
        'customers-deals-bulk-update-owner',
      )
      expect(ownerJob.status).toBe('completed')
      expect(ownerJob.resultSummary).toEqual({
        affectedCount: 1,
        failedCount: 0,
        failedItems: [],
      })

      const dealAfterOwner = await apiRequest(request, 'GET', `${DEALS_PATH}?id=${dealAId}`, { token })
      expect(dealAfterOwner.status()).toBe(200)
      expect(await readJsonSafe(dealAfterOwner)).toMatchObject({
        items: [{ id: dealAId, owner_user_id: actorUserId, pipeline_stage_id: targetStageId }],
      })

      const logsAfterOwner = await listDealUpdateActionLogs(request, token, dealAId)
      expect(logsAfterOwner.length).toBeGreaterThanOrEqual(2)
      expect(logsAfterOwner.every((entry) => entry.actorUserId === actorUserId)).toBe(true)
    } finally {
      await deleteEntityIfExists(request, token, DEALS_PATH, dealAId)
      await deleteEntityIfExists(request, token, DEALS_PATH, dealBId)
      await deleteEntityByBody(request, token, '/api/customers/pipeline-stages', targetStageId)
      await deleteEntityByBody(request, token, '/api/customers/pipeline-stages', initialStageId)
      await deleteEntityByBody(request, token, '/api/customers/pipelines', pipelineId)
      await deleteEntityIfExists(request, token, '/api/customers/companies', companyId)
      try {
        if (token && (initialStageId || targetStageId)) {
          const dictPath = '/api/customers/dictionaries/pipeline-stages'
          const entries = await dictionaryEntries(request, token, dictPath)
          for (const entry of entries.filter(({ value }) => value === initialStageLabel || value === targetStageLabel)) {
            await deleteEntityByPathIfExists(request, token, `${dictPath}/${entry.id}`)
          }
        }
      } finally {
        await deleteUserIfExists(request, setupToken, actorUserId)
        await deleteOrganizationIfExists(request, setupToken, organizationId)
      }
    }
  })

  test('enforces registered mutation guards on both bulk owner and bulk stage routes before creating jobs', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const setupToken = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenContext(adminToken)
    const stamp = randomUUID()
    const email = `qa-10944-guard-${stamp}@example.invalid`
    const password = `Qa1!${stamp}`
    const initialStageLabel = `Guard Initial ${stamp}`
    const targetStageLabel = `Guard Target ${stamp}`

    let organizationId: string | null = null
    let actorUserId: string | null = null
    let token: string | null = null
    let companyId: string | null = null
    let pipelineId: string | null = null
    let initialStageId: string | null = null
    let targetStageId: string | null = null
    let dealId: string | null = null

    try {
      organizationId = await createOrganizationFixture(request, setupToken, {
        tenantId,
        name: `Bulk Guard Org ${stamp}`,
      })
      actorUserId = await createUserFixture(request, setupToken, {
        email,
        password,
        organizationId,
        roles: [],
      })
      await setUserAclVisibility(request, setupToken, {
        userId: actorUserId,
        organizations: [organizationId],
        features: ['customers.*', 'progress.view'],
      })
      token = await getAuthToken(request, email, password)

      companyId = await createCompanyFixture(request, token, `Bulk Guard Co ${stamp}`)
      pipelineId = await createPipelineFixture(request, token, { name: `Bulk Guard Pipeline ${stamp}` })
      initialStageId = await createPipelineStageFixture(request, token, {
        pipelineId,
        label: initialStageLabel,
        order: 0,
      })
      targetStageId = await createPipelineStageFixture(request, token, {
        pipelineId,
        label: targetStageLabel,
        order: 1,
      })
      dealId = await createDealFixture(request, token, {
        title: `Bulk Guard Deal ${stamp}`,
        companyIds: [companyId],
        ownerUserId: actorUserId,
        pipelineId,
        pipelineStageId: initialStageId,
      })

      for (const { route, jobType, body } of [
        { route: 'bulk-update-owner', jobType: 'customers.deals.bulk_update_owner', body: { ids: [dealId], ownerUserId: null } },
        { route: 'bulk-update-stage', jobType: 'customers.deals.bulk_update_stage', body: { ids: [dealId], pipelineStageId: targetStageId } },
      ]) {
        const denied = await apiRequest(request, 'POST', `${DEALS_PATH}/${route}`, {
          token,
          data: body,
          headers: { [DENIAL_HEADER]: 'update' },
        })
        expect(denied.status()).toBe(422)
        expect(await readJsonSafe(denied)).toMatchObject({
          error: 'example test guard denied',
          guardId: 'example.test-guard-deny.customers.deal',
        })
        const jobs = await apiRequest(request, 'GET', `/api/progress/jobs?jobType=${jobType}&includeCompleted=true`, { token })
        expect(jobs.status()).toBe(200)
        expect(await readJsonSafe(jobs)).toMatchObject({ total: 0, items: [] })
      }

      const dealResponse = await apiRequest(request, 'GET', `${DEALS_PATH}?id=${dealId}`, { token })
      expect(dealResponse.status()).toBe(200)
      expect(await readJsonSafe(dealResponse)).toMatchObject({
        items: [{ id: dealId, owner_user_id: actorUserId, pipeline_stage_id: initialStageId }],
      })
    } finally {
      await deleteEntityIfExists(request, token, DEALS_PATH, dealId)
      await deleteEntityByBody(request, token, '/api/customers/pipeline-stages', targetStageId)
      await deleteEntityByBody(request, token, '/api/customers/pipeline-stages', initialStageId)
      await deleteEntityByBody(request, token, '/api/customers/pipelines', pipelineId)
      await deleteEntityIfExists(request, token, '/api/customers/companies', companyId)
      try {
        if (token && (initialStageId || targetStageId)) {
          const dictPath = '/api/customers/dictionaries/pipeline-stages'
          const entries = await dictionaryEntries(request, token, dictPath)
          for (const entry of entries.filter(({ value }) => value === initialStageLabel || value === targetStageLabel)) {
            await deleteEntityByPathIfExists(request, token, `${dictPath}/${entry.id}`)
          }
        }
      } finally {
        await deleteUserIfExists(request, setupToken, actorUserId)
        await deleteOrganizationIfExists(request, setupToken, organizationId)
      }
    }
  })
})
