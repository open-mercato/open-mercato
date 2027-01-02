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
  publicUploadAttachment,
} from '@open-mercato/core/helpers/integration/formsFixtures'

/**
 * TC-FORMS-ATT-006: non-inline-safe MIME types uploaded by an anonymous
 * participant are downgraded to `application/octet-stream` on both staff and
 * public download routes, while inline-safe image types are preserved (#10690).
 */
test.describe('TC-FORMS-ATT-006: attachment download MIME downgrade', () => {
  test('downgrades text/javascript to application/octet-stream and preserves image/png across staff and public routes', async ({ request }) => {
    test.setTimeout(150_000)

    let adminToken: string | null = null
    let formId: string | null = null
    let distributionId: string | null = null

    const jsBytes = Buffer.from('console.log("untrusted")', 'utf8')
    const pngBytes = buildTinyPngBytes()

    try {
      adminToken = await getAuthToken(request, 'admin')

      await withCredentialIsolatedRequest(async (anonymous) => {
        const schema = buildFileFieldFormSchema({ accept: [], maxSizeBytes: 4096 })
        ;(schema.properties as Record<string, Record<string, unknown>>).scan['x-om-multiple'] = true
        const run = await createAnonymousRunFixture(request, anonymous, adminToken as string, {
          schema,
        })
        formId = run.formId
        distributionId = run.distributionId

        const jsUploadRes = await publicUploadAttachment(anonymous, {
          submissionId: run.submissionId,
          accessToken: run.accessToken,
          fieldKey: 'scan',
          filename: 'qa-att-006.js',
          contentType: 'text/javascript',
          bytes: jsBytes,
        })
        const jsUploaded = await readJsonSafe<{ id?: string }>(jsUploadRes)
        expect(
          jsUploadRes.status(),
          `JS upload on unrestricted file field should return 201 (got ${jsUploadRes.status()}: ${JSON.stringify(jsUploaded)})`,
        ).toBe(201)
        const jsAttachmentId = jsUploaded!.id as string

        const pngUploadRes = await publicUploadAttachment(anonymous, {
          submissionId: run.submissionId,
          accessToken: run.accessToken,
          fieldKey: 'scan',
          filename: 'qa-att-006.png',
          contentType: 'image/png',
          bytes: pngBytes,
        })
        const pngUploaded = await readJsonSafe<{ id?: string }>(pngUploadRes)
        expect(
          pngUploadRes.status(),
          `PNG upload should return 201 (got ${pngUploadRes.status()}: ${JSON.stringify(pngUploaded)})`,
        ).toBe(201)
        const pngAttachmentId = pngUploaded!.id as string

        const staffJsRes = await apiRequest(
          request,
          'GET',
          `/api/forms/submissions/${run.submissionId}/attachments/${jsAttachmentId}`,
          { token: adminToken as string },
        )
        expect(staffJsRes.status(), 'staff download of JS upload should succeed').toBe(200)
        expect(staffJsRes.headers()['content-type']).toBe('application/octet-stream')
        expect(staffJsRes.headers()['content-disposition']).toContain('attachment')
        expect(staffJsRes.headers()['x-content-type-options']).toBe('nosniff')
        expect(staffJsRes.headers()['content-security-policy']).toBe("default-src 'none'; sandbox")
        expect((await staffJsRes.body()).equals(jsBytes)).toBe(true)

        const publicJsRes = await anonymous.get(
          `/api/forms/public/submissions/${run.submissionId}/attachments/${jsAttachmentId}`,
          { headers: { Authorization: `Bearer ${run.accessToken}` } },
        )
        expect(publicJsRes.status(), 'public download of JS upload should succeed').toBe(200)
        expect(publicJsRes.headers()['content-type']).toBe('application/octet-stream')
        expect(publicJsRes.headers()['content-disposition']).toContain('attachment')
        expect(publicJsRes.headers()['x-content-type-options']).toBe('nosniff')
        expect(publicJsRes.headers()['content-security-policy']).toBe("default-src 'none'; sandbox")
        expect((await publicJsRes.body()).equals(jsBytes)).toBe(true)

        const staffPngRes = await apiRequest(
          request,
          'GET',
          `/api/forms/submissions/${run.submissionId}/attachments/${pngAttachmentId}`,
          { token: adminToken as string },
        )
        expect(staffPngRes.status(), 'staff download of PNG upload should succeed').toBe(200)
        expect(staffPngRes.headers()['content-type']).toBe('image/png')
        expect(staffPngRes.headers()['x-content-type-options']).toBe('nosniff')
        expect(staffPngRes.headers()['content-security-policy']).toBe("default-src 'none'; sandbox")
        expect((await staffPngRes.body()).equals(pngBytes)).toBe(true)

        const publicPngRes = await anonymous.get(
          `/api/forms/public/submissions/${run.submissionId}/attachments/${pngAttachmentId}`,
          { headers: { Authorization: `Bearer ${run.accessToken}` } },
        )
        expect(publicPngRes.status(), 'public download of PNG upload should succeed').toBe(200)
        expect(publicPngRes.headers()['content-type']).toBe('image/png')
        expect((await publicPngRes.body()).equals(pngBytes)).toBe(true)
      })
    } finally {
      await deleteDistributionIfExists(request, adminToken, distributionId)
      await deleteFormIfExists(request, adminToken, formId)
    }
  })
})
