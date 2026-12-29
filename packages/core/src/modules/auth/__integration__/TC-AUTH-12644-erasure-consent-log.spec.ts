import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createUserFixture, deleteUserIfExists } from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createFreshOrgActor } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import { cleanupConsentDataForUser, withConsentLogService } from './helpers/consentFixtures'

export const integrationMeta = {
  dependsOnModules: ['data_exit', 'auth'],
  requiredEnvVars: ['OM_ENABLE_ENTERPRISE_MODULES'],
}

/**
 * TC-AUTH-12644: erasing a staff user through the Data Exit erasure routes also erases the
 * user's consent log (PR #12644, GDPR Art. 17).
 *
 * A test-owned organization isolates the erasure preview from custom records created by other tests.
 * The consent reader has that organization as its home because consent reads filter by the token
 * organization. Fixture consents are recorded through `consentLogService` (the only sanctioned writer; there
 * is no HTTP route that records staff consents). The erasure itself runs end to end over HTTP
 * (`/api/data_exit/subjects/erasure/preview` → `/api/data_exit/subjects/erasure` → run worker),
 * and the outcome is read back through `GET /api/auth/users/consents` and
 * `GET /api/auth/users/consents/events`.
 */

type ConsentsResponse = { ok?: boolean; items?: Array<{ consentType?: string }>; total?: number }
type PreviewResponse = {
  canApply: boolean
  planHash: string
  confirmationPhrase: string
  classes: Array<{ classId: string; anonymized: number; deleted: number; tableBreakdown: Array<{ table: string; action: string; count: number }> }>
}

async function readConsents(request: APIRequestContext, token: string, userId: string) {
  const response = await apiRequest(request, 'GET', `/api/auth/users/consents?userId=${encodeURIComponent(userId)}`, { token })
  return { status: response.status(), body: await readJsonSafe<ConsentsResponse>(response) }
}

async function readConsentEvents(request: APIRequestContext, token: string, userId: string) {
  const response = await apiRequest(
    request,
    'GET',
    `/api/auth/users/consents/events?userId=${encodeURIComponent(userId)}&pageSize=100`,
    { token },
  )
  return { status: response.status(), body: await readJsonSafe<ConsentsResponse>(response) }
}

test.describe('TC-AUTH-12644: staff user erasure erases the consent log', () => {
  test.beforeAll(async () => {
    await withConsentLogService(async () => undefined)
  })

  test('anonymize erasure removes consent projections and unlinks consent events', async ({ request }) => {
    expect(process.env.DATABASE_URL?.trim(), 'The integration runner must provide its database').toBeTruthy()
    const superToken = await getAuthToken(request, 'superadmin')
    const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
    const email = `qa-auth-12644-${suffix}@example.com`
    let userId: string | null = null
    let runId: string | null = null
    const subjectRefs: string[] = []
    const consentReader = await createFreshOrgActor(request, {
      label: 'auth-12644-consent-reader',
      features: ['auth.users.edit'],
    })
    const { tenantId, homeOrgId: organizationId, token: consentReaderToken } = consentReader

    try {
      userId = await createUserFixture(request, superToken, {
        email,
        password: `Aa1!${randomUUID()}`,
        organizationId,
        roles: [],
        name: `QA AUTH-12644 ${suffix}`,
      })
      const subjectUserId = userId
      const scopedOrgId = organizationId

      for (const consentType of ['terms', 'marketing_email']) {
        const recorded = await withConsentLogService((service) =>
          service.record({
            userId: subjectUserId,
            tenantId,
            organizationId: scopedOrgId,
            consentType,
            action: 'granted',
            source: 'onboarding',
            ipAddress: '198.51.100.12',
            idempotencyKey: `tc-auth-12644:${suffix}:${consentType}`,
          }),
        )
        subjectRefs.push(recorded.subjectRef)
      }

      const before = await readConsents(request, consentReaderToken, subjectUserId)
      expect(before.status, 'consents are readable before erasure').toBe(200)
      expect((before.body?.items ?? []).map((item) => item.consentType).sort()).toEqual(['marketing_email', 'terms'])
      const eventsBefore = await readConsentEvents(request, consentReaderToken, subjectUserId)
      expect(eventsBefore.status).toBe(200)
      expect(eventsBefore.body?.items ?? []).toHaveLength(2)

      const target = { subjects: [{ kind: 'auth:user', id: subjectUserId }] }
      const previewRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure/preview', {
        token: superToken,
        data: { organizationId: scopedOrgId, mode: 'anonymize', target },
      })
      expect(previewRes.status(), 'erasure preview').toBe(200)
      const preview = await readJsonSafe<PreviewResponse>(previewRes)
      expect(preview?.canApply, JSON.stringify(preview)).toBe(true)
      expect(preview?.classes).toContainEqual(expect.objectContaining({ classId: 'auth.users', anonymized: 1 }))

      const submitRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure', {
        token: superToken,
        data: {
          organizationId: scopedOrgId,
          mode: 'anonymize',
          target,
          planHash: preview!.planHash,
          confirmationText: preview!.confirmationPhrase,
          reasonCode: 'dsr_art17_request',
          ticketRef: `DSR-${suffix}`,
        },
      })
      expect(submitRes.status(), 'erasure submit').toBe(202)
      runId = (await readJsonSafe<{ runId: string }>(submitRes))!.runId

      await drainIntegrationQueue('data-exit-run')
      const detailRes = await apiRequest(request, 'GET', `/api/data_exit/runs/${runId}`, { token: superToken })
      expect(detailRes.status()).toBe(200)
      expect((await readJsonSafe<{ run?: { status?: string } }>(detailRes))?.run?.status).toBe('completed')

      const after = await readConsents(request, consentReaderToken, subjectUserId)
      expect(after.status, 'consents route still answers for the erased user').toBe(200)
      expect(after.body?.items ?? [], 'consent projections are erased').toHaveLength(0)
      const eventsAfter = await readConsentEvents(request, consentReaderToken, subjectUserId)
      expect(eventsAfter.status).toBe(200)
      expect(eventsAfter.body?.items ?? [], 'consent events are no longer linkable to the user').toHaveLength(0)

      await withClient(async (client) => {
        const subjects = await client.query('select 1 from consent_subjects where user_id = $1', [subjectUserId])
        expect(subjects.rowCount, 'consent subject salt is deleted').toBe(0)
        const projections = await client.query('select 1 from user_consents where user_id = $1', [subjectUserId])
        expect(projections.rowCount, 'consent projections are deleted').toBe(0)
        const events = await client.query<{ ip_address: string | null; anonymized_at: Date | null }>(
          'select ip_address, anonymized_at from consent_events where subject_ref = any($1::text[])',
          [subjectRefs],
        )
        expect(events.rowCount, 'ledger events are retained').toBe(2)
        for (const row of events.rows) {
          expect(row.ip_address).toBeNull()
          expect(row.anonymized_at).not.toBeNull()
        }
      })
    } finally {
      if (runId) {
        const erasureRunId = runId
        await withClient(async (client) => {
          await client.query('delete from data_exit_run_items where run_id = $1', [erasureRunId])
          await client.query('delete from data_exit_runs where id = $1', [erasureRunId])
        }).catch(() => undefined)
      }
      try {
        await cleanupConsentDataForUser(userId, subjectRefs)
        await deleteUserIfExists(request, superToken, userId)
      } finally {
        await consentReader.cleanup()
      }
    }
  })
})
