/** @jest-environment node */
import * as native from '@node-rs/argon2'
import { registerTelemetryRuntime, resetTelemetryRuntime } from '../../telemetry/runtime'
import { hash as bcryptHash } from 'bcryptjs'
const bcryptNative = jest.requireActual<typeof import('bcryptjs')>('bcryptjs')
import { disposeDefaultBcryptWorkerPool } from '../bcryptWorker'
import {
  createPasswordHasher, getPasswordHasher, setPasswordHasher, resolvePasswordHasherConfig,
  PasswordHasherBusyError, type PasswordHasherConfig, type Argon2Module,
} from '../passwordHasher'
import {
  validateVerificationSchedule, verificationProfileKey,
  type PasswordVerificationProfile, type PasswordVerificationSchedule,
} from '../passwordVerificationSchedule'

const current = { memoryCost: 2048, timeCost: 3, parallelism: 1 }
const creation = { algorithm: 'argon2id' as const, version: 19 as const, ...current, saltLength: 16, outputLength: 32 }
const bcrypt = { algorithm: 'bcrypt' as const, cost: 4 }
const historical: PasswordVerificationProfile[] = [
  { ...creation, timeCost: 4 },
  { ...creation, timeCost: 1, parallelism: 2 },
  { ...creation, version: 16, timeCost: 1 },
  { ...creation, memoryCost: 6140, timeCost: 1 },
  { ...creation, memoryCost: 1028 },
  { ...creation, memoryCost: 3072, timeCost: 2 },
  { ...creation, saltLength: 8, outputLength: 64 },
  { ...creation, memoryCost: 1024 },
]
const profiles = [creation, bcrypt, ...historical]
function manifest(): PasswordVerificationSchedule {
  return {
    profiles: structuredClone(profiles),
    budgets: { maxProfileCount: 10, maxMemoryKiB: 6140, maxWorkKiBPasses: 180_000,
      maxBcryptWork: 48, maxSaltLength: 16, maxOutputLength: 64,
      maxConcurrentMemoryKiB: 12_280, maxConcurrency: 2, maxQueue: 1 },
  }
}
function config(): PasswordHasherConfig {
  return { algorithm: 'argon2id', bcryptCost: 4, argon2id: current, verificationSchedule: manifest() }
}
async function fixture(profile: PasswordVerificationProfile): Promise<string> {
  if (profile.algorithm === 'bcrypt') return bcryptHash('correct', profile.cost)
  return native.hash('correct', { ...profile, algorithm: 2, version: profile.version === 16 ? 0 : 1,
    salt: Buffer.alloc(profile.saltLength, 7), outputLen: profile.outputLength })
}
function key(encoded: string): string {
  const options = native.parseOptions(encoded)
  return verificationProfileKey({ algorithm: 'argon2id', version: options.version === 0 ? 16 : 19,
    memoryCost: options.memoryCost, timeCost: options.timeCost, parallelism: options.parallelism,
    saltLength: options.saltLen, outputLength: options.outputLen })
}
function recorder() {
  const operations: string[] = []
  const adapter: Argon2Module = {
    async hash(password, options) {
      const encoded = await native.hash(password, options)
      operations.push(`hash:${key(encoded)}`)
      return encoded
    },
    async verify(encoded, password) {
      operations.push(`verify:${key(encoded)}`)
      return native.verify(encoded, password)
    },
  }
  return { operations, adapter }
}

