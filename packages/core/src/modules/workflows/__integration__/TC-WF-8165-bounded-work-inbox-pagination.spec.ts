import { expect, test } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  buildAssignedUserTaskDefinitionPayload,
  cancelWorkflowInstanceIfExists,
  createWorkflowDefinitionFixture,
  deleteWorkflowDefinitionIfExists,
  listWorkInbox,
  pollWorkInbox,
  startWorkflowInstanceFixture,
} from '@open-mercato/core/helpers/integration/workflowsFixtures'

/**
 * TC-WF-8165 [P1]: the unified Work Inbox pages over one global order without
 * materializing the skipped prefix.
 *
 * Spec `.ai/specs/2026-11-22-bounded-work-inbox-pagination.md` (#8165).
 *
 * Surface under test: GET /api/workflows/work-inbox
 * - consecutive pages concatenate to the first-page order with no gaps or repeats;
 * - `pagination.total` is exact and `hasMore` turns false on the last page;
 * - the maximum accepted offset returns an empty page with the same exact total;
 * - every healthy built-in source answers, so `meta.sourceIssues` is absent.
 *
 * Self-contained: the tasks are assigned to a fresh UUID nobody else uses, so the
 * `assignedTo` narrowing isolates them from seeded and concurrent data.
 */
test.describe('TC-WF-8165: bounded Work Inbox pagination', () => {
  test('pages the merged queue by a stable global order, including a deep offset', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const assignee = randomUUID()
    const stamp = Date.now()
    const definitionIds: string[] = []
    const instanceIds: string[] = []
    const filter = `assignedTo=${encodeURIComponent(assignee)}`

    try {
      const payload = buildAssignedUserTaskDefinitionPayload(stamp, assignee, '-8165')
      definitionIds.push(await createWorkflowDefinitionFixture(request, adminToken, payload))
      for (let index = 0; index < 5; index += 1) {
        instanceIds.push(
          await startWorkflowInstanceFixture(request, adminToken, { workflowId: payload.workflowId, initialContext: {} }),
        )
      }

      const full = await pollWorkInbox(
        request,
        adminToken,
        `?${filter}&limit=100`,
        (body) => (body.data ?? []).length >= 5,
        { timeoutMs: 15_000 },
      )
      const ordered = (full?.data ?? []).map((row) => row.id)
      expect(ordered, 'every started instance produced one inbox row').toHaveLength(5)
      expect(full?.pagination).toMatchObject({ total: 5, hasMore: false })
      expect(full?.meta?.sourceIssues, 'healthy built-in sources report no issue').toBeUndefined()

      const pages = []
      for (const offset of [0, 2, 4]) {
        pages.push(await listWorkInbox(request, adminToken, `?${filter}&limit=2&offset=${offset}`))
      }
      expect(pages.flatMap((page) => (page?.data ?? []).map((row) => row.id))).toEqual(ordered)
      expect(pages.map((page) => page?.pagination?.total)).toEqual([5, 5, 5])
      expect(pages.map((page) => page?.pagination?.hasMore)).toEqual([true, true, false])

      const deep = await listWorkInbox(request, adminToken, `?${filter}&limit=10&offset=100000`)
      expect(deep?.data ?? []).toEqual([])
      expect(deep?.pagination).toMatchObject({ total: 5, offset: 100000, hasMore: false })
    } finally {
      for (const instanceId of instanceIds) {
        await cancelWorkflowInstanceIfExists(request, adminToken, instanceId)
      }
      for (const definitionId of definitionIds) {
        await deleteWorkflowDefinitionIfExists(request, adminToken, definitionId)
      }
    }
  })
})
