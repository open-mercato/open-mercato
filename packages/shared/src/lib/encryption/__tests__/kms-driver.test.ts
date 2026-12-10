import { registerDekInvalidationListener } from '../dekInvalidation'
import { z } from 'zod'
import {
  assertKmsDatabaseBindingCompatible,
  closeKmsDriver,
  defineKmsDriver,
  defineKmsDriverRegistration,
  defineKmsMaintenanceProfile,
  describeKmsDriverSelection,
  getSelectedKmsDriverService,
  isKmsDriverError,
  prepareKmsDriver,
  probeKmsDriverReadiness,
  probeOptionalKmsDatabaseBinding,
  readKmsDriverManifest,
  readKmsMaintenanceProfiles,
  readSelectedKmsDriverId,
  registerKmsDatabaseBindingChecker,
  resetKmsDriverStateForTests,
  resolveKmsMaintenanceProfile,
  setKmsDriverManifestLoader,
  setKmsDriverRegistrations,
  setKmsMaintenanceProfiles,
  validateKmsDriverRegistrations,
  type KmsDriverDefinition,
  type KmsDriverEdition,
  type KmsDriverInstance,
} from '../kms-driver'
import { createKmsService, type KmsService, type TenantDek } from '../kms'
import { encryptWithAesGcm, TenantDataEncryptionError } from '../aes'
import { decryptCustomFieldValue } from '../customFieldValues'
import { TenantDataEncryptionService } from '../tenantDataEncryptionService'

const DEK_A = Buffer.alloc(32, 1).toString('base64')
const DEK_B = Buffer.alloc(32, 2).toString('base64')

function packageMetadata(id: string, options: { name?: string; edition?: KmsDriverEdition; contractVersion?: number } = {}) {
  return {
    name: options.name ?? '@example/kms-driver',
    version: '1.0.0',
    openMercato: { kmsDriver: { contractVersion: options.contractVersion ?? 1, id, edition: options.edition ?? 'oss' } },
  }
}

type FakeStore = Map<string, string>

function createFakeService(store: FakeStore, overrides: Partial<KmsService> = {}): KmsService {
  return {
    isHealthy: () => true,
    async getTenantDek(tenantId: string): Promise<TenantDek | null> {
      const key = store.get(tenantId)
      return key ? { tenantId, key, fetchedAt: Date.now() } : null
    },
    async createTenantDek(tenantId: string): Promise<TenantDek | null> {
      if (!store.has(tenantId)) store.set(tenantId, DEK_A)
      return { tenantId, key: store.get(tenantId)!, fetchedAt: Date.now() }
    },
    ...overrides,
  }
}

const settingsSchema = z.object({ namespace: z.string().min(1) }).strict()

function fakeDriver(
  id: string,
  options: {
    edition?: KmsDriverEdition
    store?: FakeStore
    service?: KmsService
    probe?: () => Promise<void>
    close?: jest.Mock
    create?: jest.Mock
  } = {},
): KmsDriverDefinition<z.infer<typeof settingsSchema>> {
  const store = options.store ?? new Map<string, string>()
  return defineKmsDriver({
    contractVersion: 1,
    id,
    edition: options.edition ?? 'oss',
    settingsSchema,
    create: options.create ?? (async (): Promise<KmsDriverInstance> => ({
      service: options.service ?? createFakeService(store),
      probe: options.probe ?? (async () => undefined),
      close: options.close ?? jest.fn(),
    })),
  })
}

function register(id: string, definition: KmsDriverDefinition<z.infer<typeof settingsSchema>>, settings: unknown = { namespace: 'test' }, metadata = packageMetadata(id)) {
  return defineKmsDriverRegistration({
    packageMetadata: metadata,
    load: async () => definition as unknown as KmsDriverDefinition,
    settings: () => settings,
  })
}

const savedEnv = { ...process.env }

beforeEach(async () => {
  process.env = { ...savedEnv }
  delete process.env.OM_KMS_DRIVER
  delete process.env.TENANT_DATA_ENCRYPTION
  delete process.env.OM_ENABLE_ENTERPRISE_MODULES
  await resetKmsDriverStateForTests()
})

afterAll(async () => {
  process.env = savedEnv
  await resetKmsDriverStateForTests()
})

async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  await expect(promise).rejects.toMatchObject({ name: 'KmsDriverError', code })
}

function expectSyncCode(run: () => unknown, code: string): void {
  try {
    run()
  } catch (error) {
    expect(isKmsDriverError(error)).toBe(true)
    expect((error as { code: string }).code).toBe(code)
    return
  }
  throw new Error('expected a KmsDriverError')
}

