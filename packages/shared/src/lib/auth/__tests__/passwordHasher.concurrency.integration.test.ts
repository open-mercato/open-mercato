/** @jest-environment node */
import { monitorEventLoopDelay, performance } from 'node:perf_hooks'
import { hash as bcryptHash } from 'bcryptjs'
import { disposeDefaultBcryptWorkerPool } from '../bcryptWorker'
import {
  DEFAULT_ARGON2ID_PARAMS,
  DEFAULT_BCRYPT_COST,
  PasswordHasherBusyError,
  createPasswordHasher,
  isPasswordHasherBusyError,
} from '../passwordHasher'

describe('passwordHasher bcrypt worker concurrency integration', () => {
  afterAll(async () => {
    await disposeDefaultBcryptWorkerPool()
  })

  it('keeps the main event loop responsive during 10 parallel cost-10 sign-in and dummy checks', async () => {
    const storedHash = await bcryptHash('CorrectPassword#1', DEFAULT_BCRYPT_COST)
    const hasher = createPasswordHasher({
      algorithm: 'bcrypt',
      bcryptCost: DEFAULT_BCRYPT_COST,
      argon2id: { ...DEFAULT_ARGON2ID_PARAMS },
      argon2Limits: { maxConcurrency: 2, maxQueue: 64 },
    })
    // Warm up every worker slot in parallel so worker startup is not counted against event-loop lag.
    await expect(
      Promise.all(Array.from({ length: 2 }, () => hasher.verify('CorrectPassword#1', storedHash))),
    ).resolves.toEqual([true, true])

    const loopDelay = monitorEventLoopDelay({ resolution: 10 })
    loopDelay.enable()

    try {
      // Launch 10 parallel cost-10 sign-in checks (5 real hash verifies + 5 dummy timing-equalization checks).
      const loginChecks = Array.from({ length: 10 }, (_unused, index) => (
        index % 2 === 0
          ? hasher.verify('WrongPassword#1', storedHash)
          : hasher.equalizeTiming('WrongPassword#1').then(() => false)
      ))

      // Measure unrelated main-thread timer callbacks while bcrypt work runs in worker threads.
      const timerDriftMs: number[] = []
      for (let probe = 0; probe < 8; probe += 1) {
        const started = performance.now()
        await new Promise((resolve) => setTimeout(resolve, 10))
        timerDriftMs.push(performance.now() - started - 10)
      }

      const outcomes = await Promise.all(loginChecks)
      expect(outcomes).toEqual(Array(10).fill(false))

      // On the main thread, 10 parallel cost-10 bcrypt checks stall timers and unrelated requests by ~500ms+;
      // off-thread worker execution keeps main-thread timer drift and event-loop lag low.
      const maxTimerDriftMs = Math.max(...timerDriftMs)
      expect(maxTimerDriftMs).toBeLessThan(150)

      const maxEventLoopLagMs = loopDelay.max / 1e6
      expect(maxEventLoopLagMs).toBeLessThan(150)
    } finally {
      loopDelay.disable()
    }
  })

  it('bounds concurrent bcrypt checks, rejects queue overflow with PasswordHasherBusyError, and recovers', async () => {
    const storedHash = await bcryptHash('CorrectPassword#1', DEFAULT_BCRYPT_COST)
    const hasher = createPasswordHasher({
      algorithm: 'bcrypt',
      bcryptCost: DEFAULT_BCRYPT_COST,
      argon2id: { ...DEFAULT_ARGON2ID_PARAMS },
      argon2Limits: { maxConcurrency: 1, maxQueue: 1 },
    })

    // Fill 1 active slot + 1 queued slot, then overflow with verify(), equalizeTiming(), and hash().
    const active = hasher.verify('WrongPassword#1', storedHash)
    const queued = hasher.equalizeTiming('WrongPassword#2')
    const overflowVerify = hasher.verify('CorrectPassword#1', storedHash)
    const overflowDummy = hasher.equalizeTiming('WrongPassword#3')
    const overflowHash = hasher.hash('NewPassword#1')

    await expect(overflowVerify).rejects.toBeInstanceOf(PasswordHasherBusyError)
    await expect(overflowVerify.catch((error: unknown) => isPasswordHasherBusyError(error))).resolves.toBe(true)
    await expect(overflowDummy).rejects.toBeInstanceOf(PasswordHasherBusyError)
    await expect(overflowHash).rejects.toBeInstanceOf(PasswordHasherBusyError)

    await expect(active).resolves.toBe(false)
    await expect(queued).resolves.toBeUndefined()

    // After slots drain, existing password verification ($2a$, $2b$, $2y$) and new hashes succeed normally.
    await expect(hasher.verify('CorrectPassword#1', storedHash)).resolves.toBe(true)
    await expect(hasher.verify('CorrectPassword#1', storedHash.replace(/^\$2b\$/, '$2y$'))).resolves.toBe(true)
    const freshHash = await hasher.hash('AnotherPassword#2')
    await expect(hasher.verify('AnotherPassword#2', freshHash)).resolves.toBe(true)
  })
})
