import { encryptWithAesGcm, generateDek } from '../aes'
import { EncryptionUnavailableError } from '../encryptionUnavailableError'
import { createDerivedKeyKmsService, createKmsService, resetKmsServiceForTests, type KmsService, type TenantDek } from '../kms'
import { isEncryptionMetricsActive, recordDecryptDurationMetric } from '../metrics'
import {
  TenantDataEncryptionService,
  runWithSealedReadsKept,
  type DecryptStatus,
} from '../tenantDataEncryptionService'
import { createEncryptionMapsExecutor } from './fixtures/encryptionMapsTable'

jest.mock('../../logger', () => {
  const logger: Record<string, unknown> = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }
  logger.child = () => logger
  return { createLogger: () => logger }
})

jest.mock('../metrics', () => {
  const actual = jest.requireActual('../metrics')
  return {
    ...actual,
    isEncryptionMetricsActive: jest.fn(() => true),
    shouldSampleDecryptDuration: jest.fn(() => true),
    recordDecryptDurationMetric: jest.fn(),
  }
})

const originalEnv = { ...process.env }
const fallbackSecret = 'decrypt-paths-parity-secret'
const vaultKey = Buffer.alloc(32, 83).toString('base64')
const entityId = 'test:decrypt_paths_entity'
let tenantId = 'decrypt-paths-tenant'
let tenantSequence = 0

type Outcome =
  | { kind: 'ok'; payload: Record<string, unknown>; status: boolean | undefined }
  | { kind: 'error'; name: string }

type PathResult = { outcomes: Outcome[]; metricSamples: number }

type Keys = { current: string; older: string | null; foreign: string }

type Scenario = {
  name: string
  setup: () => Promise<Keys>
  createService: () => TenantDataEncryptionService
  wrap?: <T>(run: () => Promise<T>) => Promise<T>
}

function installVault(keys: Record<string, string>, mode: 'ok' | 'down' = 'ok') {
  ;(globalThis as { fetch?: unknown }).fetch = jest.fn(async (input: unknown) => {
    if (mode === 'down') throw new Error('connect ECONNREFUSED vault.test')
    const url = String(input)
    const key = keys[url.slice(url.indexOf('tenant_key_') + 'tenant_key_'.length)]
    if (!key) return { ok: false, status: 404, json: async () => ({ errors: [] }) }
    return { ok: true, status: 200, json: async () => ({ data: { data: { key } } }) }
  })
}

function policyEm(keyScope: 'tenant' | 'system' = 'tenant', mapTenantId: string | null = tenantId) {
  const rows = [{
    entity_id: entityId,
    tenant_id: mapTenantId,
    organization_id: null,
    key_scope: keyScope,
    fields_json: [{ field: 'display_name' }, { field: 'primary_email', hashField: 'primary_email_hash' }],
  }]
  return { execute: jest.fn(createEncryptionMapsExecutor(() => rows)) }
}

function seal(value: string, key: string): string {
  const sealed = encryptWithAesGcm(value, key).value
  if (sealed === null) throw new Error('[internal] test seal failed')
  return sealed
}

function buildRows(keys: Keys): Record<string, unknown>[] {
  const older = keys.older ?? keys.foreign
  return [
    { id: 'current', display_name: seal('Current Name', keys.current), primary_email: seal('current@example.test', keys.current), primary_email_hash: 'v2:hash-current' },
    { id: 'older', display_name: seal('Older Name', older), primary_email: seal('older@example.test', older), primary_email_hash: 'v2:hash-older' },
    { id: 'mixed', display_name: seal('Mixed Name', keys.current), primary_email: seal('mixed@example.test', older) },
    { id: 'foreign', display_name: seal('Foreign Name', keys.foreign), primary_email: null },
    { id: 'plaintext', display_name: 'Legacy plaintext', primary_email: 'legacy@example.test', primary_email_hash: 'v2:hash-legacy' },
    { id: 'nulls', display_name: null, primary_email: null },
    { id: 'double', display_name: seal(seal('Double Name', keys.current), keys.current) },
    { id: 'camel', displayName: seal('Camel Name', keys.current), primaryEmail: seal('camel@example.test', keys.current) },
    { id: 'hash-only', primary_email_hash: 'v2:hash-only' },
    { id: 'empty-string', display_name: seal('', keys.current) },
  ]
}

