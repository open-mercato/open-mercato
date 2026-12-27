import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createMultiOrgAdmin, type ScopedActor } from '@open-mercato/core/helpers/integration/scopedActorFixtures'

export const integrationMeta = {
  optionalModules: ['data_exit', 'storage_s3'],
}

async function assertGenericReservedRefusals(
  request: APIRequestContext,
  subject: { label: string; token: string; headers: Record<string, string>; orgId: string; tenantId: string },
  provider: string,
  code: string,
  nonReservedNamespace: string,
): Promise<void> {
  const reservedKey = `${code}/org_${subject.orgId}/tenant_${subject.tenantId}/archive-${randomUUID().slice(0, 8)}.zip`
  const prefixedReservedKey = `prod/${reservedKey}`
  const nestedScopeReservedKey = `org_${subject.orgId}/tenant_${subject.tenantId}/${reservedKey}`
  const publicReservedKey = `public/${reservedKey}`
  const normalKey = `${nonReservedNamespace}/org_${subject.orgId}/tenant_${subject.tenantId}/probe.txt`
  const opts = { token: subject.token, headers: subject.headers }

  const [
    listRes,
    dlDirectRes,
    dlPrefixedRes,
    dlNestedRes,
    dlPublicRes,
    dlNsRes,
    delKeyRes,
    delNestedRes,
    delNsRes,
    signedDlKeyRes,
    signedDlNestedRes,
    signedDlNsRes,
    signedUploadNsRes,
    uploadRes,
    pubUrlRes,
  ] = await Promise.all([
    apiRequest(request, 'GET', `/api/storage-providers/${provider}/objects?namespace=${encodeURIComponent(code)}`, opts),
    apiRequest(request, 'GET', `/api/storage-providers/${provider}/objects/download?key=${encodeURIComponent(reservedKey)}`, opts),
    apiRequest(request, 'GET', `/api/storage-providers/${provider}/objects/download?key=${encodeURIComponent(prefixedReservedKey)}`, opts),
    apiRequest(request, 'GET', `/api/storage-providers/${provider}/objects/download?key=${encodeURIComponent(nestedScopeReservedKey)}`, opts),
    apiRequest(request, 'GET', `/api/storage-providers/${provider}/objects/download?key=${encodeURIComponent(publicReservedKey)}`, opts),
    apiRequest(
      request,
      'GET',
      `/api/storage-providers/${provider}/objects/download?key=${encodeURIComponent(normalKey)}&namespace=${encodeURIComponent(code)}`,
      opts,
    ),
    apiRequest(request, 'DELETE', `/api/storage-providers/${provider}/objects`, { ...opts, data: { key: reservedKey } }),
    apiRequest(request, 'DELETE', `/api/storage-providers/${provider}/objects`, { ...opts, data: { key: nestedScopeReservedKey } }),
    apiRequest(request, 'DELETE', `/api/storage-providers/${provider}/objects`, { ...opts, data: { key: normalKey, namespace: code } }),
    apiRequest(request, 'POST', `/api/storage-providers/${provider}/objects/signed-url`, { ...opts, data: { operation: 'download', key: reservedKey } }),
    apiRequest(request, 'POST', `/api/storage-providers/${provider}/objects/signed-url`, { ...opts, data: { operation: 'download', key: nestedScopeReservedKey } }),
    apiRequest(request, 'POST', `/api/storage-providers/${provider}/objects/signed-url`, {
      ...opts,
      data: { operation: 'download', key: normalKey, namespace: code },
    }),
    apiRequest(request, 'POST', `/api/storage-providers/${provider}/objects/signed-url`, {
      ...opts,
      data: { operation: 'upload', namespace: code, fileName: 'probe.zip', size: 16 },
    }),
    request.post(`/api/storage-providers/${provider}/objects`, {
      headers: { Authorization: `Bearer ${subject.token}`, ...subject.headers },
      multipart: {
        namespace: code,
        file: { name: 'probe.txt', mimeType: 'text/plain', buffer: Buffer.from('probe') },
      },
    }),
    apiRequest(request, 'POST', `/api/storage-providers/${provider}/objects/public-url`, { ...opts, data: { key: publicReservedKey } }),
  ])

  const listBody = await readJsonSafe<{ code?: string }>(listRes)
  expect(listRes.status(), `${subject.label} list ${provider} ${code}`).toBe(403)
  expect(listBody?.code).toBe('STORAGE_ACCESS_DENIED')

  for (const [label, res] of [
    ['download direct', dlDirectRes],
    ['download prefixed', dlPrefixedRes],
    ['download nested-scope', dlNestedRes],
    ['download public', dlPublicRes],
    ['download namespace', dlNsRes],
    ['delete key', delKeyRes],
    ['delete nested-scope', delNestedRes],
    ['delete namespace', delNsRes],
    ['signed-url download key', signedDlKeyRes],
    ['signed-url download nested-scope', signedDlNestedRes],
    ['signed-url download namespace', signedDlNsRes],
    ['signed-url upload namespace', signedUploadNsRes],
    ['upload namespace', uploadRes],
    ['public-url key', pubUrlRes],
  ] as const) {
    expect(res.status(), `${subject.label} ${label} ${provider} ${code}`).toBe(403)
  }
}

