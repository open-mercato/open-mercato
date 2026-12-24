import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createMultiOrgAdmin } from '@open-mercato/core/helpers/integration/scopedActorFixtures'

export const integrationMeta = {
  optionalModules: ['data_exit', 'storage_s3'],
}

test.describe('TC-ATT-13882: Generic and S3 storage routes refuse reserved system partitions', () => {
  test('refuses reserved partitions for a minimal storage_providers.manage actor (selected org != home org) and superadmin, enforces Data Exit ACL control, and allows non-reserved namespaces', async ({
    request,
  }) => {
    const actor = await createMultiOrgAdmin(request, {
      features: ['storage_providers.manage'],
      label: 'att-13882',
    })
    const superadminToken = await getAuthToken(request, 'superadmin')
    const tenantId = actor.tenantId
    const selectedOrgId = actor.otherOrgId!
    expect(selectedOrgId).toBeTruthy()
    expect(selectedOrgId).not.toBe(actor.homeOrgId)

    const reservedCodes = ['data_exit', 'formLogos']
    const nonReservedNamespace = `qa13882${Date.now().toString(36).slice(-6)}`
    const uploadedKeys: string[] = []

    const actors = [
      { label: 'minimal-selected-org', token: actor.token, headers: actor.selectedOrgHeaders, orgId: selectedOrgId },
      {
        label: 'superadmin',
        token: superadminToken,
        headers: { Cookie: `om_selected_org=${selectedOrgId}` },
        orgId: selectedOrgId,
      },
    ]

    try {
      // 1. Generic storage routes must refuse reserved partition codes (namespace and object key)
      // for both a minimal non-superadmin actor (with selected org != home org) and superadmin.
      for (const subject of actors) {
        for (const provider of ['local', 's3']) {
          for (const code of reservedCodes) {
            const reservedKey = `${code}/org_${subject.orgId}/tenant_${tenantId}/archive-${randomUUID().slice(0, 8)}.zip`
            const prefixedReservedKey = `prod/${reservedKey}`
            const nestedScopeReservedKey = `org_${subject.orgId}/tenant_${tenantId}/${reservedKey}`
            const publicReservedKey = `public/${reservedKey}`

            // List via namespace
            const listRes = await apiRequest(
              request,
              'GET',
              `/api/storage-providers/${provider}/objects?namespace=${encodeURIComponent(code)}`,
              { token: subject.token, headers: subject.headers },
            )
            expect(listRes.status(), `${subject.label} list ${provider} ${code}`).toBe(403)
            const listBody = await readJsonSafe<{ code?: string }>(listRes)
            expect(listBody?.code).toBe('STORAGE_ACCESS_DENIED')

            // Download via object key (direct, prefixed, nested-scope, public-prefixed) and via namespace
            for (const candidateKey of [reservedKey, prefixedReservedKey, nestedScopeReservedKey, publicReservedKey]) {
              const dlRes = await apiRequest(
                request,
                'GET',
                `/api/storage-providers/${provider}/objects/download?key=${encodeURIComponent(candidateKey)}`,
                { token: subject.token, headers: subject.headers },
              )
              expect(dlRes.status(), `${subject.label} download ${provider} ${candidateKey}`).toBe(403)
            }
            const dlNsRes = await apiRequest(
              request,
              'GET',
              `/api/storage-providers/${provider}/objects/download?key=${encodeURIComponent(`${nonReservedNamespace}/org_${subject.orgId}/tenant_${tenantId}/probe.txt`)}&namespace=${encodeURIComponent(code)}`,
              { token: subject.token, headers: subject.headers },
            )
            expect(dlNsRes.status()).toBe(403)

            // Delete via object key and via namespace
            for (const deleteBody of [
              { key: reservedKey },
              { key: prefixedReservedKey },
              { key: nestedScopeReservedKey },
              { key: `${nonReservedNamespace}/org_${subject.orgId}/tenant_${tenantId}/probe.txt`, namespace: code },
            ]) {
              const delRes = await apiRequest(
                request,
                'DELETE',
                `/api/storage-providers/${provider}/objects`,
                { token: subject.token, headers: subject.headers, data: deleteBody },
              )
              expect(delRes.status()).toBe(403)
            }

            // Signed URL download (via key or namespace) and upload (via namespace)
            for (const signedBody of [
              { operation: 'download', key: reservedKey },
              { operation: 'download', key: prefixedReservedKey },
              { operation: 'download', key: nestedScopeReservedKey },
              { operation: 'download', key: `${nonReservedNamespace}/org_${subject.orgId}/tenant_${tenantId}/probe.txt`, namespace: code },
              { operation: 'upload', namespace: code, fileName: 'probe.zip', size: 16 },
            ]) {
              const signedRes = await apiRequest(
                request,
                'POST',
                `/api/storage-providers/${provider}/objects/signed-url`,
                { token: subject.token, headers: subject.headers, data: signedBody },
              )
              expect(signedRes.status()).toBe(403)
            }

            // Upload via namespace
            const uploadRes = await request.post(`/api/storage-providers/${provider}/objects`, {
              headers: { Authorization: `Bearer ${subject.token}`, ...subject.headers },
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
              { token: subject.token, headers: subject.headers, data: { key: publicReservedKey } },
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
        { token: actor.token, headers: actor.selectedOrgHeaders },
      )
      if (s3ProbeRes.status() !== 404) {
        expect(s3ProbeRes.status()).toBe(403)
        for (const code of reservedCodes) {
          const reservedKey = `${code}/org_${selectedOrgId}/tenant_${tenantId}/archive.zip`
          const nestedScopeReservedKey = `org_${selectedOrgId}/tenant_${tenantId}/${reservedKey}`

          const s3ListRes = await apiRequest(
            request,
            'GET',
            `/api/storage-providers/s3/list?prefix=${encodeURIComponent(`${code}/org_${selectedOrgId}/tenant_${tenantId}/`)}`,
            { token: actor.token, headers: actor.selectedOrgHeaders },
          )
          expect(s3ListRes.status()).toBe(403)

          for (const candidateKey of [reservedKey, nestedScopeReservedKey]) {
            const s3DlRes = await apiRequest(
              request,
              'GET',
              `/api/storage-providers/s3/download?key=${encodeURIComponent(candidateKey)}`,
              { token: actor.token, headers: actor.selectedOrgHeaders },
            )
            expect(s3DlRes.status()).toBe(403)

            const s3DelRes = await apiRequest(
              request,
              'DELETE',
              '/api/storage-providers/s3/delete',
              { token: actor.token, headers: actor.selectedOrgHeaders, data: { key: candidateKey } },
            )
            expect(s3DelRes.status()).toBe(403)

            for (const operation of ['download', 'upload'] as const) {
              const s3SignedRes = await apiRequest(
                request,
                'POST',
                '/api/storage-providers/s3/signed-url',
                { token: actor.token, headers: actor.selectedOrgHeaders, data: { key: candidateKey, operation } },
              )
              expect(s3SignedRes.status()).toBe(403)
            }

            const s3UploadRes = await request.post('/api/storage-providers/s3/upload', {
              headers: { Authorization: `Bearer ${actor.token}`, ...actor.selectedOrgHeaders },
              multipart: {
                key: candidateKey,
                file: { name: 'probe.txt', mimeType: 'text/plain', buffer: Buffer.from('probe') },
              },
            })
            expect(s3UploadRes.status()).toBe(403)
          }
        }
      }

      // 3. Control: Data Exit part download route denies a user without data_exit.* (403) when Enterprise Data Exit is enabled.
      const dataExitControlRes = await apiRequest(
        request,
        'GET',
        `/api/data_exit/runs/${randomUUID()}/parts/1`,
        { token: actor.token, headers: actor.selectedOrgHeaders },
      )
      if (dataExitControlRes.status() !== 404) {
        expect(dataExitControlRes.status()).toBe(403)
      }

      // 4. Control: Normal non-reserved namespace upload/list/download/delete still works in the selected org.
      const uploadRes = await request.post('/api/storage-providers/local/objects', {
        headers: { Authorization: `Bearer ${actor.token}`, ...actor.selectedOrgHeaders },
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
      expect(uploaded?.key).toContain(`org_${selectedOrgId}/tenant_${tenantId}/`)
      uploadedKeys.push(uploaded!.key)

      const listRes = await apiRequest(
        request,
        'GET',
        `/api/storage-providers/local/objects?namespace=${encodeURIComponent(nonReservedNamespace)}`,
        { token: actor.token, headers: actor.selectedOrgHeaders },
      )
      expect(listRes.status()).toBe(200)
      const listed = await readJsonSafe<{ files: Array<{ key: string }> }>(listRes)
      expect(listed?.files.map((file) => file.key)).toContain(uploaded!.key)

      const dlRes = await request.get(uploaded!.downloadUrl, {
        headers: { Authorization: `Bearer ${actor.token}`, ...actor.selectedOrgHeaders },
      })
      expect(dlRes.status()).toBe(200)
      expect(await dlRes.text()).toBe('non-reserved-control-payload')

      const delRes = await apiRequest(
        request,
        'DELETE',
        '/api/storage-providers/local/objects',
        { token: actor.token, headers: actor.selectedOrgHeaders, data: { key: uploaded!.key } },
      )
      expect(delRes.status()).toBe(200)
      uploadedKeys.length = 0
    } finally {
      for (const key of uploadedKeys) {
        await apiRequest(request, 'DELETE', '/api/storage-providers/local/objects', {
          token: actor.token,
          headers: actor.selectedOrgHeaders,
          data: { key },
        }).catch(() => undefined)
      }
      await actor.cleanup()
    }
  })
})
