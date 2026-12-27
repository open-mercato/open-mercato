import { hashForLookup } from '@open-mercato/shared/lib/encryption/aes'
import { sendEmail } from '@open-mercato/shared/lib/email/send'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import ExistingAccountEmail, { type ExistingAccountEmailCopy } from '../emails/ExistingAccountEmail'

const logger = createLogger('onboarding').child({ component: 'existing-account-notice' })

/**
 * Ten-minute anti-spam window on the existing-account notice, backed by a persisted
 * Postgres timestamp (`onboarding_existing_account_notices.last_notice_sent_at`).
 *
 * The duration and durability match `OnboardingService.createOrUpdateRequest`
 * (`OnboardingRequest.lastEmailSentAt`): shared across every replica and completely
 * independent of `RATE_LIMIT_ENABLED` / `RATE_LIMIT_STRATEGY`, so disabling rate limiting
 * or running multiple replicas under the default memory strategy cannot be used to mail-bomb
 * a registered address (#5692).
 *
 * Only the deterministic `email_hash` and timestamp are persisted — no plaintext email or
 * submitter-supplied fields ever land in this table.
 *
 * Failing closed when the persistence store is unavailable or errors is NOT an option here:
 * skipping the send would make the has-account branch answer 200 while the no-account branch
 * still answers 502 on an instance with broken mail delivery, which re-opens the enumeration
 * oracle (#5505) the uniform response shape closes. The window is a spam brake, never a
 * disclosure control, so DB lookup/write failures fail open and still attempt the send.
 */
export const EXISTING_ACCOUNT_NOTICE_WINDOW_MS = 10 * 60 * 1000

const CLAIM_NOTICE_WINDOW_SQL = `
  insert into "onboarding_existing_account_notices" ("email_hash", "last_notice_sent_at", "created_at", "updated_at")
  values (?, ?, ?, ?)
  on conflict ("email_hash") do update
  set "last_notice_sent_at" = excluded."last_notice_sent_at",
      "updated_at" = excluded."updated_at"
  where "onboarding_existing_account_notices"."last_notice_sent_at" is null
     or "onboarding_existing_account_notices"."last_notice_sent_at" <= ?
  returning "id", "last_notice_sent_at"
`

const RELEASE_NOTICE_WINDOW_SQL = `
  update "onboarding_existing_account_notices"
  set "last_notice_sent_at" = null,
      "updated_at" = ?
  where "email_hash" = ?
    and "last_notice_sent_at" = ?
`

export type ExistingAccountNoticeOutcome = 'sent' | 'throttled'

type SqlConnectionLike = {
  execute: (query: string, params?: unknown[], method?: 'all' | 'get' | 'run') => Promise<unknown>
}

type EntityManagerLike = {
  getConnection: () => SqlConnectionLike
}

type ContainerLike = { resolve: (name: string) => unknown }

export type SendExistingAccountNoticeArgs = {
  container: ContainerLike
  em?: EntityManagerLike
  email: string
  loginUrl: string
  subject: string
  copy: ExistingAccountEmailCopy
  /** Optional explicit clock for deterministic tests. */
  now?: Date
}

export type ExistingAccountNoticeWindowArgs = {
  container: ContainerLike
  em?: EntityManagerLike
  email: string
  /** Optional explicit clock for deterministic tests. */
  now?: Date
}

export type ExistingAccountNoticeClaimResult =
  | { outcome: 'throttled' }
  | { outcome: 'claimed'; claimedAt: Date; claimedInDb: true }
  | { outcome: 'fail-open'; claimedAt: Date; claimedInDb: false }

export type ReleaseExistingAccountNoticeWindowArgs = {
  container: ContainerLike
  em?: EntityManagerLike
  email: string
  claimedAt: Date
}

