import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { createUserFixture, deleteUserIfExists } from '@open-mercato/core/helpers/integration/authFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { expectOperation, undoOk } from '@open-mercato/core/helpers/integration/undoHarness'
import {
  cleanupConsentDataForUser,
  uniqueStamp,
  withConsentLogService,
} from './helpers/consentFixtures'

async function snapshotConsentTables(userId: string, subjectRef: string) {
  return withClient(async (client) => {
    const subjects = await client.query(
      'select * from consent_subjects where user_id = $1 order by id asc',
      [userId],
    )
    const events = await client.query(
      'select * from consent_events where subject_ref = $1 order by id asc',
      [subjectRef],
    )
    const projections = await client.query(
      'select * from user_consents where user_id = $1 order by id asc',
      [userId],
    )
    return {
      subjects: JSON.stringify(subjects.rows),
      events: JSON.stringify(events.rows),
      projections: JSON.stringify(projections.rows),
      anonymizedCount: events.rows.filter((r) => Boolean((r as Record<string, unknown>).anonymized_at)).length,
    }
  })
}

/**
 * TC-AUTH-048: Ordinary `auth.users.delete` and undo leave all three consent tables
 * byte-identical (`consent_subjects`, `consent_events`, `user_consents`), keep
 * `anonymized_at` NULL, and never write a consent snapshot into `action_logs.command_payload`.
 */
test.describe('TC-AUTH-048: Ordinary user delete + undo leaves consent tables untouched', () => {
  test.beforeAll(async () => {
    await withConsentLogService(async () => undefined)
  })

  test('keeps consent tables byte-identical across delete and undo with consent-free action_logs', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const { tenantId, organizationId } = getTokenContext(superadminToken)
    const stamp = uniqueStamp()
    let userId: string | null = null
    const subjectRefs: string[] = []

    try {
      userId = await createUserFixture(request, superadminToken, {
        email: `qa-tc-auth-048-${stamp}@example.test`,
        password: 'StrongSecret123!',
        organizationId,
        roles: [],
        name: `QA Delete Undo Consent ${stamp}`,
      })

      const rec = await withConsentLogService((svc) =>
        svc.record({
          userId: userId!,
          tenantId,
          organizationId,
          consentType: 'terms',
          action: 'granted',
          source: 'onboarding',
          ipAddress: '198.51.100.88',
          document: {
            kind: 'terms',
            version: 1,
            contentHash: `sha256:${'c'.repeat(64)}`,
          },
          idempotencyKey: `tc-auth-048:${stamp}:terms`,
        }),
      )
      subjectRefs.push(rec.subjectRef)

      const beforeSnapshot = await snapshotConsentTables(userId, rec.subjectRef)
      expect(beforeSnapshot.anonymizedCount).toBe(0)

      // 1. Delete user through auth.users.delete command.
      const deleteRes = await apiRequest(
        request,
        'DELETE',
        `/api/auth/users?id=${encodeURIComponent(userId)}`,
        { token: superadminToken },
      )
      expect(deleteRes.status(), 'DELETE /api/auth/users should return 200').toBe(200)
      const deleteOp = expectOperation(deleteRes, 'auth.users.delete')

      // 2. Assert all three consent tables are byte-identical after delete and action_logs has NO consent snapshot.
      const afterDeleteSnapshot = await snapshotConsentTables(userId, rec.subjectRef)
      expect(afterDeleteSnapshot.subjects).toBe(beforeSnapshot.subjects)
      expect(afterDeleteSnapshot.events).toBe(beforeSnapshot.events)
      expect(afterDeleteSnapshot.projections).toBe(beforeSnapshot.projections)
      expect(afterDeleteSnapshot.anonymizedCount).toBe(0)

      const actionLogPayload = await withClient(async (client) => {
        const res = await client.query<{
          command_payload: unknown
          snapshot_before: unknown
          snapshot_after: unknown
        }>(
          'select command_payload, snapshot_before, snapshot_after from action_logs where id = $1',
          [deleteOp.logId],
        )
        return res.rows[0] ?? null
      })
      expect(actionLogPayload, 'delete action log row should exist').toBeTruthy()
      const serializedLog = JSON.stringify(actionLogPayload).toLowerCase()
      expect(serializedLog).not.toContain('user_consents')
      expect(serializedLog).not.toContain('consent_events')
      expect(serializedLog).not.toContain('consent_subjects')
      expect(serializedLog).not.toContain('subject_salt')
      expect(serializedLog).not.toContain('integrity_hash')

      // 3. Undo the delete -> user restored and consent history still reads back intact.
      await undoOk(request, superadminToken, deleteOp.undoToken, 'auth.users.delete undo')

      const afterUndoSnapshot = await snapshotConsentTables(userId, rec.subjectRef)
      expect(afterUndoSnapshot.subjects).toBe(beforeSnapshot.subjects)
      expect(afterUndoSnapshot.events).toBe(beforeSnapshot.events)
      expect(afterUndoSnapshot.projections).toBe(beforeSnapshot.projections)
      expect(afterUndoSnapshot.anonymizedCount).toBe(0)

      const eventsRes = await apiRequest(
        request,
        'GET',
        `/api/auth/users/consents/events?userId=${encodeURIComponent(userId)}`,
        { token: superadminToken },
      )
      expect(eventsRes.status()).toBe(200)
      const eventsBody = await readJsonSafe<{ ok?: boolean; items?: Array<{ consentType: string; integrityValid: boolean }> }>(
        eventsRes,
      )
      expect(eventsBody?.ok).toBe(true)
      expect(eventsBody?.items).toHaveLength(1)
      expect(eventsBody?.items?.[0]).toMatchObject({ consentType: 'terms', integrityValid: true })
    } finally {
      await cleanupConsentDataForUser(userId, subjectRefs)
      await deleteUserIfExists(request, superadminToken, userId).catch(() => undefined)
    }
  })
})
