import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  Cleanup,
  addProjectMember,
  createProject,
  createStaffPerson,
} from '@open-mercato/core/modules/staff/__integration__/support/fixtures'
import {
  acquireRecordLock,
  getRecordLockSettings,
  releaseRecordLock,
  saveRecordLockSettings,
  waitForNotification,
  type NotificationItem,
  type RecordLockSettings,
} from './helpers/recordLocks'

export const integrationMeta = {
  dependsOnModules: ['record_locks', 'staff', 'notifications'],
}

const TIME_ENTRIES_PATH = '/api/staff/timesheets/time-entries'
const TIME_ENTRY_RESOURCE_KIND = 'staff.timesheets.time_entry'

/**
 * TC-LOCK-STAFF-time-entry-notification (#8236):
 * Time-entry record-lock conflict notifications must pass target read access and
 * link directly to `/backend/staff/time-tracking/entries?ids=<entryId>`.
 */
test.describe('TC-LOCK-STAFF-time-entry-notification: time entry conflict notification link', () => {
  test.describe.configure({ timeout: 90_000 })

  test('sends a conflict notification deep-linking to the conflicting time entry', async ({ request }) => {
    const admin = await getAuthToken(request, 'admin')
    const superadmin = await getAuthToken(request, 'superadmin')
    const cleanup = new Cleanup()
    let originalSettings: RecordLockSettings | null = null
    let entryId: string | null = null
    let ownerLockToken: string | null = null

    try {
      originalSettings = await getRecordLockSettings(request, superadmin)
      await saveRecordLockSettings(request, superadmin, {
        ...originalSettings,
        enabled: true,
        strategy: 'optimistic',
        enabledResources: [TIME_ENTRY_RESOURCE_KIND],
        notifyOnConflict: true,
      })

      const owner = await createStaffPerson(request, admin, cleanup, 'entry-lock-owner', ['admin'])
      const coworker = await createStaffPerson(request, admin, cleanup, 'entry-lock-coworker', ['admin'])
      const project = await createProject(request, admin, cleanup, 'entry-lock-link')
      await addProjectMember(request, admin, project.id, owner.staffMemberId)
      await addProjectMember(request, admin, project.id, coworker.staffMemberId)

      const created = await apiRequest(request, 'POST', TIME_ENTRIES_PATH, {
        token: owner.token,
        data: {
          staffMemberId: owner.staffMemberId,
          timeProjectId: project.id,
          date: new Date().toISOString().slice(0, 10),
          durationMinutes: 30,
          source: 'manual',
          notes: `Initial note ${project.code}`,
        },
      })
      expect(created.status(), 'POST time entry should return 201').toBe(201)
      entryId = expectId((await readJsonSafe<{ id?: string }>(created))?.id, 'Expected time entry id')
      const createdEntryId = entryId
      cleanup.add(async () => {
        await apiRequest(request, 'DELETE', `${TIME_ENTRIES_PATH}?id=${encodeURIComponent(createdEntryId)}`, {
          token: admin,
        }).catch(() => undefined)
      })

      const acquire = await acquireRecordLock(request, owner.token, TIME_ENTRY_RESOURCE_KIND, entryId)
      expect(acquire.status, 'acquireRecordLock should succeed for time entry').toBe(200)
      ownerLockToken = (acquire.body?.lock as { token?: string | null } | undefined)?.token ?? null
      const baseLogId = (acquire.body as { latestActionLogId?: string | null } | null)?.latestActionLogId ?? null
      expect(ownerLockToken).toBeTruthy()
      expect(baseLogId).toBeTruthy()

      const incomingUpdate = await apiRequest(request, 'PUT', TIME_ENTRIES_PATH, {
        token: coworker.token,
        data: { id: entryId, notes: `Coworker edit ${project.code}` },
      })
      expect(incomingUpdate.status(), 'Incoming coworker PUT should succeed').toBe(200)

      const conflictAttempt = await apiRequest(request, 'PUT', TIME_ENTRIES_PATH, {
        token: owner.token,
        headers: {
          'x-om-record-lock-kind': TIME_ENTRY_RESOURCE_KIND,
          'x-om-record-lock-resource-id': entryId,
          'x-om-record-lock-token': ownerLockToken!,
          'x-om-record-lock-base-log-id': baseLogId!,
          'x-om-record-lock-resolution': 'normal',
        },
        data: { id: entryId, notes: `Owner stale edit ${project.code}` },
      })
      expect(conflictAttempt.status(), 'Stale owner PUT should return 409 conflict').toBe(409)
      const conflictBody = (await readJsonSafe<{ code?: string; conflict?: { id?: string } }>(conflictAttempt)) ?? {}
      expect(conflictBody.code).toBe('record_lock_conflict')
      const conflictId = conflictBody.conflict?.id ?? ''
      expect(conflictId.length > 0).toBeTruthy()

      const notification = (await waitForNotification(
        request,
        owner.token,
        'record_locks.conflict.detected',
        (item) => item.sourceEntityId === conflictId,
      )) as NotificationItem & { linkHref?: string | null }

      expect(notification.linkHref).toBe(`/backend/staff/time-tracking/entries?ids=${entryId}`)
      expect(notification.bodyVariables?.changedFields).toContain('Notes')

      const filtered = await apiRequest(
        request,
        'GET',
        `${TIME_ENTRIES_PATH}?ids=${encodeURIComponent(entryId)}`,
        { token: owner.token },
      )
      expect(filtered.status(), 'GET time entries filtered by notification ids should succeed').toBe(200)
      const filteredBody = (await readJsonSafe<{ items?: Array<{ id?: string }> }>(filtered)) ?? {}
      expect(filteredBody.items?.map((item) => item.id)).toEqual([entryId])
    } finally {
      if (ownerLockToken && entryId) {
        await releaseRecordLock(request, admin, TIME_ENTRY_RESOURCE_KIND, entryId, ownerLockToken).catch(() => undefined)
      }
      await cleanup.run()
      if (originalSettings) {
        await saveRecordLockSettings(request, superadmin, originalSettings).catch(() => undefined)
      }
    }
  })
})
