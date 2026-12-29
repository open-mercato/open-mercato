import type { EntityManager } from '@mikro-orm/postgresql'
import { defaultSecurityModuleConfig } from '../../lib/security-config'
import type { MfaProviderRegistry } from '../../lib/mfa-provider-registry'
import type { MfaEnforcementService } from '../MfaEnforcementService'
import type { MfaService } from '../MfaService'
import { MfaVerificationService } from '../MfaVerificationService'

jest.mock('../../events', () => ({
  emitSecurityEvent: jest.fn().mockResolvedValue(undefined),
}))

const MAX_ATTEMPTS = defaultSecurityModuleConfig.mfa.maxAttempts
const CHALLENGE_ID = 'challenge-1'
const PRINCIPAL = { type: 'customer_user' as const, id: 'customer-1' }

type ChallengeRow = { id: string; attempts: number; verifiedAt: Date | null; methodType: string | null; expiresAt: Date }

function createHarness(options: { challenge?: Partial<ChallengeRow> | null; codeValid?: boolean } = {}) {
  const challenge: ChallengeRow | null = options.challenge === null
    ? null
    : {
      id: CHALLENGE_ID,
      attempts: 0,
      verifiedAt: null,
      methodType: null,
      expiresAt: new Date(Date.now() + 60_000),
      ...(options.challenge ?? {}),
    }
  const statements: string[] = []
  const transactionalEm = {
    execute: jest.fn(async (sql: string, params: unknown[]) => {
      statements.push(sql)
      if (sql.startsWith('SELECT id, attempts FROM mfa_challenges')) {
        const [id, , , now, maxAttempts] = params as [string, string, string, Date, number]
        if (!challenge || challenge.id !== id || challenge.verifiedAt || challenge.expiresAt <= now || challenge.attempts >= maxAttempts) {
          return []
        }
        return [{ id: challenge.id, attempts: challenge.attempts }]
      }
      if (sql.startsWith('UPDATE mfa_challenges SET attempts = ?, expires_at = ?') && challenge) {
        const [attempts, expiresAt] = params as [number, Date]
        challenge.attempts = attempts
        challenge.expiresAt = expiresAt
        return []
      }
      if (sql.startsWith('UPDATE mfa_challenges SET attempts = ?') && challenge) {
        challenge.attempts = params[0] as number
        return []
      }
      if (sql.startsWith('UPDATE mfa_challenges SET verified_at') && challenge) {
        challenge.verifiedAt = params[0] as Date
        challenge.methodType = params[1] as string
        return []
      }
      return []
    }),
  }
  let committed = false
  const connectionExecute = jest.fn(async () => [])
  const em = {
    transactional: jest.fn(async (callback: (tem: unknown) => Promise<unknown>) => {
      const result = await callback(transactionalEm)
      committed = true
      return result
    }),
    execute: connectionExecute,
    getConnection: () => ({ execute: connectionExecute }),
  }
  const mfaService = {
    claimRecoveryCode: jest.fn(async () => options.codeValid ?? true),
    emitRecoveryCodeUsed: jest.fn(async () => {
      expect(committed).toBe(true)
    }),
  }
  const service = new MfaVerificationService(
    em as unknown as EntityManager,
    {} as MfaProviderRegistry,
    mfaService as unknown as MfaService,
    {} as MfaEnforcementService,
    defaultSecurityModuleConfig,
  )
  return { service, challenge, transactionalEm, mfaService, statements, connectionExecute }
}

describe('MfaVerificationService.verifyRecoveryCodeForChallenge', () => {
  test('locks the challenge, consumes the code in the same transaction and marks the challenge verified', async () => {
    const harness = createHarness()

    await expect(harness.service.verifyRecoveryCodeForChallenge(CHALLENGE_ID, PRINCIPAL, 'AAAAA11111'))
      .resolves.toEqual({ status: 'verified' })

    expect(harness.statements[0]).toContain('FOR UPDATE')
    expect(harness.mfaService.claimRecoveryCode).toHaveBeenCalledWith(PRINCIPAL, 'AAAAA11111', harness.transactionalEm)
    expect(harness.challenge?.verifiedAt).toBeInstanceOf(Date)
    expect(harness.challenge?.methodType).toBe('recovery_code')
    expect(harness.mfaService.emitRecoveryCodeUsed).toHaveBeenCalledWith(PRINCIPAL)
  })

  test.each([
    ['already verified', { verifiedAt: new Date() }],
    ['expired', { expiresAt: new Date(Date.now() - 1000) }],
    ['exhausted', { attempts: MAX_ATTEMPTS }],
  ])('never consumes a recovery code when the challenge is %s', async (_label, overrides) => {
    const harness = createHarness({ challenge: overrides })

    await expect(harness.service.verifyRecoveryCodeForChallenge(CHALLENGE_ID, PRINCIPAL, 'AAAAA11111'))
      .resolves.toEqual({ status: 'gone' })

    expect(harness.mfaService.claimRecoveryCode).not.toHaveBeenCalled()
    expect(harness.mfaService.emitRecoveryCodeUsed).not.toHaveBeenCalled()
  })

  test('never consumes a recovery code when the challenge no longer exists', async () => {
    const harness = createHarness({ challenge: null })

    await expect(harness.service.verifyRecoveryCodeForChallenge(CHALLENGE_ID, PRINCIPAL, 'AAAAA11111'))
      .resolves.toEqual({ status: 'gone' })
    expect(harness.mfaService.claimRecoveryCode).not.toHaveBeenCalled()
  })

  test('counts an invalid code against the challenge attempts', async () => {
    const harness = createHarness({ codeValid: false })

    await expect(harness.service.verifyRecoveryCodeForChallenge(CHALLENGE_ID, PRINCIPAL, 'WRONGCODE1'))
      .resolves.toEqual({ status: 'invalid', attemptsRemaining: MAX_ATTEMPTS - 1 })

    expect(harness.challenge?.attempts).toBe(1)
    expect(harness.challenge?.verifiedAt).toBeNull()
    expect(harness.mfaService.emitRecoveryCodeUsed).not.toHaveBeenCalled()
  })

  test('expires the challenge when an invalid code reaches the attempt cap', async () => {
    const harness = createHarness({ codeValid: false, challenge: { attempts: MAX_ATTEMPTS - 1 } })

    await expect(harness.service.verifyRecoveryCodeForChallenge(CHALLENGE_ID, PRINCIPAL, 'WRONGCODE1'))
      .resolves.toEqual({ status: 'invalid', attemptsRemaining: 0 })

    expect(harness.challenge?.attempts).toBe(MAX_ATTEMPTS)
    expect(harness.challenge?.expiresAt.getTime()).toBeLessThanOrEqual(Date.now())
  })
})

describe('MfaVerificationService.releaseChallengeClaim', () => {
  test('clears the claim of the principal challenge only', async () => {
    const harness = createHarness()

    await harness.service.releaseChallengeClaim(CHALLENGE_ID, PRINCIPAL)

    expect(harness.connectionExecute).toHaveBeenCalledWith(
      'UPDATE mfa_challenges SET verified_at = NULL, method_type = NULL WHERE id = ? AND user_id = ? AND principal_type = ? AND verified_at IS NOT NULL',
      [CHALLENGE_ID, 'customer-1', 'customer_user'],
    )
  })
})
