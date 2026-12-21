import { expect, test } from '@playwright/test'
import { randomInt } from 'node:crypto'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import {
  getCapturedOmEvents,
  installOmEventCollector,
} from '@open-mercato/core/helpers/integration/sseEventCollector'
import {
  buildSignalDefinitionPayload,
  cancelWorkflowInstanceIfExists,
  createWorkflowDefinitionFixture,
  deleteWorkflowDefinitionIfExists,
  pollWorkflowInstance,
  startWorkflowInstanceFixture,
} from '@open-mercato/core/helpers/integration/workflowsFixtures'

/**
 * TC-WF-12221 [P0] (API + UI): live step events, step sub-status and run-log
 * messages on the run view.
 *
 * Spec `.ai/specs/2026-12-21-workflows-live-step-events.md`.
 *
 * Surfaces under test:
 * - POST /api/workflows/instances/[id]/step-progress (validation, idempotence,
 *   404 for a step that never ran, 409 for a finished attempt)
 * - GET /api/workflows/instances/[id]/steps (`subStatus` on the attempt)
 * - GET /api/workflows/events (`STEP_PROGRESS` row carrying the message)
 * - the DOM Event Bridge (`workflows.step.changed`, payload allowlist)
 * - /backend/instances/[id]: canvas step block reason line, inspector result
 *   card, run log message, and the four guided-tour anchors.
 */

const SIGNAL_NAME = 'call_finished'
const SENTINEL = '__tcWf12221NoReload'
const STEP_ID = 'wait'

type StepRow = { stepId: string; status: string; subStatus?: string | null }

