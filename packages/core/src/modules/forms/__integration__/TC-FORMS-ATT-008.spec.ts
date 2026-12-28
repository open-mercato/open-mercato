import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import {
  apiRequest,
  getAuthToken,
  withCredentialIsolatedRequest,
} from '@open-mercato/core/helpers/integration/api'
import {
  createCustomerUserFixture,
  deleteCustomerUserFixture,
  portalCookieHeaders,
  portalLogin,
} from '@open-mercato/core/helpers/integration/customerAccountsFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  buildFileFieldFormSchema,
  buildTinyPngBytes,
  createAnonymousRunFixture,
  createDistributionFixture,
  createPublishedFormFixture,
  deleteDistributionIfExists,
  deleteFormIfExists,
  portalCall,
  portalDeleteAttachment,
  portalUploadAttachment,
  publicAutosave,
  publicDeleteAttachment,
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
 * TC-FORMS-ATT-008: attachment uploads and soft-removals enforce submission
 * status (`draft` / `reopened` only), single-file `x-om-multiple` limits
 * (including remove-and-replace), and the per-submission total attachment cap
 * across both public and authenticated portal routes (#13987).
 */
test.describe('TC-FORMS-ATT-008: attachment status, removal, and count limits', () => {
  test('public route: refuses uploads/deletes after submit, enforces single-file caps, and supports remove-and-replace on draft and reopened submissions', async ({ request }) => {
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

        // 1b. Soft-removing the single-file attachment frees the slot for a replacement.
        const removeFirst = await publicDeleteAttachment(anonymous, {
          submissionId: run.submissionId,
          attachmentId: firstScanBody!.id as string,
          accessToken: run.accessToken,
        })
        expect(
          removeFirst.status(),
          `deleting draft attachment should return 200 (got ${removeFirst.status()}: ${await removeFirst.text()})`,
        ).toBe(200)

        const replacementScan = await publicUploadAttachment(anonymous, {
          submissionId: run.submissionId,
          accessToken: run.accessToken,
          fieldKey: 'scan',
          filename: 'single-replacement.png',
          contentType: 'image/png',
          bytes,
        })
        const replacementScanBody = await readJsonSafe<{
          id?: string
          filename?: string
          contentType?: string
          sizeBytes?: number
        }>(replacementScan)
        expect(
          replacementScan.status(),
          `replacement upload after delete should return 201 (got ${replacementScan.status()}: ${JSON.stringify(replacementScanBody)})`,
        ).toBe(201)
        expect(replacementScanBody?.id).toBeTruthy()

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
                id: replacementScanBody!.id as string,
                filename: replacementScanBody!.filename as string,
                contentType: replacementScanBody!.contentType as string,
                sizeBytes: replacementScanBody!.sizeBytes as number,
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

        // 5. Uploading or deleting on a submitted form fails with 422 INVALID_STATUS.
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

        const postSubmitDelete = await publicDeleteAttachment(anonymous, {
          submissionId: run.submissionId,
          attachmentId: replacementScanBody!.id as string,
          accessToken: run.accessToken,
        })
        expect(postSubmitDelete.status()).toBe(422)
        expect((await readJsonSafe<{ error?: string }>(postSubmitDelete))?.error).toBe('INVALID_STATUS')

        // Verify export contains only the 3 active pre-submit uploads (removed first scan excluded).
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

        // 6. Reopened submissions accept uploads and single-file delete-then-replace again.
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

        const reopenedSingleBlocked = await publicUploadAttachment(anonymous, {
          submissionId: run.submissionId,
          accessToken: run.accessToken,
          fieldKey: 'scan',
          filename: 'reopened-single-extra.png',
          contentType: 'image/png',
          bytes,
        })
        expect(reopenedSingleBlocked.status()).toBe(422)
        expect((await readJsonSafe<{ error?: string }>(reopenedSingleBlocked))?.error).toBe('TOO_MANY_FILES')

        const reopenedDelete = await publicDeleteAttachment(anonymous, {
          submissionId: run.submissionId,
          attachmentId: replacementScanBody!.id as string,
          accessToken: run.accessToken,
        })
        expect(reopenedDelete.status()).toBe(200)

        const reopenedSingleReplace = await publicUploadAttachment(anonymous, {
          submissionId: run.submissionId,
          accessToken: run.accessToken,
          fieldKey: 'scan',
          filename: 'reopened-single-replaced.png',
          contentType: 'image/png',
          bytes,
        })
        expect(reopenedSingleReplace.status()).toBe(201)
      })
    } finally {
      await deleteDistributionIfExists(request, adminToken, distributionId)
      await deleteFormIfExists(request, adminToken, formId)
    }
  })

  test('authenticated portal route: enforces status, single-file remove-and-replace, and actor scoping', async ({ request }) => {
    test.setTimeout(180_000)

    const stamp = randomUUID()
    let adminToken: string | null = null
    let formId: string | null = null
    const customerIds: string[] = []
    const bytes = buildTinyPngBytes()

    try {
      adminToken = await getAuthToken(request, 'admin')
      const { tenantId } = getTokenContext(adminToken)
      const published = await createPublishedFormFixture(request, adminToken, {
        schema: buildUploadLimitSchema(),
      })
      formId = published.formId

      const participant = await createCustomerUserFixture(request, adminToken, {
        email: `qa-att008-participant-${stamp}@test.local`,
        displayName: 'Portal Attachment Participant',
      })
      customerIds.push(participant.id)
      const outsider = await createCustomerUserFixture(request, adminToken, {
        email: `qa-att008-outsider-${stamp}@test.local`,
        displayName: 'Portal Attachment Outsider',
      })
      customerIds.push(outsider.id)

      await withCredentialIsolatedRequest(async (participantRequest) => {
        await withCredentialIsolatedRequest(async (outsiderRequest) => {
          const participantCookies = portalCookieHeaders(
            await portalLogin(participantRequest, {
              email: participant.email,
              password: participant.password,
              tenantId,
            }),
          )
          const outsiderCookies = portalCookieHeaders(
            await portalLogin(outsiderRequest, {
              email: outsider.email,
              password: outsider.password,
              tenantId,
            }),
          )

          const start = await portalCall(participantRequest, 'POST', '/api/forms/form-submissions', {
            cookies: participantCookies,
            data: { form_key: published.formKey, subject_type: 'customer', subject_id: participant.id },
          })
          expect(start.status()).toBe(201)
          const started = await readJsonSafe<{
            submission: { id: string }
            revision: { id: string }
          }>(start)
          const submissionId = started!.submission.id
          const initialRevisionId = started!.revision.id

          // 1. Single-file upload succeeds; second upload is refused with 422 TOO_MANY_FILES.
          const first = await portalUploadAttachment(participantRequest, {
            submissionId,
            cookies: participantCookies,
            fieldKey: 'scan',
            filename: 'portal-1.png',
            contentType: 'image/png',
            bytes,
          })
          expect(first.status()).toBe(201)
          const firstBody = await readJsonSafe<{
            id: string
            filename: string
            contentType: string
            sizeBytes: number
          }>(first)

          const secondBlocked = await portalUploadAttachment(participantRequest, {
            submissionId,
            cookies: participantCookies,
            fieldKey: 'scan',
            filename: 'portal-2.png',
            contentType: 'image/png',
            bytes,
          })
          expect(secondBlocked.status()).toBe(422)
          expect((await readJsonSafe<{ error?: string }>(secondBlocked))?.error).toBe('TOO_MANY_FILES')

          // 2. Non-actor outsider cannot delete the attachment (403 FORBIDDEN).
          const outsiderDelete = await portalDeleteAttachment(outsiderRequest, {
            submissionId,
            attachmentId: firstBody!.id,
            cookies: outsiderCookies,
          })
          expect(outsiderDelete.status()).toBe(403)

          // 3. Participant deletes and replaces the single-file attachment.
          const removed = await portalDeleteAttachment(participantRequest, {
            submissionId,
            attachmentId: firstBody!.id,
            cookies: participantCookies,
          })
          expect(removed.status()).toBe(200)

          const replaced = await portalUploadAttachment(participantRequest, {
            submissionId,
            cookies: participantCookies,
            fieldKey: 'scan',
            filename: 'portal-replaced.png',
            contentType: 'image/png',
            bytes,
          })
          expect(replaced.status()).toBe(201)
          const replacedBody = await readJsonSafe<{
            id: string
            filename: string
            contentType: string
            sizeBytes: number
          }>(replaced)

          // 4. Save and submit via portal routes.
          await waitForAutosaveWindow()
          const saved = await portalCall(
            participantRequest,
            'PATCH',
            `/api/forms/form-submissions/${submissionId}`,
            {
              cookies: participantCookies,
              data: {
                base_revision_id: initialRevisionId,
                patch: {
                  full_name: 'Portal Tester',
                  scan: [replacedBody],
                },
              },
            },
          )
          expect(saved.status()).toBe(200)
          const savedBody = await readJsonSafe<{ revision: { id: string } }>(saved)

          const submitted = await portalCall(
            participantRequest,
            'POST',
            `/api/forms/form-submissions/${submissionId}/submit`,
            {
              cookies: participantCookies,
              data: { base_revision_id: savedBody!.revision.id },
            },
          )
          expect(submitted.status()).toBe(200)

          // 5. Post-submit portal upload and delete are both refused with 422 INVALID_STATUS.
          const postSubmitUpload = await portalUploadAttachment(participantRequest, {
            submissionId,
            cookies: participantCookies,
            fieldKey: 'extra_scans',
            filename: 'portal-late.png',
            contentType: 'image/png',
            bytes,
          })
          expect(postSubmitUpload.status()).toBe(422)
          expect((await readJsonSafe<{ error?: string }>(postSubmitUpload))?.error).toBe('INVALID_STATUS')

          const postSubmitDelete = await portalDeleteAttachment(participantRequest, {
            submissionId,
            attachmentId: replacedBody!.id,
            cookies: participantCookies,
          })
          expect(postSubmitDelete.status()).toBe(422)
          expect((await readJsonSafe<{ error?: string }>(postSubmitDelete))?.error).toBe('INVALID_STATUS')
        })
      })
    } finally {
      await deleteFormIfExists(request, adminToken, formId)
      for (const customerId of customerIds.reverse()) {
        await deleteCustomerUserFixture(request, adminToken, customerId)
      }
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

  test('browser UI: participant can remove and replace a file on a single-file field and submit cleanly', async ({ request, page }) => {
    test.setTimeout(180_000)

    let adminToken: string | null = null
    let formId: string | null = null
    let distributionId: string | null = null
    const bytes = buildTinyPngBytes()

    try {
      adminToken = await getAuthToken(request, 'admin')
      const published = await createPublishedFormFixture(request, adminToken, {
        schema: buildFileFieldFormSchema({ accept: ['image/png'], maxSizeBytes: 4096 }),
      })
      formId = published.formId
      const distribution = await createDistributionFixture(request, adminToken, formId, { mode: 'open' })
      distributionId = distribution.id
      expect(distribution.publicSlug).toBeTruthy()

      await page.goto(`/f/${distribution.publicSlug}`, { waitUntil: 'networkidle' })
      await page.getByLabel(/Full name/i).fill('Browser Replace User')

      // Upload initial single file
      const fileInput = page.locator('input[type="file"]').first()
      await fileInput.setInputFiles({
        name: 'initial-scan.png',
        mimeType: 'image/png',
        buffer: bytes,
      })
      await expect(page.getByText('initial-scan.png')).toBeVisible()

      // Remove it (triggers server-side DELETE) and verify replacement upload succeeds
      await page.getByRole('button', { name: /Remove file/i }).click()
      await expect(page.getByText('initial-scan.png')).toHaveCount(0)

      await fileInput.setInputFiles({
        name: 'replacement-scan.png',
        mimeType: 'image/png',
        buffer: bytes,
      })
      await expect(page.getByText('replacement-scan.png')).toBeVisible()
      await expect(page.locator('main').getByRole('alert')).toHaveCount(0)

      // Proceed to review and submit
      await waitForAutosaveWindow()
      await page.getByRole('button', { name: /Review answers/i }).click()
      await page.getByRole('button', { name: /^Submit$/i }).click()
      await expect(page.getByRole('heading', { name: /submitted|thank you|received|complete/i })).toBeVisible({ timeout: 30_000 })
    } finally {
      await deleteDistributionIfExists(request, adminToken, distributionId)
      await deleteFormIfExists(request, adminToken, formId)
    }
  })
})