describe('defineKmsDriverRegistration', () => {
  it('reads identity from the static package metadata without calling load or settings', () => {
    const load = jest.fn()
    const settings = jest.fn()
    const registration = defineKmsDriverRegistration({ packageMetadata: packageMetadata('example/key-store'), load, settings })
    expect(registration).toMatchObject({ id: 'example/key-store', edition: 'oss', contractVersion: 1, packageName: '@example/kms-driver' })
    expect(load).not.toHaveBeenCalled()
    expect(settings).not.toHaveBeenCalled()
  })

  it('rejects metadata without the openMercato.kmsDriver block', () => {
    expectSyncCode(() => defineKmsDriverRegistration({ packageMetadata: { name: '@x/y' }, load: jest.fn(), settings: jest.fn() }), 'invalid_registration')
  })

  it('rejects an unsupported contract version', () => {
    expectSyncCode(
      () => defineKmsDriverRegistration({ packageMetadata: packageMetadata('example/a', { contractVersion: 2 }), load: jest.fn(), settings: jest.fn() }),
      'incompatible_contract',
    )
  })

  it('rejects invalid ids and editions', () => {
    expectSyncCode(() => defineKmsDriverRegistration({ packageMetadata: packageMetadata('NoNamespace'), load: jest.fn(), settings: jest.fn() }), 'invalid_registration')
    expectSyncCode(
      () => defineKmsDriverRegistration({ packageMetadata: packageMetadata('example/a', { edition: 'pro' as KmsDriverEdition }), load: jest.fn(), settings: jest.fn() }),
      'invalid_registration',
    )
  })

  it('reserves the open-mercato/ namespace for first-party packages', () => {
    expectSyncCode(
      () => defineKmsDriverRegistration({ packageMetadata: packageMetadata('open-mercato/vault', { name: 'evil-vault' }), load: jest.fn(), settings: jest.fn() }),
      'reserved_id',
    )
    expect(defineKmsDriverRegistration({
      packageMetadata: packageMetadata('open-mercato/vault', { name: '@open-mercato/kms-driver-vault' }),
      load: jest.fn(),
      settings: jest.fn(),
    }).id).toBe('open-mercato/vault')
  })
})

describe('validateKmsDriverRegistrations', () => {
  it('rejects duplicate ids and raw objects', () => {
    const one = register('example/a', fakeDriver('example/a'))
    expectSyncCode(() => validateKmsDriverRegistrations([one, one]), 'duplicate_id')
    expectSyncCode(() => validateKmsDriverRegistrations([{ id: 'example/a' }]), 'invalid_registration')
  })
})

describe('readSelectedKmsDriverId', () => {
  it('treats an absent selector as legacy and rejects blank or malformed values', () => {
    expect(readSelectedKmsDriverId({})).toBeNull()
    expect(readSelectedKmsDriverId({ OM_KMS_DRIVER: ' example/a ' })).toBe('example/a')
    expectSyncCode(() => readSelectedKmsDriverId({ OM_KMS_DRIVER: '' }), 'invalid_selection')
    expectSyncCode(() => readSelectedKmsDriverId({ OM_KMS_DRIVER: 'https://evil.test/x' }), 'invalid_selection')
    expectSyncCode(() => readSelectedKmsDriverId({ OM_KMS_DRIVER: '../x' }), 'invalid_selection')
  })

  it('tells the operator that a blank selector must be removed or filled in', () => {
    for (const blank of ['', '   ']) {
      expect(() => readSelectedKmsDriverId({ OM_KMS_DRIVER: blank })).toThrow(/OM_KMS_DRIVER is set but empty\. Remove it or name a registered driver id/)
    }
    expect(() => readSelectedKmsDriverId({ OM_KMS_DRIVER: '../x' })).toThrow(/must name a registered driver id/)
  })
})

describe('readKmsDriverManifest', () => {
  it('requires a kmsDrivers array', () => {
    expect(readKmsDriverManifest({ kmsDrivers: [] })).toEqual([])
    expectSyncCode(() => readKmsDriverManifest({}), 'invalid_registration')
  })
})

