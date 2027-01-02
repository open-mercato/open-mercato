import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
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
import {
  deleteEntityByPathIfExists,
  getTokenContext,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'
import { bootstrapFromAppRoot } from '@open-mercato/shared/lib/bootstrap/dynamicLoader'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { createQueue } from '@open-mercato/queue'
import {
  getAllCommandInterceptors,
  registerCommandInterceptors,
} from '@open-mercato/shared/lib/commands/command-interceptor-store'
import type { CommandInterceptor } from '@open-mercato/shared/lib/commands/command-interceptor'

export const integrationMeta = {
  dependsOnModules: ['customers', 'audit_logs', 'example', 'progress', 'auth', 'directory'],
}

const POLL_INTERVAL_MS = 200
const POLL_TIMEOUT_MS = 30_000
const DEALS_PATH = '/api/customers/deals'
const DENIAL_HEADER = 'x-om-test-guard-deny'

const TEST_APP_ROOT = process.env.OM_TEST_APP_ROOT?.trim()
const APP_ROOT = TEST_APP_ROOT
  ? path.resolve(TEST_APP_ROOT)
  : path.resolve(process.cwd(), 'apps/mercato')
const APP_QUEUE_BASE_DIR = path.resolve(APP_ROOT, '.mercato/queue')

if (!TEST_APP_ROOT) {
  process.env.QUEUE_BASE_DIR = APP_QUEUE_BASE_DIR
}

function snapshotCommandInterceptors(): Array<{ moduleId: string; interceptors: CommandInterceptor[] }> {
  const grouped = new Map<string, CommandInterceptor[]>()
  for (const entry of getAllCommandInterceptors()) {
    const list = grouped.get(entry.moduleId) ?? []
    list.push(entry.interceptor)
    grouped.set(entry.moduleId, list)
  }
  return Array.from(grouped.entries(), ([moduleId, interceptors]) => ({ moduleId, interceptors }))
}

async function drainQueue(
  queueName: string,
  extraInterceptors?: CommandInterceptor[],
): Promise<{ processed: number; failed: number }> {
  const data = await bootstrapFromAppRoot(APP_ROOT)
  const worker = data.modules
    .flatMap((module) => module.workers ?? [])
    .find((entry) => entry.queue === queueName)
  if (!worker) return { processed: 0, failed: 0 }

  const previousEntries = extraInterceptors?.length ? snapshotCommandInterceptors() : null
  if (previousEntries && extraInterceptors?.length) {
    registerCommandInterceptors([
      ...previousEntries,
      { moduleId: 'test-10944', interceptors: extraInterceptors },
    ])
  }

  const container = await createRequestContainer()
  const queue = createQueue(queueName, 'local', { baseDir: APP_QUEUE_BASE_DIR, concurrency: 1 })
  const resolve = <T = unknown>(name: string): T => container.resolve(name) as T

  try {
    let processed = 0
    let failed = 0
    while (true) {
      const result = await queue.process(
        async (job, ctx) => {
          await Promise.resolve(worker.handler(job, { ...ctx, resolve }))
        },
        { limit: 100 },
      )
      processed += result.processed
      failed += result.failed
      if (result.processed + result.failed === 0) return { processed, failed }
    }
  } finally {
    if (previousEntries) {
      registerCommandInterceptors(previousEntries)
    }
    await queue.close()
  }
}

async function waitForProgressJob(
  request: APIRequestContext,
  token: string,
  jobId: string,
  queueName: string,
  extraInterceptors?: CommandInterceptor[],
): Promise<Record<string, unknown>> {
  await drainQueue(queueName, extraInterceptors)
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
    `/api/audit-logs/actions?resourceKind=customers.deal&resourceId=${encodeURIComponent(dealId)}&limit=50`,
    { token },
  )
  expect(response.status(), `GET /api/audit-logs/actions failed: ${response.status()}`).toBe(200)
  const body = await readJsonSafe<{
    items?: Array<{ id: string; commandId: string; actorUserId: string | null }>
  }>(response)
  return (body?.items ?? []).filter((item) => item.commandId === 'customers.deals.update')
}

async function queryStageTransitionAuthor(
  dealId: string,
  stageId: string,
  tenantId: string,
  organizationId: string,
): Promise<string | null> {
  await bootstrapFromAppRoot(APP_ROOT)
  const container = await createRequestContainer()
  const em = (container.resolve('em') as EntityManager).fork()
  const rows = await em.getConnection().execute<Array<{ transitioned_by_user_id: string | null }>>(
    `SELECT transitioned_by_user_id
       FROM customer_deal_stage_transitions
      WHERE deal_id = ?
        AND stage_id = ?
        AND tenant_id = ?
        AND organization_id = ?
      ORDER BY transitioned_at DESC
      LIMIT 1`,
    [dealId, stageId, tenantId, organizationId],
  )
  return rows[0]?.transitioned_by_user_id ?? null
}

