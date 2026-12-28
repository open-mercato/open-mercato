import { randomUUID } from 'node:crypto'
import { inflateSync } from 'node:zlib'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import {
  createCustomerUserFixture,
  deleteCustomerUserFixture,
  portalCookieHeaders,
  portalLogin,
} from '@open-mercato/core/helpers/integration/customerAccountsFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createPublishedFormFixture,
  deleteFormIfExists,
  portalCall,
  waitForAutosaveWindow,
} from '@open-mercato/core/helpers/integration/formsFixtures'

/**
 * TC-FORMS-7564: Portal completion screen "Download PDF copy" hits the public
 * participant-scoped PDF endpoint rather than the staff-only endpoint (#7564).
 *
 * Covers both:
 * 1. Portal-only session (no backend staff cookie) -> 200 application/pdf (not 401),
 *    containing the participant answer and omitting the reviewer-only answer.
 * 2. Dual staff + portal session -> still hits `/api/forms/public/submissions/:id/pdf`
 *    and omits the reviewer-only answer (while staff API positive control contains it).
 */
function pdfContains(bytes: Buffer, text: string): boolean {
  const raw = bytes.toString('latin1')
  const decoded: string[] = [raw]
  let cursor = 0
  for (;;) {
    const start = raw.indexOf('stream', cursor)
    if (start < 0) break
    const bodyStart = raw[start + 6] === '\r' ? start + 8 : start + 7
    const end = raw.indexOf('endstream', bodyStart)
    if (end < 0) break
    try {
      decoded.push(inflateSync(bytes.subarray(bodyStart, end)).toString('latin1'))
    } catch {
      // Non-flate stream; raw text already included above.
    }
    cursor = end + 9
  }
  const haystack = decoded.join('\n')
  const hex = Buffer.from(text, 'latin1').toString('hex')
  return haystack.includes(`(${text})`) || haystack.toLowerCase().includes(`<${hex}>`)
}

function buildRoleSplitSchema(): Record<string, unknown> {
  return {
    type: 'object',
    'x-om-roles': ['admin', 'participant', 'reviewer'],
    'x-om-default-actor-role': 'participant',
    'x-om-sections': [
      { key: 'answers', title: { en: 'Answers' }, fieldKeys: ['full_name', 'reviewer_note'] },
    ],
    properties: {
      full_name: {
        type: 'string',
        'x-om-type': 'text',
        'x-om-label': { en: 'Full name' },
        'x-om-editable-by': ['participant'],
        'x-om-visible-to': ['admin', 'participant', 'reviewer'],
      },
      reviewer_note: {
        type: 'string',
        maxLength: 2000,
        'x-om-type': 'textarea',
        'x-om-label': { en: 'Reviewer note' },
        'x-om-editable-by': ['reviewer'],
        'x-om-visible-to': ['admin', 'reviewer'],
      },
    },
    required: ['full_name'],
  }
}

const PDF_PATH_PATTERN = /\/api\/forms\/(public\/)?submissions\/[^/]+\/pdf$/

