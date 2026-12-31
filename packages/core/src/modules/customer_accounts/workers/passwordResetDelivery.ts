import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { organizationEventScope } from '@open-mercato/shared/lib/events/organization-scope'
import { CustomerUserService } from '@open-mercato/core/modules/customer_accounts/services/customerUserService'
import { CustomerTokenService } from '@open-mercato/core/modules/customer_accounts/services/customerTokenService'
import { sendCustomerPasswordResetEmail } from '@open-mercato/core/modules/customer_accounts/lib/authLinkEmails'
import { consumeCustomerAuthLinkEmailBudget } from '@open-mercato/core/modules/customer_accounts/lib/authLinkEmailBudget'
import { PASSWORD_RESET_DELIVERY_QUEUE, type AuthLinkDeliveryJobPayload } from '@open-mercato/core/modules/customer_accounts/lib/authLinkQueue'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'

const logger = createLogger('customer_accounts').child({ component: 'password-reset-delivery' })

type HandlerContext = JobContext & {
  resolve: <T = unknown>(name: string) => T
}

export const metadata: WorkerMeta = {
  queue: PASSWORD_RESET_DELIVERY_QUEUE,
  id: 'customer_accounts:password-reset-delivery',
  concurrency: 5,
}

export default async function handle(
  job: QueuedJob<AuthLinkDeliveryJobPayload>,
  _ctx: HandlerContext,
): Promise<void> {
  const { email, tenantId, locale } = job.payload
  const container = await createRequestContainer()
  const customerUserService = container.resolve('customerUserService') as CustomerUserService
  const customerTokenService = container.resolve('customerTokenService') as CustomerTokenService

  const user = await customerUserService.findByEmail(email, tenantId)
  if (!user) return

  const budgetAllowed = await consumeCustomerAuthLinkEmailBudget(container, 'password-reset', {
    email,
    tenantId,
  })
  if (!budgetAllowed) {
    logger.warn?.('Customer password reset email budget exhausted', {
      code: 'customer_accounts.password_reset_email_budget_exhausted',
      tenantId,
    })
    return
  }

  const rawToken = await customerTokenService.createPasswordReset(user.id, tenantId)

  try {
    await sendCustomerPasswordResetEmail({
      container,
      tenantId,
      organizationId: user.organizationId,
      email: user.email,
      rawToken,
      locale,
    })
  } catch (error) {
    logger.error('Password reset email failed', { err: error })
    getTelemetryRuntime()?.reportError(error, { module: 'customer_accounts', code: 'customer_accounts.password_reset_email_failed' })
    // Rethrow so the queue retries delivery; the retry mints a fresh link and retires this one.
    throw error
  }

  await import('@open-mercato/core/modules/customer_accounts/events').then(({ emitCustomerAccountsEvent }) =>
    emitCustomerAccountsEvent('customer_accounts.password_reset.requested', {
      userId: user.id,
      tenantId,
    }, organizationEventScope(user))
  ).catch((error) => {
    logger.error('Password reset requested event failed', { err: error })
    getTelemetryRuntime()?.reportError(error, { module: 'customer_accounts', code: 'customer_accounts.password_reset_event_failed' })
  })
}
