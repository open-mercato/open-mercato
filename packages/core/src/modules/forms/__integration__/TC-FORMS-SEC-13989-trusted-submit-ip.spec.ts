import { expect, test } from '@playwright/test'
import {
  apiRequest,
  getAuthToken,
  withCredentialIsolatedRequest,
} from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  buildMinimalFormSchema,
  createDistributionFixture,
  createPublishedFormFixture,
  deleteDistributionIfExists,
  deleteFormIfExists,
  publicSubmit,
  readAccessAudit,
  readSubmissionDetail,
  startPublicSubmissionOrThrow,
  uniqueClientIp,
} from '@open-mercato/core/helpers/integration/formsFixtures'

const FORGED_IP = '203.0.113.9'

function buildOptionalFieldFormSchema(): Record<string, unknown> {
  const schema = buildMinimalFormSchema()
  delete schema.required
  return schema
}

/**
 * TC-FORMS-SEC-13989: a forged leftmost `X-Forwarded-For` header must never be
 * stored as the signing IP on a submitted form or on staff access-audit rows,
 * and non-IP proxy placeholders like `unknown` must collapse to `null`.
 */
test.describe('TC-FORMS-SEC-13989: trusted IP handling for form submissions and access audit', () => {
  test('never stores a forged leftmost X-Forwarded-For or unknown token on submit or access-audit routes', async ({
    request,
  }) => {
    test.setTimeout(120_000)

    let adminToken: string | null = null
    let formId: string | null = null
    let distributionId: string | null = null

    try {
      adminToken = await getAuthToken(request, 'admin')
      const published = await createPublishedFormFixture(request, adminToken, {
        name: 'QA SEC13989 Trusted IP',
        schema: buildOptionalFieldFormSchema(),
      })
      formId = published.formId

      const distribution = await createDistributionFixture(request, adminToken, formId, {
        mode: 'open',
      })
      distributionId = distribution.id
      const slug = distribution.publicSlug as string
      expect(slug).toBeTruthy()

      const trustedPeerIp = uniqueClientIp()
      let firstSubmissionId = ''

      await withCredentialIsolatedRequest(async (anonymous) => {
        // 1. Multi-hop header with a client-forged leftmost IP and a proxy-appended rightmost IP.
        const firstStart = await startPublicSubmissionOrThrow(anonymous, {
          slug,
          clientIp: trustedPeerIp,
        })
        firstSubmissionId = firstStart.submissionId

        const multiHopHeader = `${FORGED_IP}, ${trustedPeerIp}`
        const firstSubmitRes = await publicSubmit(anonymous, {
          submissionId: firstStart.submissionId,
          accessToken: firstStart.accessToken,
          baseRevisionId: firstStart.revisionId,
          headers: { 'x-forwarded-for': multiHopHeader },
        })
        expect(
          firstSubmitRes.status(),
          `multi-hop submit should return 200 (got ${firstSubmitRes.status()}: ${await firstSubmitRes.text()})`,
        ).toBe(200)
        const firstSubmitBody = await readJsonSafe<{
          submission?: { submitMetadata?: { ip?: unknown } | null }
        }>(firstSubmitRes)
        const firstRecordedIp = firstSubmitBody?.submission?.submitMetadata?.ip
        expect(firstRecordedIp, 'forged leftmost X-Forwarded-For must never be stored').not.toBe(FORGED_IP)
        expect(firstRecordedIp, 'raw multi-hop header must never be stored').not.toBe(multiHopHeader)
        expect(
          firstRecordedIp === null || firstRecordedIp === trustedPeerIp,
          `recorded IP must be null (depth=0) or the proxy-appended peer IP ${trustedPeerIp}, got ${String(firstRecordedIp)}`,
        ).toBe(true)

        // Confirm the staff detail view reflects the same non-forged IP.
        const detailRes = await readSubmissionDetail(request, adminToken as string, firstSubmissionId)
        expect(detailRes.status()).toBe(200)
        const detailBody = await readJsonSafe<{
          submission?: { submitMetadata?: { ip?: unknown } | null }
        }>(detailRes)
        expect(detailBody?.submission?.submitMetadata?.ip).toBe(firstRecordedIp)

        // 2. Non-IP proxy placeholder (`unknown`) must always collapse to `null`
        // (and never fall back to the forged leftmost IP).
        const secondStart = await startPublicSubmissionOrThrow(anonymous, {
          slug,
          clientIp: uniqueClientIp(),
        })
        const unknownHeader = `${FORGED_IP}, unknown`
        const secondSubmitRes = await publicSubmit(anonymous, {
          submissionId: secondStart.submissionId,
          accessToken: secondStart.accessToken,
          baseRevisionId: secondStart.revisionId,
          headers: { 'x-forwarded-for': unknownHeader },
        })
        expect(
          secondSubmitRes.status(),
          `unknown-hop submit should return 200 (got ${secondSubmitRes.status()}: ${await secondSubmitRes.text()})`,
        ).toBe(200)
        const secondSubmitBody = await readJsonSafe<{
          submission?: { submitMetadata?: { ip?: unknown } | null }
        }>(secondSubmitRes)
        expect(
          secondSubmitBody?.submission?.submitMetadata?.ip,
          'forged leftmost IP + unknown proxy token must store null',
        ).toBeNull()
      })

      // 3. Staff access-audit routes must also reject forged leftmost IPs and unknown tokens.
      const auditPeerIp = uniqueClientIp()
      const exportRes = await apiRequest(
        request,
        'GET',
        `/api/forms/submissions/${firstSubmissionId}/export`,
        {
          token: adminToken,
          headers: { 'x-forwarded-for': `${FORGED_IP}, ${auditPeerIp}` },
        },
      )
      expect(exportRes.status(), 'submission export should return 200').toBe(200)

      const pdfRes = await apiRequest(
        request,
        'GET',
        `/api/forms/submissions/${firstSubmissionId}/pdf`,
        {
          token: adminToken,
          headers: { 'x-forwarded-for': `${FORGED_IP}, unknown` },
        },
      )
      expect(pdfRes.status(), 'submission PDF download should return 200').toBe(200)

      const auditRows = await readAccessAudit(request, adminToken, firstSubmissionId)
      const exportAuditRows = auditRows.filter((row) => row.accessPurpose === 'export')
      expect(exportAuditRows.length, 'export and PDF access-audit rows should exist').toBeGreaterThanOrEqual(2)
      for (const row of exportAuditRows) {
        expect(row.ip, 'access-audit row must never store forged leftmost IP').not.toBe(FORGED_IP)
        if (typeof row.ip === 'string') {
          expect(row.ip, 'access-audit row must never store raw multi-hop header').not.toContain(',')
        }
        expect(row.ip, 'access-audit row must never store unknown token').not.toBe('unknown')
        expect(
          row.ip === null || row.ip === auditPeerIp,
          `access-audit IP must be null or ${auditPeerIp}, got ${String(row.ip)}`,
        ).toBe(true)
      }
      expect(
        exportAuditRows.some((row) => row.ip === null),
        'PDF download with unknown proxy token must record ip: null',
      ).toBe(true)
    } finally {
      await deleteDistributionIfExists(request, adminToken, distributionId)
      await deleteFormIfExists(request, adminToken, formId)
    }
  })
})
