import { z } from 'zod'
import { encryptWithAesGcm } from '@open-mercato/shared/lib/encryption/aes'
import {
  defineKmsDriver,
  defineKmsDriverRegistration,
  defineKmsMaintenanceProfile,
  resetKmsDriverStateForTests,
  setKmsDriverRegistrations,
  setKmsMaintenanceProfiles,
} from '@open-mercato/shared/lib/encryption/kms-driver'
import type { KmsService, TenantDek } from '@open-mercato/shared/lib/encryption/kms'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { resolveRotationProviders } from '../providers'

const TENANT_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
const SOURCE_DEK = Buffer.alloc(32, 0x41).toString('base64')
const TARGET_DEK = Buffer.alloc(32, 0x42).toString('base64')

function makeStaticKms(deks: Record<string, string>): KmsService {
  return {
    isHealthy: () => true,
    async getTenantDek(tenantId: string): Promise<TenantDek | null> {
      const key = deks[tenantId]
      return key ? { tenantId, key, fetchedAt: Date.now() } : null
    },
    async createTenantDek() {
      return null
    },
    invalidateDek() {},
  }
}

beforeEach(async () => {
  await resetKmsDriverStateForTests()
  TenantDataEncryptionService.resetProcessKeyCachesForTests()
  process.env.TENANT_DATA_ENCRYPTION = 'true'
})

afterEach(async () => {
  await resetKmsDriverStateForTests()
  TenantDataEncryptionService.resetProcessKeyCachesForTests()
})

