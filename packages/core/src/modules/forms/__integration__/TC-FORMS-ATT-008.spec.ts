import { expect, test } from '@playwright/test'
import {
  apiRequest,
  getAuthToken,
  withCredentialIsolatedRequest,
} from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  buildFileFieldFormSchema,
  buildTinyPngBytes,
  createAnonymousRunFixture,
  deleteDistributionIfExists,
  deleteFormIfExists,
  publicAutosave,
  publicSubmit,
  publicUploadAttachment,
  waitForAutosaveWindow,
} from '@open-mercato/core/helpers/integration/formsFixtures'

const DEFAULT_SUBMISSION_ATTACHMENT_CAP = 20

function resolveExpectedSubmissionAttachmentCap(): number {
  const raw = Number.parseInt(process.env.FORMS_MAX_ATTACHMENTS_PER_SUBMISSION ?? '', 10)
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_SUBMISSION_ATTACHMENT_CAP
}

function buildUploadLimitSchema(): Record<string, unknown> {
  const schema = buildFileFieldFormSchema({ accept: ['image/png'], maxSizeBytes: 4096 })
  const properties = schema.properties as Record<string, Record<string, unknown>>
  properties.scan['x-om-multiple'] = false
  properties.extra_scans = {
    type: 'array',
    'x-om-type': 'file',
    'x-om-label': { en: 'Extra scans' },
    'x-om-editable-by': ['participant'],
    'x-om-visible-to': ['admin', 'participant'],
    'x-om-accept': ['image/png'],
    'x-om-max-size-bytes': 4096,
    'x-om-multiple': true,
  }
  schema['x-om-sections'] = [
    { key: 'identity', title: { en: 'Identity' }, fieldKeys: ['full_name', 'notes', 'scan', 'extra_scans'] },
  ]
  return schema
}

/**
 * TC-FORMS-ATT-008: attachment uploads enforce submission status (`draft` /
 * `reopened` only), single-file `x-om-multiple` limits, and the per-submission
 * total attachment cap under a submission row lock (#13987).
 */