test.describe('TC-ATT-13882: Generic and S3 storage routes refuse reserved system partitions', () => {
  test('refuses reserved partitions on generic storage routes for a minimal multi-org actor and superadmin', async ({
    request,
  }) => {
    let actor: ScopedActor | null = null
    const nonReservedNamespace = `qa13882a${Date.now().toString(36).slice(-5)}`

    try {
      actor = await createMultiOrgAdmin(request, {
        features: ['storage_providers.manage'],
        label: 'att-13882-gen',
      })
      const superadminToken = await getAuthToken(request, 'superadmin')
      const selectedOrgId = actor.otherOrgId!
      expect(selectedOrgId).toBeTruthy()
      expect(selectedOrgId).not.toBe(actor.homeOrgId)

      const minimalSubject = {
        label: 'minimal-selected-org',
        token: actor.token,
        headers: actor.selectedOrgHeaders,
        orgId: selectedOrgId,
        tenantId: actor.tenantId,
      }
      const superadminSubject = {
        label: 'superadmin',
        token: superadminToken,
        headers: { Cookie: `om_selected_org=${selectedOrgId}` },
        orgId: selectedOrgId,
        tenantId: actor.tenantId,
      }

      for (const code of ['data_exit', 'formLogos']) {
        await assertGenericReservedRefusals(request, minimalSubject, 'local', code, nonReservedNamespace)
        await assertGenericReservedRefusals(request, minimalSubject, 's3', code, nonReservedNamespace)
        await assertGenericReservedRefusals(request, superadminSubject, 's3', code, nonReservedNamespace)
      }
    } finally {
      await actor?.cleanup()
    }
  })

  test('refuses reserved partitions on standalone S3 routes, enforces Data Exit ACL control, and allows non-reserved namespaces', async ({
    request,
  }) => {
    let actor: ScopedActor | null = null
    const nonReservedNamespace = `qa13882b${Date.now().toString(36).slice(-5)}`
    const uploadedKeys: string[] = []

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

      // 3. Control: Normal non-reserved namespace upload/list/download/delete still works in the selected org.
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
        opts,
      )
      expect(listRes.status()).toBe(200)
      const listed = await readJsonSafe<{ files: Array<{ key: string }> }>(listRes)
      expect(listed?.files.map((file) => file.key)).toContain(uploaded!.key)

      const dlRes = await request.get(uploaded!.downloadUrl, {
        headers: { Authorization: `Bearer ${actor.token}`, ...actor.selectedOrgHeaders },
      })
      expect(dlRes.status()).toBe(200)
      expect(await dlRes.text()).toBe('non-reserved-control-payload')

      const delRes = await apiRequest(request, 'DELETE', '/api/storage-providers/local/objects', {
        ...opts,
        data: { key: uploaded!.key },
      })
      expect(delRes.status()).toBe(200)
      uploadedKeys.length = 0
    } finally {
      if (actor) {
        for (const key of uploadedKeys) {
          await apiRequest(request, 'DELETE', '/api/storage-providers/local/objects', {
            token: actor.token,
            headers: actor.selectedOrgHeaders,
            data: { key },
          }).catch(() => undefined)
        }
        await actor.cleanup()
      }
    }
  })
})