describe('rotation-verification registered maintenance profiles', () => {
  it('resolves distinct source and target profiles on the same driver and isolates verification from warm serving caches', async () => {
    const closeSpy = jest.fn()
    const driver = defineKmsDriver({
      contractVersion: 1,
      id: 'open-mercato/aws-kms',
      edition: 'enterprise',
      settingsSchema: z.object({ generation: z.enum(['gen1', 'gen2']) }).strict(),
      create(settings) {
        const key = settings.generation === 'gen1' ? SOURCE_DEK : TARGET_DEK
        return {
          service: makeStaticKms({ [TENANT_ID]: key }),
          probe: async () => undefined,
          close: closeSpy,
        }
      },
    })

    setKmsDriverRegistrations([
      defineKmsDriverRegistration({
        packageMetadata: {
          name: '@open-mercato/enterprise-kms-driver-aws',
          version: '0.11.0',
          openMercato: {
            kmsDriver: { contractVersion: 1, id: 'open-mercato/aws-kms', edition: 'enterprise' },
          },
        },
        load: async () => driver,
        settings: () => ({ generation: 'gen1' }),
      }),
    ])
    setKmsMaintenanceProfiles({
      'aws-gen1': defineKmsMaintenanceProfile({
        driverId: 'open-mercato/aws-kms',
        settingsRevision: 'rev-gen1',
        settings: () => ({ generation: 'gen1' }),
      }),
      'aws-gen2': defineKmsMaintenanceProfile({
        driverId: 'open-mercato/aws-kms',
        settingsRevision: 'rev-gen2',
        settings: () => ({ generation: 'gen2' }),
      }),
    })

    // Warm the ordinary process-wide serving cache with SOURCE_DEK
    const em = {
      execute: async () => [
        {
          entity_id: 'customers:customer_person_profile',
          tenant_id: TENANT_ID,
          organization_id: null,
          fields_json: [{ field: 'email' }],
        },
      ],
    } as never
    const serving = new TenantDataEncryptionService(em, { kms: makeStaticKms({ [TENANT_ID]: SOURCE_DEK }) })
    expect((await serving.getWriteDek(TENANT_ID))?.key).toBe(SOURCE_DEK)

    const resolved = await resolveRotationProviders(
      { scope: 'tenant', tenantId: TENANT_ID },
      [TENANT_ID],
      {
        OM_ENABLE_ENTERPRISE_MODULES: 'true',
        OM_ROTATION_SOURCE_PROVIDER: 'aws-gen1',
        OM_ROTATION_TARGET_PROVIDER: 'aws-gen2',
      },
    )

    expect(resolved.provider).toBe(
      JSON.stringify([
        'profile:aws-gen1@open-mercato/aws-kms:rev-gen1',
        'profile:aws-gen2@open-mercato/aws-kms:rev-gen2',
      ]),
    )
    expect((await resolved.previousKms.getTenantDek(TENANT_ID))?.key).toBe(SOURCE_DEK)
    expect((await resolved.kms.getTenantDek(TENANT_ID))?.key).toBe(TARGET_DEK)

    // Verify target-encrypted ciphertext using isolatedKeyCache while ordinary cache holds SOURCE_DEK
    const verifierService = new TenantDataEncryptionService(em, {
      kms: resolved.kms,
      isolatedKeyCache: true,
      strictProvider: true,
    })
    const targetCiphertext = encryptWithAesGcm('rotated@example.com', TARGET_DEK).value
    const decrypted = await verifierService.decryptEntityPayload(
      'customers:customer_person_profile',
      { email: targetCiphertext },
      TENANT_ID,
    )
    expect(decrypted.email).toBe('rotated@example.com')
    // Ordinary serving cache remains untouched on SOURCE_DEK
    expect((await serving.getWriteDek(TENANT_ID))?.key).toBe(SOURCE_DEK)

    await resolved.close()
    expect(closeSpy).toHaveBeenCalledTimes(2)
  })

  it('prefers the driver maintenance handle over the serving driver and releases the caller abort listener when it fails', async () => {
    const createSpy = jest.fn(() => {
      throw new Error('serving driver must not be built for maintenance profiles')
    })
    const maintenanceCalls: Array<{ generation: string; tenantIds: ReadonlyArray<string>; enterprise?: string }> = []
    const closeSpy = jest.fn()
    let failTarget = false
    const driver = defineKmsDriver({
      contractVersion: 1,
      id: 'open-mercato/aws-kms',
      edition: 'enterprise',
      settingsSchema: z.object({ generation: z.enum(['gen1', 'gen2']) }).strict(),
      create: createSpy,
      createMaintenanceHandle(settings, { tenantIds, env }) {
        maintenanceCalls.push({ generation: settings.generation, tenantIds, enterprise: env?.OM_ENABLE_ENTERPRISE_MODULES })
        if (failTarget && settings.generation === 'gen2') throw new Error('maintenance handle unavailable')
        const key = settings.generation === 'gen1' ? SOURCE_DEK : TARGET_DEK
        return { service: makeStaticKms({ [TENANT_ID]: key }), probe: async () => undefined, close: closeSpy }
      },
    })
    setKmsDriverRegistrations([
      defineKmsDriverRegistration({
        packageMetadata: {
          name: '@open-mercato/enterprise-kms-driver-aws',
          version: '0.11.0',
          openMercato: { kmsDriver: { contractVersion: 1, id: 'open-mercato/aws-kms', edition: 'enterprise' } },
        },
        load: async () => driver,
        settings: () => ({ generation: 'gen1' }),
      }),
    ])
    setKmsMaintenanceProfiles({
      'aws-gen1': defineKmsMaintenanceProfile({ driverId: 'open-mercato/aws-kms', settings: () => ({ generation: 'gen1' }) }),
      'aws-gen2': defineKmsMaintenanceProfile({ driverId: 'open-mercato/aws-kms', settings: () => ({ generation: 'gen2' }) }),
    })
    const environment = {
      OM_ENABLE_ENTERPRISE_MODULES: 'true',
      OM_ROTATION_SOURCE_PROVIDER: 'aws-gen1',
      OM_ROTATION_TARGET_PROVIDER: 'aws-gen2',
    }

    const resolved = await resolveRotationProviders({ scope: 'tenant', tenantId: TENANT_ID }, [TENANT_ID], environment)
    expect((await resolved.previousKms.getTenantDek(TENANT_ID))?.key).toBe(SOURCE_DEK)
    expect((await resolved.kms.getTenantDek(TENANT_ID))?.key).toBe(TARGET_DEK)
    expect(createSpy).not.toHaveBeenCalled()
    expect(maintenanceCalls).toEqual([
      { generation: 'gen1', tenantIds: [TENANT_ID], enterprise: 'true' },
      { generation: 'gen2', tenantIds: [TENANT_ID], enterprise: 'true' },
    ])
    await resolved.close()
    expect(closeSpy).toHaveBeenCalledTimes(2)

    failTarget = true
    closeSpy.mockClear()
    const controller = new AbortController()
    const removeSpy = jest.spyOn(controller.signal, 'removeEventListener')
    await expect(
      resolveRotationProviders({ scope: 'tenant', tenantId: TENANT_ID }, [TENANT_ID], environment, controller.signal),
    ).rejects.toThrow('maintenance handle unavailable')
    expect(removeSpy).toHaveBeenCalledTimes(2)
    expect(closeSpy).toHaveBeenCalledTimes(1)
  })

  it('rejects previousKey conflict when source is a registered profile and gates Enterprise edition', async () => {
    setKmsDriverRegistrations([
      defineKmsDriverRegistration({
        packageMetadata: {
          name: '@open-mercato/enterprise-kms-driver-aws',
          version: '0.11.0',
          openMercato: {
            kmsDriver: { contractVersion: 1, id: 'open-mercato/aws-kms', edition: 'enterprise' },
          },
        },
        load: async () => {
          throw new Error('must not be loaded while Enterprise is disabled')
        },
        settings: () => ({}),
      }),
    ])
    setKmsMaintenanceProfiles({
      'aws-src': defineKmsMaintenanceProfile({
        driverId: 'open-mercato/aws-kms',
        settings: () => ({}),
      }),
      'aws-dst': defineKmsMaintenanceProfile({
        driverId: 'open-mercato/aws-kms',
        settings: () => ({}),
      }),
    })

    await expect(
      resolveRotationProviders(
        { scope: 'tenant', tenantId: TENANT_ID, previousKey: 'legacy-root' },
        [TENANT_ID],
        {
          OM_ENABLE_ENTERPRISE_MODULES: 'true',
          OM_ROTATION_SOURCE_PROVIDER: 'aws-src',
          OM_ROTATION_TARGET_PROVIDER: 'aws-dst',
        },
      ),
    ).rejects.toThrow('ROTATION_SOURCE_CONFIGURATION_CONFLICT')

    await expect(
      resolveRotationProviders(
        { scope: 'tenant', tenantId: TENANT_ID },
        [TENANT_ID],
        {
          OM_ENABLE_ENTERPRISE_MODULES: 'false',
          OM_ROTATION_SOURCE_PROVIDER: 'aws-src',
          OM_ROTATION_TARGET_PROVIDER: 'aws-dst',
        },
      ),
    ).rejects.toMatchObject({ code: 'edition_unavailable' })
  })
})
