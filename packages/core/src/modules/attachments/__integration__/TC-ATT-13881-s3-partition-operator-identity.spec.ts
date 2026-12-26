import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createMultiOrgAdmin, type ScopedActor } from '@open-mercato/core/helpers/integration/scopedActorFixtures'

export const integrationMeta = {
  optionalModules: ['storage_s3'],
}

type PartitionItem = {
  id: string
  code: string
  storageDriver: string
  updatedAt?: string | null
}

type StorageProviderCatalogResponse = {
  providers?: Array<{ driverKey: string; status: string }>
}

test.describe('TC-ATT-13881: S3 partition operator AWS identity restriction', () => {
  test('normal org admin receives 403 for authMode, credentialsEnvPrefix, and credentialSource on save while controls work', async ({
    request,
  }) => {
    let actor: ScopedActor | null = null
    const createdPartitionIds: Array<{ id: string; token: string; headers?: Record<string, string> }> = []
    const suffix = Date.now().toString(36).slice(-6)

    try {
      actor = await createMultiOrgAdmin(request, {
        features: ['attachments.manage', 'attachments.view', 'storage_providers.view'],
        label: 'att-13881',
      })
      const superadminToken = await getAuthToken(request, 'superadmin')
      const adminOpts = { token: actor.token, headers: actor.selectedOrgHeaders }
      const superOpts = {
        token: superadminToken,
        headers: { Cookie: `om_selected_org=${actor.otherOrgId!}` },
      }

      // 1. Control: normal org admin can create a standard local partition (also detects demo/onboarding lock)
      const localCreate = await apiRequest(request, 'POST', '/api/attachments/partitions', {
        ...adminOpts,
        data: {
          code: `p13881loc${suffix}`,
          title: 'Local Control Partition',
          storageDriver: 'local',
        },
      })
      if (localCreate.status() === 403) {
        const lockedBody = await readJsonSafe<{ error?: string }>(localCreate)
        expect(lockedBody?.error).toContain('managed by the environment')
        test.skip(true, 'Attachment partitions are environment-locked in demo/onboarding mode')
      }
      expect(localCreate.status()).toBe(201)
      const localCreated = await readJsonSafe<{ item?: PartitionItem }>(localCreate)
      expect(localCreated?.item?.id).toBeTruthy()
      createdPartitionIds.push({ id: localCreated!.item!.id, token: actor.token, headers: actor.selectedOrgHeaders })

      // Inspect active storage providers to determine whether S3 is enabled in this runtime
      const catalogRes = await apiRequest(request, 'GET', '/api/storage-providers', adminOpts)
      expect(catalogRes.status()).toBe(200)
      const catalog = await readJsonSafe<StorageProviderCatalogResponse>(catalogRes)
      const s3Entry = catalog?.providers?.find((p) => p.driverKey === 's3')
      const s3Ready = s3Entry?.status === 'ready'

      // 2. Always-active check on local driver: restricted credential fields cannot be smuggled into configJson
      for (const [label, configJson, expectedField] of [
        ['local authMode', { authMode: 'ambient' }, 'configJson.authMode'],
        ['local credentialsEnvPrefix', { credentialsEnvPrefix: 'OM_BACKUP_S3' }, 'configJson.credentialsEnvPrefix'],
        ['local credentialSource', { credentialSource: 'operator' }, 'configJson.credentialSource'],
      ] as const) {
        const res = await apiRequest(request, 'POST', '/api/attachments/partitions', {
          ...adminOpts,
          data: {
            code: `p13881${label.replace(/\W+/g, '').slice(0, 8)}${suffix}`,
            title: `Probe ${label}`,
            storageDriver: 'local',
            configJson,
          },
        })
        expect(res.status(), label).toBe(403)
        const body = await readJsonSafe<{ code?: string; fieldErrors?: Record<string, string> }>(res)
        expect(body?.code, label).toBe('FORBIDDEN_CONFIG_FIELD')
        expect(body?.fieldErrors?.[expectedField], label).toBeTruthy()
      }

      // 3. When S3 is enabled (OM_ENABLE_STORAGE_S3=true), verify exact #13881 S3 reproduction, PUT guard, superadmin control, and runtime refusal
      if (s3Ready) {
        const ambientRes = await apiRequest(request, 'POST', '/api/attachments/partitions', {
          ...adminOpts,
          data: {
            code: `p13881amb${suffix}`,
            title: 'Probe Ambient S3',
            storageDriver: 's3',
            configJson: {
              authMode: 'ambient',
              bucket: 'operator-backup-bucket',
              region: 'eu-central-1',
            },
          },
        })
        expect(ambientRes.status()).toBe(403)
        const ambientBody = await readJsonSafe<{ code?: string; fieldErrors?: Record<string, string> }>(ambientRes)
        expect(ambientBody?.code).toBe('FORBIDDEN_CONFIG_FIELD')
        expect(ambientBody?.fieldErrors?.['configJson.authMode']).toBeTruthy()

        const prefixRes = await apiRequest(request, 'POST', '/api/attachments/partitions', {
          ...adminOpts,
          data: {
            code: `p13881pfx${suffix}`,
            title: 'Probe Prefix S3',
            storageDriver: 's3',
            configJson: {
              credentialsEnvPrefix: 'OM_BACKUP_S3',
              bucket: 'operator-backup-bucket',
              region: 'eu-central-1',
            },
          },
        })
        expect(prefixRes.status()).toBe(403)
        const prefixBody = await readJsonSafe<{ code?: string; fieldErrors?: Record<string, string> }>(prefixRes)
        expect(prefixBody?.code).toBe('FORBIDDEN_CONFIG_FIELD')
        expect(prefixBody?.fieldErrors?.['configJson.credentialsEnvPrefix']).toBeTruthy()

        // Control: normal org admin can create an S3 partition without restricted fields (tenant Marketplace keys path)
        const tenantS3Code = `p13881s3${suffix}`
        const tenantS3Create = await apiRequest(request, 'POST', '/api/attachments/partitions', {
          ...adminOpts,
          data: {
            code: tenantS3Code,
            title: 'Tenant S3 Control',
            storageDriver: 's3',
            configJson: {
              bucket: 'tenant-owned-bucket',
              region: 'eu-central-1',
            },
          },
        })
        expect(tenantS3Create.status()).toBe(201)
        const tenantS3Item = (await readJsonSafe<{ item?: PartitionItem }>(tenantS3Create))?.item
        expect(tenantS3Item?.id).toBeTruthy()
        createdPartitionIds.push({ id: tenantS3Item!.id, token: actor.token, headers: actor.selectedOrgHeaders })

        // Normal org admin cannot escalate via PUT to inject authMode or credentialsEnvPrefix
        const putAmbient = await apiRequest(request, 'PUT', '/api/attachments/partitions', {
          ...adminOpts,
          data: {
            id: tenantS3Item!.id,
            code: tenantS3Code,
            title: 'Tenant S3 Escalated',
            storageDriver: 's3',
            configJson: {
              authMode: 'ambient',
              bucket: 'operator-backup-bucket',
              region: 'eu-central-1',
            },
          },
        })
        expect(putAmbient.status()).toBe(403)
        expect((await readJsonSafe<{ code?: string }>(putAmbient))?.code).toBe('FORBIDDEN_CONFIG_FIELD')

        // Control: superadmin can save an S3 partition with authMode: 'ambient'
        const superS3Code = `p13881sup${suffix}`
        const superS3Create = await apiRequest(request, 'POST', '/api/attachments/partitions', {
          ...superOpts,
          data: {
            code: superS3Code,
            title: 'Superadmin Ambient S3',
            storageDriver: 's3',
            configJson: {
              authMode: 'ambient',
              bucket: 'operator-backup-bucket',
              region: 'eu-central-1',
            },
          },
        })
        expect(superS3Create.status()).toBe(201)
        const superS3Item = (await readJsonSafe<{ item?: PartitionItem }>(superS3Create))?.item
        expect(superS3Item?.id).toBeTruthy()
        createdPartitionIds.push({ id: superS3Item!.id, token: superadminToken, headers: superOpts.headers })

        // Runtime refusal: uploading to a persisted ambient S3 partition is refused when OM_STORAGE_S3_ALLOW_AMBIENT_AUTH is unset
        const uploadAmbientRes = await request.post('/api/attachments', {
          headers: { Authorization: `Bearer ${actor.token}`, ...actor.selectedOrgHeaders },
          multipart: {
            entityId: 'attachments:attachment',
            recordId: superS3Item!.id,
            partitionCode: superS3Code,
            file: {
              name: 'probe.txt',
              mimeType: 'text/plain',
              buffer: Buffer.from('probe-operator-identity'),
            },
          },
        })
        expect(uploadAmbientRes.status()).toBeGreaterThanOrEqual(400)
      }
    } finally {
      for (const item of createdPartitionIds.reverse()) {
        await apiRequest(request, 'DELETE', `/api/attachments/partitions?id=${encodeURIComponent(item.id)}`, {
          token: item.token,
          headers: item.headers,
        }).catch(() => undefined)
      }
      await actor?.cleanup()
    }
  })
})