const errorName = (err: unknown) => (err instanceof Error ? err.constructor.name : typeof err)

async function capture(run: () => Promise<Record<string, unknown>>, status?: DecryptStatus): Promise<Outcome> {
  try {
    const payload = await run()
    return { kind: 'ok', payload: { ...payload }, status: status?.readKeyAvailable }
  } catch (err) {
    return { kind: 'error', name: errorName(err) }
  }
}

const metricCalls = () => (recordDecryptDurationMetric as jest.Mock).mock.calls.length

async function runPath(
  scenario: Scenario,
  rows: Record<string, unknown>[],
  path: 'payload' | 'lean',
  targetTenantId: string | null = tenantId,
): Promise<PathResult> {
  const service = scenario.createService()
  const wrap = scenario.wrap ?? ((run) => run())
  const before = metricCalls()
  const outcomes = await wrap(async () => {
    if (path === 'lean') {
      let decryptor: Awaited<ReturnType<TenantDataEncryptionService['createFieldDecryptor']>>
      try {
        decryptor = await service.createFieldDecryptor(entityId, targetTenantId, null)
      } catch (err) {
        return rows.map((): Outcome => ({ kind: 'error', name: errorName(err) }))
      }
      const results: Outcome[] = []
      for (const row of rows) {
        results.push(await capture(async () => {
          const outcome = decryptor.decrypt(row)
          return outcome.needsSlowPath ? outcome.finish() : outcome.payload
        }))
      }
      return results.map((outcome) => (outcome.kind === 'ok' ? { ...outcome, status: undefined } : outcome))
    }
    const results: Outcome[] = []
    for (const row of rows) {
      const status: DecryptStatus = {}
      results.push(await capture(
        () => service.decryptEntityPayload(entityId, row, targetTenantId, null, { status }),
        status,
      ))
    }
    return results
  })
  return { outcomes, metricSamples: metricCalls() - before }
}

const withoutStatus = (outcomes: Outcome[]) =>
  outcomes.map((outcome) => (outcome.kind === 'ok' ? { ...outcome, status: undefined } : outcome))

async function derivedKey(secret: string, keyId: string = tenantId): Promise<string> {
  return (await createDerivedKeyKmsService(secret).getTenantDek(keyId))!.key
}

function listingKms(read: () => TenantDek[], current: () => TenantDek | null): KmsService {
  return {
    isHealthy: () => true,
    getTenantDek: jest.fn(async () => current()),
    createTenantDek: jest.fn(async () => current()),
    getCachedTenantDek: () => current(),
    getTenantReadDeks: jest.fn(async () => read()),
  }
}

const dek = (key: string, id: string = tenantId): TenantDek => ({ tenantId: id, key, fetchedAt: Date.now() })