describe('prepareKmsDriver', () => {
  it('keeps the legacy selection when OM_KMS_DRIVER is unset without validating registrations', async () => {
    setKmsDriverRegistrations([{ broken: true }])
    await expect(prepareKmsDriver()).resolves.toEqual({ kind: 'legacy' })
    expect(describeKmsDriverSelection()).toEqual({ kind: 'legacy' })
  })

  it('selects, validates settings, probes and publishes the driver used by createKmsService', async () => {
    const store: FakeStore = new Map([['tenant-1', DEK_B]])
    const probe = jest.fn(async () => undefined)
    setKmsDriverRegistrations([register('example/a', fakeDriver('example/a', { store, probe }))])
    process.env.OM_KMS_DRIVER = 'example/a'
    await expect(prepareKmsDriver()).resolves.toEqual({ kind: 'driver', id: 'example/a', edition: 'oss' })
    expect(probe).toHaveBeenCalledTimes(1)
    const service = createKmsService()
    expect(service).toBe(getSelectedKmsDriverService())
    expect(service.isHealthy()).toBe(true)
    await expect(service.getTenantDek('tenant-1')).resolves.toMatchObject({ tenantId: 'tenant-1', key: DEK_B })
    await expect(service.getTenantDek('tenant-2')).resolves.toBeNull()
    await expect(service.createTenantDek('tenant-2')).resolves.toMatchObject({ key: DEK_A })
  })

  it('publishes key invalidation from the selected driver', async () => {
    const invalidateDek = jest.fn()
    const service = createFakeService(new Map(), { invalidateDek })
    setKmsDriverRegistrations([register('example/a', fakeDriver('example/a', { service }))])
    process.env.OM_KMS_DRIVER = 'example/a'
    await prepareKmsDriver()
    const listener = jest.fn()
    const unsubscribe = registerDekInvalidationListener(listener)
    try {
      getSelectedKmsDriverService()?.invalidateDek?.('tenant-1')
      expect(invalidateDek).toHaveBeenCalledWith('tenant-1')
      expect(listener).toHaveBeenCalledWith('tenant-1')
    } finally {
      unsubscribe()
    }
  })

  it('initializes once per process even with concurrent callers', async () => {
    const create = jest.fn(async (): Promise<KmsDriverInstance> => ({ service: createFakeService(new Map()), probe: async () => undefined, close: jest.fn() }))
    setKmsDriverRegistrations([register('example/a', fakeDriver('example/a', { create }))])
    process.env.OM_KMS_DRIVER = 'example/a'
    await Promise.all([prepareKmsDriver(), prepareKmsDriver(), prepareKmsDriver()])
    await prepareKmsDriver()
    expect(create).toHaveBeenCalledTimes(1)
  })

  it('fails when the selected id is not registered', async () => {
    setKmsDriverRegistrations([register('example/a', fakeDriver('example/a'))])
    process.env.OM_KMS_DRIVER = 'example/missing'
    await expectCode(prepareKmsDriver(), 'not_registered')
  })

  it('fails when encryption is disabled', async () => {
    process.env.OM_KMS_DRIVER = 'example/a'
    process.env.TENANT_DATA_ENCRYPTION = 'no'
    await expectCode(prepareKmsDriver(), 'encryption_disabled')
  })

  it('refuses an Enterprise driver without Enterprise activation before loading its code', async () => {
    const load = jest.fn()
    setKmsDriverRegistrations([defineKmsDriverRegistration({
      packageMetadata: packageMetadata('example/cloud', { edition: 'enterprise' }),
      load,
      settings: () => ({ namespace: 'x' }),
    })])
    process.env.OM_KMS_DRIVER = 'example/cloud'
    await expectCode(prepareKmsDriver(), 'edition_unavailable')
    expect(load).not.toHaveBeenCalled()
  })

  it('accepts an Enterprise driver when Enterprise is activated', async () => {
    setKmsDriverRegistrations([register('example/cloud', fakeDriver('example/cloud', { edition: 'enterprise' }), { namespace: 'x' }, packageMetadata('example/cloud', { edition: 'enterprise' }))])
    process.env.OM_KMS_DRIVER = 'example/cloud'
    process.env.OM_ENABLE_ENTERPRISE_MODULES = 'true'
    await expect(prepareKmsDriver()).resolves.toMatchObject({ kind: 'driver', edition: 'enterprise' })
  })

  it('rejects a loaded descriptor that disagrees with the package metadata', async () => {
    setKmsDriverRegistrations([register('example/a', fakeDriver('example/other'))])
    process.env.OM_KMS_DRIVER = 'example/a'
    await expectCode(prepareKmsDriver(), 'descriptor_mismatch')
  })

  it.each(['getTenantDek', 'createTenantDek', 'isHealthy'] as const)('rejects a driver without %s before its readiness probe', async (method) => {
    const close = jest.fn()
    const probe = jest.fn(async () => undefined)
    const service = { ...createFakeService(new Map()), [method]: undefined }
    const create = jest.fn(async () => ({ service, probe, close }))
    setKmsDriverRegistrations([register('example/a', fakeDriver('example/a', { create }))])
    process.env.OM_KMS_DRIVER = 'example/a'
    await expectCode(prepareKmsDriver(), 'descriptor_mismatch')
    expect(close).toHaveBeenCalledTimes(1)
    expect(probe).not.toHaveBeenCalled()
    await expectCode(probeKmsDriverReadiness(), 'not_initialized')
  })

  it('wraps a load failure without leaking the cause message', async () => {
    setKmsDriverRegistrations([defineKmsDriverRegistration({
      packageMetadata: packageMetadata('example/a'),
      load: async () => { throw new Error('secret-token-in-path') },
      settings: () => ({}),
    })])
    process.env.OM_KMS_DRIVER = 'example/a'
    const error = await prepareKmsDriver().catch((err: unknown) => err)
    expect(error).toMatchObject({ code: 'load_failed' })
    expect(String((error as Error).message)).not.toContain('secret-token-in-path')
    expect(Object.keys(error as object)).not.toContain('cause')
  })

  it('reports settings issues by path and code only', async () => {
    setKmsDriverRegistrations([register('example/a', fakeDriver('example/a'), { namespace: '', token: 'super-secret' })])
    process.env.OM_KMS_DRIVER = 'example/a'
    const error = await prepareKmsDriver().catch((err: unknown) => err)
    expect(error).toMatchObject({ code: 'invalid_settings' })
    expect(String((error as Error).message)).not.toContain('super-secret')
    expect((error as { issues: unknown[] }).issues.length).toBeGreaterThan(0)
  })

  it('closes the instance and fails when the startup probe fails', async () => {
    const close = jest.fn()
    setKmsDriverRegistrations([register('example/a', fakeDriver('example/a', { close, probe: async () => { throw new Error('denied') } }))])
    process.env.OM_KMS_DRIVER = 'example/a'
    await expectCode(prepareKmsDriver(), 'unavailable')
    expect(close).toHaveBeenCalledTimes(1)
    expect(() => createKmsService()).toThrow(expect.objectContaining({ code: 'not_initialized' }))
  })

  it('bounds manifest loading and retries its loader after a timeout', async () => {
    const manifest = { kmsDrivers: [register('example/a', fakeDriver('example/a'))] }
    const load = jest.fn(async () => manifest).mockImplementationOnce(() => new Promise(() => undefined))
    setKmsDriverManifestLoader(load)
    process.env.OM_KMS_DRIVER = 'example/a'
    await expectCode(prepareKmsDriver({ startupTimeoutMs: 20 }), 'unavailable')
    await expectCode(probeKmsDriverReadiness(), 'not_initialized')
    await expect(prepareKmsDriver()).resolves.toMatchObject({ id: 'example/a' })
    expect(load).toHaveBeenCalledTimes(2)
  })

  it('shares one startup budget across manifest loading and probing', async () => {
    jest.useFakeTimers()
    try {
      const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
      const close = jest.fn()
      const registration = register('example/a', fakeDriver('example/a', { close, probe: () => wait(60) }))
      setKmsDriverManifestLoader(async () => {
        await wait(60)
        return { kmsDrivers: [registration] }
      })
      process.env.OM_KMS_DRIVER = 'example/a'
      const failure = expectCode(prepareKmsDriver({ startupTimeoutMs: 100 }), 'unavailable')
      await jest.advanceTimersByTimeAsync(120)
      await failure
      expect(close).toHaveBeenCalledTimes(1)
      await expectCode(probeKmsDriverReadiness(), 'not_initialized')
    } finally {
      jest.useRealTimers()
    }
  })

  it('returns startup failure when the failed instance cannot finish closing', async () => {
    const close = jest.fn(() => new Promise<void>(() => undefined))
    const probe = async () => { throw new Error('dependency unavailable') }
    setKmsDriverRegistrations([register('example/a', fakeDriver('example/a', { close, probe }))])
    process.env.OM_KMS_DRIVER = 'example/a'
    await expectCode(prepareKmsDriver({ startupTimeoutMs: 20 }), 'unavailable')
    expect(close).toHaveBeenCalledTimes(1)
    await expectCode(probeKmsDriverReadiness(), 'not_initialized')
  })

  it('times out a hanging factory', async () => {
    const create = jest.fn(() => new Promise<KmsDriverInstance>(() => undefined))
    setKmsDriverRegistrations([register('example/a', fakeDriver('example/a', { create }))])
    process.env.OM_KMS_DRIVER = 'example/a'
    await expectCode(prepareKmsDriver({ startupTimeoutMs: 20 }), 'unavailable')
  })

  it('times out a hanging driver package load', async () => {
    const registration = defineKmsDriverRegistration({
      packageMetadata: packageMetadata('example/a'),
      load: () => new Promise<KmsDriverDefinition>(() => undefined),
      settings: () => ({ namespace: 'test' }),
    })
    setKmsDriverRegistrations([registration])
    process.env.OM_KMS_DRIVER = 'example/a'
    await expectCode(prepareKmsDriver({ startupTimeoutMs: 20 }), 'load_failed')
  })

  it('closes an instance whose startup finishes after the driver was closed', async () => {
    const close = jest.fn()
    let releaseProbe: () => void = () => undefined
    const probe = () => new Promise<void>((resolve) => { releaseProbe = resolve })
    setKmsDriverRegistrations([register('example/a', fakeDriver('example/a', { close, probe }))])
    process.env.OM_KMS_DRIVER = 'example/a'
    const starting = prepareKmsDriver()
    await new Promise((resolve) => setTimeout(resolve, 5))
    await closeKmsDriver()
    releaseProbe()
    await expectCode(starting, 'closed')
    expect(close).toHaveBeenCalledTimes(1)
    expect(describeKmsDriverSelection()).toEqual({ kind: 'driver', id: 'example/a', initialized: false })
  })

  it('refuses a different selection while another driver is still starting', async () => {
    let releaseProbe: () => void = () => undefined
    const probe = () => new Promise<void>((resolve) => { releaseProbe = resolve })
    setKmsDriverRegistrations([register('example/a', fakeDriver('example/a', { probe })), register('example/b', fakeDriver('example/b'))])
    process.env.OM_KMS_DRIVER = 'example/a'
    const starting = prepareKmsDriver()
    await new Promise((resolve) => setTimeout(resolve, 5))
    await expectCode(prepareKmsDriver({ env: { ...process.env, OM_KMS_DRIVER: 'example/b' } }), 'invalid_selection')
    releaseProbe()
    await expect(starting).resolves.toMatchObject({ kind: 'driver', id: 'example/a' })
  })

  it('loads registrations through the manifest loader only when a driver is selected', async () => {
    const loader = jest.fn(async () => ({ kmsDrivers: [register('example/a', fakeDriver('example/a'))] }))
    setKmsDriverManifestLoader(loader)
    await prepareKmsDriver()
    expect(loader).not.toHaveBeenCalled()
    process.env.OM_KMS_DRIVER = 'example/a'
    await prepareKmsDriver()
    expect(loader).toHaveBeenCalledTimes(1)
  })
})

