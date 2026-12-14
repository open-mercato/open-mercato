/** @jest-environment node */

import { z } from 'zod'
import { encryptWithAesGcm } from '@open-mercato/shared/lib/encryption/aes'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createKmsService, type KmsService, type TenantDek } from '@open-mercato/shared/lib/encryption/kms'
import {
  defineKmsDriver,
  defineKmsDriverRegistration,
  prepareKmsDriver,
  resetKmsDriverStateForTests,
  setKmsDriverRegistrations,
} from '@open-mercato/shared/lib/encryption/kms-driver'
import { createCredentialsService, CredentialsEncryptionUnavailableError } from '../credentials-service'
import { pinTenantDek } from '../oauth/pin-tenant-dek'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn().mockResolvedValue([]),
}))

const mockFindOne = findOneWithDecryption as jest.MockedFunction<typeof findOneWithDecryption>
const mockFind = findWithDecryption as jest.MockedFunction<typeof findWithDecryption>

const scope = { organizationId: 'org-1', tenantId: 'tenant-1' }
const BLOB_KEY = '__om_encrypted_credentials_blob_v1'
const CURRENT_KEY = Buffer.alloc(32, 3).toString('base64')
const OLD_KEY = Buffer.alloc(32, 4).toString('base64')
const FOREIGN_KEY = Buffer.alloc(32, 5).toString('base64')
const DRIVER_ID = 'example/read-keys'

function dek(key: string): TenantDek {
  return { tenantId: scope.tenantId, key, fetchedAt: Date.now() }
}

function sealedEnvelope(value: unknown, key: string): Record<string, unknown> {
  const sealed = encryptWithAesGcm(JSON.stringify(value), key).value
  if (!sealed) throw new Error('[internal] fixture encryption failed')
  return { [BLOB_KEY]: sealed }
}

function stubDriverService(options: { listingThrows?: boolean }): KmsService {
  return {
    isHealthy: () => true,
    getTenantDek: async () => dek(CURRENT_KEY),
    createTenantDek: async () => dek(CURRENT_KEY),
    getTenantReadDeks: async () => {
      if (options.listingThrows) throw new Error('key store down')
      return [dek(CURRENT_KEY), dek(OLD_KEY)]
    },
  }
}

async function selectStubDriver(service: KmsService): Promise<KmsService> {
  const definition = defineKmsDriver({
    contractVersion: 1,
    id: DRIVER_ID,
    edition: 'oss',
    settingsSchema: z.object({}).strict(),
    create: async () => ({ service, probe: async () => undefined, close: async () => undefined }),
  })
  setKmsDriverRegistrations([
    defineKmsDriverRegistration({
      packageMetadata: {
        name: '@example/kms-driver-read-keys',
        version: '1.0.0',
        openMercato: { kmsDriver: { contractVersion: 1, id: DRIVER_ID, edition: 'oss' } },
      },
      load: async () => definition,
      settings: () => ({}),
    }),
  ])
  process.env.OM_KMS_DRIVER = DRIVER_ID
  await prepareKmsDriver()
  return createKmsService()
}

function createEm() {
  const em = {
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ ...data })),
    persist: jest.fn(() => em),
    flush: jest.fn(async () => undefined),
    execute: jest.fn(async () => [{ id: 'map-1', updated_at: new Date() }]),
    isInTransaction: () => true,
  }
  return em
}

async function readReason(kms: KmsService): Promise<string | null> {
  try {
    await createCredentialsService(createEm() as never, null, { kms }).getRaw('gateway_test', scope)
    return null
  } catch (error) {
    if (error instanceof CredentialsEncryptionUnavailableError) return error.reason
    throw error
  }
}

describe('credentials under a selected driver with read keys and no cache (Step 13a)', () => {
  const savedEnv = { ...process.env }

  beforeEach(async () => {
    process.env = { ...savedEnv, TENANT_DATA_ENCRYPTION: 'yes' }
    delete process.env.OM_KMS_DRIVER
    await resetKmsDriverStateForTests()
    jest.clearAllMocks()
    mockFind.mockResolvedValue([])
  })

  afterAll(async () => {
    process.env = savedEnv
    await resetKmsDriverStateForTests()
  })

  it('the driver host reports a complete read-key listing and no cached key', async () => {
    const kms = await selectStubDriver(stubDriverService({}))

    expect(kms.readKeyListingIsComplete).toBe(true)
    expect(kms.getCachedTenantDek?.(scope.tenantId) ?? null).toBeNull()
  })

  it('a blob no listed key opens is undecryptable, not an endless no-dek', async () => {
    const kms = await selectStubDriver(stubDriverService({}))
    mockFindOne.mockResolvedValue({ id: 'row-1', credentials: sealedEnvelope({ apiKey: 'x' }, FOREIGN_KEY) } as never)

    await expect(readReason(kms)).resolves.toBe('undecryptable')
  })

  it('a blob sealed with an older listed key still opens', async () => {
    const kms = await selectStubDriver(stubDriverService({}))
    mockFindOne.mockResolvedValue({ id: 'row-1', credentials: sealedEnvelope({ apiKey: 'old' }, OLD_KEY) } as never)

    await expect(createCredentialsService(createEm() as never, null, { kms }).getRaw('gateway_test', scope))
      .resolves.toEqual({ apiKey: 'old' })
  })

  it('a listing that throws is no-dek', async () => {
    const kms = await selectStubDriver(stubDriverService({ listingThrows: true }))
    mockFindOne.mockResolvedValue({ id: 'row-1', credentials: sealedEnvelope({ apiKey: 'x' }, FOREIGN_KEY) } as never)

    await expect(readReason(kms)).resolves.toBe('no-dek')
  })

  it('the OAuth pin wrapper forwards the flag, so a pinned read reaches undecryptable too', async () => {
    const kms = await selectStubDriver(stubDriverService({}))
    const pinned = pinTenantDek(kms, async () => null)
    mockFindOne.mockResolvedValue({ id: 'row-1', credentials: sealedEnvelope({ apiKey: 'x' }, FOREIGN_KEY) } as never)

    expect(pinned.readKeyListingIsComplete).toBe(true)
    await expect(readReason(pinned)).resolves.toBe('undecryptable')
  })

  it('a KMS that lists read keys without the flag and without a cached key stays no-dek', async () => {
    const kms = stubDriverService({})
    mockFindOne.mockResolvedValue({ id: 'row-1', credentials: sealedEnvelope({ apiKey: 'x' }, FOREIGN_KEY) } as never)

    expect(pinTenantDek(kms, async () => null).readKeyListingIsComplete).toBeUndefined()
    await expect(readReason(kms)).resolves.toBe('no-dek')
  })
})
