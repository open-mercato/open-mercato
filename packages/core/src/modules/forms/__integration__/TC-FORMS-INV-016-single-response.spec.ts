import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import {
  getAuthToken,
  withCredentialIsolatedRequest,
} from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createDistributionFixture,
  createInvitationsFixture,
  createPublishedFormFixture,
  deleteDistributionIfExists,
  deleteFormIfExists,
  listFormSubmissions,
  listInvitations,
  publicSubmit,
  revokeInvitationIfExists,
  startPublicSubmission,
  startPublicSubmissionOrThrow,
  uniqueClientIp,
} from '@open-mercato/core/helpers/integration/formsFixtures'

const PARALLEL_STARTS = 4

/**
 * TC-FORMS-INV-016: a personal invitation stores one response. Starts that arrive
 * together share one submission, the invitee can return to it, and a revoked
 * invitation neither starts nor submits and stays revoked.
 */
test.describe('TC-FORMS-INV-016: one response per personal invitation', () => {
  test('parallel starts share one submission and a revoke is final', async ({ request }) => {
    test.setTimeout(120_000)
    const stamp = randomUUID().slice(0, 8)
    let adminToken: string | null = null
    let formId: string | null = null
    let distributionId: string | null = null

    try {
      adminToken = await getAuthToken(request, 'admin')
      const form = await createPublishedFormFixture(request, adminToken, { name: `QA INV016 ${stamp}` })
      formId = form.formId
      const distribution = await createDistributionFixture(request, adminToken, formId, { mode: 'personal' })
      distributionId = distribution.id
      const [answered, revokedBeforeStart, revokedAfterStart] = await createInvitationsFixture(
        request,
        adminToken,
        distributionId,
        [{ ref: `qa-inv016-a-${stamp}` }, { ref: `qa-inv016-b-${stamp}` }, { ref: `qa-inv016-c-${stamp}` }],
      )

      const countSubmissions = async () => {
        const response = await listFormSubmissions(request, adminToken as string, formId as string)
        return (await readJsonSafe<{ total?: number }>(response))?.total
      }
      const statusOf = async (invitationId: string) => {
        const listed = await listInvitations(request, adminToken as string, distributionId as string)
        return listed?.items.find((item) => item.id === invitationId)?.status
      }

      await withCredentialIsolatedRequest(async (anonymous) => {
        const token = answered.rawToken as string
        const starts = await Promise.all(Array.from({ length: PARALLEL_STARTS }, () =>
          startPublicSubmissionOrThrow(anonymous, { token, clientIp: uniqueClientIp() })))
        expect(new Set(starts.map((start) => start.submissionId)).size, 'every start opens the same response').toBe(1)
        expect(await countSubmissions(), 'one response is stored').toBe(1)

        const resumed = await startPublicSubmissionOrThrow(anonymous, { token, clientIp: uniqueClientIp() })
        expect(resumed.submissionId, 'the invitee returns to the unfinished response').toBe(starts[0].submissionId)

        const submitted = await publicSubmit(anonymous, {
          submissionId: resumed.submissionId,
          accessToken: resumed.accessToken,
          baseRevisionId: resumed.revisionId,
          clientIp: uniqueClientIp(),
        })
        expect(submitted.status(), 'the shared response can be submitted').toBe(200)

        await revokeInvitationIfExists(request, adminToken, distributionId, revokedBeforeStart.id)
        const refusedStart = await startPublicSubmission(anonymous, {
          token: revokedBeforeStart.rawToken as string,
          clientIp: uniqueClientIp(),
        })
        expect(refusedStart.status, 'a revoked invitation cannot be started').toBe(410)

        const inProgress = await startPublicSubmissionOrThrow(anonymous, {
          token: revokedAfterStart.rawToken as string,
          clientIp: uniqueClientIp(),
        })
        await revokeInvitationIfExists(request, adminToken, distributionId, revokedAfterStart.id)
        const refusedSubmit = await publicSubmit(anonymous, {
          submissionId: inProgress.submissionId,
          accessToken: inProgress.accessToken,
          baseRevisionId: inProgress.revisionId,
          clientIp: uniqueClientIp(),
        })
        expect([401, 410], 'a revoked invitation cannot be submitted').toContain(refusedSubmit.status())
      })

      expect(await countSubmissions(), 'the refused start stored nothing').toBe(2)
      expect(await statusOf(answered.id)).toBe('submitted')
      expect(await statusOf(revokedBeforeStart.id)).toBe('revoked')
      expect(await statusOf(revokedAfterStart.id)).toBe('revoked')
    } finally {
      await deleteDistributionIfExists(request, adminToken, distributionId)
      await deleteFormIfExists(request, adminToken, formId)
    }
  })
})