test.describe('TC-WF-12221: live step progress on a run', () => {
  test('a reported sub-status and message reach the open run view live', async ({ page, request }) => {
    test.setTimeout(180_000)

    const token = await getAuthToken(request, 'admin')
    const stamp = Date.now() + randomInt(1_000)

    let definitionId: string | null = null
    let instanceId: string | null = null

    const reportProgress = (data: Record<string, unknown>) =>
      apiRequest(request, 'POST', `/api/workflows/instances/${encodeURIComponent(instanceId!)}/step-progress`, {
        token,
        data,
      })

    try {
      const payload = buildSignalDefinitionPayload(stamp, SIGNAL_NAME, '-progress')
      definitionId = await createWorkflowDefinitionFixture(request, token, payload)
      instanceId = await startWorkflowInstanceFixture(request, token, {
        workflowId: payload.workflowId,
        initialContext: { probe: stamp },
      })
      const parked = await pollWorkflowInstance(
        request,
        token,
        instanceId,
        (instance) => instance.status === 'PAUSED' && instance.currentStepId === STEP_ID,
        { timeoutMs: 40_000 },
      )
      expect(parked?.currentStepId).toBe(STEP_ID)

      const malformed = await reportProgress({ stepId: STEP_ID, subStatus: 'Not A Key' })
      expect(malformed.status(), 'a sub-status must be a machine key').toBe(400)

      const neverRan = await reportProgress({ stepId: 'end', subStatus: 'ringing' })
      expect(neverRan.status(), 'a step that never ran cannot report progress').toBe(404)

      const ringing = await reportProgress({ stepId: STEP_ID, subStatus: 'ringing' })
      expect(ringing.status()).toBe(200)
      expect((await ringing.json()).data).toMatchObject({ stepId: STEP_ID, subStatus: 'ringing', subStatusChanged: true })

      const repeated = await reportProgress({ stepId: STEP_ID, subStatus: 'ringing' })
      expect(repeated.status()).toBe(200)
      expect((await repeated.json()).data, 'repeating the current sub-status is a no-op').toMatchObject({
        subStatusChanged: false,
        logged: false,
      })

      const stepsResponse = await apiRequest(
        request,
        'GET',
        `/api/workflows/instances/${encodeURIComponent(instanceId)}/steps`,
        { token },
      )
      expect(stepsResponse.status()).toBe(200)
      const steps = ((await stepsResponse.json()).data ?? []) as StepRow[]
      expect(steps.find((step) => step.stepId === STEP_ID)).toMatchObject({ status: 'ACTIVE', subStatus: 'ringing' })

      await login(page, 'admin')
      await page.goto(`/backend/instances/${encodeURIComponent(instanceId)}`)

      const canvas = page.locator('[data-tour="workflows.instance.flow-canvas"]')
      await expect(canvas).toBeVisible({ timeout: 30_000 })
      const stepBlock = page.getByTestId(`workflow-run-step-${STEP_ID}`)
      await expect(stepBlock).toHaveAttribute('data-tour', 'workflows.instance.step-node')
      await expect(stepBlock).toHaveAttribute('data-tour-params', JSON.stringify({ stepKey: STEP_ID }))
      await expect(stepBlock).toContainText('Ringing', { timeout: 30_000 })

      await page.evaluate((key) => {
        ;(window as unknown as Record<string, unknown>)[key] = true
      }, SENTINEL)
      await installOmEventCollector(page)
      await page.waitForFunction(
        () => (window as unknown as { __omEventBridgeReady?: boolean }).__omEventBridgeReady === true,
        undefined,
        { timeout: 30_000 },
      )

      const onCall = await reportProgress({ stepId: STEP_ID, subStatus: 'on_call', message: 'Customer picked up' })
      expect(onCall.status()).toBe(200)

      await expect
        .poll(
          async () => {
            const events = await getCapturedOmEvents(page)
            return events.find(
              (event) =>
                event.id === 'workflows.step.changed' &&
                event.payload?.instanceId === instanceId &&
                event.payload?.subStatus === 'on_call',
            )?.payload ?? null
          },
          { timeout: 45_000, intervals: [500, 1_000, 2_000] },
        )
        .toMatchObject({ stepId: STEP_ID, status: 'ACTIVE', previousSubStatus: 'ringing' })
      const stepEvent = (await getCapturedOmEvents(page)).find(
        (event) => event.id === 'workflows.step.changed' && event.payload?.subStatus === 'on_call',
      )
      expect(stepEvent?.payload, 'the broadcast never carries the progress message').not.toHaveProperty('message')

      await expect(stepBlock).toContainText('On call', { timeout: 45_000 })

      await stepBlock.click()
      const resultCard = page.locator(
        `[data-tour="workflows.instance.step-result"][data-tour-params='${JSON.stringify({ stepKey: STEP_ID })}']`,
      )
      await expect(resultCard).toBeVisible({ timeout: 15_000 })
      await expect(resultCard.getByTestId('workflow-step-sub-status')).toHaveText('On call')

      await page.getByRole('tab', { name: /timeline/i }).click()
      const runLog = page.locator('[data-tour="workflows.instance.timeline"]')
      await expect(runLog).toBeVisible()
      await expect(runLog.getByTestId('workflow-run-log-message').filter({ hasText: 'Customer picked up' })).toBeVisible({
        timeout: 30_000,
      })

      const eventsResponse = await apiRequest(
        request,
        'GET',
        `/api/workflows/events?workflowInstanceId=${encodeURIComponent(instanceId)}&eventType=STEP_PROGRESS&pageSize=50`,
        { token },
      )
      expect(eventsResponse.status()).toBe(200)
      const progressRows = ((await eventsResponse.json()).items ?? []) as Array<{
        eventType: string
        eventData?: { message?: string; subStatus?: string }
      }>
      expect(
        progressRows.some(
          (row) => row.eventType === 'STEP_PROGRESS' && row.eventData?.message === 'Customer picked up',
        ),
      ).toBe(true)

      const signal = await apiRequest(
        request,
        'POST',
        `/api/workflows/instances/${encodeURIComponent(instanceId)}/signal`,
        { token, data: { signalName: SIGNAL_NAME, payload: { done: true } } },
      )
      expect(signal.status()).toBe(200)

      await expect
        .poll(
          async () =>
            (await getCapturedOmEvents(page)).some(
              (event) =>
                event.id === 'workflows.step.changed' &&
                event.payload?.instanceId === instanceId &&
                event.payload?.stepId === STEP_ID &&
                event.payload?.status === 'COMPLETED',
            ),
          { timeout: 45_000, intervals: [500, 1_000, 2_000] },
        )
        .toBe(true)

      const late = await reportProgress({ stepId: STEP_ID, subStatus: 'ending' })
      expect(late.status(), 'a finished attempt can no longer change its sub-status').toBe(409)
      expect((await late.json()).code).toBe('WORKFLOW_STEP_NOT_ACTIVE')

      const survived = await page.evaluate(
        (key) => (window as unknown as Record<string, unknown>)[key] === true,
        SENTINEL,
      )
      expect(survived, 'the run view updated live rather than by navigating').toBe(true)
    } finally {
      await cancelWorkflowInstanceIfExists(request, token, instanceId)
      await deleteWorkflowDefinitionIfExists(request, token, definitionId)
    }
  })
})
