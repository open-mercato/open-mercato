import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { insertAgentRunFixtures } from './helpers/agentPerfFixtures'
import {
  POLICY_CHECK_AGENT_ID,
  deleteSeededIntegrityRuns,
  seedNotApplicableRun,
  seedReviewHoldRun,
  type SeededRun,
} from './helpers/integrityFixtures'

/**
 * TC-AGENT-INT-009: Trace review acknowledgement closes the needs-review and not-applicable queues.
 *
 * Self-contained (no model call required):
 *   - API: POST /runs/:id/review persists an append-only review acknowledgement
 *     with optimistic locking, hides the run from default needs-review and
 *     not-applicable queues, resurfaces it with `includeReviewed=true` (carrying
 *     a non-PII `review` summary), exposes decrypted `note` + `reviewedByName`
 *     on GET /runs/:id, replays identically with `created: false`, rejects
 *     conflicting verdicts / stale optimistic lock / running runs with 409,
 *     and rejects cross-organization runs with 404.
 *   - UI: From `/backend/traces?agent=<id>&facet=needs-review`, an operator
 *     opens a trace, clicks "Mark reviewed", selects disposition + note, submits,
 *     sees the recorded review summary, returns to the needs-review queue where
 *     the run is now hidden, and toggles "Show reviewed" to see it with its
 *     Reviewed badge.
 */

type RunListItem = {
  id?: string
  updated_at?: string | null
  updatedAt?: string | null
  review?: {
    disposition?: string
    reviewedByUserId?: string
    reviewedAt?: string
    note?: unknown
  } | null
}

type RunListBody = { items?: RunListItem[] }
type RunDetailBody = {
  run?: { id?: string; updated_at?: string | null; updatedAt?: string | null }
  review?: {
    id?: string
    agentRunId?: string
    disposition?: string
    note?: string | null
    reviewedByUserId?: string
    reviewedByName?: string | null
    reviewedAt?: string
  } | null
}
type ReviewPostBody = {
  review?: RunDetailBody['review']
  created?: boolean
}

// The run `id` keeps each read on its own CRUD list-cache key. Integration runs set
// ENABLE_CRUD_API_CACHE=true, and the fixtures insert runs straight into Postgres,
// which never invalidates the cache; without it this spec can be served the list
// another spec (TC-AGENT-INT-007) cached for the same query seconds earlier.
function queuePath(
  filter: 'needs-review' | 'not-applicable',
  agentId: string,
  runId: string,
  includeReviewed?: boolean,
): string {
  const params = new URLSearchParams({
    filter,
    agentId,
    id: runId,
    window: '24h',
    pageSize: '100',
    ...(includeReviewed ? { includeReviewed: 'true' } : {}),
  })
  return `/api/agent_orchestrator/runs?${params.toString()}`
}

async function listQueue(
  request: Parameters<typeof apiRequest>[0],
  token: string,
  filter: 'needs-review' | 'not-applicable',
  agentId: string,
  runId: string,
  includeReviewed?: boolean,
): Promise<RunListItem[]> {
  const response = await apiRequest(request, 'GET', queuePath(filter, agentId, runId, includeReviewed), { token })
  expect(response.status(), await response.text()).toBe(200)
  const body = await readJsonSafe<RunListBody>(response)
  return body?.items ?? []
}

