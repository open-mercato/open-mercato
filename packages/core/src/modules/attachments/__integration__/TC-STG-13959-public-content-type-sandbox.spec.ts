import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'

const VALID_PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
  0xde, 0x00, 0x00, 0x00, 0x0c, 0x49, 0x44, 0x41,
  0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00,
  0x00, 0x03, 0x01, 0x01, 0x00, 0x18, 0xdd, 0x8d,
  0xb0, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e,
  0x44, 0xae, 0x42, 0x60, 0x82,
])

test.describe('TC-STG-13959: Public and download storage-provider routes enforce safe Content-Type and sandbox CSP', () => {
  test('blocks .mjs/.cjs uploads, serves non-inline files as octet-stream with sandbox CSP, and keeps inline images working', async ({
    request,
  }) => {
    const token = await getAuthToken(request, 'admin')
    const uploadedKeys: string[] = []
    const namespace = `qacsp${Date.now().toString(36).slice(-6)}`

    try {
      // 1. .mjs and .cjs script uploads are rejected with 400
      for (const fileName of ['lib.mjs', 'mod.cjs']) {
        const res = await request.post('/api/storage-providers/local/objects', {
          headers: { Authorization: `Bearer ${token}` },
          multipart: {
            namespace,
            visibility: 'public',
            file: {
              name: fileName,
              mimeType: 'text/javascript',
              buffer: Buffer.from('export const marker = 1;\n'),
            },
          },
        })
        expect(res.status()).toBe(400)
      }

      // 2. Non-inline file declared as text/javascript is served as application/octet-stream + sandbox CSP
      const scriptRes = await request.post('/api/storage-providers/local/objects', {
        headers: { Authorization: `Bearer ${token}` },
        multipart: {
          namespace,
          visibility: 'public',
          file: {
            name: 'payload.dat',
            mimeType: 'text/javascript',
            buffer: Buffer.from('console.log("payload");\n'),
          },
        },
      })
      expect(scriptRes.status()).toBe(201)
      const scriptObj = (await scriptRes.json()) as {
        key: string
        publicUrl?: string
        downloadUrl: string
      }
      uploadedKeys.push(scriptObj.key)
      expect(scriptObj.publicUrl).toBeTruthy()

      const anonScript = await request.get(scriptObj.publicUrl!)
      expect(anonScript.status()).toBe(200)
      expect(anonScript.headers()['content-type']).toBe('application/octet-stream')
      expect(anonScript.headers()['content-disposition']).toMatch(/^attachment;/)
      expect(anonScript.headers()['content-security-policy']).toBe("default-src 'none'; sandbox")
      expect(anonScript.headers()['x-content-type-options']).toBe('nosniff')

      const authScriptInline = await request.get(`${scriptObj.downloadUrl}&download=0`, {
        headers: { Authorization: `Bearer ${token}` },
      })
      expect(authScriptInline.status()).toBe(200)
      expect(authScriptInline.headers()['content-type']).toBe('application/octet-stream')
      expect(authScriptInline.headers()['content-disposition']).toMatch(/^attachment;/)
      expect(authScriptInline.headers()['content-security-policy']).toBe("default-src 'none'; sandbox")
      expect(authScriptInline.headers()['x-content-type-options']).toBe('nosniff')

      // 3. Control: safe inline image (PNG) still renders inline with image/png and sandbox CSP
      const imgRes = await request.post('/api/storage-providers/local/objects', {
        headers: { Authorization: `Bearer ${token}` },
        multipart: {
          namespace,
          visibility: 'public',
          file: {
            name: 'banner.png',
            mimeType: 'image/png',
            buffer: VALID_PNG_BYTES,
          },
        },
      })
      expect(imgRes.status()).toBe(201)
      const imgObj = (await imgRes.json()) as {
        key: string
        publicUrl?: string
        downloadUrl: string
      }
      uploadedKeys.push(imgObj.key)
      expect(imgObj.publicUrl).toBeTruthy()

      const anonImg = await request.get(imgObj.publicUrl!)
      expect(anonImg.status()).toBe(200)
      expect(anonImg.headers()['content-type']).toBe('image/png')
      expect(anonImg.headers()['content-disposition']).toMatch(/^inline;/)
      expect(anonImg.headers()['content-security-policy']).toBe("default-src 'none'; sandbox")
      expect(anonImg.headers()['x-content-type-options']).toBe('nosniff')

      const authImgInline = await request.get(`${imgObj.downloadUrl}&download=0`, {
        headers: { Authorization: `Bearer ${token}` },
      })
      expect(authImgInline.status()).toBe(200)
      expect(authImgInline.headers()['content-type']).toBe('image/png')
      expect(authImgInline.headers()['content-disposition']).toMatch(/^inline;/)
      expect(authImgInline.headers()['content-security-policy']).toBe("default-src 'none'; sandbox")

      const authImgDownload = await request.get(`${imgObj.downloadUrl}&download=1`, {
        headers: { Authorization: `Bearer ${token}` },
      })
      expect(authImgDownload.status()).toBe(200)
      expect(authImgDownload.headers()['content-type']).toBe('application/octet-stream')
      expect(authImgDownload.headers()['content-disposition']).toMatch(/^attachment;/)
      expect(authImgDownload.headers()['content-security-policy']).toBe("default-src 'none'; sandbox")
    } finally {
      for (const key of uploadedKeys) {
        await apiRequest(request, 'DELETE', '/api/storage-providers/local/objects', {
          token,
          data: { key },
        }).catch(() => undefined)
      }
    }
  })
})
