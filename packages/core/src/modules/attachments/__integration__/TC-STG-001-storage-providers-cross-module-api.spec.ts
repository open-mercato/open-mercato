import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'

test.describe('TC-STG-001: Cross-module /api/storage-providers API & verified public links', () => {
  test('supports catalog, private/public uploads, anonymous public link serving, security guards, probe, and cleanup', async ({
    request,
  }) => {
    const token = await getAuthToken(request, 'admin')
    const uploadedKeys: string[] = []
    const namespace = `qastg${Date.now().toString(36).slice(-6)}`

    try {
      // 1. Catalog
      const catalogRes = await apiRequest(request, 'GET', '/api/storage-providers', { token })
      expect(catalogRes.status()).toBe(200)
      const catalog = (await catalogRes.json()) as {
        items: Array<{ driverKey: string; status: string; edition: string }>
        defaultProviderKey: string
      }
      expect(catalog.defaultProviderKey).toBeTruthy()
      const localEntry = catalog.items.find((item) => item.driverKey === 'local')
      expect(localEntry).toBeTruthy()
      expect(localEntry?.status).toBe('ready')

      // 2. Private upload
      const privRes = await request.post('/api/storage-providers/local/objects', {
        headers: { Authorization: `Bearer ${token}` },
        multipart: {
          namespace,
          visibility: 'private',
          file: {
            name: 'private-note.txt',
            mimeType: 'text/plain',
            buffer: Buffer.from('private-storage-payload'),
          },
        },
      })
      expect(privRes.status()).toBe(201)
      const privObj = (await privRes.json()) as {
        key: string
        visibility: string
        publicUrl?: string
        downloadUrl: string
      }
      uploadedKeys.push(privObj.key)
      expect(privObj.visibility).toBe('private')
      expect(privObj.publicUrl).toBeUndefined()

      // Private object cannot mint a public URL
      const privPubAttempt = await apiRequest(request, 'POST', '/api/storage-providers/local/objects/public-url', {
        token,
        data: { key: privObj.key },
      })
      expect(privPubAttempt.status()).toBe(403)

      // Authenticated download succeeds with nosniff + private cache
      const dlRes = await request.get(privObj.downloadUrl, {
        headers: { Authorization: `Bearer ${token}` },
      })
      expect(dlRes.status()).toBe(200)
      expect(dlRes.headers()['x-content-type-options']).toBe('nosniff')
      expect(dlRes.headers()['cache-control']).toContain('private')
      expect(await dlRes.text()).toBe('private-storage-payload')

      // 3. Public upload & anonymous serving
      const pubRes = await request.post('/api/storage-providers/local/objects', {
        headers: { Authorization: `Bearer ${token}` },
        multipart: {
          namespace,
          visibility: 'public',
          file: {
            name: 'public-banner.txt',
            mimeType: 'text/plain',
            buffer: Buffer.from('public-storage-payload'),
          },
        },
      })
      expect(pubRes.status()).toBe(201)
      const pubObj = (await pubRes.json()) as {
        key: string
        visibility: string
        publicUrl?: string
      }
      uploadedKeys.push(pubObj.key)
      expect(pubObj.visibility).toBe('public')
      expect(pubObj.publicUrl).toMatch(/^\/api\/storage-providers\/public\/[^/]+\/public-banner\.txt$/)

      // Anonymous GET succeeds without Authorization header
      const anonRes = await request.get(pubObj.publicUrl!)
      expect(anonRes.status()).toBe(200)
      expect(anonRes.headers()['x-content-type-options']).toBe('nosniff')
      expect(await anonRes.text()).toBe('public-storage-payload')

      // Tampered token rejected with 403
      const tamperedUrl = pubObj.publicUrl!.replace('/public-banner.txt', 'tampered/public-banner.txt')
      const tamperedRes = await request.get(tamperedUrl)
      expect(tamperedRes.status()).toBe(403)

      // 4. List scoped objects
      const listRes = await apiRequest(
        request,
        'GET',
        `/api/storage-providers/local/objects?namespace=${encodeURIComponent(namespace)}`,
        { token },
      )
      expect(listRes.status()).toBe(200)
      const listed = (await listRes.json()) as { files: Array<{ key: string }> }
      expect(listed.files.map((f) => f.key)).toContain(privObj.key)

      // 5. Signed URL returns 501 on local provider
      const signedRes = await apiRequest(request, 'POST', '/api/storage-providers/local/objects/signed-url', {
        token,
        data: { operation: 'upload', namespace, fileName: 'x.txt', size: 12 },
      })
      expect(signedRes.status()).toBe(501)

      // 6. Executable & active SVG blocked
      const exeRes = await request.post('/api/storage-providers/local/objects', {
        headers: { Authorization: `Bearer ${token}` },
        multipart: {
          namespace,
          file: { name: 'bad.exe', mimeType: 'application/octet-stream', buffer: Buffer.from('MZ') },
        },
      })
      expect(exeRes.status()).toBe(400)

      // 7. Probe healthy
      const probeRes = await apiRequest(request, 'POST', '/api/storage-providers/local/probe', { token })
      expect(probeRes.status()).toBe(200)
      expect((await probeRes.json()) as { ok: boolean }).toMatchObject({ ok: true })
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
