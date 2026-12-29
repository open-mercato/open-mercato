import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createMultiOrgAdmin, type ScopedActor } from '@open-mercato/core/helpers/integration/scopedActorFixtures'

type PartitionItem = {
  id: string
  code: string
  storageDriver: string
  updatedAt?: string | null
}

type StorageProviderCatalogResponse = {
  items?: Array<{ driverKey: string; status: string }>
}

test.describe('TC-ATT-14665: Azure Blob partition container override restriction', () => {
  test('normal org admin receives 403 for unallowlisted Azure Blob container overrides and forged internal container keys while controls work', async ({
    request,
  }) => {
    let actor: ScopedActor | null = null
    const createdPartitionIds: Array<{ id: string; token: string; headers?: Record<string, string> }> = []
    const suffix = Date.now().toString(36).slice(-6)

    try {
      actor = await createMultiOrgAdmin(request, {
        features: ['attachments.manage', 'attachments.view', 'storage_providers.view'],
        label: 'att-14665',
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
          code: `p14665loc${suffix}`,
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

      // 2. Always-active check: reserved internal container policy keys cannot be smuggled into configJson
      for (const [label, configJson, expectedField] of [
        ['forged allowedContainers', { allowedContainers: ['operator-other-container'] }, 'configJson.allowedContainers'],
        ['forged operatorDefaultContainer', { operatorDefaultContainer: 'operator-other-container' }, 'configJson.operatorDefaultContainer'],
      ] as const) {
        const res = await apiRequest(request, 'POST', '/api/attachments/partitions', {
          ...adminOpts,
          data: {
            code: `p14665${label.replace(/\W+/g, '').slice(0, 8)}${suffix}`,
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

      // 3. Inspect active storage providers to determine whether azure-blob is registered & ready in this runtime
      const catalogRes = await apiRequest(request, 'GET', '/api/storage-providers', adminOpts)
      expect(catalogRes.status()).toBe(200)
      const catalog = await readJsonSafe<StorageProviderCatalogResponse>(catalogRes)
      const azureEntry = catalog?.items?.find((p) => p.driverKey === 'azure-blob')
      const azureReady = azureEntry?.status === 'ready'

      if (azureReady) {
        const otherContainer = `other-container-${suffix}`

        // Normal org admin cannot create an azure-blob partition pointing at an unallowlisted container
        const deniedPost = await apiRequest(request, 'POST', '/api/attachments/partitions', {
          ...adminOpts,
          data: {
            code: `p14665az${suffix}`,
            title: 'Probe Azure Container Override',
            storageDriver: 'azure-blob',
            configJson: { container: otherContainer },
          },
        })
        expect(deniedPost.status()).toBe(403)
        const deniedPostBody = await readJsonSafe<{ code?: string; fieldErrors?: Record<string, string> }>(deniedPost)
        expect(deniedPostBody?.code).toBe('FORBIDDEN_CONFIG_FIELD')
        expect(deniedPostBody?.fieldErrors?.['configJson.container']).toBeTruthy()

        // Control: normal org admin can create an azure-blob partition using the operator default container
        const defaultAzureCode = `p14665def${suffix}`
        const defaultAzureCreate = await apiRequest(request, 'POST', '/api/attachments/partitions', {
          ...adminOpts,
          data: {
            code: defaultAzureCode,
            title: 'Default Azure Partition',
            storageDriver: 'azure-blob',
            configJson: {},
          },
        })
        expect(defaultAzureCreate.status()).toBe(201)
        const defaultAzureItem = (await readJsonSafe<{ item?: PartitionItem }>(defaultAzureCreate))?.item
        expect(defaultAzureItem?.id).toBeTruthy()
        createdPartitionIds.push({
          id: defaultAzureItem!.id,
          token: actor.token,
          headers: actor.selectedOrgHeaders,
        })

        // Normal org admin cannot escalate via PUT to point the partition at another container
        const deniedPut = await apiRequest(request, 'PUT', '/api/attachments/partitions', {
          ...adminOpts,
          data: {
            id: defaultAzureItem!.id,
            code: defaultAzureCode,
            title: 'Escalated Azure Partition',
            storageDriver: 'azure-blob',
            configJson: { container: otherContainer },
          },
        })
        expect(deniedPut.status()).toBe(403)
        const deniedPutBody = await readJsonSafe<{ code?: string; fieldErrors?: Record<string, string> }>(deniedPut)
        expect(deniedPutBody?.code).toBe('FORBIDDEN_CONFIG_FIELD')
        expect(deniedPutBody?.fieldErrors?.['configJson.container']).toBeTruthy()

        // Control: superadmin can save an azure-blob partition with a custom container
        const superAzureCode = `p14665sup${suffix}`
        const superAzureCreate = await apiRequest(request, 'POST', '/api/attachments/partitions', {
          ...superOpts,
          data: {
            code: superAzureCode,
            title: 'Superadmin Azure Partition',
            storageDriver: 'azure-blob',
            configJson: { container: otherContainer },
          },
        })
        expect(superAzureCreate.status()).toBe(201)
        const superAzureItem = (await readJsonSafe<{ item?: PartitionItem }>(superAzureCreate))?.item
        expect(superAzureItem?.id).toBeTruthy()
        createdPartitionIds.push({
          id: superAzureItem!.id,
          token: superadminToken,
          headers: superOpts.headers,
        })

        // Runtime refusal: uploading to a persisted partition with unallowlisted container is refused at runtime
        const uploadRes = await request.post('/api/attachments', {
          headers: { Authorization: `Bearer ${actor.token}`, ...actor.selectedOrgHeaders },
          multipart: {
            entityId: 'attachments:library',
            recordId: superAzureItem!.id,
            partitionCode: superAzureCode,
            file: {
              name: 'probe.txt',
              mimeType: 'text/plain',
              buffer: Buffer.from('probe-azure-container'),
            },
          },
        })
        expect(uploadRes.status()).toBe(503)
        const uploadBody = await readJsonSafe<{ code?: string; reason?: string }>(uploadRes)
        expect(uploadBody?.code).toBe('ATTACHMENT_STORAGE_CONFIGURATION_INVALID')
        expect(uploadBody?.reason).toBe('validator_rejected')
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