describe('exact synthetic native verification schedule', () => {
  afterAll(async () => {
    await disposeDefaultBcryptWorkerPool()
  })

  const sortedArgon = validateVerificationSchedule(manifest(), [creation, bcrypt]).profiles
    .filter((profile) => profile.algorithm === 'argon2id').map(verificationProfileKey)
  const warm = sortedArgon.map((profile) => `verify:${profile}`)
  const cold = [...sortedArgon.map((profile) => `hash:${profile}`), ...warm]

  test.each(profiles.map((profile) => [verificationProfileKey(profile), profile] as const))('%s: correct/wrong/absent/malformed cold and warm', async (_name, profile) => {
    const encoded = await fixture(profile)
    for (const outcome of ['correct', 'wrong', 'absent', 'malformed', 'disabled']) {
      const { operations, adapter } = recorder()
      const hasher = createPasswordHasher(config(), { loadArgon2: async () => adapter })
      for (const expected of [cold, warm]) {
        operations.length = 0
        if (outcome === 'absent' || outcome === 'disabled') await hasher.equalizeTiming('correct')
        else expect(await hasher.verify(outcome === 'wrong' ? 'wrong' : 'correct', outcome === 'malformed' ? '$argon2id$broken' : encoded)).toBe(outcome === 'correct')
        expect(operations).toEqual(expected)
      }
      expect(hasher.needsRehash(encoded)).toBe(profile.algorithm === 'bcrypt' || verificationProfileKey(profile) !== verificationProfileKey(creation))
    }
  })

  test('complete Argon2/bcrypt operation vectors match every outcome including legacy bcrypt costs', async () => {
    const fixtures = await Promise.all(profiles.map(fixture))
    const compare = bcryptNative.compare
    const hash = bcryptNative.hash
    const expectedProfiles = validateVerificationSchedule(manifest(), [creation, bcrypt]).profiles.map(verificationProfileKey)
    for (const encoded of [...fixtures, '$argon2id$broken', '']) {
      for (const password of ['correct', 'wrong']) {
        const { operations, adapter } = recorder()
        const bcryptSpy = {
          compare: jest.fn(async (plain: string, stored: string) => {
            operations.push(`verify:bcrypt:${stored.split('$')[2] === '04' ? 4 : Number(stored.split('$')[2])}`)
            return compare(plain, stored)
          }),
          hash: jest.fn(async (plain: string, cost: number) => {
            operations.push(`hash:bcrypt:${cost}`)
            return hash(plain, cost)
          }),
        }
        const hasher = createPasswordHasher(config(), { loadArgon2: async () => adapter, bcrypt: bcryptSpy })
        for (const coldStart of [true, false]) {
          operations.length = 0
          if (encoded) expect(await hasher.verify(password, encoded)).toBe(fixtures.includes(encoded) && password === 'correct')
          else await hasher.equalizeTiming(password)
          expect(operations).toEqual([
            ...(coldStart ? expectedProfiles.map((profile) => `hash:${profile}`) : []),
            ...expectedProfiles.map((profile) => `verify:${profile}`),
          ])
        }
      }
    }
  })

  test('input order does not change order; shared profiles create one slot; native adapter contracts remain usable', async () => {
    const reversed = config()
    reversed.verificationSchedule!.profiles.reverse()
    const { operations, adapter } = recorder()
    const hasher = createPasswordHasher(reversed, { loadArgon2: async () => adapter })
    expect(await hasher.verify('correct', await fixture(creation))).toBe(true)
    operations.length = 0
    expect(await hasher.verify('correct', await fixture(creation))).toBe(true)
    expect(operations).toEqual(warm)
  })

  test('multiple inventoried bcrypt costs each execute exactly once without an early return', async () => {
    const schedule = manifest()
    schedule.profiles.push({ algorithm: 'bcrypt', cost: 5 })
    schedule.budgets.maxProfileCount = 11
    schedule.budgets.maxBcryptWork = 144
    const compare = bcryptNative.compare
    const hash = bcryptNative.hash
    const costs: number[] = []
    const hasher = createPasswordHasher(
      { ...config(), verificationSchedule: schedule },
      {
        bcrypt: {
          hash: (plain, cost) => hash(plain, cost),
          compare: async (password, encoded) => {
            costs.push(Number(encoded.split('$')[2]))
            return compare(password, encoded)
          },
        },
      },
    )
    for (const cost of [4, 5]) {
      const encoded = await fixture({ algorithm: 'bcrypt', cost })
      for (const password of ['correct', 'wrong']) {
        costs.length = 0
        expect(await hasher.verify(password, encoded)).toBe(password === 'correct')
        expect(costs).toEqual([4, 5])
      }
    }
    costs.length = 0
    await hasher.equalizeTiming('absent')
    expect(costs).toEqual([4, 5])
  })

  test('unlisted Argon2 and bcrypt profiles preserve acceptance with explicit extra-work residual', async () => {
    for (const profile of [{ ...creation, timeCost: 5 }, { ...bcrypt, cost: 5 }]) {
      const { operations, adapter } = recorder()
      const hasher = createPasswordHasher(config(), { loadArgon2: async () => adapter })
      await hasher.equalizeTiming('warm')
      operations.length = 0
      const encoded = await fixture(profile)
      expect(await hasher.verify('correct', encoded)).toBe(true)
      expect(operations).toEqual(profile.algorithm === 'argon2id' ? [...warm, `verify:${verificationProfileKey(profile)}`] : warm)
      expect(await hasher.verify('wrong', encoded)).toBe(false)
    }
  })

  test('bcrypt rollback opt-in and default rollback preserve existing acceptance', async () => {
    const encoded = await fixture(historical[2])
    const rollback = createPasswordHasher({ ...config(), algorithm: 'bcrypt', argon2LegacyVerify: true })
    expect(await rollback.verify('correct', encoded)).toBe(true)
    expect(rollback.needsRehash(encoded)).toBe(true)
    const disabled = createPasswordHasher({ ...config(), algorithm: 'bcrypt', verificationSchedule: undefined })
    expect(await disabled.verify('correct', encoded)).toBe(false)
  })

  test('concurrent native schedules stay within operator admission limit', async () => {
    const { adapter } = recorder()
    let active = 0
    let peak = 0
    const original = adapter.verify
    adapter.verify = async (encoded, password) => {
      active += 1
      peak = Math.max(peak, active)
      try { return await original(encoded, password) } finally { active -= 1 }
    }
    const hasher = createPasswordHasher(config(), { loadArgon2: async () => adapter })
    await Promise.all(['one', 'two', 'three'].map((password) => hasher.equalizeTiming(password)))
    expect(peak).toBe(2)
    expect(active).toBe(0)
  })

  test('a failed real native verification still executes all remaining slots and recovers', async () => {
    const { operations, adapter } = recorder()
    const encoded = await fixture(creation)
    const original = adapter.verify
    adapter.verify = async (stored, password) => {
      if (stored === encoded) {
        operations.push(`verify:${key(stored)}`)
        throw new Error('synthetic native failure')
      }
      return original(stored, password)
    }
    const hasher = createPasswordHasher(config(), { loadArgon2: async () => adapter })
    expect(await hasher.verify('correct', encoded)).toBe(false)
    expect(operations).toEqual(cold)
    operations.length = 0
    await hasher.equalizeTiming('recovery')
    expect(operations).toEqual(warm)
  })

  test('injected adapter that ignores exact options fails initialization without narrowing its existing interface', async () => {
    const dummy = await fixture(creation)
    const hasher = createPasswordHasher(config(), {
      loadArgon2: async () => ({ hash: async () => dummy, verify: async () => false }),
    })
    await expect(hasher.equalizeTiming('test')).rejects.toThrow('cannot create exact verification profile')
  })

  test('native failure releases slot and subsequent attempts recover', async () => {
    const { adapter } = recorder()
    const hash = jest.spyOn(adapter, 'hash').mockRejectedValueOnce(new Error('synthetic initialization failure'))
    const hasher = createPasswordHasher(config(), { loadArgon2: async () => adapter })
    await expect(hasher.equalizeTiming('test')).rejects.toThrow('synthetic initialization failure')
    await expect(hasher.equalizeTiming('test')).resolves.toBeUndefined()
    expect(hash).toHaveBeenCalled()
  })

  test.each([creation, { ...creation, timeCost: 2 }])('adapter capacity failure remains retryable for %j', async (profile) => {
    const encoded = await fixture(profile)
    const busy = new PasswordHasherBusyError()
    const { operations, adapter } = recorder()
    const verify = adapter.verify
    adapter.verify = async (stored, password) => {
      if (stored === encoded) throw busy
      return verify(stored, password)
    }
    const hasher = createPasswordHasher(config(), { loadArgon2: async () => adapter })
    await hasher.prepare!()
    operations.length = 0
    await expect(hasher.verify('correct', encoded)).rejects.toBe(busy)
    expect(operations).toHaveLength(sortedArgon.length - (profiles.some((listed) => verificationProfileKey(listed) === verificationProfileKey(profile)) ? 1 : 0))
    adapter.verify = verify
    await expect(hasher.verify('correct', encoded)).resolves.toBe(true)
  })

  test.each([false, true])('historical fallback reports scrubbed failures when telemetry throws: %s', async (telemetryThrows) => {
    const encoded = await fixture({ ...creation, timeCost: 2 })
    const { adapter } = recorder()
    const verify = adapter.verify
    adapter.verify = async (stored, password) => {
      if (stored === encoded) throw new Error('sensitive credential details')
      return verify(stored, password)
    }
    const reportError = jest.fn(() => {
      if (telemetryThrows) throw new Error('telemetry unavailable')
      return null
    })
    registerTelemetryRuntime({
      canUseGlobalTracePropagation: () => false,
      captureTraceContext: () => ({}),
      continueTrace: (_carrier, _name, operation) => operation(),
      recordHttpDuration: () => undefined,
      reportError,
      shutdown: async () => undefined,
    })
    try {
      const hasher = createPasswordHasher(config(), { loadArgon2: async () => adapter })
      await expect(hasher.verify('correct', encoded)).resolves.toBe(false)
      expect(reportError).toHaveBeenCalledWith(
        new Error('[internal] Scheduled password verification failed'),
        { module: 'shared', code: 'shared.password_hash_verification_failed' },
      )
      expect(JSON.stringify(reportError.mock.calls)).not.toContain('sensitive credential details')
    } finally {
      resetTelemetryRuntime()
    }
  })

  test('cold admission caps concurrent whole schedules; queue overflow and failure recover without recursive admission', async () => {
    const schedule = manifest()
    schedule.budgets.maxConcurrency = 1
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const { adapter } = recorder()
    const original = adapter.verify
    let entered!: () => void
    const started = new Promise<void>((resolve) => { entered = resolve })
    const verify = jest.spyOn(adapter, 'verify').mockImplementationOnce(async (encoded, password) => {
      entered()
      await gate
      return original(encoded, password)
    })
    const hasher = createPasswordHasher({ ...config(), verificationSchedule: schedule }, { loadArgon2: async () => adapter })
    const first = hasher.equalizeTiming('first')
    await started
    const queued = hasher.equalizeTiming('second')
    await expect(hasher.equalizeTiming('overflow')).rejects.toBeInstanceOf(PasswordHasherBusyError)
    expect(verify).toHaveBeenCalledTimes(1)
    release()
    await Promise.all([first, queued])
    expect(verify).toHaveBeenCalledTimes(sortedArgon.length * 2)
    await expect(hasher.equalizeTiming('recovery')).resolves.toBeUndefined()
  })
})

