import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { createUserFixture, deleteUserIfExists } from '@open-mercato/core/helpers/integration/authFixtures'
import { getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  cleanupConsentDataForUser,
  uniqueStamp,
  withConsentLogService,
} from './helpers/consentFixtures'

test.beforeAll(async () => {
  await withConsentLogService(async () => undefined)
})

/**
 * TC-AUTH-049: Consent idempotency under sequential and concurrent retries.
 * Recording the same `idempotencyKey` twice sequentially and twice concurrently yields
 * exactly one `consent_events` row and one `user_consents` projection row, with the
 * duplicate attempt reporting `deduplicated: true`.
 */
test.describe('TC-AUTH-049: Consent recording idempotency under sequential and concurrent retries', () => {
  test('deduplicates sequential and concurrent retries against the real database unique index', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const { tenantId, organizationId } = getTokenContext(superadminToken)
    const stamp = uniqueStamp()
    let userId: string | null = null
    const subjectRefs: string[] = []

    try {
      userId = await createUserFixture(request, superadminToken, {
        email: `qa-tc-auth-049-${stamp}@example.test`,
        password: 'StrongSecret123!',
        organizationId,
        roles: [],
        name: `QA Consent Idempotency ${stamp}`,
      })

      // 1. Sequential retry with identical idempotencyKey.
      const seqKey = `tc-auth-049:${stamp}:seq:terms`
      const seqFirst = await withConsentLogService((svc) =>
        svc.record({
          userId: userId!,
          tenantId,
          organizationId,
          consentType: 'terms',
          action: 'granted',
          source: 'onboarding',
          document: {
            kind: 'terms',
            version: 1,
            contentHash: `sha256:${'d'.repeat(64)}`,
          },
          idempotencyKey: seqKey,
        }),
      )
      subjectRefs.push(seqFirst.subjectRef)
      expect(seqFirst.deduplicated).toBe(false)

      const seqSecond = await withConsentLogService((svc) =>
        svc.record({
          userId: userId!,
          tenantId,
          organizationId,
          consentType: 'terms',
          action: 'granted',
          source: 'onboarding',
          document: {
            kind: 'terms',
            version: 1,
            contentHash: `sha256:${'d'.repeat(64)}`,
          },
          idempotencyKey: seqKey,
        }),
      )
      expect(seqSecond.deduplicated).toBe(true)
      expect(seqSecond.eventId).toBe(seqFirst.eventId)

      // 2. Concurrent retry with identical idempotencyKey racing against DB unique constraint.
      const concKey = `tc-auth-049:${stamp}:conc:marketing`
      const [concA, concB] = await Promise.all([
        withConsentLogService((svc) =>
          svc.record({
            userId: userId!,
            tenantId,
            organizationId,
            consentType: 'marketing_email',
            action: 'granted',
            source: 'onboarding',
            idempotencyKey: concKey,
          }),
        ),
        withConsentLogService((svc) =>
          svc.record({
            userId: userId!,
            tenantId,
            organizationId,
            consentType: 'marketing_email',
            action: 'granted',
            source: 'onboarding',
            idempotencyKey: concKey,
          }),
        ),
      ])
      subjectRefs.push(concA.subjectRef, concB.subjectRef)

      expect(concA.eventId).toBe(concB.eventId)
      const dedupFlags = [concA.deduplicated, concB.deduplicated].sort()
      expect(dedupFlags).toEqual([false, true])

      // 3. Assert exact DB row counts: 1 event per key, 1 projection per consent_type.
      const counts = await withClient(async (client) => {
        const seqEvents = await client.query<{ count: string }>(
          'select count(*)::text as count from consent_events where tenant_id = $1 and idempotency_key = $2',
          [tenantId, seqKey],
        )
        const concEvents = await client.query<{ count: string }>(
          'select count(*)::text as count from consent_events where tenant_id = $1 and idempotency_key = $2',
          [tenantId, concKey],
        )
        const projections = await client.query<{ consent_type: string; count: string }>(
          'select consent_type, count(*)::text as count from user_consents where user_id = $1 group by consent_type order by consent_type',
          [userId],
        )
        return {
          seqEvents: Number(seqEvents.rows[0]?.count ?? 0),
          concEvents: Number(concEvents.rows[0]?.count ?? 0),
          projections: projections.rows.map((r) => ({ consentType: r.consent_type, count: Number(r.count) })),
        }
      })

      expect(counts.seqEvents).toBe(1)
      expect(counts.concEvents).toBe(1)
      expect(counts.projections).toEqual([
        { consentType: 'marketing_email', count: 1 },
        { consentType: 'terms', count: 1 },
      ])
    } finally {
      await cleanupConsentDataForUser(userId, subjectRefs)
      await deleteUserIfExists(request, superadminToken, userId).catch(() => undefined)
    }
  })
})

