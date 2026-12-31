import { createHash, randomBytes } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { runWithFreshDatabaseExecutionContext } from '@open-mercato/shared/lib/db/runtime'
import { sendEmail } from '@open-mercato/shared/lib/email/send'
import { isEncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveEncryptionKeyId } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { runWithContainerWritePin } from '@open-mercato/shared/lib/encryption/writeKeyPin'
import { defaultLocale, locales, type Locale } from '@open-mercato/shared/lib/i18n/config'
import { getSupportedLocales } from '@open-mercato/shared/lib/i18n/locale-set'
import { loadDictionary } from '@open-mercato/shared/lib/i18n/server'
import { createFallbackTranslator } from '@open-mercato/shared/lib/i18n/translate'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { getSecurityEmailBaseUrl } from '@open-mercato/shared/lib/url'
import { OnboardingRequest } from '../data/entities'
import AdminNotificationEmail from '../emails/AdminNotificationEmail'
import ExistingAccountEmail from '../emails/ExistingAccountEmail'
import VerificationEmail from '../emails/VerificationEmail'
import { OnboardingService } from '../lib/service'
import { sanitizeOnboardingEmailText } from '../lib/email-safe-text'
import {
  isOnboardingSignupEmailJobPayload,
  type OnboardingSignupEmailJobPayload,
} from '../lib/signup-email-queue'
import { runOnboardingIdentity } from '../lib/tenant-continuation'

const logger = createLogger('onboarding').child({ component: 'signup-email-delivery' })
const ONBOARDING_REQUEST_KEY_ID = resolveEncryptionKeyId('onboarding:onboarding_request', 'system', null)

export const metadata: WorkerMeta = {
  queue: 'onboarding-signup-email',
  id: 'onboarding:signup-email-delivery',
  concurrency: 5,
}

type HandlerContext = JobContext & {
  resolve: <T = unknown>(name: string) => T
}

function resolveEmailLocale(rawLocale: string | null | undefined): Locale {
  if (rawLocale && locales.includes(rawLocale as Locale) && getSupportedLocales().includes(rawLocale as Locale)) {
    return rawLocale as Locale
  }
  return defaultLocale
}

