import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CommunicationChannel } from '../data/entities'
import type { ChannelAdapter } from './adapter'
import { syncState } from './channel-state-write'
import {
  ChannelRevocationInProgressError,
  withChannelConnectionLockFenced,
} from './credential-revocation-fence'
import { bumpChannelLifecycleGeneration } from './lifecycle-generation'
import { isUniqueViolation } from './pg-errors'

export { ChannelRevocationInProgressError }

/**
 * Default poll cadence (seconds) for a polling-only channel — one whose adapter
 * declares `realtimePush: false`. Push-capable channels use `null` (push-driven,
 * no fixed poll). Shared so push teardown restores the same cadence connect uses.
 */
export const POLLING_ONLY_DEFAULT_INTERVAL_SECONDS = 300

/**
 * Thrown by {@link createConnectedChannelRow} when the same mailbox
 * (`externalIdentifier`) is already connected for this user via a DIFFERENT
 * provider. Both channels would poll the same inbox, and the per-channel
 * `(channel_id, external_message_id)` dedup cannot dedupe the same email across
 * channels — so every message would be ingested (and threaded) twice.
 */
export class MailboxAlreadyConnectedError extends Error {
  readonly externalIdentifier: string
  readonly existingProviderKey: string
  constructor(externalIdentifier: string, existingProviderKey: string) {
    super(`Mailbox ${externalIdentifier} is already connected via ${existingProviderKey}`)
    this.name = 'MailboxAlreadyConnectedError'
    this.externalIdentifier = externalIdentifier
    this.existingProviderKey = existingProviderKey
  }
}

/**
 * Thrown when an OAuth connect or reconnect returns a provider account subject
 * that does not match the bound channel's immutable provider subject.
 */
export class ChannelSubjectMismatchError extends Error {
  constructor(message = 'Authorized provider account does not match the target channel') {
    super(message)
    this.name = 'ChannelSubjectMismatchError'
  }
}

/**
 * Thrown when a reconnect targets a channel that no longer exists or fails
 * ownership, provider, or organization binding checks.
 */
export class ReconnectTargetInvalidError extends Error {
  constructor(message = 'Reconnect target channel is invalid or unavailable') {
    super(message)
    this.name = 'ReconnectTargetInvalidError'
  }
}

