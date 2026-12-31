import { deflateSync } from 'node:zlib'
import { expect, type APIRequestContext, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createDocument, deleteDocument, type CreatedDocument } from './helpers/collaboration'

export const integrationMeta = {
  dependsOnModules: ['documents'],
}

type ExportViewerUser = {
  id: string
  roleId: string
  token: string
}

const PAGE_BREAK_MARKER = 'OM_DOCX_PAGE_BREAK_123e4567-e89b-42d3-a456-426614174000'

function crc32(bytes: Buffer): number {
  let crc = 0xffffffff
  for (const byte of bytes) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0)
    }
  }
  return (crc ^ 0xffffffff) >>> 0
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBytes = Buffer.from(type, 'ascii')
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const checksum = Buffer.alloc(4)
  checksum.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])))
  return Buffer.concat([length, typeBytes, data, checksum])
}

function makeTinyPngDataUri(): string {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(1, 0)
  ihdr.writeUInt32BE(1, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  const png = Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(Buffer.from([0, 0, 0, 0, 0]))),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
  return `data:image/png;base64,${png.toString('base64')}`
}

async function createViewerUser(
  request: APIRequestContext,
  adminToken: string,
  stamp: number,
): Promise<ExportViewerUser> {
  const scope = getTokenContext(adminToken)
  const roleId = await createRoleFixture(request, adminToken, {
    name: `TC-DOCUMENTS-033 viewer ${stamp}`,
    tenantId: scope.tenantId,
  })
  await setRoleAclFeatures(request, adminToken, {
    roleId,
    features: ['documents.view'],
  })

  const email = `tc-documents-033-${stamp}-${Math.floor(Math.random() * 1_000_000)}@example.com`
  const password = `DocsExport1!${stamp}`
  const id = await createUserFixture(request, adminToken, {
    email,
    password,
    organizationId: scope.organizationId,
    roles: [roleId],
    name: 'TC Documents 033 Viewer',
  })
  const token = await getAuthToken(request, email, password)
  return { id, roleId, token }
}

test.describe('TC-DOCUMENTS-033: document export handles unclosed and valid image tags without blocking', () => {
  test('exports DOCX quickly on large unclosed image tags and preserves normal embedded image exports', async ({ request }) => {
    const stamp = Date.now()
    let adminToken: string | null = null
    let viewer: ExportViewerUser | null = null
    let document: CreatedDocument | null = null

    try {
      adminToken = await getAuthToken(request, 'admin')
      document = await createDocument(request, adminToken, `TC-DOCUMENTS-033 ${stamp}`)
      viewer = await createViewerUser(request, adminToken, stamp)

      const shareResponse = await apiRequest(
        request,
        'POST',
        `/api/documents/${encodeURIComponent(document.id)}/shares`,
        {
          token: adminToken,
          data: { principalType: 'user', principalId: viewer.id, permission: 'viewer' },
        },
      )
      expect(shareResponse.status(), 'sharing document with viewer should return 201').toBe(201)

      const exportPath = `/api/documents/${encodeURIComponent(document.id)}/export?format=docx`

      // 1. Adversarial payload: 40,000 unclosed `<img ` fragments (200 KB) must complete quickly.
      const adversarialStart = Date.now()
      const adversarialResponse = await apiRequest(request, 'POST', exportPath, {
        token: viewer.token,
        data: {
          contentHtml: '<img '.repeat(40_000),
          pageBreakMarker: PAGE_BREAK_MARKER,
        },
      })
      const adversarialElapsedMs = Date.now() - adversarialStart

      expect(adversarialResponse.status(), 'adversarial unclosed <img DOCX export should return 200').toBe(200)
      expect(adversarialResponse.headers()['content-type'] ?? '').toContain('wordprocessingml')
      const adversarialBuffer = await adversarialResponse.body()
      expect(adversarialBuffer.length, 'DOCX export should return a non-empty zip archive').toBeGreaterThan(100)
      expect(adversarialBuffer.subarray(0, 2).toString('latin1')).toBe('PK')
      expect(adversarialElapsedMs, 'unclosed <img DOCX export should finish in linear time').toBeLessThan(15_000)

      // 2. Valid embedded PNG with `<` in alt attribute plus trailing unclosed `<img ` fragments.
      const tinyPngUri = makeTinyPngDataUri()
      const validImageHtml = `<p>Valid image</p><img alt="a < b" src="${tinyPngUri}" width="1">${'<img '.repeat(20_000)}`
      const validStart = Date.now()
      const validResponse = await apiRequest(request, 'POST', exportPath, {
        token: viewer.token,
        data: {
          contentHtml: validImageHtml,
          pageBreakMarker: PAGE_BREAK_MARKER,
        },
      })
      const validElapsedMs = Date.now() - validStart

      expect(validResponse.status(), 'valid embedded image DOCX export should return 200').toBe(200)
      expect(validResponse.headers()['content-type'] ?? '').toContain('wordprocessingml')
      const validBuffer = await validResponse.body()
      expect(validBuffer.length, 'valid image DOCX export should return a non-empty zip archive').toBeGreaterThan(100)
      expect(validBuffer.subarray(0, 2).toString('latin1')).toBe('PK')
      expect(validBuffer.includes(Buffer.from('word/document.xml')), 'DOCX zip should include word/document.xml').toBe(true)
      expect(validElapsedMs, 'valid image + unclosed <img DOCX export should finish in linear time').toBeLessThan(15_000)

      // 3. Stored document GET export (DOCX and PDF when Chromium is available).
      const contentSave = await apiRequest(
        request,
        'PUT',
        `/api/documents/${encodeURIComponent(document.id)}/content`,
        {
          token: adminToken,
          data: {
            contentHtml: `<p>Stored export</p><img alt="logo" src="${tinyPngUri}" width="1">`,
            contentText: 'Stored export',
          },
        },
      )
      expect(contentSave.status(), 'PUT /api/documents/[id]/content should return 200').toBe(200)

      const storedDocxResponse = await apiRequest(request, 'GET', exportPath, {
        token: viewer.token,
      })
      expect(storedDocxResponse.status(), 'stored DOCX export should return 200').toBe(200)
      const storedDocxBuffer = await storedDocxResponse.body()
      expect(storedDocxBuffer.subarray(0, 2).toString('latin1')).toBe('PK')

      const storedPdfResponse = await apiRequest(
        request,
        'GET',
        `/api/documents/${encodeURIComponent(document.id)}/export?format=pdf`,
        { token: viewer.token },
      )
      expect([200, 503], 'stored PDF export should return 200 or 503 when Chromium is unavailable').toContain(storedPdfResponse.status())
      if (storedPdfResponse.status() === 200) {
        const pdfBuffer = await storedPdfResponse.body()
        expect(pdfBuffer.subarray(0, 5).toString('latin1')).toBe('%PDF-')
      }
    } finally {
      await deleteDocument(request, adminToken, document)
      await deleteUserIfExists(request, adminToken, viewer?.id ?? null)
      await deleteRoleIfExists(request, adminToken, viewer?.roleId ?? null)
    }
  })
})