describe('createKmsService with an explicit selector', () => {
  it('refuses to fall back when the driver was not initialized', () => {
    process.env.OM_KMS_DRIVER = 'example/a'
    expect(() => createKmsService()).toThrow(expect.objectContaining({ code: 'not_initialized' }))
  })
})

describe('selected driver service safety', () => {
  async function activate(service: KmsService): Promise<KmsService> {
    setKmsDriverRegistrations([register('example/a', fakeDriver('example/a', { service }))])
    process.env.OM_KMS_DRIVER = 'example/a'
    await prepareKmsDriver()
    return createKmsService()
  }

  it('turns dependency failures into KMS_UNAVAILABLE instead of null', async () => {
    const service = await activate(createFakeService(new Map(), {
      getTenantDek: async () => { throw new Error('timeout') },
    }))
    await expect(service.getTenantDek('tenant-1')).rejects.toBeInstanceOf(TenantDataEncryptionError)
    await expect(service.getTenantDek('tenant-1')).rejects.toMatchObject({ code: 'KMS_UNAVAILABLE' })
    expect(service.isHealthy()).toBe(true)
  })

  it('refuses a key for a different scope or with an invalid length', async () => {
    const wrongScope = await activate(createFakeService(new Map(), {
      getTenantDek: async () => ({ tenantId: 'other', key: DEK_A, fetchedAt: 0 }),
    }))
    await expect(wrongScope.getTenantDek('tenant-1')).rejects.toMatchObject({ code: 'KMS_UNAVAILABLE' })
    await resetKmsDriverStateForTests()
    const shortKey = await activate(createFakeService(new Map(), {
      getTenantDek: async (tenantId) => ({ tenantId, key: Buffer.alloc(16).toString('base64'), fetchedAt: 0 }),
    }))
    await expect(shortKey.getTenantDek('tenant-1')).rejects.toMatchObject({ code: 'KMS_UNAVAILABLE' })
  })

  it('reads previously encrypted data with the selected driver’s own historical keys', async () => {
    const tenantId = 'tenant-with-previous-key'
    const previous = { tenantId, key: DEK_B, fetchedAt: Date.now() }
    const getTenantReadDeks = jest.fn(async () => [previous])
    const kms = await activate(createFakeService(new Map([[tenantId, DEK_A]]), { getTenantReadDeks }))
    const encryption = new TenantDataEncryptionService({} as never, { kms, isolatedKeyCache: true })
    const stored = encryptWithAesGcm('Synthetic note', DEK_B).value
    await expect(decryptCustomFieldValue(stored, tenantId, encryption)).resolves.toBe('Synthetic note')
    expect(getTenantReadDeks).toHaveBeenCalledWith(tenantId)
    getTenantReadDeks.mockResolvedValueOnce([{ ...previous, tenantId: 'other-tenant' }])
    await expect(kms.getTenantReadDeks?.(tenantId)).rejects.toMatchObject({ code: 'KMS_UNAVAILABLE' })
    await closeKmsDriver()
    await expect(kms.getTenantReadDeks?.(tenantId)).rejects.toMatchObject({ code: 'KMS_UNAVAILABLE' })
    expect(getTenantReadDeks).toHaveBeenCalledTimes(2)
  })

  it('never reports a null create as success', async () => {
    const service = await activate(createFakeService(new Map(), { createTenantDek: async () => null }))
    await expect(service.createTenantDek('tenant-1')).rejects.toMatchObject({ code: 'KMS_UNAVAILABLE' })
  })

  it('closes idempotently and refuses later operations', async () => {
    const close = jest.fn()
    setKmsDriverRegistrations([register('example/a', fakeDriver('example/a', { close }))])
    process.env.OM_KMS_DRIVER = 'example/a'
    await prepareKmsDriver()
    const service = createKmsService()
    await closeKmsDriver()
    await closeKmsDriver()
    expect(close).toHaveBeenCalledTimes(1)
    expect(() => service.isHealthy()).toThrow(expect.objectContaining({ code: 'KMS_UNAVAILABLE' }))
    const em = { execute: async () => [{ entity_id: 'test:person', tenant_id: null, organization_id: null, fields_json: [{ field: 'name' }] }] }
    const encryption = new TenantDataEncryptionService(em as never, { kms: service, isolatedKeyCache: true })
    const refused = await encryption.encryptEntityPayload('test:person', { name: 'Sample' }, 'tenant-1').catch((err: unknown) => err)
    expect(refused).toMatchObject({ status: 503, body: { code: 'ENCRYPTION_UNAVAILABLE' } })
    expect((refused as Error).cause).toMatchObject({ code: 'KMS_UNAVAILABLE' })
    await expect(service.getTenantDek('tenant-1')).rejects.toMatchObject({ code: 'KMS_UNAVAILABLE' })
  })
})

