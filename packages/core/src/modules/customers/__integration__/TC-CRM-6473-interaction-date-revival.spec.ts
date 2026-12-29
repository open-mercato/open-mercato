import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createPersonFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { expectOperation, redoOk, skipIfUndoTestsDisabled, undoOk } from '@open-mercato/core/helpers/integration/undoHarness'

export const integrationMeta = { dependsOnModules: ['customers', 'audit_logs'] }

const INTERACTIONS_PATH = '/api/customers/interactions'
const INITIAL_SCHEDULED_AT = '2026-09-01T09:00:00.000Z'
const INITIAL_OCCURRED_AT = '2026-09-01T10:30:00.000Z'
const INITIAL_RECURRENCE_END = '2026-10-01T09:00:00.000Z'
const UPDATED_SCHEDULED_AT = '2026-09-03T11:00:00.000Z'
const UPDATED_OCCURRED_AT = '2026-09-03T12:30:00.000Z'
const UPDATED_RECURRENCE_END = '2026-10-15T11:00:00.000Z'

async function readInteraction(
  request: APIRequestContext,
  token: string,
  personId: string,
  interactionId: string,
): Promise<Record<string, unknown> | undefined> {
  const response = await apiRequest(
    request,
    'GET',
    `${INTERACTIONS_PATH}?entityId=${encodeURIComponent(personId)}&limit=100`,
    { token },
  )
  expect(response.ok(), `GET ${INTERACTIONS_PATH} should succeed`).toBeTruthy()
  const body = await readJsonSafe<{ items?: Array<Record<string, unknown>> }>(response)
  return body?.items?.find((item) => item.id === interactionId)
}

