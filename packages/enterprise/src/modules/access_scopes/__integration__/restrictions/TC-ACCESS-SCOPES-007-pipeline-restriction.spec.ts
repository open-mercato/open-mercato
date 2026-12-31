import path from 'node:path'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import {
  createCompanyFixture,
  createDealFixture,
  createPipelineFixture,
  createPipelineStageFixture,
  deleteEntityByBody,
  deleteEntityIfExists,
} from '@open-mercato/core/helpers/integration/crmFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import { AccessScopeFixtures, readErrorCode, scopedRequest } from '../helpers/accessScopes'

/**
 * TC-ACCESS-SCOPES-007: a seller restricted to one sales pipeline.
 *
 * Spec: .ai/specs/enterprise/2026-11-20-enterprise-access-scopes.md (Phase 4 integration tests).
 * The reference binding restricts `customers:customer_deal` by `sales_pipeline` (column
 * `pipeline_id`); deal comments, activities and interactions inherit the deal decision through
 * parent bindings.
 *
 * Covers: a note of an out-of-scope deal hidden in search, deal detail 404, quick filters that
 * narrow the restricted deal list (contributed access terms), an out-of-scope
 * pipeline write answering 403, and a bulk stage update whose worker job resolves as the
 * requesting principal and skips the out-of-scope deal.
 *
 * Requires the app and the Playwright process to run with OM_ENABLE_ENTERPRISE_MODULES=true,
 * OM_ENABLE_ENTERPRISE_MODULES_ACCESS_SCOPES=true and OM_ENABLE_TEST_ACCESS_SCOPES_FIXTURE=1
 * (folder meta.ts files).
 */

const SEARCH_POLL_TIMEOUT_MS = 30_000
const JOB_POLL_TIMEOUT_MS = 60_000
const BULK_STAGE_QUEUE = 'customers-deals-bulk-update-stage'
const APP_ROOT = process.env.OM_TEST_APP_ROOT?.trim()
  ? path.resolve(process.env.OM_TEST_APP_ROOT.trim())
  : path.resolve(process.cwd(), 'apps/mercato')

if (!process.env.OM_TEST_APP_ROOT?.trim() && !process.env.QUEUE_BASE_DIR?.trim()) {
  process.env.QUEUE_BASE_DIR = path.resolve(APP_ROOT, '.mercato/queue')
}

type SearchBody = { results?: Array<{ recordId?: string }> }
type JobBody = { status?: string; resultSummary?: { affectedCount?: number; failedItems?: Array<{ id?: string; message?: string }> } }
type DealBody = { deal?: { pipelineStageId?: string | null; pipelineId?: string | null } }

async function searchCommentIds(request: APIRequestContext, token: string, query: string): Promise<string[] | null> {
  const params = new URLSearchParams({ q: query, limit: '50', entityTypes: 'customers:customer_comment', strategies: 'tokens' })
  const response = await apiRequest(request, 'GET', `/api/search/search?${params}`, { token })
  if (response.status() !== 200) return null
  const body = await readJsonSafe<SearchBody>(response)
  return (body?.results ?? []).map((result) => String(result.recordId ?? '')).filter((id) => id.length > 0)
}

async function createComment(request: APIRequestContext, token: string, data: Record<string, unknown>): Promise<string> {
  const response = await apiRequest(request, 'POST', '/api/customers/comments', { token, data })
  const body = await readJsonSafe<{ id?: string; commentId?: string }>(response)
  expect(response.ok(), `POST /api/customers/comments ${response.status()}: ${JSON.stringify(body)}`).toBe(true)
  const id = body?.id ?? body?.commentId
  expect(typeof id).toBe('string')
  return String(id)
}

async function waitForJob(request: APIRequestContext, token: string, jobId: string): Promise<JobBody> {
  let last: JobBody = {}
  await expect.poll(async () => {
    await drainIntegrationQueue(BULK_STAGE_QUEUE, { appRoot: APP_ROOT })
    const response = await apiRequest(request, 'GET', `/api/progress/jobs/${jobId}`, { token })
    last = (await readJsonSafe<JobBody>(response)) ?? {}
    return last.status
  }, { message: 'bulk stage job finishes', timeout: JOB_POLL_TIMEOUT_MS }).toMatch(/^(completed|failed|cancelled)$/)
  return last
}