describe('probeKmsDriverReadiness', () => {
  it('resolves for the legacy selection', async () => {
    await expect(probeKmsDriverReadiness()).resolves.toBeUndefined()
  })

  it('reports a failing probe and caches the result between calls', async () => {
    let healthy = true
    const probe = jest.fn(async () => { if (!healthy) throw new Error('down') })
    setKmsDriverRegistrations([register('example/a', fakeDriver('example/a', { probe }))])
    process.env.OM_KMS_DRIVER = 'example/a'
    process.env.OM_KMS_DRIVER_PROBE_CACHE_MS = '60000'
    await prepareKmsDriver()
    await expect(probeKmsDriverReadiness()).resolves.toBeUndefined()
    expect(probe).toHaveBeenCalledTimes(1)
    process.env.OM_KMS_DRIVER_PROBE_CACHE_MS = '1'
    healthy = false
    await new Promise((resolve) => setTimeout(resolve, 5))
    await expectCode(probeKmsDriverReadiness(), 'unavailable')
  })

  it('fails when the selector is set but the driver was never initialized', async () => {
    process.env.OM_KMS_DRIVER = 'example/a'
    await expectCode(probeKmsDriverReadiness(), 'not_initialized')
  })
})

describe('env isolation and manifest reload resilience', () => {
  it('respects options.env.TENANT_DATA_ENCRYPTION independently from process.env', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'true'
    setKmsDriverRegistrations([register('example/a', fakeDriver('example/a'))])
    await expectCode(
      prepareKmsDriver({ env: { OM_KMS_DRIVER: 'example/a', TENANT_DATA_ENCRYPTION: 'false' } }),
      'encryption_disabled',
    )
  })

  it('awaits a replaced manifest loader when setKmsDriverManifestLoader runs during an in-flight load', async () => {
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve })
    const reg = register('example/reloaded', fakeDriver('example/reloaded'))
    setKmsDriverManifestLoader(async () => {
      await firstGate
      return { kmsDrivers: [] }
    })
    process.env.OM_KMS_DRIVER = 'example/reloaded'
    const pending = prepareKmsDriver()
    await Promise.resolve()
    // Simulate a second dev route chunk re-registering the manifest loader mid-load
    setKmsDriverManifestLoader(async () => ({ kmsDrivers: [reg] }))
    releaseFirst()
    await expect(pending).resolves.toEqual({ kind: 'driver', id: 'example/reloaded', edition: 'oss' })
  })
})