function isRequestedAtMatch(stored: Date | null | undefined, requestedAtIso: string): boolean {
  if (!stored) return false
  return stored.getTime() === Date.parse(requestedAtIso)
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

function reportAndRethrow(
  error: unknown,
  fallbackCode: string,
  message: string,
  context: Record<string, unknown>,
): never {
  const encryptionUnavailable = isEncryptionUnavailableError(error)
  const code = encryptionUnavailable ? 'onboarding.signup_email_encryption_unavailable' : fallbackCode
  logger.error(message, { ...context, encryptionUnavailable, err: error })
  reportTelemetryError(error, { module: 'onboarding', code })
  throw error
}

async function handleExistingAccountNotice(
  payload: Extract<OnboardingSignupEmailJobPayload, { kind: 'existing-account-notice' }>,
  em: EntityManager,
): Promise<void> {
  const runScoped = <Result>(callback: () => Promise<Result>): Promise<Result> => {
    if (payload.tenantId !== null) {
      return runWithFreshDatabaseExecutionContext(
        {
          kind: 'tenant',
          tenantId: payload.tenantId,
          source: 'public-token',
          operation: 'onboarding-signup-email',
        },
        callback,
      )
    }
    return runOnboardingIdentity(callback)
  }

  try {
    await runScoped(async () => {
      const user = await findOneWithDecryption(
        em,
        User,
        {
          id: payload.userId,
          deletedAt: null,
          ...(payload.tenantId !== null ? { tenantId: payload.tenantId } : {}),
        },
        undefined,
        payload.tenantId !== null
          ? { tenantId: payload.tenantId, organizationId: payload.organizationId }
          : undefined,
      )
      if (!user) return

      const actualTenantId = user.tenantId ?? null
      const actualOrganizationId = user.organizationId ?? null
      if (actualTenantId !== payload.tenantId || actualOrganizationId !== payload.organizationId) {
        logger.warn('Skipping existing-account notice due to scope mismatch', {
          userId: payload.userId,
        })
        return
      }

      if (!user.email?.trim()) {
        logger.warn('Skipping existing-account notice: user email missing', {
          userId: payload.userId,
        })
        return
      }

      // Always render in the instance default locale: the submitter must never pick
      // the language that lands in an existing account owner's inbox.
      const baseUrl = getSecurityEmailBaseUrl()
      const translate = createFallbackTranslator(await loadDictionary(defaultLocale))
      const subject = translate('onboarding.existingAccountEmail.subject', 'About your Open Mercato account')
      const copy = {
        preview: translate(
          'onboarding.existingAccountEmail.preview',
          'Someone tried to create an Open Mercato workspace with this email address.',
        ),
        heading: translate('onboarding.existingAccountEmail.heading', 'You already have an account'),
        greeting: translate('onboarding.existingAccountEmail.greeting', 'Hello,'),
        body: translate(
          'onboarding.existingAccountEmail.body',
          'Someone just used this email address to start creating an Open Mercato workspace. This address already has an account, so we did not create a new one.',
        ),
        cta: translate('onboarding.existingAccountEmail.cta', 'Sign in'),
        ignore: translate(
          'onboarding.existingAccountEmail.ignore',
          "If this was you, sign in or reset your password. If it wasn't, you can safely ignore this message — nothing about your account has changed.",
        ),
        footer: translate('onboarding.existingAccountEmail.footer', 'Open Mercato · Onboarding service'),
      }

      await sendEmail({
        to: user.email,
        subject,
        react: ExistingAccountEmail({ loginUrl: `${baseUrl}/login`, copy }),
      })
    })
  } catch (error) {
    reportAndRethrow(
      error,
      'onboarding.existing_account_notice_email_failed',
      'Existing account notice email delivery failed',
      { userId: payload.userId },
    )
  }
}

async function handleVerificationEmail(
  payload: Extract<OnboardingSignupEmailJobPayload, { kind: 'verification' }>,
  em: EntityManager,
  ctx: HandlerContext,
): Promise<void> {
  const containerProxy = { resolve: ctx.resolve.bind(ctx) }
  try {
    await runOnboardingIdentity(() =>
      runWithContainerWritePin(containerProxy, ONBOARDING_REQUEST_KEY_ID, async () => {
        const service = new OnboardingService(em)
        const request = await service.findById(payload.requestId)
        const now = new Date()
        if (!request || request.deletedAt || request.status !== 'pending') return
        if (request.expiresAt <= now) return
        if (!isRequestedAtMatch(request.lastEmailSentAt, payload.requestedAt)) return

        const baseUrl = getSecurityEmailBaseUrl()
        const locale = resolveEmailLocale(payload.locale)
        const translate = createFallbackTranslator(await loadDictionary(locale))
        const marketingConsentText = request.marketingConsent === true
          ? translate('onboarding.email.marketingConsentYes', 'Marketing consent: Yes')
          : translate('onboarding.email.marketingConsentNo', 'Marketing consent: No')
        const subject = translate('onboarding.email.subject', 'Confirm your email to finish onboarding')
        const emailCopy = {
          preview: translate('onboarding.email.preview', 'Confirm your email to activate your Open Mercato workspace'),
          heading: translate('onboarding.email.heading', 'Welcome to Open Mercato'),
          // Never echo unverified submitter-supplied names or organization text into
          // outbound confirmation mail: an anonymous caller picks the recipient address.
          greeting: translate('onboarding.email.greeting', 'Hello,'),
          body: translate(
            'onboarding.email.body',
            'We just need to confirm your email address to finish setting up your Open Mercato workspace.',
          ),
          cta: translate('onboarding.email.cta', 'Confirm email & activate workspace'),
          expiry: translate(
            'onboarding.email.expiry',
            "The link will expire in 24 hours. If you didn't request this, you can safely ignore this message.",
          ),
          marketingConsent: marketingConsentText,
          footer: translate('onboarding.email.footer', 'Open Mercato · Onboarding service'),
        }

        // Mint the raw token only inside the worker so no usable verification link
        // ever sits on a plaintext queue. Compare-and-swap on the current tokenHash
        // and lastEmailSentAt keeps concurrent or superseded jobs from clobbering state.
        const token = randomBytes(32).toString('hex')
        const nextTokenHash = hashToken(token)
        const rotated = await em.nativeUpdate(
          OnboardingRequest,
          {
            id: request.id,
            status: 'pending',
            tokenHash: request.tokenHash,
            lastEmailSentAt: request.lastEmailSentAt,
            expiresAt: { $gt: now },
            deletedAt: null,
          },
          { tokenHash: nextTokenHash, updatedAt: now },
        )
        if (rotated === 0) return

        const verifyUrl = `${baseUrl}/api/onboarding/onboarding/verify?token=${token}`
        await sendEmail({
          to: request.email,
          subject,
          react: VerificationEmail({ verifyUrl, copy: emailCopy }),
        })
      }),
    )
  } catch (error) {
    reportAndRethrow(
      error,
      'onboarding.verification_email_failed',
      'Verification email delivery failed',
      { requestId: payload.requestId },
    )
  }
}

async function handleAdminNotificationEmail(
  payload: Extract<OnboardingSignupEmailJobPayload, { kind: 'admin-notification' }>,
  em: EntityManager,
  ctx: HandlerContext,
): Promise<void> {
  const adminEmail = process.env.ADMIN_EMAIL?.trim()
  if (!adminEmail) {
    logger.warn('ADMIN_EMAIL is unset; skipping self-service onboarding notification')
    return
  }

  const containerProxy = { resolve: ctx.resolve.bind(ctx) }
  try {
    await runOnboardingIdentity(() =>
      runWithContainerWritePin(containerProxy, ONBOARDING_REQUEST_KEY_ID, async () => {
        const service = new OnboardingService(em)
        const request = await service.findById(payload.requestId)
        if (!request || request.deletedAt) return
        if (!isRequestedAtMatch(request.lastEmailSentAt, payload.requestedAt)) return

        const locale = resolveEmailLocale(payload.locale)
        const translate = createFallbackTranslator(await loadDictionary(locale))
        const marketingConsentText = request.marketingConsent === true
          ? translate('onboarding.email.marketingConsentYes', 'Marketing consent: Yes')
          : translate('onboarding.email.marketingConsentNo', 'Marketing consent: No')
        const adminSubject = translate('onboarding.email.adminSubject', 'New self-service onboarding request')
        const safeFirstName = sanitizeOnboardingEmailText(request.firstName) ?? '-'
        const safeLastName = sanitizeOnboardingEmailText(request.lastName) ?? '-'
        const safeOrganizationName = sanitizeOnboardingEmailText(request.organizationName) ?? '-'
        const adminCopy = {
          preview: translate('onboarding.email.adminPreview', 'New onboarding request submitted'),
          heading: translate('onboarding.email.adminHeading', 'New onboarding request'),
          body: translate('onboarding.email.adminBody', '{firstName} {lastName} ({email}) submitted an onboarding request for {organizationName}.', {
            firstName: safeFirstName,
            lastName: safeLastName,
            email: request.email,
            organizationName: safeOrganizationName,
          }),
          marketingConsent: marketingConsentText,
          footer: translate('onboarding.email.adminFooter', 'You can review the tenant after verification is complete.'),
        }

        await sendEmail({
          to: adminEmail,
          subject: adminSubject,
          react: AdminNotificationEmail({ copy: adminCopy }),
        })
      }),
    )
  } catch (error) {
    reportAndRethrow(
      error,
      'onboarding.admin_email_failed',
      'Admin notification email delivery failed',
      { requestId: payload.requestId },
    )
  }
}

export default async function handle(
  job: QueuedJob<unknown>,
  ctx: HandlerContext,
): Promise<void> {
  if (!isOnboardingSignupEmailJobPayload(job.payload)) {
    logger.warn('Ignoring malformed onboarding signup email job payload', { jobId: job.id })
    return
  }

  const rawEm = ctx.resolve<EntityManager>('em')
  const em = typeof rawEm.fork === 'function' ? rawEm.fork() : rawEm

  switch (job.payload.kind) {
    case 'existing-account-notice':
      await handleExistingAccountNotice(job.payload, em)
      return
    case 'verification':
      await handleVerificationEmail(job.payload, em, ctx)
      return
    case 'admin-notification':
      await handleAdminNotificationEmail(job.payload, em, ctx)
      return
  }
}
