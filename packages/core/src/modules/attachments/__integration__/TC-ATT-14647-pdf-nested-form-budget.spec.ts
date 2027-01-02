import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { PDFDocument, StandardFonts } from 'pdf-lib'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  deleteAttachmentIfExists,
  uploadAttachmentFixture,
} from '@open-mercato/core/helpers/integration/attachmentsFixtures'

import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'

const PDF_MIME_TYPE = 'application/pdf'

type ExtractionPartition = { code: string; id: string; tenantId: string; organizationId: string }

async function createExtractionPartitionFixture(token: string): Promise<ExtractionPartition> {
  expect(process.env.OM_INTEGRATION_TEST, 'Requires the owned ephemeral integration runner').toBe('true')
  expect(process.env.DATABASE_URL?.trim(), 'Native integration runner must provide its database').toBeTruthy()
  const scope = getTokenContext(token)
  expect(scope.tenantId).toBeTruthy()
  expect(scope.organizationId).toBeTruthy()
  const id = randomUUID()
  const code = `qa_pdf_form_budget_${id}`
  await withClient((client) => client.query(
    `insert into attachment_partitions
      (id, code, title, storage_driver, config_json, is_public, requires_ocr,
       tenant_id, organization_id, created_at, updated_at)
     values ($1, $2, $3, 'local', '{}'::jsonb, false, true, $4, $5, now(), now())`,
    [id, code, 'QA PDF nested form budget', scope.tenantId, scope.organizationId],
  ))
  return { code, id, ...scope }
}

async function deleteExtractionPartitionFixture(partition: ExtractionPartition | null): Promise<void> {
  if (!partition) return
  await withClient((client) => client.query(
    'delete from attachment_partitions where id = $1 and code = $2 and tenant_id = $3 and organization_id = $4',
    [partition.id, partition.code, partition.tenantId, partition.organizationId],
  ))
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

function buildNestedFormPdf(levels: number, drawsPerLevel: number, leafText: string): Buffer {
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

  const formStart = 5
  const fontDict = '/Font << /Helv << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> >>'
  const xobjEntries = Array.from({ length: levels }, (_, idx) => `/F${idx + 1} ${formStart + idx} 0 R`).join(' ')

  pushObj(1, Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1'))
  pushObj(2, Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1'))
  pushObj(
    3,
    Buffer.from(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << ${fontDict} /XObject << ${xobjEntries} >> >> >>`,
      'latin1',
    ),
  )

  const pageStream = Buffer.from(Array.from({ length: drawsPerLevel }, () => 'q /F1 Do Q').join('\n'), 'latin1')
  pushObj(
    4,
    Buffer.concat([
      Buffer.from(`<< /Length ${pageStream.length} >>\nstream\n`, 'latin1'),
      pageStream,
      Buffer.from('\nendstream', 'latin1'),
    ]),
  )

  for (let level = 0; level < levels; level += 1) {
    const isLeaf = level === levels - 1
    const content = isLeaf
      ? Buffer.from(`BT /Helv 12 Tf 72 700 Td (${leafText}) Tj ET`, 'latin1')
      : Buffer.from(Array.from({ length: drawsPerLevel }, () => `q /F${level + 2} Do Q`).join('\n'), 'latin1')
    pushObj(
      formStart + level,
      Buffer.concat([
        Buffer.from(
          `<< /Type /XObject /Subtype /Form /BBox [0 0 100 100] /Length ${content.length} >>\nstream\n`,
          'latin1',
        ),
        content,
        Buffer.from('\nendstream', 'latin1'),
      ]),
    )
  }

  const totalObjects = formStart + levels
  const xrefOffset = cursor
  let xref = `xref\n0 ${totalObjects}\n0000000000 65535 f \n`
  for (let i = 1; i < totalObjects; i += 1) {
    xref += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`
  }
  const trailer = `trailer\n<< /Size ${totalObjects} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`
  parts.push(Buffer.from(xref + trailer, 'latin1'))
  return Buffer.concat(parts)
}

test.describe('TC-ATT-14647: PDF upload text extraction enforces nested Form XObject invocation budget', () => {
  test('extracts text from a normal PDF and skips extraction quickly for a nested Form XObject bomb', async ({
    request,
  }) => {
    const token = await getAuthToken(request, 'admin')
    const recordId = `qa-pdf-form-budget-${Date.now()}`
    const attachmentIds: string[] = []
    let partition: ExtractionPartition | null = null

    try {
      partition = await createExtractionPartitionFixture(token)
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

      // 3 levels x 13 draws = 2,379 form invocations (< 2 KB on disk, exceeds 1,000 budget)
      const nestedBombPdf = buildNestedFormPdf(3, 13, 'nested-form-bomb-must-not-extract')
      expect(nestedBombPdf.length).toBeLessThan(4 * 1024)
      const startedAt = Date.now()
      const nestedUploaded = await uploadAttachmentFixture(request, token, {
        entityId: 'attachments:library',
        recordId,
        fileName: 'nested-form-bomb.pdf',
        mimeType: PDF_MIME_TYPE,
        buffer: nestedBombPdf,
        partitionCode,
      })
      const durationMs = Date.now() - startedAt
      attachmentIds.push(nestedUploaded.id)

      expect(durationMs).toBeLessThan(15_000)
      expect(await readAttachmentContent(request, token, nestedUploaded.id)).toBeNull()
    } finally {
      for (const attachmentId of attachmentIds) {
        await deleteAttachmentIfExists(request, token, attachmentId)
      }
      await deleteExtractionPartitionFixture(partition)
    }
  })
})
