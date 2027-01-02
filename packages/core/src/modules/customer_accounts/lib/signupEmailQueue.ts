import type { Queue } from '@open-mercato/queue'
import type { Locale } from '@open-mercato/shared/lib/i18n/config'

export const CUSTOMER_SIGNUP_EMAIL_QUEUE = 'customer-accounts-signup-email-delivery'
export const CUSTOMER_SIGNUP_EMAIL_WORKER_ID = 'customer_accounts:signup-email-delivery'
export const CUSTOMER_SIGNUP_EMAIL_CONCURRENCY = 5

/**
 * Background email jobs for portal self-signup (#14973).
 *
 * Payloads carry identifiers and trusted scope only — never plaintext email
 * addresses, display names, passwords, or raw verification tokens. The worker
 * loads the persisted `CustomerUser` row, verifies scope, mints the
 * verification token just before delivery (for `verification` jobs), and sends
 * the outbound message off the HTTP request path so signup response timing
 * does not depend on SMTP latency or account existence.
 */
export type CustomerSignupEmailJobPayload = {
  kind: 'verification' | 'existing-account'
  userId: string
  tenantId: string
  organizationId: string
  locale: Locale
}

type CustomerSignupEmailQueueProducer = Pick<Queue<CustomerSignupEmailJobPayload>, 'name' | 'enqueue'>

let signupEmailQueue: CustomerSignupEmailQueueProducer | null = null

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

export function isCustomerSignupEmailJobPayload(value: unknown): value is CustomerSignupEmailJobPayload {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Record<string, unknown>
  if (candidate.kind !== 'verification' && candidate.kind !== 'existing-account') return false
  return (
    isNonEmptyString(candidate.userId)
    && isNonEmptyString(candidate.tenantId)
    && isNonEmptyString(candidate.organizationId)
    && isNonEmptyString(candidate.locale)
  )
}

export async function getCustomerSignupEmailQueue(): Promise<CustomerSignupEmailQueueProducer> {
  if (signupEmailQueue) return signupEmailQueue
  const { createRoutedQueueProducer } = await import('@open-mercato/queue')
  signupEmailQueue ??= createRoutedQueueProducer<CustomerSignupEmailJobPayload>(
    CUSTOMER_SIGNUP_EMAIL_QUEUE,
    { concurrency: CUSTOMER_SIGNUP_EMAIL_CONCURRENCY },
  )
  return signupEmailQueue
}

export async function enqueueCustomerSignupEmail(
  payload: CustomerSignupEmailJobPayload,
): Promise<string> {
  const queue = await getCustomerSignupEmailQueue()
  return queue.enqueue(payload)
}

export function resetCustomerSignupEmailQueueForTests(): void {
  signupEmailQueue = null
}