describe('optional database binding check', () => {
  it('allows stock selection when table is absent (PostgreSQL 42P01) or unadopted', async () => {
    const absent = await probeOptionalKmsDatabaseBinding(async () => {
      const err = new Error('relation does not exist') as Error & { code: string }
      err.code = '42P01'
      throw err
    })
    expect(absent).toEqual({ status: 'absent' })

    const empty = await probeOptionalKmsDatabaseBinding(async () => [])
    expect(empty).toEqual({ status: 'unadopted' })

    const unadopted = await probeOptionalKmsDatabaseBinding(async () => [{ status: 'unadopted' }])
    expect(unadopted).toEqual({ status: 'unadopted' })
  })

  it('blocks legacy and explicit startup when the database is maintenance-fenced', async () => {
    registerKmsDatabaseBindingChecker(async () => ({
      status: 'fenced',
      reason: 'rewrap-in-progress',
      checkpointId: 'chk-1',
    }))
    await expectCode(prepareKmsDriver({ env: {} }), 'maintenance_fenced')
    setKmsDriverRegistrations([register('example/a', fakeDriver('example/a'))])
    await expectCode(prepareKmsDriver({ env: { OM_KMS_DRIVER: 'example/a' } }), 'maintenance_fenced')
  })

  it('rejects missing, wrong, disabled-encryption or disabled-enterprise selection against an active binding', async () => {
    registerKmsDatabaseBindingChecker(async () => ({
      status: 'active',
      driverId: 'open-mercato/aws-kms',
      edition: 'enterprise',
      profileId: 'prod-aws',
      deploymentNamespace: 'prod',
      epoch: 3,
    }))
    await expectCode(prepareKmsDriver({ env: { OM_ENABLE_ENTERPRISE_MODULES: 'true' } }), 'binding_mismatch')
    await expectCode(
      prepareKmsDriver({ env: { OM_KMS_DRIVER: 'example/other', OM_ENABLE_ENTERPRISE_MODULES: 'true' } }),
      'binding_mismatch',
    )
    await expectCode(
      prepareKmsDriver({ env: { OM_KMS_DRIVER: 'open-mercato/aws-kms', OM_ENABLE_ENTERPRISE_MODULES: 'false' } }),
      'edition_unavailable',
    )
    await expectCode(
      prepareKmsDriver({
        env: {
          OM_KMS_DRIVER: 'open-mercato/aws-kms',
          OM_ENABLE_ENTERPRISE_MODULES: 'true',
          TENANT_DATA_ENCRYPTION: 'false',
        },
      }),
      'encryption_disabled',
    )
  })

  it('allows matching driver and fails closed on unreadable or malformed bindings', async () => {
    setKmsDriverRegistrations([
      defineKmsDriverRegistration({
        packageMetadata: packageMetadata('open-mercato/aws-kms', {
          name: '@open-mercato/enterprise-kms-driver-aws',
          edition: 'enterprise',
        }),
        load: async () => fakeDriver('open-mercato/aws-kms', { edition: 'enterprise' }),
        settings: () => ({ namespace: 'prod' }),
      }),
    ])
    registerKmsDatabaseBindingChecker(async () => ({
      status: 'active',
      driverId: 'open-mercato/aws-kms',
      edition: 'enterprise',
      epoch: 1,
    }))
    await expect(
      prepareKmsDriver({ env: { OM_KMS_DRIVER: 'open-mercato/aws-kms', OM_ENABLE_ENTERPRISE_MODULES: 'true' } }),
    ).resolves.toEqual({ kind: 'driver', id: 'open-mercato/aws-kms', edition: 'enterprise' })

    await expect(probeOptionalKmsDatabaseBinding(async () => [{ status: 'unknown' }])).rejects.toMatchObject({
      code: 'binding_unreadable',
    })
    await expect(
      probeOptionalKmsDatabaseBinding(async () => {
        throw new Error('connection refused')
      }),
    ).rejects.toMatchObject({ code: 'binding_unreadable' })
    expect(() =>
      assertKmsDatabaseBindingCompatible(
        { status: 'active', driverId: 'bad-id', epoch: 1 },
        { selectedDriverId: 'bad-id', enterpriseEnabled: true, encryptionEnabled: true },
      ),
    ).toThrow(expect.objectContaining({ code: 'binding_unreadable' }))
  })
})

