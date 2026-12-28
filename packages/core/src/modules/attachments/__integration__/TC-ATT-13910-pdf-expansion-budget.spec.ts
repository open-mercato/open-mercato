import { deflateSync } from 'node:zlib'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { PDFDocument, StandardFonts } from 'pdf-lib'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  deleteAttachmentIfExists,
  uploadAttachmentFixture,
} from '@open-mercato/core/helpers/integration/attachmentsFixtures'

const PDF_MIME_TYPE = 'application/pdf'

type ExtractionPartition = { code: string; createdId: string | null }

async function prepareExtractionPartition(
  request: APIRequestContext,
  token: string,
): Promise<ExtractionPartition | null> {
  const code = `qa_pdf_budget_${Date.now()}`
  const createResponse = await apiRequest(request, 'POST', '/api/attachments/partitions', {
    token,
    data: { code, title: 'QA PDF expansion budget', isPublic: false, requiresOcr: true },
  })
  if (createResponse.status() === 201) {
    const createBody = await readJsonSafe<{ item?: { id?: string } }>(createResponse)
    return { code, createdId: createBody?.item?.id ?? null }
  }
  expect(createResponse.status(), 'partition creation is either allowed or managed by the environment').toBe(403)
  const listResponse = await apiRequest(request, 'GET', '/api/attachments/partitions', { token })
  const listBody = await readJsonSafe<{ items?: Array<{ code: string; requiresOcr?: boolean }> }>(listResponse)
  const fallback = listBody?.items?.find((item) => item.code === 'privateAttachments')
  return fallback?.requiresOcr ? { code: fallback.code, createdId: null } : null
}

async function readAttachmentContent(
  request: APIRequestContext,
  token: string,
  attachmentId: string,
): Promise<string | null> {
  const response = await apiRequest(request, 'GET', `/api/attachments/library/${encodeURIComponent(attachmentId)}`, {
    token,
  })
  expect(response.status()).toBe(200)
  const body = await readJsonSafe<{ item?: { content?: string | null } }>(response)
  return body?.item?.content ?? null
}

async function buildNormalPdf(text: string): Promise<Buffer> {
  const document = await PDFDocument.create()
  const font = await document.embedFont(StandardFonts.Helvetica)
  const page = document.addPage([612, 792])
  page.drawText(text, { x: 72, y: 700, size: 14, font })
  return Buffer.from(await document.save())
}

function buildHighCompressionPdfBomb(inflatedBytes: number): Buffer {
  const payload = Buffer.concat([
    Buffer.from('BT /F1 12 Tf 72 700 Td (bomb-marker-must-not-extract) Tj ET\n', 'latin1'),
    Buffer.alloc(inflatedBytes, 0x20),
  ])
  const compressed = deflateSync(payload, { level: 9 })

  const parts: Buffer[] = [Buffer.from('%PDF-1.4\n', 'latin1')]
  const offsets: number[] = []
  let cursor = parts[0].length

  const pushObj = (objNum: number, body: Buffer) => {
    offsets[objNum] = cursor
    const header = Buffer.from(`${objNum} 0 obj\n`, 'latin1')
    const footer = Buffer.from('\nendobj\n', 'latin1')
    parts.push(header, body, footer)
    cursor += header.length + body.length + footer.length
  }

  pushObj(1, Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1'))
  pushObj(2, Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1'))
  pushObj(
    3,
    Buffer.from(
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> >> >> >>',
      'latin1',
    ),
  )
  pushObj(
    4,
    Buffer.concat([
      Buffer.from(`<< /Length ${compressed.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'),
      compressed,
      Buffer.from('\nendstream', 'latin1'),
    ]),
  )

  const xrefOffset = cursor
  let xref = 'xref\n0 5\n0000000000 65535 f \n'
  for (let i = 1; i <= 4; i += 1) {
    xref += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`
  }
  const trailer = `trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`
  parts.push(Buffer.from(xref + trailer, 'latin1'))
  return Buffer.concat(parts)
}

test.describe('TC-ATT-13910: PDF upload text extraction enforces inflated-size budget', () => {
  test('extracts text from a normal PDF and skips extraction safely for a highly compressed PDF bomb', async ({
    request,
  }) => {
    const token = await getAuthToken(request, 'admin')
    const recordId = `qa-pdf-budget-${Date.now()}`
    const attachmentIds: string[] = []
    let partition: ExtractionPartition | null = null

    try {
      partition = await prepareExtractionPartition(request, token)
      if (!partition) {
        test.skip(true, 'No partition with text extraction (requiresOcr) is available in this environment')
        return
      }
      const partitionCode = partition.code

      const normalMarker = `Normal PDF extraction verified ${Date.now()}`
      const normalPdf = await buildNormalPdf(normalMarker)
      const normalUploaded = await uploadAttachmentFixture(request, token, {
        entityId: 'attachments:library',
        recordId,
        fileName: 'normal-report.pdf',
        mimeType: PDF_MIME_TYPE,
        buffer: normalPdf,
        partitionCode,
      })
      attachmentIds.push(normalUploaded.id)
      const normalContent = await readAttachmentContent(request, token, normalUploaded.id)
      expect(normalContent).toContain(normalMarker)

      // 16 MB of spaces compressed with FlateDecode is ~16 KB on disk (~1000:1 ratio, > 10 MB cap)
      const oversizedBombPdf = buildHighCompressionPdfBomb(16 * 1024 * 1024)
      expect(oversizedBombPdf.length).toBeLessThan(64 * 1024)
      const startedAt = Date.now()
      const oversizedUploaded = await uploadAttachmentFixture(request, token, {
        entityId: 'attachments:library',
        recordId,
        fileName: 'oversized-bomb.pdf',
        mimeType: PDF_MIME_TYPE,
        buffer: oversizedBombPdf,
        partitionCode,
      })
      const oversizedDurationMs = Date.now() - startedAt
      attachmentIds.push(oversizedUploaded.id)

      expect(oversizedDurationMs).toBeLessThan(15_000)
      expect(await readAttachmentContent(request, token, oversizedUploaded.id)).toBeNull()

      // 512 KB of spaces compressed with FlateDecode is ~1 KB on disk (> 100:1 ratio, under 10 MB cap)
      const ratioBombPdf = buildHighCompressionPdfBomb(512 * 1024)
      expect(ratioBombPdf.length).toBeLessThan(8 * 1024)
      const ratioUploaded = await uploadAttachmentFixture(request, token, {
        entityId: 'attachments:library',
        recordId,
        fileName: 'high-ratio-bomb.pdf',
        mimeType: PDF_MIME_TYPE,
        buffer: ratioBombPdf,
        partitionCode,
      })
      attachmentIds.push(ratioUploaded.id)
      expect(await readAttachmentContent(request, token, ratioUploaded.id)).toBeNull()
    } finally {
      for (const attachmentId of attachmentIds) {
        await deleteAttachmentIfExists(request, token, attachmentId)
      }
      if (partition?.createdId) {
        await apiRequest(request, 'DELETE', `/api/attachments/partitions?id=${encodeURIComponent(partition.createdId)}`, {
          token,
        })
      }
    }
  })
})
