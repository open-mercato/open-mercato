import { expect, test, type APIRequestContext } from '@playwright/test'
import JSZip from 'jszip'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { deleteAttachmentIfExists, uploadAttachmentFixture } from '@open-mercato/core/helpers/integration/attachmentsFixtures'

const DOCX_MIME_TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'

type ExtractionPartition = { code: string; createdId: string | null }

async function prepareExtractionPartition(
  request: APIRequestContext,
  token: string,
): Promise<ExtractionPartition | null> {
  const code = `qa_docx_${Date.now()}`
  const createResponse = await apiRequest(request, 'POST', '/api/attachments/partitions', {
    token,
    data: { code, title: 'QA DOCX XML budget', isPublic: false, requiresOcr: true },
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

async function buildDocxBuffer(
  documentXml: string,
  compression: 'STORE' | 'DEFLATE' = 'STORE',
): Promise<Buffer> {
  const zip = new JSZip()
  zip.file(
    '[Content_Types].xml',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
      '</Types>',
  )
  zip.file(
    '_rels/.rels',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
      '</Relationships>',
  )
  zip.file('word/document.xml', documentXml)
  return zip.generateAsync({ type: 'nodebuffer', compression })
}

test.describe('TC-ATT-040: DOCX XML expansion budget blocks adversarial uploads without stalling extraction', () => {
  test('extracts valid DOCX files while quickly skipping adversarial distinct-tag and huge-namespace DOCX payloads', async ({
    request,
  }) => {
    const token = await getAuthToken(request, 'admin')
    const recordId = `qa-docx-budget-${Date.now()}`
    const attachmentIds: string[] = []
    let partition: ExtractionPartition | null = null

    try {
      partition = await prepareExtractionPartition(request, token)
      if (!partition) {
        test.skip(true, 'No partition with text extraction (requiresOcr) is available in this environment')
        return
      }
      const partitionCode = partition.code

      // 1. Valid DOCX extracts text normally
      const validXml =
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
        '<w:body><w:p><w:r><w:t>Valid Word Document 14649</w:t></w:r></w:p></w:body>' +
        '</w:document>'
      const validDocx = await buildDocxBuffer(validXml, 'DEFLATE')
      const validUploaded = await uploadAttachmentFixture(request, token, {
        entityId: 'attachments:library',
        recordId,
        fileName: 'valid-report.docx',
        mimeType: DOCX_MIME_TYPE,
        buffer: validDocx,
        partitionCode,
      })
      attachmentIds.push(validUploaded.id)
      expect(await readAttachmentContent(request, token, validUploaded.id)).toBe('Valid Word Document 14649')

      // 2. Control: 2,500 repetitions of the same tag name + long non-xmlns attribute still extracts cleanly
      const repeatedSameTagXml =
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">` +
        `<w:body><w:p w:note="${'a'.repeat(4_096)}"><w:r><w:t>Repeated tag control</w:t></w:r></w:p>` +
        `${'<w:p/>'.repeat(2_500)}</w:body></w:document>`
      const controlDocx = await buildDocxBuffer(repeatedSameTagXml, 'STORE')
      const controlUploaded = await uploadAttachmentFixture(request, token, {
        entityId: 'attachments:library',
        recordId,
        fileName: 'control-repeated.docx',
        mimeType: DOCX_MIME_TYPE,
        buffer: controlDocx,
        partitionCode,
      })
      attachmentIds.push(controlUploaded.id)
      expect(await readAttachmentContent(request, token, controlUploaded.id)).toContain('Repeated tag control')

      // 3. Adversarial DOCX: 2,500 distinct unclosed tag names + 512 KB text (STORE)
      const unclosedTags = Array.from({ length: 2_500 }, (_, i) => `<u${i}>`).join('')
      const unclosedXml =
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
        `<w:body><w:p><w:r><w:t>${unclosedTags}${'x'.repeat(512 * 1024)}</w:t></w:r></w:p></w:body></w:document>`
      const unclosedDocx = await buildDocxBuffer(unclosedXml, 'STORE')
      const unclosedStart = Date.now()
      const unclosedUploaded = await uploadAttachmentFixture(request, token, {
        entityId: 'attachments:library',
        recordId,
        fileName: 'adversarial-unclosed-tags.docx',
        mimeType: DOCX_MIME_TYPE,
        buffer: unclosedDocx,
        partitionCode,
      })
      const unclosedElapsedMs = Date.now() - unclosedStart
      attachmentIds.push(unclosedUploaded.id)
      expect(await readAttachmentContent(request, token, unclosedUploaded.id)).toBeNull()
      expect(unclosedElapsedMs).toBeLessThan(10_000)

      // 4. Adversarial DOCX: 2,500 distinct immediately-closed tag names + 512 KB text (STORE)
      const closedTags = Array.from({ length: 2_500 }, (_, i) => `<c${i}></c${i}>`).join('')
      const closedXml =
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
        `<w:body><w:p><w:r><w:t>${closedTags}${'y'.repeat(512 * 1024)}</w:t></w:r></w:p></w:body></w:document>`
      const closedDocx = await buildDocxBuffer(closedXml, 'STORE')
      const closedStart = Date.now()
      const closedUploaded = await uploadAttachmentFixture(request, token, {
        entityId: 'attachments:library',
        recordId,
        fileName: 'adversarial-closed-tags.docx',
        mimeType: DOCX_MIME_TYPE,
        buffer: closedDocx,
        partitionCode,
      })
      const closedElapsedMs = Date.now() - closedStart
      attachmentIds.push(closedUploaded.id)
      expect(await readAttachmentContent(request, token, closedUploaded.id)).toBeNull()
      expect(closedElapsedMs).toBeLessThan(10_000)

      // 5. Adversarial DOCX: 1 MB xmlns namespace value + 200 prefixed attributes (STORE)
      const hugeNs = `http://example.com/${'n'.repeat(1024 * 1024)}`
      const prefixedAttrs = Array.from({ length: 200 }, (_, i) => `p:a${i}="1"`).join(' ')
      const hugeNsXml =
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:p="${hugeNs}">` +
        `<w:body><w:p ${prefixedAttrs}><w:r><w:t>Should not extract</w:t></w:r></w:p></w:body></w:document>`
      const hugeNsDocx = await buildDocxBuffer(hugeNsXml, 'STORE')
      const hugeNsStart = Date.now()
      const hugeNsUploaded = await uploadAttachmentFixture(request, token, {
        entityId: 'attachments:library',
        recordId,
        fileName: 'adversarial-huge-namespace.docx',
        mimeType: DOCX_MIME_TYPE,
        buffer: hugeNsDocx,
        partitionCode,
      })
      const hugeNsElapsedMs = Date.now() - hugeNsStart
      attachmentIds.push(hugeNsUploaded.id)
      expect(await readAttachmentContent(request, token, hugeNsUploaded.id)).toBeNull()
      expect(hugeNsElapsedMs).toBeLessThan(10_000)
    } finally {
      for (const attachmentId of attachmentIds) {
        await deleteAttachmentIfExists(request, token, attachmentId)
      }
      if (partition?.createdId) {
        await apiRequest(
          request,
          'DELETE',
          `/api/attachments/partitions?id=${encodeURIComponent(partition.createdId)}`,
          { token },
        )
      }
    }
  })
})