async function dictionaryEntries(request: APIRequestContext, token: string, apiPath: string) {
  const response = await apiRequest(request, 'GET', `${apiPath}?labels=base`, { token })
  if (!response.ok()) return []
  const body = await readJsonSafe<{ items: { id: string; value: string; label: string }[] }>(response)
  return body?.items ?? []
}

test.describe('TC-CRM-10944: Bulk deal updates propagate requester auth and enforce mutation guards', () => {
  test('propagates requester auth to command interceptors, audit logs, and stage transitions', async ({ request }) => {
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
    let allowedDealId: string | null = null
    let blockedDealId: string | null = null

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

      allowedDealId = await createDealFixture(request, token, {
        title: `Bulk Auth Allowed ${stamp}`,
        companyIds: [companyId],
        pipelineId,
        pipelineStageId: initialStageId,
      })
      blockedDealId = await createDealFixture(request, token, {
        title: `Bulk Auth Blocked ${stamp}`,
        companyIds: [companyId],
        pipelineId,
        pipelineStageId: initialStageId,
      })

      // 1. Verify bulk-update-stage propagates requester auth to a feature-gated command interceptor,
      // records actorUserId on the audit log, and sets transitioned_by_user_id on stage transitions.
      const observedStageAuth: Array<{
        dealId: string | null
        sub: string | null
        tenantId: string | null
        orgId: string | null
        isSuperAdmin: unknown
      }> = []

      const stageInterceptor: CommandInterceptor = {
        id: `test.10944.stage-actor-${stamp}`,
        targetCommand: 'customers.deals.update',
        features: ['customers.deals.manage'],
        async beforeExecute(input, context) {
          const id = typeof (input as { id?: unknown })?.id === 'string' ? (input as { id: string }).id : null
          if (id !== allowedDealId && id !== blockedDealId) return { ok: true }
          observedStageAuth.push({
            dealId: id,
            sub: context.auth?.sub ?? null,
            tenantId: context.auth?.tenantId ?? null,
            orgId: context.auth?.orgId ?? null,
            isSuperAdmin: context.auth?.isSuperAdmin,
          })
          if (id === blockedDealId && context.auth?.sub === actorUserId) {
            return { ok: false, statusCode: 403, message: 'actor_blocked_by_interceptor' }
          }
          return { ok: true }
        },
      }

      const stageEnqueue = await apiRequest(request, 'POST', `${DEALS_PATH}/bulk-update-stage`, {
        token,
        data: { ids: [allowedDealId, blockedDealId], pipelineStageId: targetStageId },
      })
      expect(stageEnqueue.status()).toBe(202)
      const stageBody = (await stageEnqueue.json()) as { ok?: boolean; progressJobId?: string }
      expect(stageBody.ok).toBe(true)

      const stageJob = await waitForProgressJob(
        request,
        token,
        stageBody.progressJobId!,
        'customers-deals-bulk-update-stage',
        [stageInterceptor],
      )
      expect(stageJob.status).toBe('completed')
      expect(stageJob.resultSummary).toEqual({
        affectedCount: 1,
        failedCount: 1,
        failedItems: [{ id: blockedDealId, message: 'actor_blocked_by_interceptor' }],
      })

      expect(observedStageAuth).toEqual([
        {
          dealId: allowedDealId,
          sub: actorUserId,
          tenantId,
          orgId: organizationId,
          isSuperAdmin: false,
        },
        {
          dealId: blockedDealId,
          sub: actorUserId,
          tenantId,
          orgId: organizationId,
          isSuperAdmin: false,
        },
      ])

      const transitionAuthor = await queryStageTransitionAuthor(
        allowedDealId,
        targetStageId,
        tenantId,
        organizationId,
      )
      expect(transitionAuthor).toBe(actorUserId)

      const logsAfterStage = await listDealUpdateActionLogs(request, token, allowedDealId)
      expect(logsAfterStage.length).toBeGreaterThanOrEqual(1)
      expect(logsAfterStage[0]?.actorUserId).toBe(actorUserId)

      // 2. Verify bulk-update-owner propagates requester auth to command interceptors and audit logs.
      const observedOwnerAuth: Array<{
        dealId: string | null
        sub: string | null
        tenantId: string | null
        orgId: string | null
        isSuperAdmin: unknown
      }> = []

      const ownerInterceptor: CommandInterceptor = {
        id: `test.10944.owner-actor-${stamp}`,
        targetCommand: 'customers.deals.update',
        features: ['customers.deals.manage'],
        async beforeExecute(input, context) {
          const id = typeof (input as { id?: unknown })?.id === 'string' ? (input as { id: string }).id : null
          if (id !== allowedDealId) return { ok: true }
          observedOwnerAuth.push({
            dealId: id,
            sub: context.auth?.sub ?? null,
            tenantId: context.auth?.tenantId ?? null,
            orgId: context.auth?.orgId ?? null,
            isSuperAdmin: context.auth?.isSuperAdmin,
          })
          return { ok: true }
        },
      }

      const ownerEnqueue = await apiRequest(request, 'POST', `${DEALS_PATH}/bulk-update-owner`, {
        token,
        data: { ids: [allowedDealId], ownerUserId: actorUserId },
      })
      expect(ownerEnqueue.status()).toBe(202)
      const ownerBody = (await ownerEnqueue.json()) as { ok?: boolean; progressJobId?: string }
      expect(ownerBody.ok).toBe(true)

      const ownerJob = await waitForProgressJob(
        request,
        token,
        ownerBody.progressJobId!,
        'customers-deals-bulk-update-owner',
        [ownerInterceptor],
      )
      expect(ownerJob.status).toBe('completed')
      expect(ownerJob.resultSummary).toEqual({
        affectedCount: 1,
        failedCount: 0,
        failedItems: [],
      })

      expect(observedOwnerAuth).toEqual([
        {
          dealId: allowedDealId,
          sub: actorUserId,
          tenantId,
          orgId: organizationId,
          isSuperAdmin: false,
        },
      ])

      const logsAfterOwner = await listDealUpdateActionLogs(request, token, allowedDealId)
      expect(logsAfterOwner.length).toBeGreaterThanOrEqual(2)
      expect(logsAfterOwner.every((entry) => entry.actorUserId === actorUserId)).toBe(true)
    } finally {
      await deleteEntityIfExists(request, token, DEALS_PATH, allowedDealId)
      await deleteEntityIfExists(request, token, DEALS_PATH, blockedDealId)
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

  test('fails closed when requester loses customers.deals.manage before worker runs and enforces registry guards on both bulk routes', async ({ request }) => {
    test.slow()

    const adminToken = await getAuthToken(request, 'admin')
    const setupToken = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenContext(adminToken)
    const stamp = randomUUID()
    const email = `qa-10944-revoke-${stamp}@example.invalid`
    const password = `Qa1!${stamp}`
    const initialStageLabel = `Revoke Initial ${stamp}`
    const targetStageLabel = `Revoke Target ${stamp}`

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
        name: `Bulk Revoke Org ${stamp}`,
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

      companyId = await createCompanyFixture(request, token, `Bulk Revoke Co ${stamp}`)
      pipelineId = await createPipelineFixture(request, token, { name: `Bulk Revoke Pipeline ${stamp}` })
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
        title: `Bulk Revoke Deal ${stamp}`,
        companyIds: [companyId],
        ownerUserId: actorUserId,
        pipelineId,
        pipelineStageId: initialStageId,
      })

      // 1. Registered mutation guards block both bulk routes before creating progress jobs.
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

      // 2. Enqueue a valid bulk owner clear, then revoke customers.deals.manage before the worker executes.
      const enqueue = await apiRequest(request, 'POST', `${DEALS_PATH}/bulk-update-owner`, {
        token,
        data: { ids: [dealId], ownerUserId: null },
      })
      expect(enqueue.status()).toBe(202)
      const enqueueBody = (await enqueue.json()) as { progressJobId?: string }

      await setUserAclVisibility(request, setupToken, {
        userId: actorUserId,
        organizations: [organizationId],
        features: ['customers.deals.view', 'progress.view'],
      })

      const failedJob = await waitForProgressJob(
        request,
        token,
        enqueueBody.progressJobId!,
        'customers-deals-bulk-update-owner',
      )
      expect(failedJob.status).toBe('failed')
      expect(String(failedJob.errorMessage ?? '')).toMatch(/Access denied/i)

      const dealResponse = await apiRequest(request, 'GET', `${DEALS_PATH}?id=${dealId}`, { token })
      expect(dealResponse.status()).toBe(200)
      expect(await readJsonSafe(dealResponse)).toMatchObject({
        items: [{ id: dealId, owner_user_id: actorUserId, pipeline_stage_id: initialStageId }],
      })
    } finally {
      if (actorUserId && organizationId) {
        await setUserAclVisibility(request, setupToken, {
          userId: actorUserId,
          organizations: [organizationId],
          features: ['customers.*', 'progress.view'],
        }).catch(() => undefined)
      }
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