async function dealStage(request: APIRequestContext, token: string, dealId: string): Promise<string | null> {
  const response = await apiRequest(request, 'GET', `/api/customers/deals/${dealId}`, { token })
  expect(response.status()).toBe(200)
  const body = await readJsonSafe<DealBody>(response)
  return body?.deal?.pipelineStageId ?? null
}

test.describe('TC-ACCESS-SCOPES-007: pipeline restriction on deals and their notes', () => {
  test('search, detail, write and bulk update honour the pipeline restriction', async ({ request }) => {
    test.setTimeout(240_000)
    const fixtures = await AccessScopeFixtures.create(request)
    const admin = fixtures.adminToken
    const cleanup: Array<() => Promise<void>> = []
    try {
      const pipelineA = await createPipelineFixture(request, admin, { name: `QA scope pipeline A ${fixtures.marker}` })
      cleanup.unshift(() => deleteEntityByBody(request, admin, '/api/customers/pipelines', pipelineA))
      const pipelineB = await createPipelineFixture(request, admin, { name: `QA scope pipeline B ${fixtures.marker}` })
      cleanup.unshift(() => deleteEntityByBody(request, admin, '/api/customers/pipelines', pipelineB))
      const stageA1 = await createPipelineStageFixture(request, admin, { pipelineId: pipelineA, label: 'Qualify', order: 0 })
      cleanup.unshift(() => deleteEntityByBody(request, admin, '/api/customers/pipeline-stages', stageA1))
      const stageA2 = await createPipelineStageFixture(request, admin, { pipelineId: pipelineA, label: 'Propose', order: 1 })
      cleanup.unshift(() => deleteEntityByBody(request, admin, '/api/customers/pipeline-stages', stageA2))
      const stageB1 = await createPipelineStageFixture(request, admin, { pipelineId: pipelineB, label: 'Qualify', order: 0 })
      cleanup.unshift(() => deleteEntityByBody(request, admin, '/api/customers/pipeline-stages', stageB1))

      const companyId = await createCompanyFixture(request, admin, `QA scope company ${fixtures.marker}`)
      cleanup.unshift(() => deleteEntityIfExists(request, admin, '/api/customers/companies', companyId))
      const dealA = await createDealFixture(request, admin, {
        title: `QA scope deal A ${fixtures.marker}`, companyIds: [companyId], pipelineId: pipelineA, pipelineStageId: stageA1,
      })
      cleanup.unshift(() => deleteEntityIfExists(request, admin, '/api/customers/deals', dealA))
      const dealB = await createDealFixture(request, admin, {
        title: `QA scope deal B ${fixtures.marker}`, companyIds: [companyId], pipelineId: pipelineB, pipelineStageId: stageB1,
      })
      cleanup.unshift(() => deleteEntityIfExists(request, admin, '/api/customers/deals', dealB))

      const word = `Qanote${fixtures.marker}`
      const noteA = await createComment(request, admin, { entityId: companyId, dealId: dealA, body: `${word} pipeline A` })
      cleanup.unshift(() => deleteEntityIfExists(request, admin, '/api/customers/comments', noteA))
      const noteB = await createComment(request, admin, { entityId: companyId, dealId: dealB, body: `${word} pipeline B` })
      cleanup.unshift(() => deleteEntityIfExists(request, admin, '/api/customers/comments', noteB))
      const companyNote = await createComment(request, admin, { entityId: companyId, body: `${word} company only` })
      cleanup.unshift(() => deleteEntityIfExists(request, admin, '/api/customers/comments', companyNote))

      const roleId = await fixtures.role(
        'seller',
        ['customers.deals.view', 'customers.deals.manage', 'customers.activities.view', 'customers.activities.manage', 'customers.companies.view', 'search.view', 'progress.view'],
        [fixtures.homeOrganizationId],
      )
      const seller = await fixtures.user('seller', [roleId])
      const token = seller.token

      await expect.poll(async () => {
        const ids = await searchCommentIds(request, admin, word)
        return ids !== null && [noteA, noteB, companyNote].every((id) => ids.includes(id))
      }, { message: 'administrator search indexes the three notes', timeout: SEARCH_POLL_TIMEOUT_MS }).toBe(true)
      const before = await searchCommentIds(request, token, word)
      expect(before, 'without a grant the seller finds every note').toEqual(expect.arrayContaining([noteA, noteB, companyNote]))

      const baselineWrite = await apiRequest(request, 'PUT', '/api/customers/deals', {
        token, data: { id: dealA, title: `QA scope deal A baseline ${fixtures.marker}` },
      })
      expect(baselineWrite.status(), `an edit before any grant: ${await baselineWrite.text()}`).toBe(200)

      const assignment = await fixtures.assignmentSubject(seller.id, roleId)
      await fixtures.grant({
        subjectKind: 'role_assignment',
        ...assignment,
        featurePatterns: null,
        organizationIds: null,
        restrictions: { sales_pipeline: [pipelineA] },
      })

      const searched = await searchCommentIds(request, token, word)
      expect(searched).not.toBeNull()
      expect(searched).toContain(noteA)
      expect(searched, 'a note of a company with no deal stays visible').toContain(companyNote)
      expect(searched, 'the note of an out-of-scope deal is hidden').not.toContain(noteB)

      const hiddenDetail = await apiRequest(request, 'GET', `/api/customers/deals/${dealB}`, { token })
      expect(hiddenDetail.status(), 'deal detail outside the pipeline restriction').toBe(404)
      expect((await apiRequest(request, 'GET', `/api/customers/deals/${dealA}`, { token })).status()).toBe(200)

      const listDeals = async (view?: string): Promise<string[]> => {
        const query = new URLSearchParams({ ids: [dealA, dealB].join(','), pageSize: '100', ...(view ? { accessScopeView: view } : {}) })
        const response = await apiRequest(request, 'GET', `/api/customers/deals?${query}`, { token })
        const body = await readJsonSafe<{ items?: Array<{ id?: string }> }>(response)
        expect(response.status(), `deal list ${view ?? 'all'}: ${JSON.stringify(body)}`).toBe(200)
        return (body?.items ?? []).map((item) => String(item.id ?? ''))
      }
      expect(await listDeals(), 'the list honors the pipeline restriction').toEqual([dealA])
      expect(await listDeals('mine'), 'the Mine quick filter narrows to deals the seller owns').toEqual([])
      expect(await listDeals('unassigned'), 'a quick filter never widens past the restriction').not.toContain(dealB)
      const unknownView = await apiRequest(request, 'GET', '/api/customers/deals?accessScopeView=everyone', { token })
      expect(unknownView.status(), 'an unknown quick filter view').toBe(400)

      const inScopeWrite = await apiRequest(request, 'PUT', '/api/customers/deals', {
        token, data: { id: dealA, title: `QA scope deal A edited ${fixtures.marker}` },
      })
      expect(inScopeWrite.status(), `an in-scope edit: ${await inScopeWrite.text()}`).toBe(200)

      const outOfScopeWrite = await scopedRequest(request, 'PUT', '/api/customers/deals', token, {}, {
        id: dealA, pipelineId: pipelineB, pipelineStageId: stageB1,
      })
      expect(outOfScopeWrite.status(), `moving a deal into a pipeline outside the scope: ${await outOfScopeWrite.text()}`).toBe(403)
      expect(await readErrorCode(outOfScopeWrite)).toBe('ACCESS_SCOPE_VALUE_OUTSIDE_SCOPE')
      const stageOnlyMove = await scopedRequest(request, 'PUT', '/api/customers/deals', token, {}, {
        id: dealA, pipelineStageId: stageB1,
      })
      expect(stageOnlyMove.status(), `a stage-only move into an out-of-scope pipeline: ${await stageOnlyMove.text()}`).toBe(403)
      expect(await readErrorCode(stageOnlyMove)).toBe('ACCESS_SCOPE_VALUE_OUTSIDE_SCOPE')
      expect(await dealStage(request, admin, dealA), 'the stage-only move left the deal in place').toBe(stageA1)
      const outOfScopeNote = await apiRequest(request, 'POST', '/api/customers/comments', {
        token, data: { entityId: companyId, dealId: dealB, body: `${word} blocked` },
      })
      expect(outOfScopeNote.status(), 'a note on an out-of-scope deal').toBe(403)
      expect(await readErrorCode(outOfScopeNote)).toBe('ACCESS_SCOPE_VALUE_OUTSIDE_SCOPE')

      const enqueue = await apiRequest(request, 'POST', '/api/customers/deals/bulk-update-stage', {
        token, data: { ids: [dealA, dealB], pipelineStageId: stageA2 },
      })
      const enqueueBody = await readJsonSafe<{ progressJobId?: string }>(enqueue)
      expect(enqueue.status(), `bulk stage enqueue: ${JSON.stringify(enqueueBody)}`).toBe(202)
      const job = await waitForJob(request, token, String(enqueueBody?.progressJobId ?? ''))
      expect(job.status, JSON.stringify(job)).toBe('completed')
      expect(job.resultSummary?.affectedCount, 'only the in-scope deal is updated').toBe(1)
      expect(job.resultSummary?.failedItems?.map((item) => item.id)).toEqual([dealB])
      expect(await dealStage(request, admin, dealA)).toBe(stageA2)
      expect(await dealStage(request, admin, dealB), 'the worker, acting as the seller, skipped the out-of-scope deal').toBe(stageB1)
    } finally {
      for (const step of cleanup) await step().catch(() => undefined)
      await fixtures.cleanup()
    }
  })

  test('a restriction granted for deal features only also covers deal notes read with an activity feature', async ({ request }) => {
    test.setTimeout(180_000)
    const fixtures = await AccessScopeFixtures.create(request)
    const admin = fixtures.adminToken
    const cleanup: Array<() => Promise<void>> = []
    try {
      const pipelineA = await createPipelineFixture(request, admin, { name: `QA deal grant pipeline A ${fixtures.marker}` })
      cleanup.unshift(() => deleteEntityByBody(request, admin, '/api/customers/pipelines', pipelineA))
      const pipelineB = await createPipelineFixture(request, admin, { name: `QA deal grant pipeline B ${fixtures.marker}` })
      cleanup.unshift(() => deleteEntityByBody(request, admin, '/api/customers/pipelines', pipelineB))
      const companyId = await createCompanyFixture(request, admin, `QA deal grant company ${fixtures.marker}`)
      cleanup.unshift(() => deleteEntityIfExists(request, admin, '/api/customers/companies', companyId))
      const notes: string[] = []
      for (const pipelineId of [pipelineA, pipelineB]) {
        const dealId = await createDealFixture(request, admin, { title: `QA deal grant ${pipelineId}`, companyIds: [companyId], pipelineId })
        cleanup.unshift(() => deleteEntityIfExists(request, admin, '/api/customers/deals', dealId))
        const noteId = await createComment(request, admin, { entityId: companyId, dealId, body: `Note ${fixtures.marker}` })
        cleanup.unshift(() => deleteEntityIfExists(request, admin, '/api/customers/comments', noteId))
        notes.push(noteId)
      }
      const [noteA, noteB] = notes

      const roleId = await fixtures.role(
        'deal-seller',
        ['customers.deals.view', 'customers.activities.view', 'customers.companies.view'],
        [fixtures.homeOrganizationId],
      )
      const seller = await fixtures.user('deal-seller', [roleId])
      const listNotes = async (): Promise<string[]> => {
        const response = await apiRequest(request, 'GET', `/api/customers/comments?entityId=${companyId}&pageSize=100`, { token: seller.token })
        const body = await readJsonSafe<{ items?: Array<{ id?: string }> }>(response)
        expect(response.status(), JSON.stringify(body)).toBe(200)
        return (body?.items ?? []).map((item) => String(item.id ?? ''))
      }
      expect((await listNotes()).sort()).toEqual([noteA, noteB].sort())

      const assignment = await fixtures.assignmentSubject(seller.id, roleId)
      await fixtures.grant({ subjectKind: 'role_assignment', ...assignment, featurePatterns: null, organizationIds: null })
      await fixtures.grant({
        subjectKind: 'role_assignment',
        ...assignment,
        featurePatterns: ['customers.deals.*'],
        organizationIds: null,
        restrictions: { sales_pipeline: [pipelineA] },
      })
      expect(await listNotes(), 'the note of a deal outside the pipeline is hidden').toEqual([noteA])
    } finally {
      for (const step of cleanup) await step().catch(() => undefined)
      await fixtures.cleanup()
    }
  })
})