const scenarios: Scenario[] = [
  {
    name: 'env fallback key only (non-strict, no older read key)',
    setup: async () => {
      delete process.env.VAULT_ADDR
      return { current: await derivedKey(fallbackSecret), older: null, foreign: generateDek() }
    },
    createService: () => new TenantDataEncryptionService(policyEm() as never, { kms: createKmsService() }),
  },
  {
    name: 'strict Vault + env fallback: Vault key current, derived key older',
    setup: async () => {
      installVault({ [tenantId]: vaultKey })
      return { current: vaultKey, older: await derivedKey(fallbackSecret), foreign: generateDek() }
    },
    createService: () => new TenantDataEncryptionService(policyEm() as never, { kms: createKmsService() }),
  },
  {
    name: 'strict Vault + env fallback: tenant without a Vault key (no current DEK, read keys only)',
    setup: async () => {
      installVault({})
      return { current: await derivedKey(fallbackSecret), older: vaultKey, foreign: generateDek() }
    },
    createService: () => new TenantDataEncryptionService(policyEm() as never, { kms: createKmsService() }),
  },
  {
    name: 'strict Vault only, Vault unreachable (error, never ciphertext)',
    setup: async () => {
      delete process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY
      installVault({}, 'down')
      return { current: vaultKey, older: null, foreign: generateDek() }
    },
    createService: () => new TenantDataEncryptionService(policyEm() as never, { kms: createKmsService() }),
  },
  {
    name: 'strict Vault only, Vault unreachable, inside runWithSealedReadsKept({ driverOutage: true })',
    setup: async () => {
      delete process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY
      installVault({}, 'down')
      return { current: vaultKey, older: null, foreign: generateDek() }
    },
    createService: () => new TenantDataEncryptionService(policyEm() as never, { kms: createKmsService() }),
    wrap: (run) => runWithSealedReadsKept(run, { driverOutage: true }),
  },
  {
    name: 'strict Vault only, Vault unreachable, inside runWithSealedReadsKept() without driverOutage',
    setup: async () => {
      delete process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY
      installVault({}, 'down')
      return { current: vaultKey, older: null, foreign: generateDek() }
    },
    createService: () => new TenantDataEncryptionService(policyEm() as never, { kms: createKmsService() }),
    wrap: (run) => runWithSealedReadsKept(run),
  },
  {
    name: 'encryption disabled',
    setup: async () => {
      process.env.TENANT_DATA_ENCRYPTION = 'no'
      return { current: await derivedKey(fallbackSecret), older: null, foreign: generateDek() }
    },
    createService: () => new TenantDataEncryptionService(policyEm() as never, { kms: createKmsService() }),
  },
]

