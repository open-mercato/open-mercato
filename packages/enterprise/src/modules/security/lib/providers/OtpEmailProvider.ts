import { randomBytes } from 'node:crypto'
import { limitOtpEmailSetup } from '../otp-email-setup-limit'
import { z } from 'zod'
import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import { badRequest, CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { sendEmail } from '@open-mercato/shared/lib/email/send'
import type {
  MfaMethodRecord,
  MfaProviderInterface,
  MfaProviderRuntimeContext,
  MfaProviderSetupResult,
  MfaProviderUser,
  MfaVerifyContext,
} from '../mfa-provider-interface'
import { generateOtpCode, hashOtpCode, verifyOtpCode } from '../otp'
import OtpCodeEmail from '../../emails/otp-code'
import type { SecurityModuleConfig } from '../security-config'
import { readSecurityModuleConfig } from '../security-config'

const MAX_SETUP_CONFIRM_ATTEMPTS = 5
export const EMAIL_OTP_SETUP_ATTEMPTS_EXHAUSTED_CODE = 'email_otp_setup_attempts_exhausted'

const setupPayloadSchema = z.object({
  email: z.string().email().optional(),
  label: z.string().min(1).max(100).optional(),
})

const confirmPayloadSchema = z.object({
  code: z.string().regex(/^\d{6}$/),
  label: z.string().min(1).max(100).optional(),
})

const verifyPayloadSchema = z.object({
  code: z.string().regex(/^\d{6}$/),
})

type PendingSetup = {
  userId: string
  email: string
  label?: string
  codeHash: string
  createdAt: number
  attempts: number
  verifying?: boolean
}

type PendingOtpChallenge = {
  userId: string
  codeHash: string
  createdAt: number
}

type OtpVerifyChallenge = {
  userId: string
  methodId: string
  codeHash: string
  createdAt: number
}

export class OtpEmailProvider implements MfaProviderInterface {
  readonly type = 'otp_email'
  readonly label = 'Email OTP'
  readonly icon = 'Mail'
  readonly allowMultiple = false
  readonly setupSchema = setupPayloadSchema
  readonly verifySchema = verifyPayloadSchema

  private readonly pendingSetups = new Map<string, PendingSetup>()
  private readonly pendingChallenges = new Map<string, PendingOtpChallenge>()

  constructor(
    private readonly securityConfig: SecurityModuleConfig = readSecurityModuleConfig(),
  ) {}

  resolveSetupPayload(user: MfaProviderUser, payload: unknown): unknown {
    const parsed = setupPayloadSchema.partial().parse(payload ?? {})
    if (parsed.email) {
      return parsed
    }

    const email = typeof user.email === 'string' ? user.email.trim() : ''
    if (email.length === 0) {
      throw new CrudHttpError(400, 'Unable to configure Email OTP without a destination email')
    }

    return {
      ...parsed,
      email,
    }
  }

  async setup(
    userId: string,
    payload: unknown,
    context?: MfaProviderRuntimeContext,
  ): Promise<MfaProviderSetupResult> {
    const activatePendingSetup = await this.prepareSetup(userId, payload, context)
    return activatePendingSetup()
  }

  async prepareSetup(
    userId: string,
    payload: unknown,
    context?: MfaProviderRuntimeContext,
  ): Promise<() => MfaProviderSetupResult> {
    const { email, label } = setupPayloadSchema.parse(payload ?? {})
    if (!email) throw new CrudHttpError(400, 'Unable to configure Email OTP without a destination email')
    await limitOtpEmailSetup(userId, email, context)
    const code = generateOtpCode()
    const codeHash = await hashOtpCode(code)
    const auth = context?.commandContext?.auth
    await sendEmail({
      to: email,
      tenantId: auth?.tenantId ?? undefined,
      organizationId: auth?.orgId ?? null,
      subject: this.securityConfig.otpEmail.subject,
      react: OtpCodeEmail({
        code,
        expiresInMinutes: Math.max(1, Math.ceil(this.securityConfig.otpEmail.setupTtlMs / (60 * 1000))),
      }),
    })
    const setupId = randomBytes(16).toString('hex')
    const createdAt = Date.now()
    return () => {
      this.cleanupExpiredSetups(Date.now())
      for (const [pendingId, pending] of this.pendingSetups) {
        if (pending.userId === userId) this.pendingSetups.delete(pendingId)
      }
      this.pendingSetups.set(setupId, { userId, email, label, codeHash, createdAt, attempts: 0 })
      return {
        setupId,
        clientData: {
          channel: 'email',
          emailHint: this.maskEmail(email),
          ...((process.env.NODE_ENV !== 'production' || parseBooleanWithDefault(process.env.OM_INTEGRATION_TEST, false)) && parseBooleanWithDefault(process.env.OM_TEST_MODE, false) ? { code } : {}),
        },
      }
    }
  }

  async confirmSetup(
    userId: string,
    setupId: string,
    payload: unknown,
  ): Promise<{ metadata: Record<string, unknown> }> {
    const parsed = confirmPayloadSchema.parse(payload ?? {})
    const pending = this.pendingSetups.get(setupId)
    if (!pending || pending.userId !== userId) {
      throw new CrudHttpError(404, 'Email OTP setup session not found')
    }
    if (Date.now() - pending.createdAt > this.securityConfig.otpEmail.setupTtlMs) {
      this.pendingSetups.delete(setupId)
      throw new CrudHttpError(400, 'Email OTP setup session expired')
    }
    if (pending.verifying) {
      throw new CrudHttpError(409, 'Email OTP setup verification is already in progress.')
    }
    pending.verifying = true
    pending.attempts += 1
    let valid: boolean
    try {
      valid = await verifyOtpCode(parsed.code, pending.codeHash)
    } finally {
      pending.verifying = false
    }
    if (!valid) {
      if (pending.attempts >= MAX_SETUP_CONFIRM_ATTEMPTS) {
        this.pendingSetups.delete(setupId)
        throw new CrudHttpError(429, {
          error: 'Too many failed email OTP verification attempts. Request a new code.',
          code: EMAIL_OTP_SETUP_ATTEMPTS_EXHAUSTED_CODE,
        })
      }
      throw badRequest('Invalid MFA verification code.')
    }
    if (this.pendingSetups.get(setupId) !== pending) {
      throw new CrudHttpError(404, 'Email OTP setup session not found')
    }
    this.pendingSetups.delete(setupId)
    const email = pending.email
    return {
      metadata: {
        email,
        label: parsed.label ?? pending.label ?? 'Email OTP',
      },
    }
  }

  async prepareChallenge(
    userId: string,
    method: MfaMethodRecord,
  ): Promise<{ clientData?: Record<string, unknown>; verifyContext?: MfaVerifyContext }> {
    if (method.userId !== userId) {
      throw new Error('MFA method does not belong to user')
    }
    const code = generateOtpCode()
    const codeHash = await hashOtpCode(code)
    const now = Date.now()
    this.cleanupExpiredChallenges(now)
    const challengeTtlMs = this.securityConfig.otpEmail.challengeTtlMs
    const challenge: OtpVerifyChallenge = {
      userId,
      methodId: method.id,
      codeHash,
      createdAt: now,
    }
    this.pendingChallenges.set(method.id, challenge)
    const emailValue = method.providerMetadata?.email
    const email = typeof emailValue === 'string' ? emailValue : undefined
    if (!email) {
      throw new Error('Email OTP method is missing a destination email address')
    }

    await sendEmail({
      to: email,
      subject: this.securityConfig.otpEmail.subject,
      tenantId: method.tenantId,
      organizationId: method.organizationId ?? null,
      react: OtpCodeEmail({
        code,
        expiresInMinutes: Math.max(1, Math.ceil(challengeTtlMs / (60 * 1000))),
      }),
    })

    const exposeCode = (process.env.NODE_ENV !== 'production' || parseBooleanWithDefault(process.env.OM_INTEGRATION_TEST, false)) && parseBooleanWithDefault(process.env.OM_TEST_MODE, false)
    return {
      clientData: {
        channel: 'email',
        emailHint: this.maskEmail(email),
        ...(exposeCode ? { code } : {}),
        expiresAt: new Date(now + challengeTtlMs).toISOString(),
      },
      verifyContext: {
        challenge,
      },
    }
  }

  async verify(
    userId: string,
    method: MfaMethodRecord,
    payload: unknown,
    context?: MfaVerifyContext,
  ): Promise<boolean> {
    const parsed = verifyPayloadSchema.parse(payload)
    if (method.userId !== userId) return false
    const challenge = this.readChallengeContext(context, userId, method.id)
      ?? this.pendingChallenges.get(method.id)
    if (!challenge || challenge.userId !== userId) return false
    if (Date.now() - challenge.createdAt > this.securityConfig.otpEmail.challengeTtlMs) {
      this.pendingChallenges.delete(method.id)
      return false
    }
    const valid = await verifyOtpCode(parsed.code, challenge.codeHash)
    if (valid) {
      this.pendingChallenges.delete(method.id)
    }
    return valid
  }

  private cleanupExpiredSetups(now: number): void {
    for (const [setupId, setup] of this.pendingSetups.entries()) {
      if (now - setup.createdAt > this.securityConfig.otpEmail.setupTtlMs) {
        this.pendingSetups.delete(setupId)
      }
    }
  }

  private cleanupExpiredChallenges(now: number): void {
    for (const [methodId, challenge] of this.pendingChallenges.entries()) {
      if (now - challenge.createdAt > this.securityConfig.otpEmail.challengeTtlMs) {
        this.pendingChallenges.delete(methodId)
      }
    }
  }

  private maskEmail(email?: string): string | undefined {
    if (!email) return undefined
    const [localPart, domain] = email.split('@')
    if (!localPart || !domain) return undefined
    if (localPart.length <= 2) return `${localPart[0] ?? '*'}*@${domain}`
    return `${localPart.slice(0, 2)}***@${domain}`
  }

  private readChallengeContext(
    context: MfaVerifyContext | undefined,
    userId: string,
    methodId: string,
  ): OtpVerifyChallenge | null {
    const challenge = context?.challenge
    if (!challenge || typeof challenge !== 'object') return null

    const challengeUserId = challenge.userId
    const challengeMethodId = challenge.methodId
    const challengeCodeHash = challenge.codeHash
    const challengeCreatedAt = challenge.createdAt

    if (
      typeof challengeUserId !== 'string' ||
      typeof challengeMethodId !== 'string' ||
      typeof challengeCodeHash !== 'string' ||
      typeof challengeCreatedAt !== 'number'
    ) {
      return null
    }

    if (challengeUserId !== userId || challengeMethodId !== methodId) {
      return null
    }

    return {
      userId: challengeUserId,
      methodId: challengeMethodId,
      codeHash: challengeCodeHash,
      createdAt: challengeCreatedAt,
    }
  }
}

export default OtpEmailProvider