function normalizeProviderSubject(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function readStoredProviderSubject(channelState: Record<string, unknown> | null | undefined): string | null {
  if (!channelState || typeof channelState !== 'object') return null
  return normalizeProviderSubject(channelState.providerSubject)
}

export interface CreateConnectedChannelRowArgs {
  em: EntityManager
  adapter: Pick<ChannelAdapter, 'channelType' | 'capabilities'>
  providerKey: string
  displayName: string
  externalIdentifier: string | null
  credentialsRefId: string | null
  /**
   * Stores the credentials of the row this connect resolved to and returns the
   * `credentialsRef` for it (`null` on failure). Called after the target row is
   * known, so one channel never writes another's credentials. Overrides
   * `credentialsRefId`.
   */
  persistCredentials?: (target: { channelId: string; organizationId: string | null; em: EntityManager }) => Promise<string | null>
  /** Connecting user, or `null` for a tenant-wide channel (push: FCM/APNs/Expo). */
  userId: string | null
  scope: { tenantId: string; organizationId: string | null }
  /**
   * Explicit poll-interval override (seconds). When omitted, it is derived from
   * the adapter's push capability (push-capable → null, polling-only → 300).
   */
  pollIntervalSeconds?: number | null
  /**
   * The identifier was reported by the adapter itself (not sniffed from the
   * credential bag). The newest identifier-less row for this provider, user,
   * and organization is adopted when no row matches the identifier.
   */
  adoptUnidentifiedChannel?: boolean
  /**
   * Cursor the adapter read at connect time. Stored only when credentials are
   * available and the row has no `channelState`; an existing cursor wins.
   */
  initialChannelState?: Record<string, unknown>
  /**
   * Immutable provider-issued subject (e.g. OIDC `sub`) persisted in
   * `channelState.providerSubject` so reconnects and re-authorizations match
   * by provider subject rather than display email alone.
   */
  providerSubject?: string | null
  /**
   * Optional channel id bound server-side to an OAuth reconnect flow. When set,
   * the flow MUST update this exact owned row and reject any subject mismatch
   * before persisting credentials.
   */
  reconnectChannelId?: string | null
}

/**
 * Create + persist a `CommunicationChannel` row for a connect flow. `userId` is
 * the connecting user for per-user channels (Gmail/IMAP) or `null` for tenant-wide
 * channels (push: FCM/APNs/Expo). Shared by the credential-connect command and the
 * OAuth callback so both entry points use one channel-shape implementation instead
 * of duplicating `em.create`.
 *
 * When credentials could not be persisted (`credentialsRefId === null`) the row
 * is created in `requires_reauth` + `isActive=false` so workers don't poll a
 * credential-less channel; the user reconnects to recover.
 *
 * The reads and writes run in one transaction under the owner's connection lock
 * (`channelConnectionLockKey`), which delete undo takes as well, so connects of
 * one owner run one at a time and never interleave with a restore. The returned
 * row belongs to that committed transaction's EntityManager, not to `args.em`.
 */
export async function createConnectedChannelRow(
  args: CreateConnectedChannelRowArgs,
): Promise<CommunicationChannel> {
  const connect = () =>
    withChannelConnectionLockFenced(
      args.em,
      {
        tenantId: args.scope.tenantId,
        userId: args.userId,
        providerKey: args.providerKey,
        externalIdentifier: args.externalIdentifier,
      },
      (txEm) => connectChannelRow({ ...args, em: txEm }),
    )
  try {
    return await connect()
  } catch (err) {
    // A writer outside the lock (seeding) took the heal key first and the
    // partial unique index rejected our insert, rolling the transaction back.
    // Run the connect again: the heal lookup now finds that row and updates it.
    const hasHealKey = (args.adapter.channelType === 'push' && args.userId === null) || Boolean(args.externalIdentifier)
    if (!isUniqueViolation(err) || !hasHealKey) throw err
    return connect()
  }
}

async function connectChannelRow(args: CreateConnectedChannelRowArgs): Promise<CommunicationChannel> {
  const { em, adapter, providerKey, displayName, externalIdentifier, userId, scope } = args
  const resolveCredentialsRef = async (channelId: string, organizationId: string | null) =>
    args.persistCredentials ? args.persistCredentials({ channelId, organizationId, em }) : args.credentialsRefId

  // A tenant-wide push channel (FCM/APNs/Expo, `user_id = NULL`) is a mailbox-less channel keyed on
  // (tenant, provider, channel_type='push', user_id NULL), enforced by
  // `communication_channels_tenant_push_provider_uq`. Push credential schemas are `.passthrough()`, so a
  // stray `email`/`username`/`fromAddress` key can leak through the connect command as an
  // `externalIdentifier`. Left in place it would send a push reconnect down the mailbox dedup branch
  // below — which never matches the existing push row — so the INSERT hits the tenant-push unique index,
  // and the mailbox recovery filter can't find the winner ⇒ an unrecoverable 500. Drop the stray
  // identifier for tenant-wide push so the guard, the dedup key, and the stored row all stay consistent
  // with that index.
  const isTenantWidePush = adapter.channelType === 'push' && userId === null
  const effectiveExternalIdentifier = isTenantWidePush ? null : externalIdentifier
  const incomingProviderSubject = isTenantWidePush ? null : normalizeProviderSubject(args.providerSubject)
  const reconnectChannelId = isTenantWidePush ? null : (args.reconnectChannelId ?? null)
  const pollIntervalSeconds =
    args.pollIntervalSeconds !== undefined
      ? args.pollIntervalSeconds
      : adapter.capabilities?.realtimePush === false
        ? POLLING_ONLY_DEFAULT_INTERVAL_SECONDS
        : null
  const dscope = { tenantId: scope.tenantId, organizationId: scope.organizationId ?? null }

  // Cross-provider duplicate guard: the same mailbox must not be connected via
  // two providers for one user. Both channels would poll the same inbox, and the
  // per-channel `(channel_id, external_message_id)` dedup cannot dedupe the same
  // email across channels — so every message would be ingested (and threaded)
  // twice. Reconnecting the SAME provider/mailbox is fine (healed below); this
  // only blocks a DIFFERENT provider for an already-connected address.
  if (effectiveExternalIdentifier) {
    const normalized = effectiveExternalIdentifier.toLowerCase()
    const userChannels = (await findWithDecryption(
      em,
      CommunicationChannel,
      { tenantId: scope.tenantId, userId, channelType: adapter.channelType, deletedAt: null },
      undefined,
      dscope,
    )) as CommunicationChannel[]
    const conflict = userChannels.find(
      (existing) =>
        (existing.channelType ?? adapter.channelType) === adapter.channelType &&
        existing.providerKey !== providerKey &&
        typeof existing.externalIdentifier === 'string' &&
        existing.externalIdentifier.toLowerCase() === normalized,
    )
    if (conflict) {
      throw new MailboxAlreadyConnectedError(effectiveExternalIdentifier, conflict.providerKey)
    }
  }

  // Heal-on-reconnect dedup key. Two shapes:
  //  - mailbox channels (Gmail/IMAP): keyed on (tenant, user, provider, mailbox);
  //    only rows with a known `externalIdentifier` participate.
  //  - tenant-wide push channels (FCM/APNs/Expo): no mailbox, `user_id = NULL`, so
  //    keyed on (tenant, provider, channel_type='push', user_id NULL). Without this
  //    every admin reconnect would insert a duplicate (fan-out takes the oldest per
  //    provider, so duplicates are silent noise + a concurrent-connect race).
  // `null` ⇒ no dedup key (identifier-less non-push channel): healed below by
  // (owner, provider, organization) instead.
  const dedupeFilter = isTenantWidePush
    ? {
        tenantId: scope.tenantId,
        userId: null,
        providerKey,
        channelType: 'push',
        deletedAt: null,
      }
    : effectiveExternalIdentifier
      ? {
          tenantId: scope.tenantId,
          userId,
          providerKey,
          externalIdentifier: effectiveExternalIdentifier,
          deletedAt: null,
        }
      : null

  // Heal-on-reconnect: a channel for the same dedup key already exists when the
  // user re-runs OAuth / reconnects after a `requires_reauth`, or an admin
  // re-submits a tenant push provider's credentials. Update it in place rather
  // than inserting a duplicate row — a duplicate would stay `isActive` and keep
  // polling + re-emitting reauth banners, and register a second competing push
  // subscription. Backed by the partial unique indexes
  // `communication_channels_user_provider_external_uq` (mailbox) and
  // `communication_channels_tenant_push_provider_uq` (tenant push).
  const applyConnectionState = (target: CommunicationChannel, credentialsRefId: string | null): void => {
    const credentialsAvailable = credentialsRefId !== null
    target.channelType = adapter.channelType
    target.displayName = displayName
    target.externalIdentifier = effectiveExternalIdentifier ?? null
    target.capabilities = adapter.capabilities as unknown as Record<string, unknown>
    target.pollIntervalSeconds = pollIntervalSeconds
    target.lastError = credentialsAvailable ? null : 'credentials_persist_failed'
    target.connectedAt = new Date()
    bumpChannelLifecycleGeneration(
      target,
      {
        credentialsRef: credentialsRefId,
        isActive: credentialsAvailable,
        status: credentialsAvailable ? 'connected' : 'requires_reauth',
      },
      { force: true },
    )
    if (credentialsAvailable && args.initialChannelState && Object.keys(syncState(target.channelState)).length === 0) {
      target.channelState = { ...target.channelState, ...args.initialChannelState }
    }
    if (incomingProviderSubject) {
      target.channelState = { ...(target.channelState ?? {}), providerSubject: incomingProviderSubject }
    }
  }

  // Server-bound reconnect: validate target ownership, provider, organization,
  // and provider subject BEFORE persisting credentials so a wrong account can
  // never overwrite an existing channel or its tokens.
  if (reconnectChannelId) {
    const target = await findOneWithDecryption(
      em,
      CommunicationChannel,
      {
        id: reconnectChannelId,
        tenantId: scope.tenantId,
        deletedAt: null,
      },
      undefined,
      dscope,
    )
    if (
      !target ||
      target.userId !== userId ||
      target.providerKey !== providerKey ||
      (target.organizationId ?? null) !== (scope.organizationId ?? null)
    ) {
      throw new ReconnectTargetInvalidError()
    }
    const storedSubject = readStoredProviderSubject(target.channelState)
    if (storedSubject) {
      if (!incomingProviderSubject || incomingProviderSubject !== storedSubject) {
        throw new ChannelSubjectMismatchError()
      }
    } else if (target.externalIdentifier) {
      if (
        !effectiveExternalIdentifier ||
        target.externalIdentifier.toLowerCase() !== effectiveExternalIdentifier.toLowerCase()
      ) {
        throw new ChannelSubjectMismatchError()
      }
    }
    applyConnectionState(target, await resolveCredentialsRef(target.id, target.organizationId ?? null))
    await em.flush()
    return target
  }

  // Provider-subject reuse: when an immutable provider subject is supplied,
  // match an existing row for this (tenant, user, provider) by subject first
  // so re-authorizing the same account reuses its exact channel even across
  // email changes, and refuse to match a different subject by display email alone.
  if (incomingProviderSubject && !isTenantWidePush) {
    const providerRows = (await findWithDecryption(
      em,
      CommunicationChannel,
      {
        tenantId: scope.tenantId,
        userId,
        providerKey,
        deletedAt: null,
      },
      undefined,
      dscope,
    )) as CommunicationChannel[]
    const subjectMatch = providerRows.find(
      (row) => readStoredProviderSubject(row.channelState) === incomingProviderSubject,
    )
    if (subjectMatch) {
      applyConnectionState(
        subjectMatch,
        await resolveCredentialsRef(subjectMatch.id, subjectMatch.organizationId ?? null),
      )
      await em.flush()
      return subjectMatch
    }
    if (effectiveExternalIdentifier) {
      const normalizedEmail = effectiveExternalIdentifier.toLowerCase()
      const emailCollisionWithDifferentSubject = providerRows.find((row) => {
        const storedSubject = readStoredProviderSubject(row.channelState)
        return (
          storedSubject !== null &&
          storedSubject !== incomingProviderSubject &&
          typeof row.externalIdentifier === 'string' &&
          row.externalIdentifier.toLowerCase() === normalizedEmail
        )
      })
      if (emailCollisionWithDifferentSubject) {
        throw new ChannelSubjectMismatchError()
      }
    }
  }

  if (dedupeFilter) {
    const existing = await findOneWithDecryption(em, CommunicationChannel, dedupeFilter, undefined, dscope)
    if (existing) {
      const storedSubject = readStoredProviderSubject(existing.channelState)
      if (storedSubject && incomingProviderSubject !== storedSubject) {
        throw new ChannelSubjectMismatchError()
      }
      applyConnectionState(existing, await resolveCredentialsRef(existing.id, existing.organizationId ?? null))
      await em.flush()
      return existing
    }
  }

  if (args.adoptUnidentifiedChannel && effectiveExternalIdentifier && !isTenantWidePush) {
    const unidentified = ((await findWithDecryption(
      em,
      CommunicationChannel,
      { ...dscope, userId, providerKey, externalIdentifier: null, deletedAt: null },
      { orderBy: { createdAt: 'desc' } },
      dscope,
    )) as CommunicationChannel[]).filter((row) => {
      const storedSubject = readStoredProviderSubject(row.channelState)
      return !storedSubject || storedSubject === incomingProviderSubject
    })
    const [adopted, ...superseded] = unidentified
    if (adopted) {
      const adoptedRef = await resolveCredentialsRef(adopted.id, adopted.organizationId ?? null)
      if (adoptedRef === null) return adopted

      // An identifier-less row cannot be told apart from the adopted one, so
      // every older one is treated as its duplicate. Left active, a
      // stuck `requires_reauth` duplicate would keep its reauth banner forever.
      const inheritsPrimary = superseded.some((duplicate) => duplicate.isPrimary)
      // Postgres checks the partial `communication_channels_one_primary_per_user_uq`
      // index per statement and one flush does not order the SET-false before
      // the SET-true, so the old primary is cleared in its own phase (each phase
      // flushes) before the adopted row takes the flag, inside one transaction.
      await withAtomicFlush(
        em,
        [
          () => {
            for (const duplicate of superseded) {
              duplicate.isPrimary = false
              duplicate.lastError = 'superseded_by_reconnect'
              bumpChannelLifecycleGeneration(duplicate, {
                isActive: false,
                status: 'disconnected',
              })
            }
          },
          () => {
            applyConnectionState(adopted, adoptedRef)
            if (inheritsPrimary) adopted.isPrimary = true
          },
        ],
        { transaction: true },
      )
      return adopted
    }
  }

  // Identifier-less reconnect: without an identifier there is one connection per
  // (provider, owner, organization), so a live identifier-less row of this
  // provider in this organization already holds it. Heal the newest one instead of
  // inserting a second live row next to it — this is also what makes a reconnect
  // that waited behind a delete undo heal the restored row.
  if (!effectiveExternalIdentifier && !isTenantWidePush) {
    const [candidate] = (await findWithDecryption(
      em,
      CommunicationChannel,
      {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId ?? null,
        userId,
        providerKey,
        externalIdentifier: null,
        deletedAt: null,
      },
      { orderBy: { createdAt: 'desc' }, limit: 1 },
      dscope,
    )) as CommunicationChannel[]
    const storedSubject = candidate ? readStoredProviderSubject(candidate.channelState) : null
    const current = candidate && (!storedSubject || storedSubject === incomingProviderSubject) ? candidate : undefined
    if (current) {
      applyConnectionState(current, await resolveCredentialsRef(current.id, current.organizationId ?? null))
      await em.flush()
      return current
    }
  }

  const channelId = randomUUID()
  const credentialsRefId = await resolveCredentialsRef(channelId, scope.organizationId ?? null)
  const credentialsAvailable = credentialsRefId !== null
  const initialState: Record<string, unknown> | undefined =
    credentialsAvailable && args.initialChannelState
      ? {
          ...args.initialChannelState,
          ...(incomingProviderSubject ? { providerSubject: incomingProviderSubject } : {}),
        }
      : incomingProviderSubject
        ? { providerSubject: incomingProviderSubject }
        : undefined
  const channel = em.create(CommunicationChannel, {
    id: channelId,
    providerKey,
    channelType: adapter.channelType,
    displayName,
    externalIdentifier: effectiveExternalIdentifier ?? null,
    credentialsRef: credentialsRefId,
    capabilities: adapter.capabilities as unknown as Record<string, unknown>,
    isActive: credentialsAvailable,
    userId,
    isPrimary: false,
    pollIntervalSeconds,
    status: credentialsAvailable ? 'connected' : 'requires_reauth',
    lastError: credentialsAvailable ? null : 'credentials_persist_failed',
    tenantId: scope.tenantId,
    organizationId: scope.organizationId ?? null,
    connectedAt: new Date(),
    ...(initialState ? { channelState: initialState } : {}),
  })
  em.persist(channel)
  await em.flush()
  return channel
}
