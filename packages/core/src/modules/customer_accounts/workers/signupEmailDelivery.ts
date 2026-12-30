import type { EntityManager } from '@mikro-orm/postgresql'
import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { isEncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { CustomerUser } from '@open-mercato/core/modules/customer_accounts/data/entities'
import type { CustomerTokenService } from '@open-mercato/core/modules/customer_accounts/services/customerTokenService'
import { signupExpiryCutoff } from '@open-mercato/core/modules/customer_accounts/lib/pendingSignup'
import {
  sendCustomerExistingAccountEmail,
  sendCustomerSignupVerificationEmail,
} from '@open-mercato/core/modules/customer_accounts/lib/signupEmails'
import {
  CUSTOMER_SIGNUP_EMAIL_CONCURRENCY,
  CUSTOMER_SIGNUP_EMAIL_QUEUE,
  CUSTOMER_SIGNUP_EMAIL_WORKER_ID,
  isCustomerSignupEmailJobPayload,
} from '@open-mercato/core/modules/customer_accounts/lib/signupEmailQueue'

const logger = createLogger('customer_accounts').child({ component: 'signup-email-delivery' })

type HandlerContext = JobContext & {
  resolve: <T = unknown>(name: string) => T
  container?: AppContainer
}

export const metadata: WorkerMeta = {
  queue: CUSTOMER_SIGNUP_EMAIL_QUEUE,
  id: CUSTOMER_SIGNUP_EMAIL_WORKER_ID,
  concurrency: CUSTOMER_SIGNUP_EMAIL_CONCURRENCY,
}

export default async function handle(
  job: QueuedJob<unknown>,
  ctx: HandlerContext,
): Promise<void> {
  if (!isCustomerSignupEmailJobPayload(job.payload)) {
    logger.warn('Ignoring malformed customer signup email job payload', { jobId: job.id })
    return
  }

  const { kind, userId, tenantId, organizationId, locale } = job.payload
  const container = (ctx.container ?? { resolve: ctx.resolve.bind(ctx) }) as AppContainer
  const em = container.resolve<EntityManager>('em')

  try {
    const user = await findOneWithDecryption(
      em,
      CustomerUser,
      { id: userId, tenantId, organizationId, deletedAt: null },
      undefined,
      { tenantId, organizationId },
    )
    if (!user) return

    if (user.tenantId !== tenantId || user.organizationId !== organizationId) {
      logger.warn('Skipping customer signup email due to scope mismatch', { userId, kind })
      return
    }
    if (!user.email?.trim()) {
      logger.warn('Skipping customer signup email: user email missing', { userId, kind })
      return
    }

    if (kind === 'existing-account') {
      await sendCustomerExistingAccountEmail({
        container,
        em,
        tenantId,
        organizationId: user.organizationId,
        email: user.email,
      })
      return
    }

    if (!user.isActive || user.emailVerifiedAt || user.lastLoginAt || user.sessionsRevokedAt) return
    if (user.createdAt <= signupExpiryCutoff(new Date())) return

    const customerTokenService = container.resolve<CustomerTokenService>('customerTokenService')
    const verificationToken = await customerTokenService.createEmailVerification(
      user.id,
      tenantId,
      user.createdAt,
      undefined,
      { replaceUnused: true },
    )

    await sendCustomerSignupVerificationEmail({
      container,
      em,
      tenantId,
      organizationId: user.organizationId,
      email: user.email,
      verificationToken,
      locale,
    })
  } catch (error) {
    const encryptionUnavailable = isEncryptionUnavailableError(error)
    const code = encryptionUnavailable
      ? 'customer_accounts.signup_email_encryption_unavailable'
      : kind === 'existing-account'
        ? 'customer_accounts.signup_existing_account_email_failed'
        : 'customer_accounts.signup_verification_email_failed'
    logger.error(
      kind === 'existing-account' ? 'Existing-account email delivery failed' : 'Verification email delivery failed',
      { userId, kind, encryptionUnavailable, err: error },
    )
    reportTelemetryError(error, { module: 'customer_accounts', code })
    // Rethrow so the queue retries delivery.
    throw error
  }
}
