import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import {
  getAuthToken,
  withCredentialIsolatedRequest,
} from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createDistributionFixture,
  createPublishedFormFixture,
  deleteDistributionIfExists,
  deleteFormIfExists,
  listFormSubmissions,
  publicSubmit,
  readDistribution,
  startPublicSubmission,
  startPublicSubmissionOrThrow,
  uniqueClientIp,
  type PublicStartResult,
} from '@open-mercato/core/helpers/integration/formsFixtures'

/**
 * TC-FORMS-SEC-13995: failed public submits (wrong base_revision_id -> 409,
 * repeated submit of an already-submitted submission -> 422) must not consume
 * distribution response slots, while concurrent valid submits still enforce
 * `maxResponses` atomically.
 */
test.describe('TC-FORMS-SEC-13995: atomic distribution response limit on public submit', () => {
  test('invalid and repeated submits do not consume slots and parallel valid submits honor maxResponses', async ({
    request,
  }) => {
    test.setTimeout(180_000)

    let adminToken: string | null = null
    const formIds: string[] = []
    const distributionIds: string[] = []

    try {
      adminToken = await getAuthToken(request, 'admin')

      // -----------------------------------------------------------------------
      // Part 1 & 2: Invalid (409 STALE_BASE) and repeated (422 INVALID_STATUS)
      // submits must leave `responseCount` untouched so honest visitors succeed.
      // -----------------------------------------------------------------------
      const form1 = await createPublishedFormFixture(request, adminToken, {
        name: `QA SEC13995 sequential ${randomUUID().slice(0, 8)}`,
      })
      formIds.push(form1.formId)

      const dist1 = await createDistributionFixture(request, adminToken, form1.formId, {
        mode: 'open',
        maxResponses: 3,
      })
      distributionIds.push(dist1.id)
      const slug1 = dist1.publicSlug as string
      expect(slug1, 'open distribution should mint a public slug').toBeTruthy()

      await withCredentialIsolatedRequest(async (anonymous) => {
        // 1. Attacker starts once and sends 3 submits with a wrong base_revision_id -> 409 each.
        const attacker = await startPublicSubmissionOrThrow(anonymous, {
          slug: slug1,
          clientIp: uniqueClientIp(),
        })
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const res = await publicSubmit(anonymous, {
            submissionId: attacker.submissionId,
            accessToken: attacker.accessToken,
            baseRevisionId: randomUUID(),
            clientIp: uniqueClientIp(),
          })
          const body = await readJsonSafe<{ error?: string }>(res)
          expect(
            res.status(),
            `invalid base_revision_id attempt ${attempt + 1} must return 409 (got ${res.status()}: ${JSON.stringify(body)})`,
          ).toBe(409)
          expect(body?.error).toBe('STALE_BASE')
        }

        const afterInvalid = await readDistribution(request, adminToken as string, dist1.id)
        expect(
          afterInvalid?.responseCount,
          'three 409 STALE_BASE refusals must not consume any response slot',
        ).toBe(0)

        // Honest visitor submits with valid base_revision_id -> 200 and counter moves to 1.
        const honest1 = await startPublicSubmissionOrThrow(anonymous, {
          slug: slug1,
          clientIp: uniqueClientIp(),
        })
        const honest1Res = await publicSubmit(anonymous, {
          submissionId: honest1.submissionId,
          accessToken: honest1.accessToken,
          baseRevisionId: honest1.revisionId,
          clientIp: uniqueClientIp(),
        })
        expect(
          honest1Res.status(),
          `honest visitor submit must succeed with 200 (got ${honest1Res.status()}: ${await honest1Res.text()})`,
        ).toBe(200)

        const afterHonest1 = await readDistribution(request, adminToken as string, dist1.id)
        expect(afterHonest1?.responseCount).toBe(1)

        // 2. Repeated submit of the already-submitted submission -> 422 each, counter stays at 1.
        for (let repeat = 0; repeat < 3; repeat += 1) {
          const dupRes = await publicSubmit(anonymous, {
            submissionId: honest1.submissionId,
            accessToken: honest1.accessToken,
            baseRevisionId: honest1.revisionId,
            clientIp: uniqueClientIp(),
          })
          const dupBody = await readJsonSafe<{ error?: string }>(dupRes)
          expect(
            dupRes.status(),
            `repeated submit ${repeat + 1} must return 422 (got ${dupRes.status()}: ${JSON.stringify(dupBody)})`,
          ).toBe(422)
          expect(dupBody?.error).toBe('INVALID_STATUS')
        }

        const afterRepeats = await readDistribution(request, adminToken as string, dist1.id)
        expect(
          afterRepeats?.responseCount,
          'repeated 422 submits of a finished submission must not consume response slots',
        ).toBe(1)

        // A second honest visitor submits concurrently 3 times for the same
        // submission — exactly 1 must succeed (200) and 2 must be rejected with
        // 422 INVALID_STATUS, moving the counter from 1 to 2.
        const honest2 = await startPublicSubmissionOrThrow(anonymous, {
          slug: slug1,
          clientIp: uniqueClientIp(),
        })
        const sameSubmissionResults = await Promise.all(
          Array.from({ length: 3 }, async () => {
            const res = await publicSubmit(anonymous, {
              submissionId: honest2.submissionId,
              accessToken: honest2.accessToken,
              baseRevisionId: honest2.revisionId,
              clientIp: uniqueClientIp(),
            })
            const body = await readJsonSafe<{ error?: string }>(res)
            return { status: res.status(), error: body?.error ?? null }
          }),
        )
        expect(
          sameSubmissionResults.filter((result) => result.status === 200).length,
          `expected exactly 1 concurrent submit of the same submission to succeed (results: ${JSON.stringify(sameSubmissionResults)})`,
        ).toBe(1)
        expect(
          sameSubmissionResults.filter((result) => result.status === 422 && result.error === 'INVALID_STATUS').length,
          `expected 2 concurrent duplicate submits of the same submission to return 422 INVALID_STATUS (results: ${JSON.stringify(sameSubmissionResults)})`,
        ).toBe(2)
        expect((await readDistribution(request, adminToken as string, dist1.id))?.responseCount).toBe(2)
      })

      // -----------------------------------------------------------------------
      // Part 3: Control — 8 parallel valid submissions against `maxResponses: 3`
      // must produce exactly 3 x 200 and 5 x 410, with responseCount === 3 and
      // rejected submissions left in `draft`.
      // -----------------------------------------------------------------------
      const form2 = await createPublishedFormFixture(request, adminToken, {
        name: `QA SEC13995 parallel ${randomUUID().slice(0, 8)}`,
      })
      formIds.push(form2.formId)

      const dist2 = await createDistributionFixture(request, adminToken, form2.formId, {
        mode: 'open',
        maxResponses: 3,
      })
      distributionIds.push(dist2.id)
      const slug2 = dist2.publicSlug as string
      expect(slug2, 'parallel test distribution should mint a public slug').toBeTruthy()

      await withCredentialIsolatedRequest(async (anonymous) => {
        const startedRuns: PublicStartResult[] = []
        for (let index = 0; index < 8; index += 1) {
          startedRuns.push(
            await startPublicSubmissionOrThrow(anonymous, {
              slug: slug2,
              clientIp: uniqueClientIp(),
            }),
          )
        }

        const results = await Promise.all(
          startedRuns.map(async (run) => {
            const res = await publicSubmit(anonymous, {
              submissionId: run.submissionId,
              accessToken: run.accessToken,
              baseRevisionId: run.revisionId,
              clientIp: uniqueClientIp(),
            })
            const body = await readJsonSafe<{ error?: string }>(res)
            return { submissionId: run.submissionId, status: res.status(), error: body?.error ?? null }
          }),
        )

        const succeeded = results.filter((result) => result.status === 200)
        const rejectedGone = results.filter((result) => result.status === 410 && result.error === 'GONE')
        expect(
          succeeded.length,
          `expected exactly 3 parallel submits to succeed (results: ${JSON.stringify(results)})`,
        ).toBe(3)
        expect(
          rejectedGone.length,
          `expected exactly 5 parallel submits to be rejected with 410 GONE (results: ${JSON.stringify(results)})`,
        ).toBe(5)

        const afterParallel = await readDistribution(request, adminToken as string, dist2.id)
        expect(afterParallel?.responseCount).toBe(3)

        // Verify persisted submission statuses match: 3 submitted, 5 still draft.
        const listRes = await listFormSubmissions(request, adminToken as string, form2.formId, {
          page: 1,
          pageSize: 20,
        })
        expect(listRes.status()).toBe(200)
        const listBody = await readJsonSafe<{ items?: Array<{ id?: string; status?: string }> }>(listRes)
        const statusById = new Map((listBody?.items ?? []).map((item) => [item.id, item.status]))
        for (const item of succeeded) {
          expect(statusById.get(item.submissionId), `accepted submission ${item.submissionId} must be submitted`).toBe('submitted')
        }
        for (const item of rejectedGone) {
          expect(statusById.get(item.submissionId), `capped submission ${item.submissionId} must stay draft`).toBe('draft')
        }

        // Subsequent public start against the capped distribution returns 410 GONE.
        const cappedStart = await startPublicSubmission(anonymous, {
          slug: slug2,
          clientIp: uniqueClientIp(),
        })
        expect(cappedStart.status).toBe(410)
        expect(cappedStart.body.error).toBe('GONE')
      })
    } finally {
      for (const id of distributionIds) {
        await deleteDistributionIfExists(request, adminToken, id)
      }
      for (const id of formIds) {
        await deleteFormIfExists(request, adminToken, id)
      }
    }
  })
})