test.describe('TC-FORMS-7564: portal completion PDF download', () => {
  test('uses public role-sliced PDF route for portal-only and dual-session users', async ({ page, request, baseURL }) => {
    test.setTimeout(180_000)

    const stamp = `${Date.now()}-${randomUUID().slice(0, 8)}`
    const marker = randomUUID().replace(/-/g, '').slice(0, 10).toUpperCase()
    const participantMarker = `PART${marker}`
    const reviewerMarker = `RVW${marker}`
    const origin = baseURL || process.env.BASE_URL || 'http://localhost:3000'
    let adminToken: string | null = null
    let formId: string | null = null
    let participantId: string | null = null
    let reviewerId: string | null = null

    try {
      adminToken = await getAuthToken(request, 'admin')
      const { tenantId, organizationId } = getTokenContext(adminToken)

      const orgRes = await apiRequest(
        request,
        'GET',
        `/api/directory/organizations?view=manage&ids=${encodeURIComponent(organizationId)}&tenantId=${encodeURIComponent(tenantId)}`,
        { token: adminToken },
      )
      const orgBody = await readJsonSafe<{ items?: Array<{ slug?: string | null }> }>(orgRes)
      const orgSlug = orgBody?.items?.[0]?.slug ?? null
      expect(orgSlug, 'the organization should expose a portal slug').toBeTruthy()

      const published = await createPublishedFormFixture(request, adminToken, {
        name: `QA PDF7564 ${stamp}`,
        schema: buildRoleSplitSchema(),
        uiSchema: {},
        roles: ['admin', 'participant', 'reviewer'],
      })
      formId = published.formId

      const participant = await createCustomerUserFixture(request, adminToken, {
        email: `qa-forms-pdf7564-p-${stamp}@test.local`,
        displayName: `QA PDF7564 participant ${stamp}`,
      })
      participantId = participant.id
      const reviewer = await createCustomerUserFixture(request, adminToken, {
        email: `qa-forms-pdf7564-r-${stamp}@test.local`,
        displayName: `QA PDF7564 reviewer ${stamp}`,
      })
      reviewerId = reviewer.id

      const participantSession = await portalLogin(request, {
        email: participant.email,
        password: participant.password,
        tenantId,
      })

      let submissionId = ''
      await withCredentialIsolatedRequest(async (participantRequest) => {
        await withCredentialIsolatedRequest(async (reviewerRequest) => {
          const participantCookies = portalCookieHeaders(participantSession)
          const reviewerCookies = portalCookieHeaders(
            await portalLogin(reviewerRequest, {
              email: reviewer.email,
              password: reviewer.password,
              tenantId,
            }),
          )

          const startRes = await portalCall(participantRequest, 'POST', '/api/forms/form-submissions', {
            cookies: participantCookies,
            data: { form_key: published.formKey, subject_type: 'customer', subject_id: participant.id },
          })
          expect(startRes.status()).toBe(201)
          const started = await readJsonSafe<{ submission?: { id?: string }; revision?: { id?: string } }>(startRes)
          submissionId = started!.submission!.id as string
          let revisionId = started!.revision!.id as string

          await waitForAutosaveWindow()
          const pSave = await portalCall(participantRequest, 'PATCH', `/api/forms/form-submissions/${submissionId}`, {
            cookies: participantCookies,
            data: { base_revision_id: revisionId, patch: { full_name: participantMarker } },
          })
          expect(pSave.status()).toBe(200)
          revisionId = (await readJsonSafe<{ revision?: { id?: string } }>(pSave))!.revision!.id as string

          const assignRes = await apiRequest(request, 'POST', `/api/forms/submissions/${submissionId}/actors`, {
            token: adminToken!,
            data: { user_id: reviewer.id, role: 'reviewer' },
          })
          expect(assignRes.status()).toBeLessThan(300)

          await waitForAutosaveWindow()
          const rSave = await portalCall(reviewerRequest, 'PATCH', `/api/forms/form-submissions/${submissionId}`, {
            cookies: reviewerCookies,
            data: { base_revision_id: revisionId, patch: { reviewer_note: reviewerMarker } },
          })
          expect(rSave.status()).toBe(200)
        })
      })

      await page.context().clearCookies()
      await page.context().addCookies([
        { name: 'customer_auth_token', value: participantSession.authToken, url: origin, sameSite: 'Lax' },
        { name: 'customer_session_token', value: participantSession.sessionToken, url: origin, sameSite: 'Lax' },
      ])

      const requestedPdfPaths: string[] = []
      page.on('request', (req) => {
        const pathname = new URL(req.url()).pathname
        if (PDF_PATH_PATTERN.test(pathname)) requestedPdfPaths.push(pathname)
      })

      await page.goto(
        `/${orgSlug}/portal/submissions/${submissionId}/continue?formKey=${encodeURIComponent(published.formKey)}&subjectType=customer`,
        { waitUntil: 'domcontentloaded' },
      )
      await expect(page.getByRole('textbox', { name: 'Full name', exact: true })).toHaveValue(participantMarker, {
        timeout: 60_000,
      })
      await page.getByRole('button', { name: 'Review answers' }).click()
      const submitButton = page.getByRole('button', { name: 'Submit', exact: true })
      await expect(submitButton).toBeVisible({ timeout: 15_000 })
      await submitButton.click()
      const downloadButton = page.getByRole('button', { name: 'Download PDF copy', exact: true })
      await expect(downloadButton).toBeVisible({ timeout: 30_000 })

      // Positive control: staff PDF endpoint contains both participant and reviewer answers.
      const staffRes = await apiRequest(request, 'GET', `/api/forms/submissions/${submissionId}/pdf`, { token: adminToken! })
      expect(staffRes.status()).toBe(200)
      expect(staffRes.headers()['content-type'] ?? '').toContain('application/pdf')
      const staffBytes = await staffRes.body()
      expect(staffBytes.subarray(0, 5).toString('ascii')).toBe('%PDF-')
      expect(pdfContains(staffBytes, participantMarker)).toBe(true)
      expect(pdfContains(staffBytes, reviewerMarker)).toBe(true)

      // 1. Portal-only session downloads role-sliced PDF from the public endpoint.
      const portalResPromise = page.waitForResponse((res) => PDF_PATH_PATTERN.test(new URL(res.url()).pathname))
      await downloadButton.click()
      const portalRes = await portalResPromise
      expect(new URL(portalRes.url()).pathname).toBe(`/api/forms/public/submissions/${submissionId}/pdf`)
      expect(portalRes.status()).toBe(200)
      expect(portalRes.headers()['content-type'] ?? '').toContain('application/pdf')
      // Read bytes via browser-context request using the same cookies (Chromium evicts
      // fetch().blob() response bodies for `Cache-Control: private, no-store` in waitForResponse).
      const portalPdfRes = await page.context().request.get(portalRes.url())
      expect(portalPdfRes.status()).toBe(200)
      expect(portalPdfRes.headers()['content-type'] ?? '').toContain('application/pdf')
      const portalBytes = await portalPdfRes.body()
      expect(portalBytes.subarray(0, 5).toString('ascii')).toBe('%PDF-')
      expect(pdfContains(portalBytes, participantMarker)).toBe(true)
      expect(pdfContains(portalBytes, reviewerMarker)).toBe(false)

      // 2. Dual staff + portal session still downloads the role-sliced public PDF (never staff PDF).
      await page.context().addCookies([
        { name: 'auth_token', value: adminToken, url: origin, sameSite: 'Lax' },
      ])
      const dualResPromise = page.waitForResponse((res) => PDF_PATH_PATTERN.test(new URL(res.url()).pathname))
      await downloadButton.click()
      const dualRes = await dualResPromise
      expect(new URL(dualRes.url()).pathname).toBe(`/api/forms/public/submissions/${submissionId}/pdf`)
      expect(dualRes.status()).toBe(200)
      expect(dualRes.headers()['content-type'] ?? '').toContain('application/pdf')
      const dualPdfRes = await page.context().request.get(dualRes.url())
      expect(dualPdfRes.status()).toBe(200)
      expect(dualPdfRes.headers()['content-type'] ?? '').toContain('application/pdf')
      const dualBytes = await dualPdfRes.body()
      expect(dualBytes.subarray(0, 5).toString('ascii')).toBe('%PDF-')
      expect(pdfContains(dualBytes, participantMarker)).toBe(true)
      expect(pdfContains(dualBytes, reviewerMarker)).toBe(false)
      expect(requestedPdfPaths).toHaveLength(2)
      expect(requestedPdfPaths.every((p) => p === `/api/forms/public/submissions/${submissionId}/pdf`)).toBe(true)
    } finally {
      await deleteCustomerUserFixture(request, adminToken, reviewerId)
      await deleteCustomerUserFixture(request, adminToken, participantId)
      await deleteFormIfExists(request, adminToken, formId)
    }
  })
})