describe('database binding check memoization', () => {
  it('checks a compatible binding once per process and retries after a failed check', async () => {
    let calls = 0
    let failNext = true
    registerKmsDatabaseBindingChecker(async () => {
      calls += 1
      if (failNext) {
        failNext = false
        throw new Error('connection refused')
      }
      return { status: 'absent' }
    })
    await expectCode(prepareKmsDriver({ env: {} }), 'binding_unreadable')
    await expect(prepareKmsDriver({ env: {} })).resolves.toEqual({ kind: 'legacy' })
    await expect(prepareKmsDriver({ env: {} })).resolves.toEqual({ kind: 'legacy' })
    await Promise.all([prepareKmsDriver({ env: {} }), prepareKmsDriver({ env: {} })])
    expect(calls).toBe(2)

    await expect(prepareKmsDriver({ env: { TENANT_DATA_ENCRYPTION: 'false' } })).resolves.toEqual({ kind: 'legacy' })
    expect(calls).toBe(3)

    registerKmsDatabaseBindingChecker(async () => {
      calls += 1
      return { status: 'fenced', reason: 'rewrap-in-progress', checkpointId: 'chk-2' }
    })
    await expectCode(prepareKmsDriver({ env: {} }), 'maintenance_fenced')
    await expectCode(prepareKmsDriver({ env: {} }), 'maintenance_fenced')
    expect(calls).toBe(5)
  })
})