for (const firstOperation of ['record', 'erase'] as const) {
  test(`serializes consent writes when ${firstOperation} holds the subject lock first`, async ({ request }) => {
    const token = await getAuthToken(request, 'superadmin')
    const { tenantId, organizationId } = getTokenContext(token)
    const stamp = uniqueStamp()
    const userId = await createUserFixture(request, token, {
      email: `qa-consent-lock-${stamp}@example.test`,
      password: 'StrongSecret123!',
      organizationId,
      roles: [],
      name: `QA Consent Lock ${stamp}`,
    })
    const subjectRefs: string[] = []
    const record = (suffix: string) => withConsentLogService(async (service) => {
      const result = await service.record({
        userId, tenantId, organizationId,
        consentType: 'terms', action: 'granted', ipAddress: '192.0.2.1',
        idempotencyKey: `qa-consent-lock:${stamp}:${suffix}`,
      })
      subjectRefs.push(result.subjectRef)
      return result
    })
    const erase = () => withConsentLogService((service) => service.eraseConsentSubject({ userId, tenantId }))

    try {
      const initial = await record('initial')
      const pending: Promise<unknown>[] = []
      const start = (operation: 'record' | 'erase') => {
        const work = operation === 'record' ? record('concurrent') : erase()
        pending.push(work)
        void work.catch(() => undefined)
      }
      try {
        await withClient(async (client) => {
          await client.query('begin')
          try {
            const projection = await client.query(
              'select id from user_consents where user_id = $1 and tenant_id = $2 and consent_type = $3 for update',
              [userId, tenantId, 'terms'],
            )
            expect(projection.rowCount).toBe(1)
            start(firstOperation)
            await expect.poll(async () => {
              const { rows } = await client.query<{ blocked: boolean }>(
                'select exists (select from pg_stat_activity where pg_backend_pid() = any(pg_blocking_pids(pid))) as blocked',
              )
              return rows[0]?.blocked
            }).toBe(true)
            start(firstOperation === 'record' ? 'erase' : 'record')
            await expect.poll(async () => {
              const { rows } = await client.query<{ blocked: boolean }>(`
                select exists (
                  select from pg_stat_activity as activity
                  where activity.wait_event = 'advisory'
                    and exists (
                      select from unnest(pg_blocking_pids(activity.pid)) as holder(pid)
                      where pg_backend_pid() = any(pg_blocking_pids(holder.pid))
                    )
                ) as blocked
              `)
              return rows[0]?.blocked
            }).toBe(true)
          } finally {
            await client.query('rollback')
          }
        })
      } finally {
        await Promise.all(pending)
      }

      const rows = await withClient(async (client) => {
        const events = await client.query<{ subject_ref: string; ip_address: string | null }>(
          'select subject_ref, ip_address from consent_events where subject_ref = any($1::text[]) and tenant_id = $2 order by idempotency_key',
          [subjectRefs, tenantId],
        )
        const projections = await client.query('select id from user_consents where user_id = $1 and tenant_id = $2', [userId, tenantId])
        return { events: events.rows, projectionCount: projections.rowCount }
      })
      expect(rows.events).toHaveLength(2)
      const erasedEvents = rows.events.filter((row) => row.subject_ref === initial.subjectRef)
      expect(erasedEvents).toHaveLength(firstOperation === 'record' ? 2 : 1)
      expect(erasedEvents.every((row) => row.ip_address === null)).toBe(true)
      if (firstOperation === 'record') {
        expect(rows.projectionCount).toBe(0)
      } else {
        expect(rows.events.find((row) => row.subject_ref !== initial.subjectRef)).toMatchObject({ ip_address: expect.any(String) })
        expect(rows.projectionCount).toBe(1)
      }
    } finally {
      await cleanupConsentDataForUser(userId, subjectRefs)
      await deleteUserIfExists(request, token, userId)
    }
  })
}
