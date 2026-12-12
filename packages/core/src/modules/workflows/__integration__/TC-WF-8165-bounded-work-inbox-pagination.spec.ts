import { expect, test } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import {
  buildAssignedUserTaskDefinitionPayload,
  buildInspectorUserTaskDefinitionPayload,
  cancelWorkflowInstanceIfExists,
  createWorkflowDefinitionFixture,
  deleteTaskBindingEntityTypeIfExists,
  deleteWorkflowDefinitionIfExists,
  findInstanceUserTask,
  listWorkInbox,
  pollWorkInbox,
  registerTaskBindingEntityType,
  startWorkflowInstanceFixture,
} from '@open-mercato/core/helpers/integration/workflowsFixtures'

/**
 * TC-WF-8165 [P1]: Bounded Work Inbox pagination — global canonical ordering across
 * pages, offset ceiling, page-scoped entity-hidden diagnostics, and live Work Inbox UI.
 *
 * Spec: `.ai/specs/2026-11-22-bounded-work-inbox-pagination.md` (#8165, A1/A3/A4/A9/A10).
 *
 * Surfaces under test:
 * - GET /api/workflows/work-inbox
 * - /backend/work-inbox (Work Inbox UI)
 *
 * Self-contained: every fixture is scoped to a run-unique assignee UUID or registered
 * custom entity type and cleaned up in `finally`.
 */