describe('schedule config and real singleton wiring', () => {
  afterEach(() => setPasswordHasher(null))
  test.each([
    (schedule: PasswordVerificationSchedule) => schedule.profiles.push(creation),
    (schedule: PasswordVerificationSchedule) => schedule.profiles.shift(),
    (schedule: PasswordVerificationSchedule) => { schedule.budgets.maxWorkKiBPasses = 1 },
    (schedule: PasswordVerificationSchedule) => { schedule.budgets.maxMemoryKiB = 1 },
    (schedule: PasswordVerificationSchedule) => { schedule.budgets.maxConcurrentMemoryKiB = 1 },
    (schedule: PasswordVerificationSchedule) => { schedule.budgets.maxProfileCount = 1 },
    (schedule: PasswordVerificationSchedule) => { schedule.budgets.maxBcryptWork = 1 },
    (schedule: PasswordVerificationSchedule) => { schedule.budgets.maxSaltLength = 8 },
    (schedule: PasswordVerificationSchedule) => { schedule.budgets.maxOutputLength = 32 },
    (schedule: PasswordVerificationSchedule) => { schedule.budgets.maxConcurrency = 0 },
    (schedule: PasswordVerificationSchedule) => { schedule.budgets.maxQueue = -1 },
    (schedule: PasswordVerificationSchedule) => { schedule.profiles[0] = { ...creation, memoryCost: 7 } },
    (schedule: PasswordVerificationSchedule) => { schedule.profiles[0] = { ...creation, outputLength: 3 } },
    (schedule: PasswordVerificationSchedule) => { schedule.profiles[0] = { ...creation, saltLength: 7 } },
  ])('invalid config fails synchronously without native work %#', (mutate) => {
    const resolved = config()
    mutate(resolved.verificationSchedule!)
    const loadArgon2 = jest.fn()
    expect(() => createPasswordHasher(resolved, { loadArgon2 })).toThrow()
    expect(loadArgon2).not.toHaveBeenCalled()
  })

  test('env requires all budgets and rejects unknown fields', () => {
    expect(() => resolvePasswordHasherConfig({ OM_PASSWORD_VERIFY_SCHEDULE: '{' })).toThrow()
    expect(() => resolvePasswordHasherConfig({ OM_PASSWORD_VERIFY_SCHEDULE: JSON.stringify({ profiles }) })).toThrow()
    expect(() => resolvePasswordHasherConfig({ OM_PASSWORD_VERIFY_SCHEDULE: JSON.stringify({ ...manifest(), typo: true }) })).toThrow()
  })

  test('getPasswordHasher reads opt-in JSON through real environment', async () => {
    const previous = { ...process.env }
    try {
      const schedule = manifest()
      schedule.profiles.push({ ...creation, memoryCost: 19456, timeCost: 2 }, { ...bcrypt, cost: 10 })
      Object.assign(schedule.budgets, { maxProfileCount: 12, maxMemoryKiB: 19456,
        maxWorkKiBPasses: 360_000, maxConcurrentMemoryKiB: 38912, maxBcryptWork: 3120 })
      process.env.OM_PASSWORD_HASH = 'argon2id'
      process.env.OM_PASSWORD_VERIFY_SCHEDULE = JSON.stringify(schedule)
      setPasswordHasher(null)
      expect(await getPasswordHasher().verify('correct', await fixture(historical[2]))).toBe(true)
      expect(await getPasswordHasher().verify('wrong', await fixture(historical[2]))).toBe(false)
    } finally { process.env = previous }
  })
})

