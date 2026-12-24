import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

test.describe('TC-ATT-13882: Generic and S3 storage routes refuse reserved system partitions', () => {
  test('refuses reserved partitions on generic storage routes, enforces Data Exit ACL control, and allows non-reserved namespaces', async ({
    request,
  }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const { tenantId, organizationId: orgId } = getTokenContext(adminToken)
    expect(tenantId).toBeTruthy()
    expect(orgId).toBeTruthy()

    const reservedCodes = ['data_exit', 'formLogos']
    const nonReservedNamespace = `qa13882${Date.now().toString(36).slice(-6)}`
    const uploadedKeys: string[] = []

    try {
      // 1. Generic storage routes must refuse reserved partition codes (namespace and object key)
      // for both admin and superadmin, across providers (local and s3).
      for (const token of [adminToken, superadminToken]) {
        for (const provider of ['local', 's3']) {
          for (const code of reservedCodes) {
            const reservedKey = `${code}/org_${orgId}/tenant_${tenantId}/archive-${randomUUID().slice(0, 8)}.zip`
            const prefixedReservedKey = `prod/${reservedKey}`
            const publicReservedKey = `public/${reservedKey}`

            // List via namespace
            const listRes = await apiRequest(
              request,
              'GET',
              `/api/storage-providers/${provider}/objects?namespace=${encodeURIComponent(code)}`,
              { token },
            )
            expect(listRes.status()).toBe(403)
            const listBody = await readJsonSafe<{ code?: string }>(listRes)
            expect(listBody?.code).toBe('STORAGE_ACCESS_DENIED')

            // Download via object key (direct, prefixed, public-prefixed) and via namespace
            for (const candidateKey of [reservedKey, prefixedReservedKey, publicReservedKey]) {
              const dlRes = await apiRequest(
                request,
                'GET',
                `/api/storage-providers/${provider}/objects/download?key=${encodeURIComponent(candidateKey)}`,
                { token },
              )
              expect(dlRes.status()).toBe(403)
            }
            const dlNsRes = await apiRequest(
              request,
              'GET',
              `/api/storage-providers/${provider}/objects/download?key=${encodeURIComponent(`${nonReservedNamespace}/org_${orgId}/tenant_${tenantId}/probe.txt`)}&namespace=${encodeURIComponent(code)}`,
              { token },
            )
            expect(dlNsRes.status()).toBe(403)

            // Delete via object key and via namespace
            for (const deleteBody of [
              { key: reservedKey },
              { key: prefixedReservedKey },
              { key: `${nonReservedNamespace}/org_${orgId}/tenant_${tenantId}/probe.txt`, namespace: code },
            ]) {
              const delRes = await apiRequest(
                request,
                'DELETE',
                `/api/storage-providers/${provider}/objects`,
                { token, data: deleteBody },
              )
              expect(delRes.status()).toBe(403)
            }

            // Signed URL download (via key or namespace) and upload (via namespace)
            for (const signedBody of [
              { operation: 'download', key: reservedKey },
              { operation: 'download', key: prefixedReservedKey },
              { operation: 'download', key: `${nonReservedNamespace}/org_${orgId}/tenant_${tenantId}/probe.txt`, namespace: code },
              { operation: 'upload', namespace: code, fileName: 'probe.zip', size: 16 },
            ]) {
              const signedRes = await apiRequest(
                request,
                'POST',
                `/api/storage-providers/${provider}/objects/signed-url`,
                { token, data: signedBody },
              )
              expect(signedRes.status()).toBe(403)
            }

            // Upload via namespace
            const uploadRes = await request.post(`/api/storage-providers/${provider}/objects`, {
              headers: { Authorization: `Bearer ${token}` },
              multipart: {
                namespace: code,
                file: { name: 'probe.txt', mimeType: 'text/plain', buffer: Buffer.from('probe') },
              },
            })
            expect(uploadRes.status()).toBe(403)

            // Public URL minting via key
            const pubUrlRes = await apiRequest(
              request,
              'POST',
              `/api/storage-providers/${provider}/objects/public-url`,
              { token, data: { key: publicReservedKey } },
            )
            expect(pubUrlRes.status()).toBe(403)
          }
        }
      }

      // 2. Standalone S3 routes (when storage_s3 module is mounted) must refuse reserved partitions too.
      const s3ProbeRes = await apiRequest(
        request,
        'GET',
        '/api/storage-providers/s3/list?prefix=data_exit',
        { token: adminToken },
      )
      if (s3ProbeRes.status() !== 404) {
        expect(s3ProbeRes.status()).toBe(403)
        for (const code of reservedCodes) {
          const reservedKey = `${code}/org_${orgId}/tenant_${tenantId}/archive.zip`

          const s3ListRes = await apiRequest(
            request,
            'GET',
            `/api/storage-providers/s3/list?prefix=${encodeURIComponent(`${code}/org_${orgId}/tenant_${tenantId}/`)}`,
            { token: adminToken },
          )
          expect(s3ListRes.status()).toBe(403)

          const s3DlRes = await apiRequest(
            request,
            'GET',
            `/api/storage-providers/s3/download?key=${encodeURIComponent(reservedKey)}`,
            { token: adminToken },
          )
          expect(s3DlRes.status()).toBe(403)

          const s3DelRes = await apiRequest(
            request,
            'DELETE',
            '/api/storage-providers/s3/delete',
            { token: adminToken, data: { key: reservedKey } },
          )
          expect(s3DelRes.status()).toBe(403)

          for (const operation of ['download', 'upload'] as const) {
            const s3SignedRes = await apiRequest(
              request,
              'POST',
              '/api/storage-providers/s3/signed-url',
              { token: adminToken, data: { key: reservedKey, operation } },
            )
            expect(s3SignedRes.status()).toBe(403)
          }

          const s3UploadRes = await request.post('/api/storage-providers/s3/upload', {
            headers: { Authorization: `Bearer ${adminToken}` },
            multipart: {
              key: reservedKey,
              file: { name: 'probe.txt', mimeType: 'text/plain', buffer: Buffer.from('probe') },
            },
          })
          expect(s3UploadRes.status()).toBe(403)
        }
      }

      // 3. Control: Data Exit part download route denies admin (403) when Enterprise Data Exit is enabled.
      const dataExitControlRes = await apiRequest(
        request,
        'GET',
        `/api/data_exit/runs/${randomUUID()}/parts/1`,
        { token: adminToken },
      )
      if (dataExitControlRes.status() !== 404) {
        expect(dataExitControlRes.status()).toBe(403)
      }

      // 4. Control: Normal non-reserved namespace upload/list/download/delete still works end to end.
      const uploadRes = await request.post('/api/storage-providers/local/objects', {
        headers: { Authorization: `Bearer ${adminToken}` },
        multipart: {
          namespace: nonReservedNamespace,
          visibility: 'private',
          file: {
            name: 'data_exit-control.txt',
            mimeType: 'text/plain',
            buffer: Buffer.from('non-reserved-control-payload'),
          },
        },
      })
      expect(uploadRes.status()).toBe(201)
      const uploaded = await readJsonSafe<{ key: string; downloadUrl: string }>(uploadRes)
      expect(uploaded?.key).toBeTruthy()
      uploadedKeys.push(uploaded!.key)

      const listRes = await apiRequest(
        request,
        'GET',
        `/api/storage-providers/local/objects?namespace=${encodeURIComponent(nonReservedNamespace)}`,
        { token: adminToken },
      )
      expect(listRes.status()).toBe(200)
      const listed = await readJsonSafe<{ files: Array<{ key: string }> }>(listRes)
      expect(listed?.files.map((file) => file.key)).toContain(uploaded!.key)

      const dlRes = await request.get(uploaded!.downloadUrl, {
        headers: { Authorization: `Bearer ${adminToken}` },
      })
      expect(dlRes.status()).toBe(200)
      expect(await dlRes.text()).toBe('non-reserved-control-payload')

      const delRes = await apiRequest(
        request,
        'DELETE',
        '/api/storage-providers/local/objects',
        { token: adminToken, data: { key: uploaded!.key } },
      )
      expect(delRes.status()).toBe(200)
      uploadedKeys.length = 0
    } finally {
      for (const key of uploadedKeys) {
        await apiRequest(request, 'DELETE', '/api/storage-providers/local/objects', {
          token: adminToken,
          data: { key },
        }).catch(() => undefined)
      }
    }
  })
})
