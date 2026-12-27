import type { Queue } from '@open-mercato/queue'
import type { Locale } from '@open-mercato/shared/lib/i18n/config'

export const ONBOARDING_SIGNUP_EMAIL_QUEUE = 'onboarding-signup-email'
export const ONBOARDING_SIGNUP_EMAIL_WORKER_ID = 'onboarding:signup-email-delivery'
export const ONBOARDING_SIGNUP_EMAIL_CONCURRENCY = 5

/**
 * Background jobs for public signup outbound mail (#5693).
 *
 * Payloads carry identifiers and trusted scope only — never plaintext email addresses,
 * passwords, submitter-supplied profile fields, or raw verification tokens. The worker
 * loads the persisted rows, enforces scope matching, and mints verification tokens just
 * before delivery.
 */
export type OnboardingSignupEmailJobPayload =
  | {
      kind: 'existing-account-notice'
      userId: string
      tenantId: string | null
      organizationId: string | null
      requestedAt: string
    }
  | {
      kind: 'verification'
      requestId: string
      locale: Locale
      requestedAt: string
    }
  | {
      kind: 'admin-notification'
      requestId: string
      locale: Locale
      requestedAt: string
    }

type OnboardingSignupEmailQueueProducer = Pick<Queue<OnboardingSignupEmailJobPayload>, 'name' | 'enqueue'>

let signupEmailQueue: OnboardingSignupEmailQueueProducer | null = null

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string'
}

function isValidIsoTimestamp(value: unknown): value is string {
  return isNonEmptyString(value) && Number.isFinite(Date.parse(value))
}

export function isOnboardingSignupEmailJobPayload(value: unknown): value is OnboardingSignupEmailJobPayload {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Record<string, unknown>
  if (!isValidIsoTimestamp(candidate.requestedAt)) return false

  switch (candidate.kind) {
    case 'existing-account-notice':
      return (
        isNonEmptyString(candidate.userId)
        && isNullableString(candidate.tenantId)
        && isNullableString(candidate.organizationId)
      )
    case 'verification':
    case 'admin-notification':
      return isNonEmptyString(candidate.requestId) && isNonEmptyString(candidate.locale)
    default:
      return false
  }
}

export async function getOnboardingSignupEmailQueue(): Promise<OnboardingSignupEmailQueueProducer> {
  if (signupEmailQueue) return signupEmailQueue
  const { createRoutedQueueProducer } = await import('@open-mercato/queue')
  signupEmailQueue ??= createRoutedQueueProducer<OnboardingSignupEmailJobPayload>(
    ONBOARDING_SIGNUP_EMAIL_QUEUE,
    { concurrency: ONBOARDING_SIGNUP_EMAIL_CONCURRENCY },
  )
  return signupEmailQueue
}

export async function enqueueOnboardingSignupEmail(
  payload: OnboardingSignupEmailJobPayload,
): Promise<string> {
  const queue = await getOnboardingSignupEmailQueue()
  return queue.enqueue(payload)
}

export function resetOnboardingSignupEmailQueueForTests(): void {
  signupEmailQueue = null
}