describe('decryptEntityPayload / createFieldDecryptor parity', () => {
  beforeEach(() => {
    tenantSequence += 1
    tenantId = `decrypt-paths-tenant-${tenantSequence}`
    TenantDataEncryptionService.resetProcessKeyCachesForTests()
    resetKmsServiceForTests()
    ;(isEncryptionMetricsActive as jest.Mock).mockReturnValue(true)
    ;(recordDecryptDurationMetric as jest.Mock).mockClear()
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    process.env.VAULT_ADDR = 'http://vault.test'
    process.env.VAULT_TOKEN = 'token'
    process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY = fallbackSecret
  })

  afterEach(() => {
    process.env = { ...originalEnv }
    jest.restoreAllMocks()
  })

  it.each(scenarios.map((scenario) => [scenario.name, scenario] as const))('%s', async (_name, scenario) => {
    const keys = await scenario.setup()
    const rows = buildRows(keys)
    TenantDataEncryptionService.resetProcessKeyCachesForTests()
    resetKmsServiceForTests()
    const payloadPath = await runPath(scenario, rows, 'payload')
    TenantDataEncryptionService.resetProcessKeyCachesForTests()
    resetKmsServiceForTests()
    const leanPath = await runPath(scenario, rows, 'lean')

    expect(leanPath.outcomes).toEqual(withoutStatus(payloadPath.outcomes))
    expect(leanPath.metricSamples).toBe(payloadPath.metricSamples)

    if (scenario.name.startsWith('strict Vault only, Vault unreachable (error')) {
      const sealedRow = (index: number) => Object.values(rows[index]).some((value) => typeof value === 'string' && value.endsWith(':v1'))
      payloadPath.outcomes.forEach((outcome, index) => {
        expect(outcome.kind === 'error' && outcome.name === 'EncryptionUnavailableError').toBe(sealedRow(index))
      })
    }
    if (scenario.name.includes('runWithSealedReadsKept')) {
      expect(payloadPath.outcomes.every((outcome) => outcome.kind === 'ok' && outcome.status === false)).toBe(true)
      expect(payloadPath.outcomes[0]).toMatchObject({ kind: 'ok', payload: { display_name: rows[0].display_name } })
    }
    if (scenario.name === 'strict Vault + env fallback: Vault key current, derived key older') {
      expect(payloadPath.outcomes[0]).toMatchObject({ kind: 'ok', payload: { display_name: 'Current Name', primary_email: 'current@example.test' }, status: true })
      expect(payloadPath.outcomes[1]).toMatchObject({ kind: 'ok', payload: { display_name: 'Older Name', primary_email: 'older@example.test' }, status: true })
      expect(payloadPath.outcomes[2]).toMatchObject({ kind: 'ok', payload: { display_name: 'Mixed Name', primary_email: 'mixed@example.test' }, status: true })
      // Double-encrypted values unwrap exactly one layer (no automatic nested decrypt oracle).
      expect(payloadPath.outcomes[6]).toMatchObject({ kind: 'ok', status: true })
      expect(typeof (payloadPath.outcomes[6] as { payload: { display_name: string } }).payload.display_name).toBe('string')
      expect((payloadPath.outcomes[6] as { payload: { display_name: string } }).payload.display_name).toMatch(/:v1$/)
      expect(payloadPath.outcomes[7]).toMatchObject({ kind: 'ok', payload: { displayName: 'Camel Name', primaryEmail: 'camel@example.test' }, status: true })
      expect(payloadPath.outcomes[9]).toMatchObject({ kind: 'ok', payload: { display_name: '' }, status: true })
    }
    for (const outcome of payloadPath.outcomes) {
      if (outcome.kind !== 'ok') continue
      expect(outcome.payload.primary_email_hash ?? null).toBe(rows.find((row) => row.id === outcome.payload.id)?.primary_email_hash ?? null)
    }
  })

  it('agrees on a non-strict KMS that lists an older read key', async () => {
    const current = generateDek()
    const older = generateDek()
    const scenario: Scenario = {
      name: 'listing',
      setup: async () => ({ current, older, foreign: generateDek() }),
      createService: () => new TenantDataEncryptionService(policyEm() as never, {
        kms: listingKms(() => [dek(current), dek(older)], () => dek(current)),
        isolatedKeyCache: true,
      }),
    }
    const rows = buildRows(await scenario.setup())
    const payloadPath = await runPath(scenario, rows, 'payload')
    const leanPath = await runPath(scenario, rows, 'lean')
    expect(leanPath.outcomes).toEqual(withoutStatus(payloadPath.outcomes))
    expect(leanPath.metricSamples).toBe(payloadPath.metricSamples)
    expect(payloadPath.outcomes.find((outcome) => outcome.kind === 'ok' && outcome.payload.id === 'older')).toMatchObject({
      payload: { display_name: 'Older Name' },
    })
  })

  it('agrees when a listing KMS rotates the current key in the middle of a scan', async () => {
    const first = generateDek()
    const second = generateDek()
    const makeRotatingKms = () => {
      let lookups = 0
      const currentKey = () => (lookups > 0 ? second : first)
      const kms: KmsService = {
        isHealthy: () => true,
        getTenantDek: jest.fn(async () => {
          const key = currentKey()
          lookups += 1
          return dek(key)
        }),
        createTenantDek: jest.fn(async () => dek(currentKey())),
        getTenantReadDeks: jest.fn(async () => (lookups > 0 ? [dek(second), dek(first)] : [dek(first)])),
      }
      return kms
    }
    const rows = Array.from({ length: 40 }, (_, index) => ({
      id: `row-${index}`,
      display_name: seal(`Name ${index}`, index % 2 === 0 ? first : second),
    }))
    const scenario = (kms: () => KmsService): Scenario => ({
      name: 'rotation-listing',
      setup: async () => ({ current: first, older: second, foreign: generateDek() }),
      createService: () => new TenantDataEncryptionService(policyEm() as never, { kms: kms(), isolatedKeyCache: true }),
    })
    const payloadPath = await runPath(scenario(makeRotatingKms), rows, 'payload')
    const leanPath = await runPath(scenario(makeRotatingKms), rows, 'lean')
    expect(leanPath.outcomes).toEqual(withoutStatus(payloadPath.outcomes))
    expect(leanPath.outcomes.every((outcome) => outcome.kind === 'ok' && typeof outcome.payload.display_name === 'string' && outcome.payload.display_name.startsWith('Name '))).toBe(true)
  })

  it('opens rows sealed under a newly rotated key mid-scan even when KMS has no getTenantReadDeks', async () => {
    const first = generateDek()
    const second = generateDek()
    let activeKey = first
    const kms: KmsService = {
      isHealthy: () => true,
      getTenantDek: jest.fn(async () => dek(activeKey)),
      createTenantDek: jest.fn(async () => dek(activeKey)),
    }
    const service = new TenantDataEncryptionService(policyEm() as never, { kms, isolatedKeyCache: true })
    const decryptor = await service.createFieldDecryptor(entityId, tenantId, null)

    const firstRow = { id: 'r1', display_name: seal('Under First', first) }
    const firstOutcome = decryptor.decrypt(firstRow)
    expect(firstOutcome.needsSlowPath).toBe(false)
    expect(firstOutcome.payload.display_name).toBe('Under First')

    // Key rotates mid-scan and cache is invalidated
    activeKey = second
    service.invalidateDek(tenantId)

    const secondRow = {
      id: 'r2',
      display_name: seal('Under Second', second),
      primary_email: seal('still-first@example.test', first),
    }
    const secondOutcome = decryptor.decrypt(secondRow)
    expect(secondOutcome.needsSlowPath).toBe(true)
    const finished = secondOutcome.needsSlowPath ? await secondOutcome.finish() : secondOutcome.payload
    expect(finished).toMatchObject({
      id: 'r2',
      display_name: 'Under Second',
      primary_email: 'still-first@example.test',
    })
  })

  describe('keys that change after the decryptor was created', () => {
    const currentKeyKms = (state: { key: string | null; healthy?: boolean; fetchedAt?: number }, read: () => TenantDek[] = () => []): KmsService => ({
      isHealthy: () => state.healthy !== false,
      getTenantDek: jest.fn(async () => (state.key ? { ...dek(state.key), fetchedAt: state.fetchedAt ?? Date.now() } : null)),
      createTenantDek: jest.fn(async () => null),
      getTenantReadDeks: jest.fn(async () => read()),
    })

    async function readBoth(service: TenantDataEncryptionService, decryptor: Awaited<ReturnType<TenantDataEncryptionService['createFieldDecryptor']>>, row: Record<string, unknown>) {
      const lean = await capture(async () => {
        const outcome = decryptor.decrypt(row)
        return outcome.needsSlowPath ? outcome.finish() : outcome.payload
      })
      const payload = await capture(() => service.decryptEntityPayload(entityId, row, tenantId, null))
      return { lean, payload }
    }

    it('fails closed like decryptEntityPayload once the current key is gone and the KMS is unhealthy', async () => {
      const state: { key: string | null; healthy?: boolean } = { key: generateDek() }
      const service = new TenantDataEncryptionService(policyEm() as never, { kms: currentKeyKms(state), isolatedKeyCache: true })
      const decryptor = await service.createFieldDecryptor(entityId, tenantId, null)
      state.key = null
      state.healthy = false
      service.invalidateDek(tenantId)
      const { lean, payload } = await readBoth(service, decryptor, { id: 'r', display_name: seal('Other', generateDek()) })
      expect(payload).toEqual({ kind: 'error', name: 'EncryptionUnavailableError' })
      expect(lean).toEqual(payload)
    })

    it('opens a row sealed under a key that appeared after a scan started without any key', async () => {
      const key = generateDek()
      const state: { key: string | null } = { key: null }
      const service = new TenantDataEncryptionService(policyEm() as never, { kms: currentKeyKms(state), isolatedKeyCache: true })
      const decryptor = await service.createFieldDecryptor(entityId, tenantId, null)
      state.key = key
      const { lean, payload } = await readBoth(service, decryptor, { id: 'r', display_name: seal('Late Key', key) })
      expect(lean).toEqual(payload)
      expect(lean).toMatchObject({ kind: 'ok', payload: { display_name: 'Late Key' } })
    })

    it('reads a row left sealed by the listed read keys with freshly resolved keys', async () => {
      installVault({})
      const service = new TenantDataEncryptionService(policyEm() as never, { kms: createKmsService() })
      const derived = await derivedKey(fallbackSecret)
      const decryptor = await service.createFieldDecryptor(entityId, tenantId, null)
      expect(decryptor.decrypt({ id: 'd', display_name: seal('Derived', derived) })).toMatchObject({
        needsSlowPath: false,
        payload: { display_name: 'Derived' },
      })
      installVault({ [tenantId]: vaultKey })
      service.invalidateDek(tenantId)
      resetKmsServiceForTests()
      TenantDataEncryptionService.resetProcessKeyCachesForTests()
      const { lean, payload } = await readBoth(service, decryptor, { id: 'v', display_name: seal('Vault Name', vaultKey) })
      expect(lean).toEqual(payload)
      expect(lean).toMatchObject({ kind: 'ok', payload: { display_name: 'Vault Name' } })
    })

    it('stops using a held key after it expires', async () => {
      const state = { key: generateDek() as string | null }
      const service = new TenantDataEncryptionService(policyEm() as never, { kms: currentKeyKms(state), isolatedKeyCache: true })
      const row = { id: 'r', display_name: seal('Held', state.key!) }
      const decryptor = await service.createFieldDecryptor(entityId, tenantId, null)
      expect(decryptor.decrypt(row).needsSlowPath).toBe(false)
      const now = Date.now()
      const clock = jest.spyOn(Date, 'now').mockReturnValue(now + 24 * 60 * 60 * 1000)
      try {
        state.key = null
        const outcome = decryptor.decrypt(row)
        expect(outcome.needsSlowPath).toBe(true)
        const finished = outcome.needsSlowPath ? await outcome.finish() : outcome.payload
        expect(finished.display_name).toBe(row.display_name)
      } finally {
        clock.mockRestore()
      }
    })

    it('records one metric sample for a row that is read again', async () => {
      const key = generateDek()
      const state = { key: key as string | null }
      const service = new TenantDataEncryptionService(policyEm() as never, { kms: currentKeyKms(state, () => [dek(key)]), isolatedKeyCache: true })
      const decryptor = await service.createFieldDecryptor(entityId, tenantId, null)
      state.key = null
      service.invalidateDek(tenantId)
      const outcome = decryptor.decrypt({ id: 'r', display_name: seal('Other', generateDek()) })
      const before = metricCalls()
      if (outcome.needsSlowPath) await outcome.finish()
      const row = { id: 'p', display_name: seal('Other', generateDek()) }
      const leanSamples = metricCalls() - before
      const beforePayload = metricCalls()
      await service.decryptEntityPayload(entityId, row, tenantId, null)
      expect(outcome.needsSlowPath).toBe(true)
      expect(leanSamples).toBe(metricCalls() - beforePayload)
    })
  })

  it('honours a kept read when the key refresh of a sealed row hits a driver outage', async () => {
    const key = generateDek()
    let down = false
    const kms: KmsService = {
      isHealthy: () => true,
      getTenantDek: jest.fn(async () => {
        if (down) throw new EncryptionUnavailableError()
        return dek(key)
      }),
      createTenantDek: jest.fn(async () => null),
    }
    const service = new TenantDataEncryptionService(policyEm() as never, { kms, isolatedKeyCache: true })
    const row = { id: 'r', display_name: seal('Foreign', generateDek()) }
    const openAfterOutage = async () => {
      down = false
      const decryptor = await service.createFieldDecryptor(entityId, tenantId, null)
      down = true
      service.invalidateDek(tenantId)
      const outcome = decryptor.decrypt(row)
      return outcome.needsSlowPath ? outcome.finish() : outcome.payload
    }
    await expect(openAfterOutage()).rejects.toBeInstanceOf(EncryptionUnavailableError)
    await expect(runWithSealedReadsKept(openAfterOutage, { driverOutage: true })).resolves.toBe(row)
  })

  it('resolves the policy with the executor it was given', async () => {
    const key = generateDek()
    const service = new TenantDataEncryptionService(policyEm() as never, { kms: listingKms(() => [dek(key)], () => dek(key)), isolatedKeyCache: true })
    const resolvePolicy = jest.spyOn(service as unknown as { resolvePolicy: (...args: unknown[]) => Promise<unknown> }, 'resolvePolicy')
    const options = { em: policyEm() as never }
    await service.createFieldDecryptor(entityId, tenantId, null, options)
    const decryptorCall = resolvePolicy.mock.calls[0]
    resolvePolicy.mockClear()
    await service.decryptEntityPayload(entityId, { id: 'r' }, tenantId, null, options)
    expect(decryptorCall).toEqual(resolvePolicy.mock.calls[0])
    expect(JSON.stringify(decryptorCall.map((argument) => argument === options.em || (argument as { em?: unknown } | undefined)?.em === options.em))).toContain('true')
  })

  it('routes every lean row through a patched prototype and forwards the options', async () => {
    const key = generateDek()
    const service = new TenantDataEncryptionService(policyEm() as never, { kms: listingKms(() => [dek(key)], () => dek(key)), isolatedKeyCache: true })
    const patched = jest.spyOn(TenantDataEncryptionService.prototype, 'decryptEntityPayload')
    const options = { em: policyEm() as never }
    const decryptor = await service.createFieldDecryptor(entityId, tenantId, null, options)
    const row = { id: 'a', display_name: seal('Instrumented', key) }
    const outcome = decryptor.decrypt(row)
    expect(outcome.needsSlowPath).toBe(true)
    expect(outcome.needsSlowPath ? await outcome.finish() : outcome.payload).toMatchObject({ display_name: 'Instrumented' })
    expect(patched).toHaveBeenCalledTimes(1)
    expect(patched).toHaveBeenCalledWith(entityId, row, tenantId, null, options)
  })

  it('routes every lean row through a subclass that overrides decryptEntityPayload', async () => {
    const key = generateDek()
    class AuditedService extends TenantDataEncryptionService {
      calls = 0
      override async decryptEntityPayload(...args: Parameters<TenantDataEncryptionService['decryptEntityPayload']>) {
        this.calls += 1
        const result = await super.decryptEntityPayload(...args)
        return { ...result, audited: true }
      }
    }
    const service = new AuditedService(policyEm() as never, { kms: listingKms(() => [dek(key)], () => dek(key)), isolatedKeyCache: true })
    const decryptor = await service.createFieldDecryptor(entityId, tenantId, null)
    const outcome = decryptor.decrypt({ id: 'a', display_name: seal('Audited', key) })
    expect(outcome.needsSlowPath).toBe(true)
    const payload = outcome.needsSlowPath ? await outcome.finish() : outcome.payload
    expect(payload).toEqual({ id: 'a', display_name: 'Audited', audited: true })
    expect(service.calls).toBe(1)
  })

  it('routes every lean row through decryptEntityPayload for a subclass that overrides getDek (including mid-scan rotation)', async () => {
    const first = generateDek()
    const second = generateDek()
    let activeKey = first
    class LegacyKeyService extends TenantDataEncryptionService {
      override async getDek(): Promise<TenantDek | null> {
        return dek(activeKey)
      }
    }
    const service = new LegacyKeyService(policyEm() as never, {
      kms: {
        isHealthy: () => true,
        getTenantDek: jest.fn(async () => dek(activeKey)),
        createTenantDek: jest.fn(async () => dek(activeKey)),
      },
      isolatedKeyCache: true,
    })
    const decryptor = await service.createFieldDecryptor(entityId, tenantId, null)
    const firstOutcome = decryptor.decrypt({ id: '1', display_name: seal('First', first) })
    expect(firstOutcome.needsSlowPath).toBe(true)
    expect(firstOutcome.needsSlowPath ? await firstOutcome.finish() : firstOutcome.payload).toMatchObject({ display_name: 'First' })

    activeKey = second
    const secondOutcome = decryptor.decrypt({ id: '2', display_name: seal('Second', second) })
    expect(secondOutcome.needsSlowPath).toBe(true)
    expect(secondOutcome.needsSlowPath ? await secondOutcome.finish() : secondOutcome.payload).toMatchObject({ display_name: 'Second' })
  })

  it('preserves pre-seeded status.readKeyAvailable = false across clean decrypts', async () => {
    delete process.env.VAULT_ADDR
    const key = await derivedKey(fallbackSecret)
    const service = new TenantDataEncryptionService(policyEm() as never, { kms: createKmsService() })
    const status: DecryptStatus = { readKeyAvailable: false }
    const decrypted = await service.decryptEntityPayload(entityId, { id: 'ok', display_name: seal('Alice', key) }, tenantId, null, { status })
    expect(decrypted.display_name).toBe('Alice')
    expect(status.readKeyAvailable).toBe(false)
  })

  it('returns original payload and sets readKeyAvailable=false when getOtherReadDeks throws EncryptionUnavailableError under driverOutage', async () => {
    const current = generateDek()
    const foreign = generateDek()
    const kms: KmsService = {
      isHealthy: () => true,
      getTenantDek: jest.fn(async () => dek(current)),
      createTenantDek: jest.fn(async () => dek(current)),
      getTenantReadDeks: jest.fn(async () => {
        throw new EncryptionUnavailableError()
      }),
    }
    const service = new TenantDataEncryptionService(policyEm() as never, { kms, isolatedKeyCache: true })
    const row = {
      id: 'mixed',
      display_name: seal('Opened First', current),
      primary_email: seal('still-sealed@example.test', foreign),
    }

    await runWithSealedReadsKept(async () => {
      const status: DecryptStatus = {}
      const payloadResult = await service.decryptEntityPayload(entityId, row, tenantId, null, { status })
      expect(payloadResult).toBe(row)
      expect(status.readKeyAvailable).toBe(false)

      const decryptor = await service.createFieldDecryptor(entityId, tenantId, null)
      const outcome = decryptor.decrypt(row)
      expect(outcome.needsSlowPath).toBe(true)
      const leanResult = outcome.needsSlowPath ? await outcome.finish() : outcome.payload
      expect(leanResult).toBe(row)
    }, { driverOutage: true })
  })

  it('handles system keyScope with tenantId=null identically on both paths', async () => {
    delete process.env.VAULT_ADDR
    const systemKeyId = `system:${entityId}`
    const sysKey = await derivedKey(fallbackSecret, systemKeyId)
    const emptyEm = { execute: jest.fn(createEncryptionMapsExecutor(() => [])) }
    const scenario: Scenario = {
      name: 'system-scope',
      setup: async () => ({ current: sysKey, older: null, foreign: generateDek() }),
      createService: () => new TenantDataEncryptionService(emptyEm as never, {
        kms: createKmsService(),
        defaultEncryptionMaps: [{ entityId, keyScope: 'system', fields: [{ field: 'display_name' }] }],
      }),
    }
    const rows = [
      { id: 's1', display_name: seal('System Value', sysKey) },
      { id: 's2', display_name: null },
    ]
    const payloadPath = await runPath(scenario, rows, 'payload', null)
    const leanPath = await runPath(scenario, rows, 'lean', null)
    expect(leanPath.outcomes).toEqual(withoutStatus(payloadPath.outcomes))
    expect(payloadPath.outcomes[0]).toMatchObject({ kind: 'ok', payload: { display_name: 'System Value' }, status: true })
  })

  it('records zero metric samples when encryption metrics are inactive', async () => {
    delete process.env.VAULT_ADDR
    ;(isEncryptionMetricsActive as jest.Mock).mockReturnValue(false)
    const key = await derivedKey(fallbackSecret)
    const service = new TenantDataEncryptionService(policyEm() as never, { kms: createKmsService() })
    const row = { id: 'm1', display_name: seal('Untimed', key) }
    await service.decryptEntityPayload(entityId, row, tenantId, null)
    const decryptor = await service.createFieldDecryptor(entityId, tenantId, null)
    const outcome = decryptor.decrypt(row)
    expect(outcome.needsSlowPath).toBe(false)
    expect(outcome.payload.display_name).toBe('Untimed')
    expect(metricCalls()).toBe(0)
  })
})
