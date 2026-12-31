import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import { createMultiOrgAdmin, type ScopedActor } from '@open-mercato/core/helpers/integration/scopedActorFixtures'

export const integrationMeta = {
  optionalModules: ['data_exit', 'storage_s3'],
}

test.describe('TC-ATT-13882: S3 storage routes refuse reserved system partitions', () => {
  test('refuses reserved partitions on standalone S3 routes and enforces Data Exit ACL control', async ({
    request,
  }) => {
    let actor: ScopedActor | null = null

    try {
      actor = await createMultiOrgAdmin(request, {
        features: ['storage_providers.manage'],
        label: 'att-13882-ctl',
      })
      const tenantId = actor.tenantId
      const selectedOrgId = actor.otherOrgId!
      expect(selectedOrgId).toBeTruthy()
      const opts = { token: actor.token, headers: actor.selectedOrgHeaders }

      // 1. Standalone S3 routes (when storage_s3 module is mounted) must refuse reserved partitions too.
      const s3ProbeRes = await apiRequest(request, 'GET', '/api/storage-providers/s3/list?prefix=data_exit', opts)
      if (s3ProbeRes.status() !== 404) {
        expect(s3ProbeRes.status()).toBe(403)
        for (const code of ['data_exit', 'formLogos']) {
          const reservedKey = `${code}/org_${selectedOrgId}/tenant_${tenantId}/archive.zip`
          const nestedScopeReservedKey = `org_${selectedOrgId}/tenant_${tenantId}/${reservedKey}`

          const results = await Promise.all([
            apiRequest(request, 'GET', `/api/storage-providers/s3/list?prefix=${encodeURIComponent(`${code}/org_${selectedOrgId}/tenant_${tenantId}/`)}`, opts),
            apiRequest(request, 'GET', `/api/storage-providers/s3/download?key=${encodeURIComponent(reservedKey)}`, opts),
            apiRequest(request, 'GET', `/api/storage-providers/s3/download?key=${encodeURIComponent(nestedScopeReservedKey)}`, opts),
            apiRequest(request, 'DELETE', '/api/storage-providers/s3/delete', { ...opts, data: { key: reservedKey } }),
            apiRequest(request, 'DELETE', '/api/storage-providers/s3/delete', { ...opts, data: { key: nestedScopeReservedKey } }),
            apiRequest(request, 'POST', '/api/storage-providers/s3/signed-url', { ...opts, data: { key: reservedKey, operation: 'download' } }),
            apiRequest(request, 'POST', '/api/storage-providers/s3/signed-url', { ...opts, data: { key: reservedKey, operation: 'upload' } }),
            apiRequest(request, 'POST', '/api/storage-providers/s3/signed-url', { ...opts, data: { key: nestedScopeReservedKey, operation: 'download' } }),
            request.post('/api/storage-providers/s3/upload', {
              headers: { Authorization: `Bearer ${actor.token}`, ...actor.selectedOrgHeaders },
              multipart: {
                key: reservedKey,
                file: { name: 'probe.txt', mimeType: 'text/plain', buffer: Buffer.from('probe') },
              },
            }),
          ])
          for (const res of results) {
            expect(res.status()).toBe(403)
          }
        }
      }

      // 2. Control: Data Exit part download route denies a user without data_exit.* (403) when Enterprise Data Exit is enabled.
      const dataExitControlRes = await apiRequest(request, 'GET', `/api/data_exit/runs/${randomUUID()}/parts/1`, opts)
      if (dataExitControlRes.status() !== 404) {
        expect(dataExitControlRes.status()).toBe(403)
      }
    } finally {
      await actor?.cleanup()
    }
  })
})