test.describe('TC-FORMS-ATT-008: attachment status and count limits', () => {
  test('refuses uploads after submit, enforces single-file fields, and allows uploads on draft and reopened submissions', async ({ request }) => {
    test.setTimeout(180_000)

    let adminToken: string | null = null
    let formId: string | null = null
    let distributionId: string | null = null

    const bytes = buildTinyPngBytes()

    try {
      adminToken = await getAuthToken(request, 'admin')

      await withCredentialIsolatedRequest(async (anonymous) => {
        const run = await createAnonymousRunFixture(request, anonymous, adminToken as string, {
          schema: buildUploadLimitSchema(),
        })
        formId = run.formId
        distributionId = run.distributionId

        // 1. Draft single-file field accepts the first upload and refuses a second.
        const firstScan = await publicUploadAttachment(anonymous, {
          submissionId: run.submissionId,
          accessToken: run.accessToken,
          fieldKey: 'scan',
          filename: 'single-1.png',
          contentType: 'image/png',
          bytes,
        })
        const firstScanBody = await readJsonSafe<{
          id?: string
          filename?: string
          contentType?: string
          sizeBytes?: number
        }>(firstScan)
        expect(
          firstScan.status(),
          `first upload to single-file field should return 201 (got ${firstScan.status()}: ${JSON.stringify(firstScanBody)})`,
        ).toBe(201)
        expect(firstScanBody?.id).toBeTruthy()

        const secondScan = await publicUploadAttachment(anonymous, {
          submissionId: run.submissionId,
          accessToken: run.accessToken,
          fieldKey: 'scan',
          filename: 'single-2.png',
          contentType: 'image/png',
          bytes,
        })
        const secondScanBody = await readJsonSafe<{ error?: string; id?: string }>(secondScan)
        expect(
          secondScan.status(),
          `second upload to single-file field must return 422 (got ${secondScan.status()}: ${JSON.stringify(secondScanBody)})`,
        ).toBe(422)
        expect(secondScanBody?.error).toBe('TOO_MANY_FILES')
        expect(secondScanBody?.id).toBeFalsy()

        // 2. Draft multi-file field accepts multiple uploads.
        for (const filename of ['multi-1.png', 'multi-2.png']) {
          const multiRes = await publicUploadAttachment(anonymous, {
            submissionId: run.submissionId,
            accessToken: run.accessToken,
            fieldKey: 'extra_scans',
            filename,
            contentType: 'image/png',
            bytes,
          })
          expect(
            multiRes.status(),
            `draft multi-file upload ${filename} should return 201 (got ${multiRes.status()}: ${await multiRes.text()})`,
          ).toBe(201)
        }

        // 3. Save answers and submit the form.
        await waitForAutosaveWindow()
        const saveRes = await publicAutosave(anonymous, {
          submissionId: run.submissionId,
          accessToken: run.accessToken,
          baseRevisionId: run.revisionId,
          patch: {
            full_name: 'Limit Tester',
            scan: [
              {
                id: firstScanBody!.id as string,
                filename: firstScanBody!.filename as string,
                contentType: firstScanBody!.contentType as string,
                sizeBytes: firstScanBody!.sizeBytes as number,
              },
            ],
          },
          clientIp: run.clientIp,
        })
        const saved = await readJsonSafe<{ revision?: { id?: string } }>(saveRes)
        expect(saveRes.status(), `autosave should return 200 (got ${saveRes.status()})`).toBe(200)
        const currentRevisionId = saved!.revision!.id as string

        const submitRes = await publicSubmit(anonymous, {
          submissionId: run.submissionId,
          accessToken: run.accessToken,
          baseRevisionId: currentRevisionId,
          clientIp: run.clientIp,
        })
        expect(submitRes.status(), `submit should return 200 (got ${submitRes.status()})`).toBe(200)

        // 4. Control: autosave after submit fails with 422 INVALID_STATUS.
        await waitForAutosaveWindow()
        const postSubmitSave = await publicAutosave(anonymous, {
          submissionId: run.submissionId,
          accessToken: run.accessToken,
          baseRevisionId: currentRevisionId,
          patch: { notes: 'late edit' },
          clientIp: run.clientIp,
        })
        expect(postSubmitSave.status()).toBe(422)
        expect((await readJsonSafe<{ error?: string }>(postSubmitSave))?.error).toBe('INVALID_STATUS')

        // 5. Uploading to a submitted form with the same access token fails with 422 INVALID_STATUS
        //    on both multi-file and single-file fields.
        for (const fieldKey of ['extra_scans', 'scan'] as const) {
          const postSubmitUpload = await publicUploadAttachment(anonymous, {
            submissionId: run.submissionId,
            accessToken: run.accessToken,
            fieldKey,
            filename: `late-${fieldKey}.png`,
            contentType: 'image/png',
            bytes,
          })
          const postSubmitBody = await readJsonSafe<{ error?: string; id?: string }>(postSubmitUpload)
          expect(
            postSubmitUpload.status(),
            `post-submit upload on ${fieldKey} must return 422 (got ${postSubmitUpload.status()}: ${JSON.stringify(postSubmitBody)})`,
          ).toBe(422)
          expect(postSubmitBody?.error).toBe('INVALID_STATUS')
          expect(postSubmitBody?.id).toBeFalsy()
        }

        // Verify export contains only the 3 pre-submit uploads (no late files attached).
        const exportRes = await apiRequest(
          request,
          'GET',
          `/api/forms/submissions/${run.submissionId}/export`,
          { token: adminToken as string },
        )
        expect(exportRes.status()).toBe(200)
        const exportDoc = await readJsonSafe<{
          submissions?: Array<{ attachments?: Array<{ kind?: string }> }>
          attachments?: Array<{ kind?: string }>
        }>(exportRes)
        const exportedAttachments = exportDoc?.attachments ?? exportDoc?.submissions?.[0]?.attachments ?? []
        const userUploads = exportedAttachments.filter((att) => att.kind === 'user_upload')
        expect(userUploads).toHaveLength(3)

        // 6. Reopened submissions accept valid uploads again while still enforcing single-file caps.
        const reopenRes = await apiRequest(
          request,
          'POST',
          `/api/forms/submissions/${run.submissionId}/reopen`,
          { token: adminToken as string, data: {} },
        )
        expect(reopenRes.status(), `reopen should return 200 (got ${reopenRes.status()})`).toBe(200)

        const reopenedMulti = await publicUploadAttachment(anonymous, {
          submissionId: run.submissionId,
          accessToken: run.accessToken,
          fieldKey: 'extra_scans',
          filename: 'reopened-multi.png',
          contentType: 'image/png',
          bytes,
        })
        expect(
          reopenedMulti.status(),
          `reopened multi-file upload should return 201 (got ${reopenedMulti.status()}: ${await reopenedMulti.text()})`,
        ).toBe(201)

        const reopenedSingle = await publicUploadAttachment(anonymous, {
          submissionId: run.submissionId,
          accessToken: run.accessToken,
          fieldKey: 'scan',
          filename: 'reopened-single-extra.png',
          contentType: 'image/png',
          bytes,
        })
        expect(reopenedSingle.status()).toBe(422)
        expect((await readJsonSafe<{ error?: string }>(reopenedSingle))?.error).toBe('TOO_MANY_FILES')
      })
    } finally {
      await deleteDistributionIfExists(request, adminToken, distributionId)
      await deleteFormIfExists(request, adminToken, formId)
    }
  })

  test('enforces the per-submission attachment cap even under parallel uploads', async ({ request }) => {
    test.setTimeout(180_000)

    let adminToken: string | null = null
    let formId: string | null = null
    let distributionId: string | null = null

    const bytes = buildTinyPngBytes()
    const cap = resolveExpectedSubmissionAttachmentCap()

    try {
      adminToken = await getAuthToken(request, 'admin')

      await withCredentialIsolatedRequest(async (anonymous) => {
        const run = await createAnonymousRunFixture(request, anonymous, adminToken as string, {
          schema: buildUploadLimitSchema(),
        })
        formId = run.formId
        distributionId = run.distributionId

        // Fill up to cap - 1 sequentially.
        for (let i = 1; i < cap; i += 1) {
          const res = await publicUploadAttachment(anonymous, {
            submissionId: run.submissionId,
            accessToken: run.accessToken,
            fieldKey: 'extra_scans',
            filename: `cap-${i}.png`,
            contentType: 'image/png',
            bytes,
          })
          expect(
            res.status(),
            `upload ${i}/${cap} should return 201 (got ${res.status()}: ${await res.text()})`,
          ).toBe(201)
        }

        // Fire 3 concurrent uploads for the single remaining slot — the
        // submission row lock must serialize them so exactly 1 succeeds and 2
        // are refused with 422 TOO_MANY_FILES.
        const raceResponses = await Promise.all(
          [0, 1, 2].map((idx) =>
            publicUploadAttachment(anonymous, {
              submissionId: run.submissionId,
              accessToken: run.accessToken,
              fieldKey: 'extra_scans',
              filename: `cap-race-${idx}.png`,
              contentType: 'image/png',
              bytes,
            }),
          ),
        )
        const raceStatuses = raceResponses.map((res) => res.status())
        const raceBodies = await Promise.all(
          raceResponses.map((res) => readJsonSafe<{ error?: string }>(res)),
        )
        expect(raceStatuses.filter((status) => status === 201)).toHaveLength(1)
        expect(raceStatuses.filter((status) => status === 422)).toHaveLength(2)
        for (let i = 0; i < raceResponses.length; i += 1) {
          if (raceStatuses[i] === 422) {
            expect(raceBodies[i]?.error).toBe('TOO_MANY_FILES')
          }
        }
      })
    } finally {
      await deleteDistributionIfExists(request, adminToken, distributionId)
      await deleteFormIfExists(request, adminToken, formId)
    }
  })
})