describe('kmsMaintenanceProfiles', () => {
  it('resolves distinct source and target profiles against the same registered driver with edition gating', async () => {
    const load = jest.fn(async () =>
      defineKmsDriver({
        contractVersion: 1,
        id: 'open-mercato/aws-kms',
        edition: 'enterprise',
        settingsSchema: z.object({ keyArn: z.string().min(1) }).strict(),
        create: () => ({
          service: createFakeService(new Map()),
          probe: async () => undefined,
          close: () => undefined,
        }),
      }),
    )
    setKmsDriverRegistrations([
      defineKmsDriverRegistration({
        packageMetadata: packageMetadata('open-mercato/aws-kms', {
          name: '@open-mercato/enterprise-kms-driver-aws',
          edition: 'enterprise',
        }),
        load,
        settings: () => ({ keyArn: 'arn:aws:kms:us-east-1:111122223333:key/active' }),
      }),
    ])
    setKmsMaintenanceProfiles({
      'aws-source': defineKmsMaintenanceProfile({
        driverId: 'open-mercato/aws-kms',
        settingsRevision: 'rev-1',
        settings: () => ({ keyArn: 'arn:aws:kms:us-east-1:111122223333:key/source' }),
      }),
      'aws-target': defineKmsMaintenanceProfile({
        driverId: 'open-mercato/aws-kms',
        settingsRevision: 'rev-2',
        settings: () => ({ keyArn: 'arn:aws:kms:us-east-1:111122223333:key/target' }),
      }),
    })

    // Enterprise disabled refuses before calling load()
    await expectCode(
      resolveKmsMaintenanceProfile('aws-source', { env: { OM_ENABLE_ENTERPRISE_MODULES: 'false' } }),
      'edition_unavailable',
    )
    expect(load).not.toHaveBeenCalled()

    const source = await resolveKmsMaintenanceProfile('aws-source', {
      env: { OM_ENABLE_ENTERPRISE_MODULES: 'true' },
    })
    const target = await resolveKmsMaintenanceProfile('aws-target', {
      env: { OM_ENABLE_ENTERPRISE_MODULES: 'true' },
    })
    expect(source.settingsRevision).toBe('rev-1')
    expect(source.settings).toEqual({ keyArn: 'arn:aws:kms:us-east-1:111122223333:key/source' })
    expect(target.settingsRevision).toBe('rev-2')
    expect(target.settings).toEqual({ keyArn: 'arn:aws:kms:us-east-1:111122223333:key/target' })
    expect(readKmsMaintenanceProfiles({ kmsDrivers: [] })).toEqual({})
  })

  it('sanitizes invalid profile settings without leaking raw secret values', async () => {
    setKmsDriverRegistrations([
      defineKmsDriverRegistration({
        packageMetadata: packageMetadata('example/secret-driver'),
        load: async () =>
          defineKmsDriver({
            contractVersion: 1,
            id: 'example/secret-driver',
            edition: 'oss',
            settingsSchema: z.object({ endpoint: z.string().url() }).strict(),
            create: () => ({
              service: createFakeService(new Map()),
              probe: async () => undefined,
              close: () => undefined,
            }),
          }),
        settings: () => ({}),
      }),
    ])
    setKmsMaintenanceProfiles({
      'bad-profile': defineKmsMaintenanceProfile({
        driverId: 'example/secret-driver',
        settings: () => ({ endpoint: 'super-secret-token-value' }),
      }),
    })
    const error = await resolveKmsMaintenanceProfile('bad-profile').catch((err: unknown) => err)
    expect(isKmsDriverError(error)).toBe(true)
    expect((error as { code: string; message: string }).code).toBe('invalid_settings')
    expect((error as Error).message).not.toContain('super-secret-token-value')
  })
})