test.describe('TC-CRM-6473: customer interaction dates survive undo and redo', () => {
  test.beforeEach(() => skipIfUndoTestsDisabled())

  test('restores scheduledAt, occurredAt, and recurrenceEnd across create-undo-redo, update-undo, complete-undo, cancel-undo, and delete-undo', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const marker = `tc6473-${randomUUID()}`
    let personId: string | null = null
    let interactionId: string | null = null

    try {
      personId = await createPersonFixture(request, token, {
        firstName: 'Undo',
        lastName: `DateRevival ${marker}`,
        displayName: `Undo DateRevival ${marker}`,
      })

      // 1. Create interaction with all date fields -> undo create -> redo create
      const created = await apiRequest(request, 'POST', INTERACTIONS_PATH, {
        token,
        data: {
          entityId: personId,
          interactionType: 'meeting',
          title: `${marker}-initial`,
          status: 'planned',
          scheduledAt: INITIAL_SCHEDULED_AT,
          occurredAt: INITIAL_OCCURRED_AT,
          recurrenceRule: 'FREQ=WEEKLY;COUNT=4',
          recurrenceEnd: INITIAL_RECURRENCE_END,
        },
      })
      expect(created.status(), `POST ${INTERACTIONS_PATH} status ${created.status()}`).toBe(201)
      const createOp = expectOperation(created, 'customers interaction create')
      const createdId = expectId(createOp.resourceId, 'interaction id must be returned')
      interactionId = createdId

      await undoOk(request, token, createOp.undoToken, 'customers interaction undo create')
      expect(await readInteraction(request, token, personId, createdId)).toBeUndefined()

      await redoOk(request, token, createOp.logId, 'customers interaction redo create')
      const afterCreateRedo = await readInteraction(request, token, personId, createdId)
      expect(afterCreateRedo?.id).toBe(createdId)
      expect(afterCreateRedo?.scheduledAt).toBe(INITIAL_SCHEDULED_AT)
      expect(afterCreateRedo?.occurredAt).toBe(INITIAL_OCCURRED_AT)
      expect(afterCreateRedo?.recurrenceEnd).toBe(INITIAL_RECURRENCE_END)

      // 2. Update date fields & title -> undo update
      const updated = await apiRequest(request, 'PUT', INTERACTIONS_PATH, {
        token,
        data: {
          id: createdId,
          title: `${marker}-updated`,
          scheduledAt: UPDATED_SCHEDULED_AT,
          occurredAt: UPDATED_OCCURRED_AT,
          recurrenceEnd: UPDATED_RECURRENCE_END,
        },
      })
      expect(updated.status(), `PUT ${INTERACTIONS_PATH} status ${updated.status()}`).toBe(200)
      const updateOp = expectOperation(updated, 'customers interaction update')
      const afterUpdate = await readInteraction(request, token, personId, createdId)
      expect(afterUpdate?.title).toBe(`${marker}-updated`)
      expect(afterUpdate?.scheduledAt).toBe(UPDATED_SCHEDULED_AT)
      expect(afterUpdate?.occurredAt).toBe(UPDATED_OCCURRED_AT)
      expect(afterUpdate?.recurrenceEnd).toBe(UPDATED_RECURRENCE_END)

      await undoOk(request, token, updateOp.undoToken, 'customers interaction undo update')
      const afterUpdateUndo = await readInteraction(request, token, personId, createdId)
      expect(afterUpdateUndo?.title).toBe(`${marker}-initial`)
      expect(afterUpdateUndo?.scheduledAt).toBe(INITIAL_SCHEDULED_AT)
      expect(afterUpdateUndo?.occurredAt).toBe(INITIAL_OCCURRED_AT)
      expect(afterUpdateUndo?.recurrenceEnd).toBe(INITIAL_RECURRENCE_END)

      // 3. Complete interaction -> undo complete
      const completed = await apiRequest(request, 'POST', `${INTERACTIONS_PATH}/complete`, {
        token,
        data: { id: createdId, occurredAt: UPDATED_OCCURRED_AT },
      })
      expect(completed.ok(), `POST ${INTERACTIONS_PATH}/complete status ${completed.status()}`).toBeTruthy()
      const completeOp = expectOperation(completed, 'customers interaction complete')
      const afterComplete = await readInteraction(request, token, personId, createdId)
      expect(afterComplete?.status).toBe('done')
      expect(afterComplete?.occurredAt).toBe(UPDATED_OCCURRED_AT)

      await undoOk(request, token, completeOp.undoToken, 'customers interaction undo complete')
      const afterCompleteUndo = await readInteraction(request, token, personId, createdId)
      expect(afterCompleteUndo?.status).toBe('planned')
      expect(afterCompleteUndo?.occurredAt).toBe(INITIAL_OCCURRED_AT)

      // 4. Cancel interaction -> undo cancel
      const canceled = await apiRequest(request, 'POST', `${INTERACTIONS_PATH}/cancel`, {
        token,
        data: { id: createdId },
      })
      expect(canceled.ok(), `POST ${INTERACTIONS_PATH}/cancel status ${canceled.status()}`).toBeTruthy()
      const cancelOp = expectOperation(canceled, 'customers interaction cancel')
      const afterCancel = await readInteraction(request, token, personId, createdId)
      expect(afterCancel?.status).toBe('canceled')

      await undoOk(request, token, cancelOp.undoToken, 'customers interaction undo cancel')
      const afterCancelUndo = await readInteraction(request, token, personId, createdId)
      expect(afterCancelUndo?.status).toBe('planned')
      expect(afterCancelUndo?.occurredAt).toBe(INITIAL_OCCURRED_AT)

      // 5. Delete interaction -> undo delete
      const deleted = await apiRequest(request, 'DELETE', `${INTERACTIONS_PATH}?id=${encodeURIComponent(createdId)}`, {
        token,
      })
      expect(deleted.ok(), `DELETE ${INTERACTIONS_PATH} status ${deleted.status()}`).toBeTruthy()
      const deleteOp = expectOperation(deleted, 'customers interaction delete')
      expect(await readInteraction(request, token, personId, createdId)).toBeUndefined()

      await undoOk(request, token, deleteOp.undoToken, 'customers interaction undo delete')
      const afterDeleteUndo = await readInteraction(request, token, personId, createdId)
      expect(afterDeleteUndo?.id).toBe(createdId)
      expect(afterDeleteUndo?.scheduledAt).toBe(INITIAL_SCHEDULED_AT)
      expect(afterDeleteUndo?.occurredAt).toBe(INITIAL_OCCURRED_AT)
      expect(afterDeleteUndo?.recurrenceEnd).toBe(INITIAL_RECURRENCE_END)
    } finally {
      await deleteEntityIfExists(request, token, INTERACTIONS_PATH, interactionId)
      await deleteEntityIfExists(request, token, '/api/customers/people', personId)
    }
  })
})