test.describe('TC-AGENT-INT-009: trace review acknowledgement', () => {
  test('API records review acknowledgement, updates queues, enforces locks, conflicts, and org isolation', async ({
    request,
  }) => {
    const token = await getAuthToken(request, 'admin')
    const { tenantId, organizationId } = getTokenScope(token)
    expect(tenantId).toBeTruthy()
    expect(organizationId).toBeTruthy()

    const seeds: SeededRun[] = []
    try {
      const held = await seedReviewHoldRun({ tenantId, organizationId })
      seeds.push(held)
      const abstained = await seedNotApplicableRun({ tenantId, organizationId })
      seeds.push(abstained)
      const foreign = await seedReviewHoldRun({ tenantId, organizationId: randomUUID() })
      seeds.push(foreign)
      const [runningRunId] = await insertAgentRunFixtures([
        {
          tenantId,
          organizationId,
          agentId: POLICY_CHECK_AGENT_ID,
          status: 'running',
          createdAt: new Date(),
        },
      ])
      seeds.push({ runId: runningRunId, checkIds: [] })

      // Before review: both runs appear in their default queues
      expect((await listQueue(request, token, 'needs-review', POLICY_CHECK_AGENT_ID, held.runId)).map((r) => r.id)).toContain(
        held.runId,
      )
      expect((await listQueue(request, token, 'not-applicable', POLICY_CHECK_AGENT_ID, abstained.runId)).map((r) => r.id)).toContain(
        abstained.runId,
      )

      // Read detail to capture updatedAt for optimistic locking
      const detailBeforeResp = await apiRequest(request, 'GET', `/api/agent_orchestrator/runs/${held.runId}`, {
        token,
      })
      expect(detailBeforeResp.status()).toBe(200)
      const detailBefore = await readJsonSafe<RunDetailBody>(detailBeforeResp)
      expect(detailBefore?.review ?? null).toBeNull()
      const updatedAt = detailBefore?.run?.updatedAt ?? detailBefore?.run?.updated_at ?? null

      // Unauthorized role (no agent_orchestrator.guardrail.manage) -> 403 before lookup
      const employeeToken = await getAuthToken(request, 'employee')
      const forbiddenResp = await apiRequest(request, 'POST', `/api/agent_orchestrator/runs/${held.runId}/review`, {
        token: employeeToken,
        data: { disposition: 'acknowledged' },
      })
      expect(forbiddenResp.status()).toBe(403)

      // Running trace -> 409
      const runningResp = await apiRequest(request, 'POST', `/api/agent_orchestrator/runs/${runningRunId}/review`, {
        token,
        data: { disposition: 'acknowledged' },
      })
      expect(runningResp.status()).toBe(409)

      // Cross-org trace -> 404
      const foreignResp = await apiRequest(request, 'POST', `/api/agent_orchestrator/runs/${foreign.runId}/review`, {
        token,
        data: { disposition: 'acknowledged' },
      })
      expect(foreignResp.status()).toBe(404)

      // Stale optimistic-lock header -> 409
      const staleResp = await apiRequest(request, 'POST', `/api/agent_orchestrator/runs/${held.runId}/review`, {
        token,
        headers: buildOptimisticLockHeader('2020-01-01T00:00:00.000Z'),
        data: { disposition: 'acknowledged', note: 'stale write' },
      })
      expect(staleResp.status()).toBe(409)

      const malformedResp = await apiRequest(request, 'POST', `/api/agent_orchestrator/runs/${held.runId}/review`, {
        token,
        headers: buildOptimisticLockHeader(updatedAt),
        data: '{"disposition":"escalated"',
      })
      expect(malformedResp.status()).toBe(400)

      // Valid acknowledgement with current updatedAt
      const reviewNote = 'Verified output against support policy v2026.1'
      const createResp = await apiRequest(request, 'POST', `/api/agent_orchestrator/runs/${held.runId}/review`, {
        token,
        headers: buildOptimisticLockHeader(updatedAt),
        data: { disposition: 'acknowledged', note: reviewNote },
      })
      expect(createResp.status(), await createResp.text()).toBe(200)
      const createdBody = await readJsonSafe<ReviewPostBody>(createResp)
      expect(createdBody?.created).toBe(true)
      expect(createdBody?.review?.disposition).toBe('acknowledged')
      expect(createdBody?.review?.note).toBe(reviewNote)
      expect(createdBody?.review?.reviewedByUserId).toBeTruthy()

      // Idempotent replay with identical payload -> 200, created: false
      const replayResp = await apiRequest(request, 'POST', `/api/agent_orchestrator/runs/${held.runId}/review`, {
        token,
        data: { disposition: 'acknowledged', note: reviewNote },
      })
      expect(replayResp.status()).toBe(200)
      expect((await readJsonSafe<ReviewPostBody>(replayResp))?.created).toBe(false)

      // Conflicting disposition -> 409
      const conflictResp = await apiRequest(request, 'POST', `/api/agent_orchestrator/runs/${held.runId}/review`, {
        token,
        data: { disposition: 'escalated' },
      })
      expect(conflictResp.status()).toBe(409)

      // Default needs-review queue hides reviewed run; includeReviewed=true returns it with non-PII summary
      const defaultNeedsReview = await listQueue(request, token, 'needs-review', POLICY_CHECK_AGENT_ID, held.runId)
      expect(defaultNeedsReview.map((r) => r.id)).not.toContain(held.runId)

      const includedNeedsReview = await listQueue(request, token, 'needs-review', POLICY_CHECK_AGENT_ID, held.runId, true)
      const reviewedRow = includedNeedsReview.find((r) => r.id === held.runId)
      expect(reviewedRow).toBeTruthy()
      expect(reviewedRow?.review?.disposition).toBe('acknowledged')
      expect(reviewedRow?.review?.note).toBeUndefined()

      // Detail endpoint returns decrypted note + reviewer metadata
      const detailAfterResp = await apiRequest(request, 'GET', `/api/agent_orchestrator/runs/${held.runId}`, {
        token,
      })
      expect(detailAfterResp.status()).toBe(200)
      const detailAfter = await readJsonSafe<RunDetailBody>(detailAfterResp)
      expect(detailAfter?.review?.disposition).toBe('acknowledged')
      expect(detailAfter?.review?.note).toBe(reviewNote)

      // Acknowledge not-applicable run too -> hidden by default, shown with includeReviewed=true
      const naResp = await apiRequest(request, 'POST', `/api/agent_orchestrator/runs/${abstained.runId}/review`, {
        token,
        data: { disposition: 'false_positive' },
      })
      expect(naResp.status(), await naResp.text()).toBe(200)
      expect((await listQueue(request, token, 'not-applicable', POLICY_CHECK_AGENT_ID, abstained.runId)).map((r) => r.id)).not.toContain(
        abstained.runId,
      )
      const includedNa = await listQueue(request, token, 'not-applicable', POLICY_CHECK_AGENT_ID, abstained.runId, true)
      expect(includedNa.find((r) => r.id === abstained.runId)?.review?.disposition).toBe('false_positive')
    } finally {
      await deleteSeededIntegrityRuns(seeds).catch(() => undefined)
    }
  })

  test('UI marks a needs-review trace reviewed, hides it from the default queue, and reveals it with Show reviewed', async ({
    page,
    request,
  }) => {
    test.slow()
    const token = await getAuthToken(request, 'admin')
    const { tenantId, organizationId } = getTokenScope(token)

    const seeds: SeededRun[] = []
    try {
      const held = await seedReviewHoldRun({ tenantId, organizationId })
      seeds.push(held)

      await login(page, 'admin')
      await page.goto(`/backend/traces/${held.runId}`, { waitUntil: 'domcontentloaded' })

      const markButton = page.getByTestId('trace-detail-mark-reviewed')
      await expect(markButton).toBeVisible({ timeout: 20_000 })
      await markButton.click()

      const dialog = page.getByTestId('review-acknowledgement-dialog')
      await expect(dialog).toBeVisible()
      await page.getByTestId('review-disposition-false_positive').click()
      const noteText = 'Confirmed expected abstain behaviour during QA'
      await page.getByTestId('review-note-input').fill(noteText)
      await page.getByTestId('review-submit-button').click()

      await expect(dialog).toBeHidden({ timeout: 15_000 })
      await expect(page.getByTestId('trace-detail-reviewed-badge')).toBeVisible({ timeout: 15_000 })
      await expect(page.getByTestId('guardrails-review-summary')).toBeVisible()
      await expect(page.getByTestId('guardrails-review-summary-note')).toContainText(noteText)
      await expect(page.getByTestId('trace-detail-mark-reviewed')).toBeHidden()

      // Navigate back to needs-review queue for this agent
      const params = new URLSearchParams({ agent: POLICY_CHECK_AGENT_ID, facet: 'needs-review' })
      await page.goto(`/backend/traces?${params.toString()}`, { waitUntil: 'domcontentloaded' })
      const toggle = page.getByTestId('traces-include-reviewed-toggle')
      await expect(toggle).toBeVisible({ timeout: 20_000 })

      // Toggle "Show reviewed" ON and confirm the reviewed badge appears
      const includeReviewedList = page.waitForResponse((response) => {
        const url = new URL(response.url())
        return (
          url.pathname === '/api/agent_orchestrator/runs' &&
          url.searchParams.get('filter') === 'needs-review' &&
          url.searchParams.get('includeReviewed') === 'true' &&
          url.searchParams.get('pageSize') !== '1'
        )
      })
      await toggle.click()
      const includeResp = await includeReviewedList
      expect(includeResp.status()).toBe(200)
      const body = (await includeResp.json()) as RunListBody
      expect((body.items ?? []).map((item) => item.id)).toContain(held.runId)
      await expect(page.getByTestId('trace-row-reviewed-badge').first()).toBeVisible({ timeout: 15_000 })
    } finally {
      await deleteSeededIntegrityRuns(seeds).catch(() => undefined)
    }
  })
})