describe('scheduled startup and creation boundaries', () => {
  function smallConfig(algorithm: 'argon2id' | 'bcrypt' = 'argon2id'): PasswordHasherConfig {
    const argon2id = { memoryCost: 1024, timeCost: 1, parallelism: 1 }
    return {
      algorithm, bcryptCost: 4, argon2id, argon2LegacyVerify: true,
      verificationSchedule: {
        profiles: [{ algorithm: 'argon2id', version: 19, ...argon2id, saltLength: 16, outputLength: 32 }, bcrypt],
        budgets: { maxProfileCount: 2, maxMemoryKiB: 1024, maxWorkKiBPasses: 3072,
          maxBcryptWork: 48, maxSaltLength: 16, maxOutputLength: 32,
          maxConcurrentMemoryKiB: 1024, maxConcurrency: 1, maxQueue: 0 },
      },
    }
  }

  test.each(['throw', 'always-false', 'always-true'])('startup rejects a %s dummy verifier', async (failure) => {
    const hasher = createPasswordHasher(smallConfig(), { loadArgon2: async () => ({
      hash: native.hash,
      verify: async () => {
        if (failure === 'throw') throw new Error('[internal] synthetic verifier unavailable')
        return failure === 'always-true'
      },
    }) })
    expect(hasher.prepare).toBeDefined()
    await expect(hasher.prepare!()).rejects.toThrow()
  })

  test('native preparation validates positive and negative passwords then retains ordinary acceptance', async () => {
    const hasher = createPasswordHasher(smallConfig())
    await expect(hasher.prepare!()).resolves.toBeUndefined()
    const encoded = await hasher.hash('correct')
    expect(await hasher.verify('correct', encoded)).toBe(true)
    expect(await hasher.verify('wrong', encoded)).toBe(false)
  })

  test('scheduled bcrypt creation shares occupied admission and recovers after release', async () => {
    let release!: () => void
    let entered!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const started = new Promise<void>((resolve) => { entered = resolve })
    const hasher = createPasswordHasher(smallConfig('bcrypt'), { loadArgon2: async () => ({
      hash: native.hash,
      verify: async (encoded, password) => { entered(); await gate; return native.verify(encoded, password) },
    }) })
    const occupied = hasher.equalizeTiming('absent')
    await started
    try { await expect(hasher.hash('correct')).rejects.toBeInstanceOf(PasswordHasherBusyError) }
    finally { release(); await occupied }
    expect(await bcryptNative.compare('correct', await hasher.hash('correct'))).toBe(true)
  })

  test('cold verification plus eligible rehash stays within its accepted explicit work budget', async () => {
    const settings = smallConfig()
    let work = 0
    const hasher = createPasswordHasher(settings, { loadArgon2: async () => ({
      hash: async (password, options) => { work += options.memoryCost * options.timeCost; return native.hash(password, options) },
      verify: async (encoded, password) => {
        const options = native.parseOptions(encoded)
        work += options.memoryCost * options.timeCost
        return native.verify(encoded, password)
      },
    }) })
    const old = await bcryptNative.hash('correct', 4)
    expect(await hasher.verify('correct', old)).toBe(true)
    expect(hasher.needsRehash(old)).toBe(true)
    await hasher.hash('correct')
    expect(work).toBe(3072)
    expect(work).toBeLessThanOrEqual(settings.verificationSchedule!.budgets.maxWorkKiBPasses)
    settings.verificationSchedule!.budgets.maxWorkKiBPasses = 2048
    expect(() => createPasswordHasher(settings)).toThrow('operator budget')
  })
})
