import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { expectOperation, redoOk, skipIfUndoTestsDisabled, undoOk } from '@open-mercato/core/helpers/integration/undoHarness'

export const integrationMeta = { dependsOnModules: ['staff', 'audit_logs'] }

const ACTIVITIES_PATH = '/api/staff/activities'
const TEAM_MEMBERS_PATH = '/api/staff/team-members'
const INITIAL_OCCURRED_AT = '2026-09-01T10:00:00.000Z'
const UPDATED_OCCURRED_AT = '2026-09-02T14:30:00.000Z'

async function readActivity(
  request: APIRequestContext,
  token: string,
  memberId: string,
  activityId: string,
): Promise<Record<string, unknown> | undefined> {
  const response = await apiRequest(
    request,
    'GET',
    `${ACTIVITIES_PATH}?entityId=${encodeURIComponent(memberId)}&pageSize=100`,
    { token },
  )
  expect(response.ok(), `GET ${ACTIVITIES_PATH} should succeed`).toBeTruthy()
  const body = await readJsonSafe<{ items?: Array<Record<string, unknown>> }>(response)
  return body?.items?.find((item) => item.id === activityId)
}

test.describe('TC-STAFF-6473: staff activity occurredAt survives undo and redo', () => {
  test.beforeEach(() => skipIfUndoTestsDisabled())

  test('restores occurredAt across create-undo-redo, update-undo, and delete-undo', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const marker = `tc6473-${randomUUID()}`
    let memberId: string | null = null
    let activityId: string | null = null

    try {
      const memberRes = await apiRequest(request, 'POST', TEAM_MEMBERS_PATH, {
        token,
        data: { displayName: `${marker}-member` },
      })
      expect(memberRes.status()).toBe(201)
      memberId = expectId((await readJsonSafe<{ id?: string }>(memberRes))?.id, 'Team member id must be returned')

      // 1. Create with occurredAt -> undo create -> redo create
      const created = await apiRequest(request, 'POST', ACTIVITIES_PATH, {
        token,
        data: {
          entityId: memberId,
          activityType: 'training',
          subject: `${marker}-initial`,
          occurredAt: INITIAL_OCCURRED_AT,
        },
      })
      expect(created.status()).toBe(201)
      activityId = expectId((await readJsonSafe<{ id?: string }>(created))?.id, 'Activity id must be returned')
      const createOp = expectOperation(created, 'staff activity create')

      await undoOk(request, token, createOp.undoToken, 'staff activity undo create')
      expect(await readActivity(request, token, memberId, activityId)).toBeUndefined()

      await redoOk(request, token, createOp.logId, 'staff activity redo create')
      const afterCreateRedo = await readActivity(request, token, memberId, activityId)
      expect(afterCreateRedo?.id).toBe(activityId)
      expect(afterCreateRedo?.occurredAt).toBe(INITIAL_OCCURRED_AT)

      // 2. Update occurredAt & subject -> undo update
      const updated = await apiRequest(request, 'PUT', ACTIVITIES_PATH, {
        token,
        data: {
          id: activityId,
          subject: `${marker}-updated`,
          occurredAt: UPDATED_OCCURRED_AT,
        },
      })
      expect(updated.status()).toBe(200)
      const updateOp = expectOperation(updated, 'staff activity update')

      await undoOk(request, token, updateOp.undoToken, 'staff activity undo update')
      const afterUpdateUndo = await readActivity(request, token, memberId, activityId)
      expect(afterUpdateUndo?.subject).toBe(`${marker}-initial`)
      expect(afterUpdateUndo?.occurredAt).toBe(INITIAL_OCCURRED_AT)

      // 3. Delete activity with occurredAt -> undo delete
      const deleted = await apiRequest(request, 'DELETE', `${ACTIVITIES_PATH}?id=${encodeURIComponent(activityId)}`, {
        token,
      })
      expect(deleted.ok()).toBeTruthy()
      const deleteOp = expectOperation(deleted, 'staff activity delete')
      expect(await readActivity(request, token, memberId, activityId)).toBeUndefined()

      await undoOk(request, token, deleteOp.undoToken, 'staff activity undo delete')
      const afterDeleteUndo = await readActivity(request, token, memberId, activityId)
      expect(afterDeleteUndo?.id).toBe(activityId)
      expect(afterDeleteUndo?.occurredAt).toBe(INITIAL_OCCURRED_AT)
    } finally {
      try {
        if (activityId) {
          await apiRequest(request, 'DELETE', `${ACTIVITIES_PATH}?id=${encodeURIComponent(activityId)}`, { token }).catch(() => {})
        }
      } finally {
        if (memberId) {
          await apiRequest(request, 'DELETE', `${TEAM_MEMBERS_PATH}?id=${encodeURIComponent(memberId)}`, { token }).catch(() => {})
        }
      }
    }
  })
})
