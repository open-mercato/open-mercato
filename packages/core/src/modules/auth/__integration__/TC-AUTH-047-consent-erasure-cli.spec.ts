import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { createUserFixture, deleteUserIfExists } from '@open-mercato/core/helpers/integration/authFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { verifyConsentEventIntegrityHash } from '@open-mercato/core/modules/auth/lib/consentIntegrity'
import {
  cleanupConsentDataForUser,
  runMercatoCli,
  uniqueStamp,
  withConsentLogService,
} from './helpers/consentFixtures'

/**
 * TC-AUTH-047: Subject-erasure consent path (GDPR Art. 17) via `mercato auth erase-consent-subject`.
 * - Destroys `consent_subjects` row and `user_consents` projection rows.
 * - Retains `consent_events` rows with `ip_address = NULL`, `anonymized_at != NULL`,
 *   all sealed fields untouched and original `cev1` seals still verifying.
 * - Re-creating a user with the exact same UUID resolves no ledger history.
 * - Zero `action_logs` rows for the subject carry consent data.
 */
test.describe('TC-AUTH-047: GDPR Art. 17 consent subject erasure via CLI', () => {
  test.beforeAll(async () => {
    await withConsentLogService(async () => undefined)
  })

  test('erases salt and projections using an uppercase UUID while preserving verifiable anonymized cev1 ledger events', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const { tenantId, organizationId } = getTokenContext(superadminToken)
    const stamp = uniqueStamp()
    const userEmail = `qa-tc-auth-047-${stamp}@example.test`
    const password = 'StrongSecret123!'

    let userId: string | null = null
    const subjectRefs: string[] = []

    try {
      userId = await createUserFixture(request, superadminToken, {
        email: userEmail,
        password,
        organizationId,
        roles: [],
        name: `QA Erasure Subject ${stamp}`,
      })

      const docHash = `sha256:${'b'.repeat(64)}`
      const recordedTerms = await withConsentLogService((svc) =>
        svc.record({
          userId: userId!.toLowerCase(),
          tenantId,
          organizationId,
          consentType: 'terms',
          action: 'granted',
          source: 'onboarding',
          ipAddress: '198.51.100.77',
          document: {
            kind: 'terms',
            version: 2,
            contentHash: docHash,
          },
          idempotencyKey: `tc-auth-047:${stamp}:terms`,
        }),
      )
      subjectRefs.push(recordedTerms.subjectRef)

      const recordedMarketing = await withConsentLogService((svc) =>
        svc.record({
          userId: userId!.toLowerCase(),
          tenantId,
          organizationId,
          consentType: 'marketing_email',
          action: 'granted',
          source: 'onboarding',
          ipAddress: '198.51.100.77',
          idempotencyKey: `tc-auth-047:${stamp}:marketing`,
        }),
      )
      subjectRefs.push(recordedMarketing.subjectRef)

      // 1. Run the OSS-reachable CLI erasure command.
      const eraseRes = await runMercatoCli([
        'auth',
        'erase-consent-subject',
        '--user-id',
        userId.toUpperCase(),
        '--tenant-id',
        tenantId,
        '--yes',
      ])
      expect(eraseRes.code, `erase-consent-subject failed: ${eraseRes.stderr}\n${eraseRes.stdout}`).toBe(0)

      // 2. Assert consent_subjects and user_consents are deleted; consent_events remain anonymized & verifiable.
      const dbState = await withClient(async (client) => {
        const subjects = await client.query<{ count: string }>(
          'select count(*)::text as count from consent_subjects where user_id = $1 and tenant_id = $2',
          [userId, tenantId],
        )
        const projections = await client.query<{ count: string }>(
          'select count(*)::text as count from user_consents where user_id = $1 and tenant_id = $2',
          [userId, tenantId],
        )
        const events = await client.query<{
          id: string
          subject_ref: string
          tenant_id: string | null
          consent_type: string
          action: string
          occurred_at: Date
          source: string | null
          ip_address: string | null
          document_id: string | null
          document_kind: string | null
          document_version: number | null
          document_content_hash: string | null
          integrity_hash: string
          anonymized_at: Date | null
        }>(
          `select id, subject_ref, tenant_id, consent_type, action, occurred_at, source,
                  ip_address, document_id, document_kind, document_version, document_content_hash,
                  integrity_hash, anonymized_at
             from consent_events
            where subject_ref = $1
            order by consent_type asc`,
          [recordedTerms.subjectRef],
        )
        const consentActionLogs = await client.query<{ count: string }>(
          `select count(*)::text as count
             from action_logs
            where resource_id = $1
              and (
                coalesce(command_payload::text, '') ilike '%consent%'
                or coalesce(snapshot_before::text, '') ilike '%consent%'
                or coalesce(snapshot_after::text, '') ilike '%consent%'
              )`,
          [userId],
        )
        return {
          subjectsCount: Number(subjects.rows[0]?.count ?? 0),
          projectionsCount: Number(projections.rows[0]?.count ?? 0),
          events: events.rows,
          consentActionLogsCount: Number(consentActionLogs.rows[0]?.count ?? 0),
        }
      })

      expect(dbState.subjectsCount, 'consent_subjects row must be destroyed').toBe(0)
      expect(dbState.projectionsCount, 'user_consents projection rows must be deleted').toBe(0)
      expect(dbState.consentActionLogsCount, 'no action_logs row may carry consent data').toBe(0)
      expect(dbState.events, 'anonymized consent_events rows must be retained').toHaveLength(2)

      for (const row of dbState.events) {
        expect(row.ip_address, 'unsealed ip_address must be cleared on erasure').toBeNull()
        expect(row.anonymized_at, 'anonymized_at must be stamped on erasure').toBeTruthy()
        expect(row.integrity_hash.startsWith('cev1:')).toBe(true)
        const sealOk = verifyConsentEventIntegrityHash(
          {
            subjectRef: row.subject_ref,
            tenantId: row.tenant_id,
            consentType: row.consent_type,
            action: row.action as 'granted' | 'withdrawn',
            occurredAt: new Date(row.occurred_at),
            source: row.source,
            documentId: row.document_id,
            documentKind: row.document_kind,
            documentVersion: row.document_version,
            documentContentHash: row.document_content_hash,
          },
          row.integrity_hash,
        )
        expect(sealOk, `original cev1 seal for ${row.consent_type} must keep verifying after erasure`).toBe(true)
      }

      // 3. Re-creating / querying the same UUID resolves zero ledger history because the salt is destroyed.
      const eventsApiRes = await apiRequest(
        request,
        'GET',
        `/api/auth/users/consents/events?userId=${encodeURIComponent(userId)}`,
        { token: superadminToken },
      )
      expect(eventsApiRes.status()).toBe(200)
      const eventsApiBody = await readJsonSafe<{ ok?: boolean; items?: unknown[]; total?: number }>(eventsApiRes)
      expect(eventsApiBody?.ok).toBe(true)
      expect(eventsApiBody?.items).toEqual([])
      expect(eventsApiBody?.total).toBe(0)

      // Even after deleting and re-inserting a user row with the same UUID, history remains unlinkable.
      const recreatedId = userId
      await withClient(async (client) => {
        await client.query('delete from users where id = $1', [recreatedId])
        await client.query(
          `insert into users (id, email, email_hash, password_hash, is_confirmed, tenant_id, organization_id, created_at)
           values ($1, $2, null, 'recreated-placeholder', true, $3, $4, now())`,
          [recreatedId, `recreated-${stamp}@example.test`, tenantId, organizationId],
        )
      })
      const afterRecreateRes = await apiRequest(
        request,
        'GET',
        `/api/auth/users/consents/events?userId=${encodeURIComponent(recreatedId)}`,
        { token: superadminToken },
      )
      expect(afterRecreateRes.status()).toBe(200)
      expect((await readJsonSafe<{ items?: unknown[] }>(afterRecreateRes))?.items).toEqual([])
    } finally {
      await cleanupConsentDataForUser(userId, subjectRefs)
      await deleteUserIfExists(request, superadminToken, userId).catch(() => undefined)
      if (userId) {
        await withClient(async (client) => {
          await client.query('delete from users where id = $1', [userId])
        }).catch(() => undefined)
      }
    }
  })
})
