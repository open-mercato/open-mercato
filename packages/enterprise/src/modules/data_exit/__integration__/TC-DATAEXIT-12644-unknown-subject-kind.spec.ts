import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createExportOrganization, removeFixtures } from './helpers/dataExit'

export const integrationMeta = {
  dependsOnModules: ['data_exit', 'customers'],
}

/**
 * TC-DATAEXIT-12644-unknown-subject-kind (PR #12644).
 *
 * A subject kind that is well-formed (`module:entity`) but registered by no
 * enabled module must be refused with 422 `unknown_subject_kind` by every route
 * that accepts subject refs, before any run, plan or audit side effect:
 *   POST /api/data_exit/runs (kind=subject)
 *   POST /api/data_exit/subjects/estimate
 *   POST /api/data_exit/subjects/erasure/preview
 *   POST /api/data_exit/subjects/erasure
 *   POST /api/data_exit/subjects/erasure/batch/preview
 *   POST /api/data_exit/subjects/erasure/batch
 * A known kind on the non-mutating routes is the control: it is not refused
 * with `unknown_subject_kind`.
 *
 * Self-contained: a fresh organization is created and removed in `finally`.
 */

const UNKNOWN_KIND = 'qa_unknown_module:ghost_subject'
const KNOWN_KIND = 'customers:person'
const FAKE_PLAN_HASH = `qa-plan-hash-${'x'.repeat(32)}`

type ErrorBody = { error?: string; code?: string }

async function postJson(request: APIRequestContext, token: string, path: string, data: Record<string, unknown>) {
  const response = await apiRequest(request, 'POST', path, { token, data })
  return { status: response.status(), body: await readJsonSafe<ErrorBody>(response) }
}

function expectUnknownSubjectKind(result: { status: number; body: ErrorBody | null }, label: string) {
  expect(result.status, `${label}: ${JSON.stringify(result.body)}`).toBe(422)
  expect(result.body?.code, label).toBe('unknown_subject_kind')
  expect(typeof result.body?.error, label).toBe('string')
  expect(result.body?.error, label).not.toContain(UNKNOWN_KIND)
}

async function countRuns(organizationId: string): Promise<number> {
  return withClient(async (client) => {
    const result = await client.query<{ count: string }>(
      'select count(*)::text as count from data_exit_runs where organization_id = $1',
      [organizationId],
    )
    return Number(result.rows[0]?.count ?? '0')
  })
}

test.describe('TC-DATAEXIT-12644: unknown subject kind is refused with 422', () => {
  test('every subject-accepting data_exit route returns 422 unknown_subject_kind and creates no run', async ({ request }) => {
    expect(process.env.DATABASE_URL?.trim(), 'The integration runner must provide its database').toBeTruthy()
    const token = await getAuthToken(request, 'superadmin')
    const cleanup: Array<() => Promise<unknown>> = []

    try {
      const org = await createExportOrganization(request, token)
      cleanup.unshift(org.remove)
      const unknownSubject = { kind: UNKNOWN_KIND, id: randomUUID() }
      const knownSubject = { kind: KNOWN_KIND, id: randomUUID() }

      expectUnknownSubjectKind(
        await postJson(request, token, '/api/data_exit/runs', {
          kind: 'subject',
          organizationId: org.id,
          subjects: [unknownSubject],
        }),
        'POST /runs (unknown only)',
      )
      expectUnknownSubjectKind(
        await postJson(request, token, '/api/data_exit/runs', {
          kind: 'subject',
          organizationId: org.id,
          subjects: [knownSubject, unknownSubject],
        }),
        'POST /runs (known + unknown)',
      )

      expectUnknownSubjectKind(
        await postJson(request, token, '/api/data_exit/subjects/estimate', {
          organizationId: org.id,
          subjects: [unknownSubject],
        }),
        'POST /subjects/estimate',
      )

      expectUnknownSubjectKind(
        await postJson(request, token, '/api/data_exit/subjects/erasure/preview', {
          organizationId: org.id,
          mode: 'anonymize',
          target: { subjects: [unknownSubject] },
        }),
        'POST /subjects/erasure/preview',
      )

      expectUnknownSubjectKind(
        await postJson(request, token, '/api/data_exit/subjects/erasure', {
          organizationId: org.id,
          mode: 'anonymize',
          target: { subjects: [unknownSubject] },
          planHash: FAKE_PLAN_HASH,
          confirmationText: 'ERASE',
          reasonCode: 'dsr_art17_request',
        }),
        'POST /subjects/erasure',
      )

      expectUnknownSubjectKind(
        await postJson(request, token, '/api/data_exit/subjects/erasure/batch/preview', {
          organizationId: org.id,
          mode: 'anonymize',
          subjects: [unknownSubject],
        }),
        'POST /subjects/erasure/batch/preview',
      )

      expectUnknownSubjectKind(
        await postJson(request, token, '/api/data_exit/subjects/erasure/batch', {
          organizationId: org.id,
          mode: 'hard_delete',
          subjects: [knownSubject, unknownSubject],
          planHash: FAKE_PLAN_HASH,
          confirmationText: 'ERASE',
          reasonCode: 'dsr_art17_request',
        }),
        'POST /subjects/erasure/batch',
      )

      expect(await countRuns(org.id), 'no data exit run may be created for an unknown subject kind').toBe(0)

      const knownEstimate = await postJson(request, token, '/api/data_exit/subjects/estimate', {
        organizationId: org.id,
        subjects: [knownSubject],
      })
      expect(knownEstimate.status, JSON.stringify(knownEstimate.body)).toBe(200)

      const knownPreview = await postJson(request, token, '/api/data_exit/subjects/erasure/preview', {
        organizationId: org.id,
        mode: 'anonymize',
        target: { subjects: [knownSubject] },
      })
      expect(knownPreview.body?.code, JSON.stringify(knownPreview.body)).not.toBe('unknown_subject_kind')
      expect(knownPreview.status, JSON.stringify(knownPreview.body)).toBe(200)

      const knownBatchPreview = await postJson(request, token, '/api/data_exit/subjects/erasure/batch/preview', {
        organizationId: org.id,
        mode: 'anonymize',
        subjects: [knownSubject],
      })
      expect(knownBatchPreview.body?.code, JSON.stringify(knownBatchPreview.body)).not.toBe('unknown_subject_kind')
      expect(knownBatchPreview.status, JSON.stringify(knownBatchPreview.body)).toBe(200)
    } finally {
      await removeFixtures(cleanup)
    }
  })
})
