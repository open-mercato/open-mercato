/** @jest-environment node */
// Regression: timing-based account enumeration via the login password check (issue #2242).
// verifyPassword MUST run a bcrypt comparison on every path — including the
// missing-user and no-password-hash cases — so a failed login spends the same
// CPU time regardless of whether the account exists.
<<<<<<< HEAD
=======
import { createPasswordHasher, setPasswordHasher } from '@open-mercato/shared/lib/auth/passwordHasher'
>>>>>>> acd6fa07a0 (fix(auth): run bcrypt password checks in worker pool behind concurrency limit (#13968) (#14574))
import { AuthService } from '@open-mercato/core/modules/auth/services/authService'

const mockCompare = jest.fn()
const mockHash = jest.fn(async () => 'hashed')

describe('AuthService.verifyPassword timing-safe (issue #2242)', () => {
  beforeEach(() => {
    mockCompare.mockReset()
<<<<<<< HEAD
=======
    mockHash.mockReset().mockResolvedValue('hashed')
    setPasswordHasher(createPasswordHasher(undefined, {
      bcrypt: {
        compare: (...args) => mockCompare(...args),
        hash: (...args) => mockHash(...args),
      },
    }))
  })

  afterEach(() => {
    setPasswordHasher(null)
>>>>>>> acd6fa07a0 (fix(auth): run bcrypt password checks in worker pool behind concurrency limit (#13968) (#14574))
  })

  it('runs a bcrypt comparison against a fixed dummy hash when the user is null', async () => {
    mockCompare.mockResolvedValue(false)
    const svc = new AuthService({} as any)
    const ok = await svc.verifyPassword(null, 'secret')
    expect(ok).toBe(false)
    expect(mockCompare).toHaveBeenCalledTimes(1)
    expect(mockCompare.mock.calls[0][0]).toBe('secret')
    expect(mockCompare.mock.calls[0][1]).toMatch(/^\$2[aby]\$/)
  })

  it('runs a bcrypt comparison even when the user has no password hash', async () => {
    mockCompare.mockResolvedValue(false)
    const svc = new AuthService({} as any)
    const ok = await svc.verifyPassword({ passwordHash: null } as any, 'secret')
    expect(ok).toBe(false)
    expect(mockCompare).toHaveBeenCalledTimes(1)
  })

  it('never authenticates a user without a hash even if the dummy comparison resolves true', async () => {
    mockCompare.mockResolvedValue(true)
    const svc = new AuthService({} as any)
    await expect(svc.verifyPassword(null, 'secret')).resolves.toBe(false)
    await expect(svc.verifyPassword({ passwordHash: null } as any, 'secret')).resolves.toBe(false)
  })

  it('compares against the real hash and returns true on a match', async () => {
    mockCompare.mockResolvedValue(true)
    const svc = new AuthService({} as any)
    const ok = await svc.verifyPassword({ passwordHash: 'real-hash' } as any, 'secret')
    expect(ok).toBe(true)
    expect(mockCompare).toHaveBeenCalledWith('secret', 'real-hash')
  })
})