function resolveConnection(args: { container: ContainerLike; em?: EntityManagerLike }): SqlConnectionLike | null {
  let candidate: unknown = args.em
  if (!candidate) {
    try {
      candidate = args.container.resolve('em')
    } catch {
      return null
    }
  }
  if (!candidate || typeof candidate !== 'object') return null
  const maybeEm = candidate as Partial<EntityManagerLike>
  if (typeof maybeEm.getConnection !== 'function') return null
  try {
    const connection = maybeEm.getConnection()
    if (!connection || typeof connection !== 'object' || typeof connection.execute !== 'function') {
      return null
    }
    return connection
  } catch {
    return null
  }
}

export async function claimExistingAccountNoticeWindow(
  args: ExistingAccountNoticeWindowArgs,
): Promise<ExistingAccountNoticeClaimResult> {
  const emailHash = hashForLookup(args.email)
  const now = args.now ?? new Date()
  const cutoff = new Date(now.getTime() - EXISTING_ACCOUNT_NOTICE_WINDOW_MS)
  const connection = resolveConnection(args)

  if (!connection) {
    return { outcome: 'fail-open', claimedAt: now, claimedInDb: false }
  }

  try {
    const claimed = await connection.execute(
      CLAIM_NOTICE_WINDOW_SQL,
      [emailHash, now, now, now, cutoff],
      'all',
    )
    if (!Array.isArray(claimed) || claimed.length === 0) {
      return { outcome: 'throttled' }
    }
    return { outcome: 'claimed', claimedAt: now, claimedInDb: true }
  } catch (error) {
    // Fail open on DB throttle errors to preserve HTTP response parity (#5505).
    logger.warn('Existing account notice throttle store failed; failing open to preserve parity', {
      err: error,
    })
    try {
      getTelemetryRuntime()?.reportError(error, {
        module: 'onboarding',
        code: 'onboarding.existing_account_notice_throttle_failed',
      })
    } catch {
      // Never let telemetry failures break fail-open parity.
    }
    return { outcome: 'fail-open', claimedAt: now, claimedInDb: false }
  }
}

export async function releaseExistingAccountNoticeWindow(
  args: ReleaseExistingAccountNoticeWindowArgs,
): Promise<void> {
  const connection = resolveConnection(args)
  if (!connection) return
  const emailHash = hashForLookup(args.email)
  try {
    await connection.execute(RELEASE_NOTICE_WINDOW_SQL, [new Date(), emailHash, args.claimedAt], 'run')
  } catch (releaseError) {
    logger.warn('Failed to release existing account notice window after email delivery failure', {
      err: releaseError,
    })
    try {
      getTelemetryRuntime()?.reportError(releaseError, {
        module: 'onboarding',
        code: 'onboarding.existing_account_notice_release_failed',
      })
    } catch {
      // Never let telemetry failures mask the original email delivery error.
    }
  }
}

/**
 * Tell the address owner — out of band — that someone tried to create a workspace with an
 * email that already has an account. The HTTP caller never learns which branch ran, so the
 * copy carries nothing the submitter supplied (no name, no organization name) and the mail
 * is the only place the existing account is acknowledged.
 *
 * Throws whatever `sendEmail` throws so the caller can answer with the same 502 body the
 * verification-email branch already returns.
 */
export async function sendExistingAccountNotice(
  args: SendExistingAccountNoticeArgs,
): Promise<ExistingAccountNoticeOutcome> {
  const claim = await claimExistingAccountNoticeWindow(args)
  if (claim.outcome === 'throttled') {
    return 'throttled'
  }

  try {
    await sendEmail({
      to: args.email,
      subject: args.subject,
      react: ExistingAccountEmail({ loginUrl: args.loginUrl, copy: args.copy }),
    })
  } catch (error) {
    // Release the window the same way the verification branch clears `lastEmailSentAt` on a
    // failed send, so a retry behaves identically on both branches of a broken-mail instance.
    if (claim.claimedInDb) {
      await releaseExistingAccountNoticeWindow({
        container: args.container,
        em: args.em,
        email: args.email,
        claimedAt: claim.claimedAt,
      })
    }
    throw error
  }

  return 'sent'
}