test.describe('TC-WF-8165: bounded Work Inbox pagination', () => {
  test('pages in canonical priority order across pages, enforces offset bounds, and reports page-scoped diagnostics', async ({
    request,
  }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const assignee = randomUUID()
    const stamp = Date.now()
    const definitionIds: string[] = []
    const instanceIds: string[] = []
    const filter = `assignedTo=${encodeURIComponent(assignee)}`

    const specs: Array<{ suffix: string; priority: 'extreme' | 'high' | 'medium' | 'low' }> = [
      { suffix: '-low-1', priority: 'low' },
      { suffix: '-extreme-1', priority: 'extreme' },
      { suffix: '-medium-1', priority: 'medium' },
      { suffix: '-high-1', priority: 'high' },
      { suffix: '-low-2', priority: 'low' },
    ]

    // An unregistered entityType triggers `denied:unknown-entity-type` for a non-superadmin
    // `workflows.tasks.view_all` admin, exercising page-scoped diagnostics (#8165 Q3/A4).
    const unregisteredEntityType = `qa_hidden_${stamp}:secret_record`

    try {
      const taskIdBySuffix = new Map<string, string>()

      for (const spec of specs) {
        const payload = buildInspectorUserTaskDefinitionPayload(stamp, {
          suffix: `-8165${spec.suffix}`,
          stepName: `Bounded ${spec.priority} ${spec.suffix} ${stamp}`,
          userTaskConfig: {
            assignedTo: assignee,
            priority: spec.priority,
            formSchema: { properties: { approved: { type: 'boolean' } } },
          },
        })
        definitionIds.push(await createWorkflowDefinitionFixture(request, adminToken, payload))
        const instanceId = await startWorkflowInstanceFixture(request, adminToken, {
          workflowId: payload.workflowId,
          initialContext: {},
        })
        instanceIds.push(instanceId)
        const task = await findInstanceUserTask(request, adminToken, instanceId, { statuses: ['PENDING'] })
        expect(task?.id).toBeTruthy()
        taskIdBySuffix.set(spec.suffix, task!.id!)
      }

      // Verify full canonical ordering across the 5 visible tasks.
      const full = await pollWorkInbox(
        request,
        adminToken,
        `?${filter}&limit=100`,
        (body) => (body.data ?? []).length === 5,
        { timeoutMs: 15_000 },
      )
      const ordered = (full?.data ?? []).map((row) => row.id!)
      expect(ordered).toHaveLength(5)
      expect(ordered[0], 'extreme priority ranks first').toBe(taskIdBySuffix.get('-extreme-1'))
      expect(ordered[1], 'high priority ranks second').toBe(taskIdBySuffix.get('-high-1'))
      expect(ordered[2], 'medium priority ranks third').toBe(taskIdBySuffix.get('-medium-1'))
      expect(full?.pagination).toMatchObject({ total: 5, hasMore: false })
      expect(full?.meta?.degradedKinds).toEqual([])
      expect(full?.meta?.sourceIssues, 'healthy built-in sources emit no sourceIssues').toBeUndefined()

      // Consecutive small pages concatenate cleanly to the exact global order with no gaps/repeats.
      const page0 = await listWorkInbox(request, adminToken, `?${filter}&limit=2&offset=0`)
      const page1 = await listWorkInbox(request, adminToken, `?${filter}&limit=2&offset=2`)
      const page2 = await listWorkInbox(request, adminToken, `?${filter}&limit=2&offset=4`)
      expect(
        [page0, page1, page2].flatMap((page) => (page?.data ?? []).map((row) => row.id)),
      ).toEqual(ordered)
      expect([page0, page1, page2].map((page) => page?.pagination?.total)).toEqual([5, 5, 5])
      expect([page0, page1, page2].map((page) => page?.pagination?.hasMore)).toEqual([true, true, false])

      // Maximum accepted offset returns an empty page with exact total and hasMore: false.
      const deep = await listWorkInbox(request, adminToken, `?${filter}&limit=10&offset=100000`)
      expect(deep?.data ?? []).toEqual([])
      expect(deep?.pagination).toMatchObject({ total: 5, limit: 10, offset: 100000, hasMore: false })

      // First rejected offset returns 400 WORKFLOW_LIST_OFFSET_EXCEEDED.
      const rejected = await apiRequest(
        request,
        'GET',
        `/api/workflows/work-inbox?${filter}&limit=10&offset=100001`,
        { token: adminToken },
      )
      expect(rejected.status()).toBe(400)
      expect(await rejected.json()).toMatchObject({ error: 'WORKFLOW_LIST_OFFSET_EXCEEDED' })

      // Add an extreme-priority task bound to an unregistered entity type so it sits on page 1
      // as a diagnosable entity-hidden candidate for `admin` (`workflows.tasks.view_all`).
      const hiddenPayload = buildInspectorUserTaskDefinitionPayload(stamp, {
        suffix: '-8165-hidden',
        stepName: `Hidden Bounded Task ${stamp}`,
        userTaskConfig: {
          assignedTo: assignee,
          priority: 'extreme',
          entityBindings: [{ entityType: unregisteredEntityType, idPath: 'context.recordId', label: 'Secret' }],
          formSchema: { properties: { approved: { type: 'boolean' } } },
        },
      })
      definitionIds.push(await createWorkflowDefinitionFixture(request, adminToken, hiddenPayload))
      const hiddenInstanceId = await startWorkflowInstanceFixture(request, adminToken, {
        workflowId: hiddenPayload.workflowId,
        initialContext: { recordId: `secret-${stamp}` },
      })
      instanceIds.push(hiddenInstanceId)

      // Poll until total reflects the 6th candidate (5 visible + 1 hidden), then issue a
      // steady-state read so `collectScopedTaskEntityTypes` observes the committed task.
      await pollWorkInbox(
        request,
        adminToken,
        `?${filter}&limit=2&offset=0`,
        (body) => body.pagination?.total === 6,
        { timeoutMs: 15_000 },
      )
      const hiddenPage = await listWorkInbox(request, adminToken, `?${filter}&limit=2&offset=0`)
      expect(hiddenPage?.pagination).toMatchObject({ total: 6, limit: 2, offset: 0, hasMore: true })
      expect(hiddenPage?.diagnostics?.scope).toBe('page')
      expect(hiddenPage?.diagnostics?.candidateCount).toBe(2)
      expect(hiddenPage?.diagnostics?.entityHiddenCount).toBe(1)
      const marker = hiddenPage?.diagnostics?.entityHidden?.[0] as Record<string, unknown> | undefined
      expect(marker).toBeTruthy()
      expect(marker?.reason).toBe('denied:unknown-entity-type')
      expect(marker?.entityType).toBe(unregisteredEntityType)
      // Content-free guarantee: marker carries only id, reason, and entityType.
      expect(Object.keys(marker ?? {}).sort()).toEqual(['entityType', 'id', 'reason'])

      // Page 3 (offset=4, limit=2) does NOT contain the hidden candidate, so page-scoped
      // diagnostics are absent on that page while pagination.total remains 6.
      const tailPage = await listWorkInbox(request, adminToken, `?${filter}&limit=2&offset=4`)
      expect(tailPage?.pagination).toMatchObject({ total: 6, limit: 2, offset: 4, hasMore: false })
      expect(tailPage?.diagnostics).toBeUndefined()
    } finally {
      for (const instanceId of instanceIds) {
        await cancelWorkflowInstanceIfExists(request, adminToken, instanceId)
      }
      for (const definitionId of definitionIds) {
        await deleteWorkflowDefinitionIfExists(request, adminToken, definitionId)
      }
    }
  })

  test('renders canonical server order and claim affordance in the live Work Inbox UI', async ({
    page,
    request,
  }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const stamp = Date.now()
    const entityType = `qa:work_inbox_ui_${stamp}`
    const extremeTitle = `UI Bounded Extreme ${stamp}`
    const lowTitle = `UI Bounded Low ${stamp}`
    const definitionIds: string[] = []
    const instanceIds: string[] = []

    try {
      await registerTaskBindingEntityType(request, adminToken, entityType, `QA UI Bounded ${stamp}`)

      const lowDef = buildInspectorUserTaskDefinitionPayload(stamp, {
        suffix: '-ui-low',
        stepName: lowTitle,
        userTaskConfig: {
          assignedToRoles: ['admin'],
          priority: 'low',
          entityBindings: [{ entityType, idPath: 'context.recordId', label: `Rec ${stamp}` }],
          formSchema: { properties: { approved: { type: 'boolean' } } },
        },
      })
      const extremeDef = buildInspectorUserTaskDefinitionPayload(stamp, {
        suffix: '-ui-extreme',
        stepName: extremeTitle,
        userTaskConfig: {
          assignedToRoles: ['admin'],
          priority: 'extreme',
          entityBindings: [{ entityType, idPath: 'context.recordId', label: `Rec ${stamp}` }],
          formSchema: { properties: { approved: { type: 'boolean' } } },
        },
      })

      // Intentionally start the low-priority task FIRST so canonical ordering must outrank creation order.
      definitionIds.push(await createWorkflowDefinitionFixture(request, adminToken, lowDef))
      instanceIds.push(
        await startWorkflowInstanceFixture(request, adminToken, {
          workflowId: lowDef.workflowId,
          initialContext: { recordId: `ui-rec-low-${stamp}` },
        }),
      )
      definitionIds.push(await createWorkflowDefinitionFixture(request, adminToken, extremeDef))
      instanceIds.push(
        await startWorkflowInstanceFixture(request, adminToken, {
          workflowId: extremeDef.workflowId,
          initialContext: { recordId: `ui-rec-extreme-${stamp}` },
        }),
      )

      await pollWorkInbox(
        request,
        adminToken,
        `?entityType=${encodeURIComponent(entityType)}`,
        (body) => (body.data ?? []).length === 2,
        { timeoutMs: 15_000 },
      )

      await login(page, 'admin')
      await page.goto('/backend/work-inbox')
      await expect(page.getByRole('table')).toBeVisible({ timeout: 15_000 })

      // Apply the entityType filter so only our two fixtures appear on the page.
      const filtersButton = page.getByRole('button', { name: /filters/i })
      if (await filtersButton.isVisible().catch(() => false)) {
        await filtersButton.click()
      }
      const entityTypeInput = page.getByPlaceholder(/sales:order|entity type/i).first()
      await expect(entityTypeInput).toBeVisible({ timeout: 10_000 })
      await entityTypeInput.fill(entityType)

      const applyButton = page.getByRole('button', { name: /^apply$/i }).first()
      await expect(applyButton).toBeVisible({ timeout: 5_000 })
      await applyButton.click()
      await expect(page.getByRole('heading', { name: /^filter$/i })).toBeHidden({ timeout: 5_000 })

      await expect(page.getByText(extremeTitle)).toBeVisible({ timeout: 15_000 })
      await expect(page.getByText(lowTitle)).toBeVisible({ timeout: 15_000 })

      // Verify canonical order in the rendered DOM: extreme row appears above low row.
      const bodyText = await page.locator('tbody').innerText()
      expect(bodyText.indexOf(extremeTitle)).toBeGreaterThanOrEqual(0)
      expect(bodyText.indexOf(lowTitle)).toBeGreaterThan(bodyText.indexOf(extremeTitle))

      // Verify the Claim next affordance is rendered and row claim action works.
      await expect(page.getByRole('button', { name: /claim next/i })).toBeVisible()
      const extremeRow = page.locator('tbody tr', { hasText: extremeTitle })
      const actionsTrigger = extremeRow.getByTestId('work-inbox-task-actions').getByRole('button', { name: /open actions/i })
      await actionsTrigger.click()
      const claimMenuItem = page.getByRole('menuitem', { name: /^claim(\s+task)?$/i })
      await expect(claimMenuItem).toBeVisible({ timeout: 5_000 })
      await claimMenuItem.click()
      const confirmDialog = page.getByRole('alertdialog')
      await expect(confirmDialog).toBeVisible({ timeout: 5_000 })
      await confirmDialog.getByRole('button', { name: /^confirm$/i }).click()
      await expect(extremeRow).toContainText(/in progress/i, { timeout: 10_000 })
    } finally {
      for (const instanceId of instanceIds) {
        await cancelWorkflowInstanceIfExists(request, adminToken, instanceId)
      }
      for (const definitionId of definitionIds) {
        await deleteWorkflowDefinitionIfExists(request, adminToken, definitionId)
      }
      await deleteTaskBindingEntityTypeIfExists(request, adminToken, entityType)
    }
  })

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
