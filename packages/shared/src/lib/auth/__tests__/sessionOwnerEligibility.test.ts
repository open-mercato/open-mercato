import type { EntityManager } from '@mikro-orm/postgresql'
import {
  isSessionOwnerEligibleByCheckers,
  registerSessionOwnerEligibilityChecker,
  resetSessionOwnerEligibilityCheckersForTests,
  unregisterSessionOwnerEligibilityChecker,
} from '../sessionOwnerEligibility'

const em = { name: 'eligibility-em' } as unknown as EntityManager
const scope = {
  userId: '11111111-1111-4111-8111-111111111111',
  tenantId: '22222222-2222-4222-8222-222222222222',
  organizationId: '33333333-3333-4333-8333-333333333333',
}

describe('sessionOwnerEligibility registry', () => {
  beforeEach(() => {
    resetSessionOwnerEligibilityCheckersForTests()
  })

  afterEach(() => {
    resetSessionOwnerEligibilityCheckersForTests()
  })

  it('returns true when no checkers are registered', async () => {
    await expect(isSessionOwnerEligibleByCheckers(em, scope)).resolves.toBe(true)
  })

  it('short-circuits and returns false as soon as a registered checker rejects', async () => {
    const first = jest.fn(async () => false)
    const second = jest.fn(async () => true)
    registerSessionOwnerEligibilityChecker('first', first)
    registerSessionOwnerEligibilityChecker('second', second)

    await expect(isSessionOwnerEligibleByCheckers(em, scope)).resolves.toBe(false)
    expect(first).toHaveBeenCalledWith(em, scope)
    expect(second).not.toHaveBeenCalled()
  })

  it('continues past passing checkers and rejects if a subsequent checker returns false', async () => {
    const first = jest.fn(async () => true)
    const second = jest.fn(async () => false)
    registerSessionOwnerEligibilityChecker('first', first)
    registerSessionOwnerEligibilityChecker('second', second)

    await expect(isSessionOwnerEligibleByCheckers(em, scope)).resolves.toBe(false)
    expect(first).toHaveBeenCalledWith(em, scope)
    expect(second).toHaveBeenCalledWith(em, scope)
  })

  it('replaces an existing checker with the same id and keeps stale disposers inert', async () => {
    const first = jest.fn(async () => true)
    const replacement = jest.fn(async () => false)
    const disposeFirst = registerSessionOwnerEligibilityChecker('sso', first)
    registerSessionOwnerEligibilityChecker('sso', replacement)

    disposeFirst()

    await expect(isSessionOwnerEligibleByCheckers(em, scope)).resolves.toBe(false)
    expect(first).not.toHaveBeenCalled()
    expect(replacement).toHaveBeenCalledWith(em, scope)

    unregisterSessionOwnerEligibilityChecker('sso')
    await expect(isSessionOwnerEligibleByCheckers(em, scope)).resolves.toBe(true)
  })

  it('propagates checker errors so callers stay fail-closed or retryable', async () => {
    const failure = new Error('[internal] db unavailable')
    registerSessionOwnerEligibilityChecker('sso', async () => {
      throw failure
    })

    await expect(isSessionOwnerEligibleByCheckers(em, scope)).rejects.toBe(failure)
  })
})
