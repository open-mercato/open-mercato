import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import { withAdvisoryXactLock } from '@open-mercato/shared/lib/db/advisoryLock'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { extractAffectedRowCount, type RetentionMutationResult } from '@open-mercato/shared/lib/retention/prune'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { CommunicationChannel } from '../data/entities'
import type { ChannelAdapter, OAuthClientConfig } from './adapter'
import { getChannelAdapter } from './adapter-registry-singleton'
import type { ChannelCredentialsService } from './channel-credentials'
import {
  buildFenceLease,
  channelConnectionLockKey,
  ChannelRevocationInProgressError,
  clearChannelRevocationLease,
  CREDENTIAL_RECONNECT_LEASE_KEY,
  CREDENTIAL_RECONNECT_LEASES_KEY,
  CREDENTIAL_REVOCATION_LEASE_KEY,
  DEFAULT_CREDENTIAL_REVOCATION_LEASE_TTL_MS,
  DEFAULT_REVOCATION_FENCE_POLL_MS,
  DEFAULT_REVOCATION_FENCE_WAIT_MS,
  findAnchorChannelIdForOwnerFamily,
  findConflictingFenceLease,
  sameAccountForRevocation,
  sharesProviderOAuthFamily,
  writeChannelRevocationLease,
  type CredentialFenceLease,
} from './credential-revocation-fence'
import { resolveOAuthClientCredentials } from './oauth-client-config'
import { COMMUNICATION_CHANNELS_QUEUES, getCommunicationChannelsQueue } from './queue'

export {
  ChannelRevocationInProgressError,
  CREDENTIAL_RECONNECT_LEASE_KEY,
  CREDENTIAL_RECONNECT_LEASES_KEY,
  CREDENTIAL_REVOCATION_LEASE_KEY,
}

const logger = createLogger('communication_channels').child({ component: 'credential-cleanup' })

const MINUTE_MS = 60_000
const MAX_UNDO_WINDOW_MINUTES = 7 * 24 * 60 // 7 days
const MAX_ORPHANED_PURGE_SLICE = 25
const NON_NEGATIVE_INTEGER_RE = /^\d+$/
const CHANNEL_INTEGRATION_PREFIX = 'channel_'
const RESERVED_OAUTH_GRANT_SUFFIX = '__oauth_grant'

function isReservedOAuthGrantId(value: string): boolean {
  return value.trim().toLowerCase().endsWith(RESERVED_OAUTH_GRANT_SUFFIX)
}

export const CHANNEL_CREDENTIAL_UNDO_WINDOW_ENV_VAR =
  'OM_COMMUNICATION_CHANNELS_CREDENTIAL_UNDO_WINDOW_MINUTES'
export const DEFAULT_CHANNEL_CREDENTIAL_UNDO_WINDOW_MINUTES = 15

const GLOBAL_WARNED_KEY = Symbol.for('@open-mercato/communication_channels.undoWindowWarned.v1')

export const channelCredentialCleanupPayloadSchema = z.object({
  channelId: z.string().uuid(),
  credentialsRef: z.string().uuid(),
  providerKey: z
    .string()
    .min(1)
    .refine((value) => !isReservedOAuthGrantId(value), 'Reserved OAuth grant provider key is not permitted'),
  tenantId: z.string().uuid(),
  organizationId: z.string().uuid().nullable(),
  userId: z.string().uuid(),
  lifecycleGeneration: z.string().optional(),
})

export type ChannelCredentialCleanupPayload = z.infer<typeof channelCredentialCleanupPayloadSchema>

export type CredentialRevocationOutcome =
  | 'revoked'
  | 'unsupported'
  | 'no_credentials'
  | 'skipped_shared_active'
  | 'failed'

export type ChannelCredentialCleanupResult =
  | { status: 'skipped'; reason: 'channel_active' | 'credentials_in_use' | 'lifecycle_changed' | 'credentials_referenced' }
  | { status: 'deleted' | 'absent'; revocation: CredentialRevocationOutcome }

export interface OrphanedChannelCredentialsCursor {
  updatedAt: string
  id: string
}

export type PurgeOrphanedChannelCredentialsResult = {
  affected: number
  scanned: number
  hasMore: boolean
  nextCursor?: OrphanedChannelCredentialsCursor | null
}

function reportCleanupError(
  error: unknown,
  code: string,
  attributes?: Record<string, string | number | boolean | null | undefined>,
): void {
  try {
    const cleanAttributes: Record<string, string | number | boolean> = {}
    if (attributes) {
      for (const [key, value] of Object.entries(attributes)) {
        if (value !== null && value !== undefined) cleanAttributes[key] = value
      }
    }
    reportTelemetryError(error, {
      module: 'communication_channels',
      code,
      ...(Object.keys(cleanAttributes).length > 0 ? { attributes: cleanAttributes } : {}),
    })
  } catch {
    // Telemetry must never fail cleanup or write paths.
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function readChannelCredentialUndoWindowMinutes(
  env: Readonly<Record<string, string | undefined>> = typeof process !== 'undefined' ? process.env : {},
): number {
  const raw = env[CHANNEL_CREDENTIAL_UNDO_WINDOW_ENV_VAR]
  if (raw === undefined || raw.trim() === '') return DEFAULT_CHANNEL_CREDENTIAL_UNDO_WINDOW_MINUTES
  const trimmed = raw.trim()
  if (NON_NEGATIVE_INTEGER_RE.test(trimmed)) {
    const parsed = Number(trimmed)
    if (Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= MAX_UNDO_WINDOW_MINUTES) {
      return parsed
    }
  }
  const globals = globalThis as unknown as Record<symbol, boolean | undefined>
  if (!globals[GLOBAL_WARNED_KEY]) {
    globals[GLOBAL_WARNED_KEY] = true
    logger.warn('Invalid channel credential undo window environment variable; using default', {
      envVar: CHANNEL_CREDENTIAL_UNDO_WINDOW_ENV_VAR,
      defaultMinutes: DEFAULT_CHANNEL_CREDENTIAL_UNDO_WINDOW_MINUTES,
    })
  }
  return DEFAULT_CHANNEL_CREDENTIAL_UNDO_WINDOW_MINUTES
}

export function readChannelCredentialUndoWindowMs(
  env?: Readonly<Record<string, string | undefined>>,
): number {
  return readChannelCredentialUndoWindowMinutes(env) * MINUTE_MS
}

export function resetChannelCredentialUndoWindowWarningForTests(): void {
  const globals = globalThis as unknown as Record<symbol, boolean | undefined>
  delete globals[GLOBAL_WARNED_KEY]
}

export function resolveCommittedLifecycleGeneration(
  before: unknown,
  after: unknown,
  bumped: boolean,
): string | undefined {
  if (typeof after === 'string' && /^\d+$/.test(after)) return after
  if (typeof after === 'number' && Number.isSafeInteger(after) && after >= 0) return String(after)
  if (typeof before === 'string' && /^\d+$/.test(before)) {
    return String(BigInt(before) + (bumped ? 1n : 0n))
  }
  if (typeof before === 'number' && Number.isSafeInteger(before) && before >= 0) {
    return String(BigInt(before) + (bumped ? 1n : 0n))
  }
  return undefined
}

/**
 * Schedules a delayed cleanup job that revokes (where supported) and hard-deletes
 * the disconnected/deleted channel's credential row after the undo window expires.
 *
 * Best-effort: failures are logged and never re-raised so disconnect/delete stays
 * responsive; the `integrations:credentials-pruner` operational retention sweep acts
 * as the durable backstop.
 */
export async function scheduleDisconnectedChannelCredentialCleanup(
  payload: ChannelCredentialCleanupPayload,
  options?: {
    delayMs?: number
    enqueue?: (jobPayload: Record<string, unknown>, opts: { delayMs: number }) => Promise<unknown>
  },
): Promise<boolean> {
  const parsedResult = channelCredentialCleanupPayloadSchema.safeParse(payload)
  if (!parsedResult.success) {
    logger.warn('Skipping delayed channel credential cleanup due to invalid payload shape', {
      channelId: payload?.channelId,
      providerKey: payload?.providerKey,
    })
    return false
  }
  const parsed = parsedResult.data
  const delayMs = options?.delayMs ?? readChannelCredentialUndoWindowMs()
  try {
    const enqueue = options?.enqueue
      ?? ((jobPayload, opts) =>
        getCommunicationChannelsQueue(COMMUNICATION_CHANNELS_QUEUES.credentialCleanup).enqueue(
          jobPayload,
          opts,
        ))
    await enqueue({ ...parsed }, { delayMs })
    return true
  } catch (err) {
    logger.warn('Failed to schedule delayed channel credential cleanup; retention sweep will backstop', {
      channelId: parsed.channelId,
      providerKey: parsed.providerKey,
      err,
    })
    reportCleanupError(err, 'communication_channels.credential_cleanup_schedule_failed', {
      channelId: parsed.channelId,
      providerKey: parsed.providerKey,
    })
    return false
  }
}

function parseOAuthClientConfig(raw: unknown): OAuthClientConfig | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const record = raw as Record<string, unknown>
  const clientId = typeof record.clientId === 'string' && record.clientId.trim().length > 0
    ? record.clientId.trim()
    : undefined
  if (!clientId) return undefined
  const clientSecret = typeof record.clientSecret === 'string' ? record.clientSecret : undefined
  const scopes = Array.isArray(record.scopes)
    ? record.scopes.filter((value): value is string => typeof value === 'string')
    : undefined
  return {
    clientId,
    ...(clientSecret !== undefined ? { clientSecret } : {}),
    ...(scopes !== undefined ? { scopes } : {}),
  }
}

/**
 * Providers such as Google OAuth2 revoke the entire user-to-client grant when a
 * refresh token is revoked. Before revoking at the provider, verify (under the
 * owner connection advisory lock) that this user does not have another active
 * channel for the same external account in the same OAuth client family (e.g. a
 * reconnected mailbox or a Google Calendar channel sharing the Gmail OAuth client).
 */
async function hasActivePeerSharingProviderGrant(
  em: EntityManager,
  input: {
    tenantId: string
    userId: string
    channelId: string | null
    providerKey: string
    externalIdentifier: string | null
    adapter: ChannelAdapter
  },
  getAdapter: (providerKey: string) => ChannelAdapter | undefined,
): Promise<boolean> {
  const peers = await findWithDecryption(
    em,
    CommunicationChannel,
    {
      tenantId: input.tenantId,
      userId: input.userId,
      deletedAt: null,
      status: { $ne: 'disconnected' },
      credentialsRef: { $ne: null },
      ...(input.channelId ? { id: { $ne: input.channelId } } : {}),
    },
    {
      fields: ['id', 'providerKey', 'externalIdentifier', 'credentialsRef'],
    },
    { tenantId: input.tenantId, organizationId: null },
  )
  return peers.some((peer) => {
    const peerAdapter = getAdapter(peer.providerKey)
    if (!sharesProviderOAuthFamily(input.providerKey, input.adapter, peer.providerKey, peerAdapter)) {
      return false
    }
    return sameAccountForRevocation(input.externalIdentifier, peer.externalIdentifier ?? null)
  })
}

async function performProviderRevocation(input: {
  channelId: string
  providerKey: string
  adapter: ChannelAdapter
  credentials: Record<string, unknown>
  scope: { tenantId: string; organizationId: string; userId: string }
  credentialsService?: ChannelCredentialsService | null
}): Promise<'revoked' | 'failed'> {
  if (typeof input.adapter.revokeCredentials !== 'function') {
    return 'failed'
  }

  let oauthClient: OAuthClientConfig | undefined
  const issuingClientId =
    typeof input.credentials.oauthClientId === 'string' && input.credentials.oauthClientId.trim().length > 0
      ? input.credentials.oauthClientId.trim()
      : undefined
  if (input.credentialsService) {
    try {
      const rawClient = await resolveOAuthClientCredentials(
        input.credentialsService,
        input.providerKey,
        { tenantId: input.scope.tenantId, organizationId: input.scope.organizationId },
        {
          fallbackProviderKeys: input.adapter.oauthClientFallbackProviderKeys,
          matchClientId: issuingClientId,
        },
      )
      oauthClient = parseOAuthClientConfig(rawClient)
    } catch (err) {
      logger.warn('Resolving OAuth client config for token revocation failed', {
        channelId: input.channelId,
        providerKey: input.providerKey,
        err,
      })
      reportCleanupError(err, 'communication_channels.credentials_revoke_client_lookup_failed', {
        channelId: input.channelId,
        providerKey: input.providerKey,
      })
    }
  }

  try {
    await input.adapter.revokeCredentials({
      channelId: input.channelId,
      credentials: input.credentials,
      scope: {
        tenantId: input.scope.tenantId,
        organizationId: input.scope.organizationId,
      },
      oauthClient,
    })
    return 'revoked'
  } catch (err) {
    logger.warn('Provider token revocation failed; continuing with local credential deletion', {
      channelId: input.channelId,
      providerKey: input.providerKey,
      err,
    })
    reportCleanupError(err, 'communication_channels.credentials_revoke_failed', {
      channelId: input.channelId,
      providerKey: input.providerKey,
    })
    return 'failed'
  }
}

export async function revokeChannelCredentialsBestEffort(
  em: EntityManager,
  input: {
    channelId: string
    providerKey: string
    externalIdentifier: string | null
    credentials: Record<string, unknown> | null
    scope: { tenantId: string; organizationId: string; userId: string }
    credentialsService?: ChannelCredentialsService | null
    getAdapter?: (providerKey: string) => ChannelAdapter | undefined
  },
): Promise<CredentialRevocationOutcome> {
  if (!input.credentials) return 'no_credentials'
  const resolveAdapter = input.getAdapter ?? getChannelAdapter
  const adapter = resolveAdapter(input.providerKey)
  if (!adapter || typeof adapter.revokeCredentials !== 'function') {
    return 'unsupported'
  }

  const sharedActive = await hasActivePeerSharingProviderGrant(
    em,
    {
      tenantId: input.scope.tenantId,
      userId: input.scope.userId,
      channelId: input.channelId,
      providerKey: input.providerKey,
      externalIdentifier: input.externalIdentifier,
      adapter,
    },
    resolveAdapter,
  )
  if (sharedActive) {
    return 'skipped_shared_active'
  }

  return performProviderRevocation({
    channelId: input.channelId,
    providerKey: input.providerKey,
    adapter,
    credentials: input.credentials,
    scope: input.scope,
    credentialsService: input.credentialsService,
  })
}

type ChannelCleanupGuardReason =
  | 'channel_active'
  | 'credentials_in_use'
  | 'lifecycle_changed'
  | 'credentials_referenced'

const CHANNEL_CLEANUP_FIELDS = [
  'id',
  'status',
  'isActive',
  'deletedAt',
  'credentialsRef',
  'lifecycleGeneration',
  'externalIdentifier',
  'providerKey',
  'userId',
  'organizationId',
  'tenantId',
] as const

type ChannelCleanupGuardRow = Pick<
  CommunicationChannel,
  'status' | 'deletedAt' | 'credentialsRef' | 'lifecycleGeneration' | 'userId'
>

function evaluateChannelCleanupGuard(
  channel: ChannelCleanupGuardRow | null,
  payload: ChannelCredentialCleanupPayload,
): ChannelCleanupGuardReason | null {
  if (!channel) return null
  if (channel.userId !== undefined && channel.userId !== payload.userId) {
    return 'lifecycle_changed'
  }
  if (channel.deletedAt === null && channel.status !== 'disconnected') {
    return 'channel_active'
  }
  if (channel.credentialsRef === payload.credentialsRef) {
    return 'credentials_in_use'
  }
  if (
    payload.lifecycleGeneration !== undefined
    && String(channel.lifecycleGeneration ?? '0') !== String(payload.lifecycleGeneration)
  ) {
    // Deleting an already-disconnected channel (`disconnect -> delete`) bumps
    // `lifecycleGeneration` by exactly +1 without restoring credentials or opening
    // a new credential undo window, so the original disconnect cleanup must proceed.
    // Any intervening undo/reconnect + second disconnect + delete advances the
    // generation by at least +3 and MUST be skipped by this stale job.
    const currentGen = String(channel.lifecycleGeneration ?? '0')
    const payloadGen = String(payload.lifecycleGeneration)
    const deletedWhileAlreadyDisconnected =
      channel.status === 'disconnected'
      && channel.deletedAt !== null
      && channel.credentialsRef === null
      && NON_NEGATIVE_INTEGER_RE.test(currentGen)
      && NON_NEGATIVE_INTEGER_RE.test(payloadGen)
      && BigInt(currentGen) === BigInt(payloadGen) + 1n
    if (!deletedWhileAlreadyDisconnected) {
      return 'lifecycle_changed'
    }
  }
  return null
}

async function hardDeleteCredentialRowIfUnreferenced(
  txEm: EntityManager,
  row: {
    id: string
    integrationId: string
    tenantId: string
    organizationId: string
    userId: string
  },
): Promise<boolean> {
  if (isReservedOAuthGrantId(row.integrationId)) {
    return false
  }
  // Atomic SQL guard inside the owner advisory-lock transaction: never deletes a
  // row that a concurrent undo or reconnect re-attached to an active channel.
  const result = await txEm.execute(
    `delete from integration_credentials ic
     where ic.id = ?
       and ic.integration_id = ?
       and ic.integration_id not like '%\\_\\_oauth\\_grant' escape '\\'
       and ic.tenant_id = ?
       and ic.organization_id = ?
       and ic.user_id = ?
       and not exists (
         select 1 from communication_channels live
         where live.tenant_id = ic.tenant_id
           and live.credentials_ref = ic.id
           and live.deleted_at is null
           and live.status <> 'disconnected'
       )`,
    [row.id, row.integrationId, row.tenantId, row.organizationId, row.userId],
    'run',
  )
  return extractAffectedRowCount(result as RetentionMutationResult) > 0
}

type CleanupPhase1Outcome =
  | { kind: 'skipped'; reason: ChannelCleanupGuardReason }
  | { kind: 'done'; deleted: boolean; revocation: CredentialRevocationOutcome }
  | { kind: 'wait_fence'; expiresAtMs: number }
  | { kind: 'revocation_busy' }
  | {
      kind: 'revoke'
      adapter: ChannelAdapter
      lease: CredentialFenceLease
      leaseChannelId: string | null
      externalIdentifier: string | null
    }

export async function cleanupDisconnectedChannelCredentials(
  deps: {
    em: EntityManager
    credentialsService?: ChannelCredentialsService | null
    getAdapter?: (providerKey: string) => ChannelAdapter | undefined
    leaseTtlMs?: number
    reconnectWaitMs?: number
    pollIntervalMs?: number
    clock?: () => number
  },
  rawPayload: unknown,
): Promise<ChannelCredentialCleanupResult> {
  const payload = channelCredentialCleanupPayloadSchema.parse(rawPayload)
  const { em, credentialsService } = deps
  const resolveAdapter = deps.getAdapter ?? getChannelAdapter
  const clock = deps.clock ?? (() => Date.now())
  const leaseTtlMs = deps.leaseTtlMs ?? DEFAULT_CREDENTIAL_REVOCATION_LEASE_TTL_MS
  const reconnectWaitMs = deps.reconnectWaitMs ?? DEFAULT_REVOCATION_FENCE_WAIT_MS
  const pollIntervalMs = Math.max(1, deps.pollIntervalMs ?? DEFAULT_REVOCATION_FENCE_POLL_MS)

  // Fast unlocked precheck so already-restored / superseded jobs avoid KMS I/O.
  const precheckChannel = await findOneWithDecryption(
    em,
    CommunicationChannel,
    { id: payload.channelId, tenantId: payload.tenantId },
    { fields: [...CHANNEL_CLEANUP_FIELDS] },
    { tenantId: payload.tenantId, organizationId: null },
  )
  const precheckSkip = evaluateChannelCleanupGuard(precheckChannel, payload)
  if (precheckSkip) {
    return { status: 'skipped', reason: precheckSkip }
  }
  const precheckRefs = await em.count(CommunicationChannel, {
    tenantId: payload.tenantId,
    credentialsRef: payload.credentialsRef,
    deletedAt: null,
    status: { $ne: 'disconnected' },
  })
  if (precheckRefs > 0) {
    return { status: 'skipped', reason: 'credentials_referenced' }
  }

  const integrationId = `${CHANNEL_INTEGRATION_PREFIX}${payload.providerKey}`
  const credScope = {
    tenantId: payload.tenantId,
    organizationId: payload.organizationId ?? payload.tenantId,
    userId: payload.userId,
  }

  // Decrypt credentials outside any DB transaction / advisory lock.
  let decryptedCredentials: Record<string, unknown> | null = null
  if (credentialsService?.resolveById) {
    try {
      decryptedCredentials = await credentialsService.resolveById(
        payload.credentialsRef,
        integrationId,
        credScope,
      )
    } catch (err) {
      // Never block credential deletion when KMS is unavailable or a blob is undecryptable.
      logger.warn('Could not open credential row for provider revocation; proceeding with deletion', {
        channelId: payload.channelId,
        providerKey: payload.providerKey,
        err,
      })
      reportCleanupError(err, 'communication_channels.credentials_open_for_revoke_failed', {
        channelId: payload.channelId,
        providerKey: payload.providerKey,
      })
    }
  }

  const lockKey = channelConnectionLockKey(payload.tenantId, payload.userId)
  const reconnectDeadlineAt = clock() + Math.max(0, reconnectWaitMs)

  // Phase 1: serialize the active-peer & reconnect-in-progress check under the
  // owner connection advisory lock, and record a durable `credentialRevocationLease`
  // before releasing the lock for the provider HTTP call.
  let phase1: CleanupPhase1Outcome
  for (;;) {
    const forceSkipRevocationOnReconnect = clock() >= reconnectDeadlineAt
    phase1 = await withAdvisoryXactLock(em, lockKey, async (txEm): Promise<CleanupPhase1Outcome> => {
      const currentChannel = await findOneWithDecryption(
        txEm,
        CommunicationChannel,
        { id: payload.channelId, tenantId: payload.tenantId },
        { fields: [...CHANNEL_CLEANUP_FIELDS] },
        { tenantId: payload.tenantId, organizationId: null },
      )
      const lockedSkip = evaluateChannelCleanupGuard(currentChannel, payload)
      if (lockedSkip) {
        return { kind: 'skipped', reason: lockedSkip }
      }
      const refCount = await txEm.count(CommunicationChannel, {
        tenantId: payload.tenantId,
        credentialsRef: payload.credentialsRef,
        deletedAt: null,
        status: { $ne: 'disconnected' },
      })
      if (refCount > 0) {
        return { kind: 'skipped', reason: 'credentials_referenced' }
      }

      const adapter = resolveAdapter(payload.providerKey)
      const externalIdentifier = currentChannel?.externalIdentifier ?? null
      let immediateRevocation: CredentialRevocationOutcome | null = null

      if (!decryptedCredentials) {
        immediateRevocation = 'no_credentials'
      } else if (!adapter || typeof adapter.revokeCredentials !== 'function') {
        immediateRevocation = 'unsupported'
      } else {
        const activeRevocation = await findConflictingFenceLease(txEm, {
          tenantId: payload.tenantId,
          userId: payload.userId,
          providerKey: payload.providerKey,
          externalIdentifier,
          leaseKind: 'revocation',
          nowMs: clock(),
          getAdapter: resolveAdapter,
        })
        if (activeRevocation) {
          // Never bypass or overwrite another active holder's revocation lease.
          if (!forceSkipRevocationOnReconnect) {
            return { kind: 'wait_fence', expiresAtMs: activeRevocation.expiresAtMs }
          }
          return { kind: 'revocation_busy' }
        }
        const activeReconnect = await findConflictingFenceLease(txEm, {
          tenantId: payload.tenantId,
          userId: payload.userId,
          providerKey: payload.providerKey,
          externalIdentifier,
          leaseKind: 'reconnect',
          nowMs: clock(),
          getAdapter: resolveAdapter,
        })
        if (activeReconnect) {
          if (!forceSkipRevocationOnReconnect) {
            return { kind: 'wait_fence', expiresAtMs: activeReconnect.expiresAtMs }
          }
          // Conservative fail-safe: never revoke a grant while an OAuth reconnect
          // is still actively exchanging tokens past our wait budget.
          immediateRevocation = 'skipped_shared_active'
        } else {
          const sharedActive = await hasActivePeerSharingProviderGrant(
            txEm,
            {
              tenantId: payload.tenantId,
              userId: payload.userId,
              channelId: payload.channelId,
              providerKey: payload.providerKey,
              externalIdentifier,
              adapter,
            },
            resolveAdapter,
          )
          if (sharedActive) {
            immediateRevocation = 'skipped_shared_active'
          }
        }
      }

      const leaseChannelId = immediateRevocation === null
        ? currentChannel?.id ?? await findAnchorChannelIdForOwnerFamily(txEm, {
            tenantId: payload.tenantId,
            userId: payload.userId,
            providerKey: payload.providerKey,
            getAdapter: resolveAdapter,
          })
        : null
      if (immediateRevocation !== null || !leaseChannelId) {
        const deleted = await hardDeleteCredentialRowIfUnreferenced(txEm, {
          id: payload.credentialsRef,
          integrationId,
          tenantId: credScope.tenantId,
          organizationId: credScope.organizationId,
          userId: credScope.userId,
        })
        return { kind: 'done', deleted, revocation: immediateRevocation ?? 'unsupported' }
      }

      const lease = buildFenceLease({
        providerKey: payload.providerKey,
        externalIdentifier,
        credentialsRef: payload.credentialsRef,
        ttlMs: leaseTtlMs,
        nowMs: clock(),
        getAdapter: resolveAdapter,
      })
      await writeChannelRevocationLease(txEm, {
        channelId: leaseChannelId,
        tenantId: payload.tenantId,
        lease,
      })
      return {
        kind: 'revoke',
        adapter: adapter!,
        lease,
        leaseChannelId,
        externalIdentifier,
      }
    })

    if (phase1.kind === 'wait_fence') {
      const remainingMs = reconnectDeadlineAt - clock()
      if (remainingMs > 0) {
        const leaseRemainingMs = Math.max(1, phase1.expiresAtMs - clock())
        await sleep(Math.min(pollIntervalMs, remainingMs, leaseRemainingMs))
      }
      continue
    }
    break
  }

  if (phase1.kind === 'revocation_busy') {
    throw new ChannelRevocationInProgressError()
  }
  if (phase1.kind === 'skipped') {
    return { status: 'skipped', reason: phase1.reason }
  }
  if (phase1.kind === 'done') {
    return { status: phase1.deleted ? 'deleted' : 'absent', revocation: phase1.revocation }
  }

  // Phase 2: provider token revocation runs strictly OUTSIDE any DB transaction
  // or advisory lock while `credentialRevocationLease` fences concurrent
  // reconnect/restore operations.
  let revocation: 'revoked' | 'failed' = 'failed'
  let phase2Error: unknown = null
  try {
    revocation = await performProviderRevocation({
      channelId: payload.channelId,
      providerKey: payload.providerKey,
      adapter: phase1.adapter,
      credentials: decryptedCredentials!,
      scope: credScope,
      credentialsService,
    })
  } catch (err) {
    phase2Error = err
  }

  // Phase 3: always release the durable revocation lease and perform final
  // locked revalidation + atomic unreferenced hard-delete under the owner lock.
  let lockedOutcome: { skipped?: ChannelCleanupGuardReason; deleted?: boolean }
  try {
    lockedOutcome = await withAdvisoryXactLock(
      em,
      lockKey,
      async (txEm): Promise<{ skipped?: ChannelCleanupGuardReason; deleted?: boolean }> => {
        if (phase1.leaseChannelId) {
          await clearChannelRevocationLease(txEm, {
            channelId: phase1.leaseChannelId,
            tenantId: payload.tenantId,
            leaseId: phase1.lease.leaseId,
          })
        }
        if (phase2Error) {
          return {}
        }
        const currentChannel = await findOneWithDecryption(
          txEm,
          CommunicationChannel,
          { id: payload.channelId, tenantId: payload.tenantId },
          { fields: [...CHANNEL_CLEANUP_FIELDS] },
          { tenantId: payload.tenantId, organizationId: null },
        )
        const lockedSkip = evaluateChannelCleanupGuard(currentChannel, payload)
        if (lockedSkip) {
          return { skipped: lockedSkip }
        }
        const refCount = await txEm.count(CommunicationChannel, {
          tenantId: payload.tenantId,
          credentialsRef: payload.credentialsRef,
          deletedAt: null,
          status: { $ne: 'disconnected' },
        })
        if (refCount > 0) {
          return { skipped: 'credentials_referenced' }
        }
        const deleted = await hardDeleteCredentialRowIfUnreferenced(txEm, {
          id: payload.credentialsRef,
          integrationId,
          tenantId: credScope.tenantId,
          organizationId: credScope.organizationId,
          userId: credScope.userId,
        })
        return { deleted }
      },
    )
  } catch (phase3Err) {
    if (phase2Error) {
      reportCleanupError(phase3Err, 'communication_channels.revocation_fence_release_failed', {
        channelId: payload.channelId,
        providerKey: payload.providerKey,
      })
      throw phase2Error
    }
    throw phase3Err
  }

  if (phase2Error) {
    throw phase2Error
  }
  if (lockedOutcome.skipped) {
    return { status: 'skipped', reason: lockedOutcome.skipped }
  }
  return { status: lockedOutcome.deleted ? 'deleted' : 'absent', revocation }
}

interface OrphanedCredentialCandidateRow {
  id: string
  integration_id: string
  tenant_id: string
  organization_id: string
  user_id: string
  credential_key: string | null
  updated_at?: Date | string | null
  channel_id: string | null
  channel_external_identifier: string | null
}

function toCursorFromCandidateRow(
  row: OrphanedCredentialCandidateRow,
): OrphanedChannelCredentialsCursor | null {
  if (!row.updated_at || !row.id) return null
  const date = row.updated_at instanceof Date ? row.updated_at : new Date(row.updated_at)
  if (Number.isNaN(date.getTime())) return null
  return { updatedAt: date.toISOString(), id: row.id }
}

function cursorsEqual(
  left: OrphanedChannelCredentialsCursor | null | undefined,
  right: OrphanedChannelCredentialsCursor | null | undefined,
): boolean {
  if (!left || !right) return false
  return left.updatedAt === right.updatedAt && left.id === right.id
}

async function isOrphanedCredentialStillEligibleForPurge(
  txEm: EntityManager,
  row: OrphanedCredentialCandidateRow,
  effectiveCutoff: Date,
): Promise<boolean> {
  if (typeof txEm.execute !== 'function') return true
  const rows = await txEm.execute<Array<{ id: string }>>(
    `select ic.id
     from integration_credentials ic
     left join communication_channels cc
       on cc.id = ic.credential_key
      and cc.tenant_id = ic.tenant_id
     where ic.id = ?
       and ic.tenant_id = ?
       and ic.organization_id = ?
       and ic.user_id = ?
       and ic.deleted_at is null
       and not exists (
         select 1 from communication_channels live
         where live.tenant_id = ic.tenant_id
           and live.credentials_ref = ic.id
           and live.deleted_at is null
           and live.status <> 'disconnected'
       )
       and (
         (
           ic.credential_key is not null
           and (
             (cc.id is null and ic.updated_at < ?)
             or (cc.deleted_at is not null and cc.deleted_at < ?)
             or (cc.deleted_at is null and cc.status = 'disconnected' and cc.updated_at < ?)
           )
         )
         or (
           ic.credential_key is null
           and ic.updated_at < ?
           and not exists (
             select 1 from communication_channels live_legacy
             where live_legacy.tenant_id = ic.tenant_id
               and live_legacy.user_id = ic.user_id
               and live_legacy.provider_key = substr(ic.integration_id, 9)
               and live_legacy.deleted_at is null
               and live_legacy.status <> 'disconnected'
           )
           and not exists (
             select 1 from communication_channels recent_legacy
             where recent_legacy.tenant_id = ic.tenant_id
               and recent_legacy.user_id = ic.user_id
               and recent_legacy.provider_key = substr(ic.integration_id, 9)
               and coalesce(recent_legacy.deleted_at, recent_legacy.updated_at) >= ?
           )
         )
       )
     limit 1`,
    [
      row.id,
      row.tenant_id,
      row.organization_id,
      row.user_id,
      effectiveCutoff,
      effectiveCutoff,
      effectiveCutoff,
      effectiveCutoff,
      effectiveCutoff,
    ],
  )
  return Array.isArray(rows) && rows.length > 0
}

async function clearStaleChannelCredentialRef(
  txEm: EntityManager,
  tenantId: string,
  credentialsRef: string,
): Promise<void> {
  await txEm.execute(
    `update communication_channels
     set credentials_ref = null
     where tenant_id = ?
       and credentials_ref = ?
       and (deleted_at is not null or status = 'disconnected')`,
    [tenantId, credentialsRef],
    'run',
  )
}

/**
 * Operational retention sweep invoked by `integrations:credentials-pruner` via DI
 * (`communicationChannelsPurgeOrphanedCredentials`).
 *
 * Finds per-user `channel_%` rows in `integration_credentials` that are no longer
 * linked to an active channel and whose disconnect/delete undo window has elapsed,
 * fences provider token revocation with a durable `credentialRevocationLease`
 * while keeping the network call outside any open DB transaction, and hard-deletes
 * each row under the owner advisory lock with a final unreferenced guard.
 */
export async function purgeOrphanedChannelCredentials(options: {
  em: EntityManager
  cutoff: Date
  batchSize: number
  now: Date
  cursor?: OrphanedChannelCredentialsCursor | null
  remainingBudgetMs?: number
  clock?: () => number
  credentialsService?: ChannelCredentialsService | null
  env?: Readonly<Record<string, string | undefined>>
  getAdapter?: (providerKey: string) => ChannelAdapter | undefined
  leaseTtlMs?: number
}): Promise<PurgeOrphanedChannelCredentialsResult> {
  const { em, batchSize, now, credentialsService } = options
  if (batchSize <= 0) return { affected: 0, scanned: 0, hasMore: false, nextCursor: null }

  const clock = options.clock ?? (() => Date.now())
  const resolveAdapter = options.getAdapter ?? getChannelAdapter
  const leaseTtlMs = options.leaseTtlMs ?? DEFAULT_CREDENTIAL_REVOCATION_LEASE_TTL_MS
  const deadlineMs = options.remainingBudgetMs !== undefined
    ? clock() + Math.max(0, options.remainingBudgetMs)
    : null
  const effectiveLimit = Math.min(batchSize, MAX_ORPHANED_PURGE_SLICE)

  const undoCutoff = new Date(now.getTime() - readChannelCredentialUndoWindowMs(options.env))
  const effectiveCutoff = options.cutoff.getTime() < undoCutoff.getTime()
    ? options.cutoff
    : undoCutoff

  const parsedCursorDate = options.cursor?.updatedAt ? new Date(options.cursor.updatedAt) : null
  const activeCursor = parsedCursorDate && !Number.isNaN(parsedCursorDate.getTime()) && options.cursor?.id
    ? { updatedAt: parsedCursorDate, id: options.cursor.id }
    : null
  const cursorClause = activeCursor
    ? '\n       and (ic.updated_at > ? or (ic.updated_at = ? and ic.id > ?))'
    : ''
  const queryParams: unknown[] = [
    effectiveCutoff,
    effectiveCutoff,
    effectiveCutoff,
    effectiveCutoff,
    effectiveCutoff,
    ...(activeCursor ? [activeCursor.updatedAt, activeCursor.updatedAt, activeCursor.id] : []),
    effectiveLimit,
  ]

  const candidates = await em.execute<OrphanedCredentialCandidateRow[]>(
    `select
       ic.id,
       ic.integration_id,
       ic.tenant_id,
       ic.organization_id,
       ic.user_id,
       ic.credential_key,
       ic.updated_at,
       cc.id as channel_id,
       cc.external_identifier as channel_external_identifier
     from integration_credentials ic
     left join communication_channels cc
       on cc.id = ic.credential_key
      and cc.tenant_id = ic.tenant_id
     where ic.deleted_at is null
       and ic.user_id is not null
       and length(ic.integration_id) > 8
       and ic.integration_id like 'channel\\_%' escape '\\'
       and ic.integration_id not like '%\\_\\_oauth\\_grant' escape '\\'
       and not exists (
         select 1 from communication_channels live
         where live.tenant_id = ic.tenant_id
           and live.credentials_ref = ic.id
           and live.deleted_at is null
           and live.status <> 'disconnected'
       )
       and (
         (
           ic.credential_key is not null
           and (
             (cc.id is null and ic.updated_at < ?)
             or (cc.deleted_at is not null and cc.deleted_at < ?)
             or (cc.deleted_at is null and cc.status = 'disconnected' and cc.updated_at < ?)
           )
         )
         or (
           ic.credential_key is null
           and ic.updated_at < ?
           and not exists (
             select 1 from communication_channels live_legacy
             where live_legacy.tenant_id = ic.tenant_id
               and live_legacy.user_id = ic.user_id
               and live_legacy.provider_key = substr(ic.integration_id, 9)
               and live_legacy.deleted_at is null
               and live_legacy.status <> 'disconnected'
           )
           and not exists (
             select 1 from communication_channels recent_legacy
             where recent_legacy.tenant_id = ic.tenant_id
               and recent_legacy.user_id = ic.user_id
               and recent_legacy.provider_key = substr(ic.integration_id, 9)
               and coalesce(recent_legacy.deleted_at, recent_legacy.updated_at) >= ?
           )
         )
       )${cursorClause}
     order by ic.updated_at asc, ic.id asc
     limit ?`,
    queryParams,
  )

  let deletedCount = 0
  let scanned = 0
  let budgetStopped = false
  let lastScannedCursor: OrphanedChannelCredentialsCursor | null = null
  for (const row of candidates) {
    if (deadlineMs !== null && scanned > 0 && clock() >= deadlineMs) {
      budgetStopped = true
      break
    }
    scanned += 1
    lastScannedCursor = toCursorFromCandidateRow(row) ?? lastScannedCursor
    const providerKey = row.integration_id.startsWith(CHANNEL_INTEGRATION_PREFIX)
      ? row.integration_id.slice(CHANNEL_INTEGRATION_PREFIX.length)
      : ''
    if (!providerKey) continue

    const credScope = {
      tenantId: row.tenant_id,
      organizationId: row.organization_id,
      userId: row.user_id,
    }

    let decryptedCredentials: Record<string, unknown> | null = null
    if (credentialsService?.resolveById) {
      try {
        decryptedCredentials = await credentialsService.resolveById(
          row.id,
          row.integration_id,
          credScope,
        )
      } catch (err) {
        logger.warn('Could not open orphaned credential row for provider revocation; proceeding with deletion', {
          channelId: row.channel_id ?? row.credential_key,
          providerKey,
          err,
        })
        reportCleanupError(err, 'communication_channels.credentials_open_for_revoke_failed', {
          channelId: row.channel_id ?? row.credential_key ?? row.id,
          providerKey,
        })
      }
    }

    const lockKey = channelConnectionLockKey(row.tenant_id, row.user_id)
    const adapter = resolveAdapter(providerKey)

    type OrphanPhase1 =
      | { kind: 'done'; deleted: boolean }
      | { kind: 'deferred' }
      | { kind: 'revoke'; adapter: ChannelAdapter; lease: CredentialFenceLease; leaseChannelId: string | null }

    // Phase 1: locked undo-window eligibility, peer & lease check, and durable revocation lease acquisition.
    const orphanPhase1 = await withAdvisoryXactLock(em, lockKey, async (txEm): Promise<OrphanPhase1> => {
      const stillEligible = await isOrphanedCredentialStillEligibleForPurge(txEm, row, effectiveCutoff)
      if (!stillEligible) {
        return { kind: 'done', deleted: false }
      }

      const activeRevocation = await findConflictingFenceLease(txEm, {
        tenantId: row.tenant_id,
        userId: row.user_id,
        providerKey,
        externalIdentifier: row.channel_external_identifier,
        leaseKind: 'revocation',
        nowMs: clock(),
        getAdapter: resolveAdapter,
      })
      if (activeRevocation) {
        // Another cleanup worker already holds a revocation lease for this grant; defer.
        return { kind: 'deferred' }
      }

      const activeReconnect = await findConflictingFenceLease(txEm, {
        tenantId: row.tenant_id,
        userId: row.user_id,
        providerKey,
        externalIdentifier: row.channel_external_identifier,
        leaseKind: 'reconnect',
        nowMs: clock(),
        getAdapter: resolveAdapter,
      })
      if (activeReconnect) {
        // Defer this candidate to a later sweep rather than racing an active OAuth reconnect.
        return { kind: 'deferred' }
      }

      let shouldRevoke = Boolean(decryptedCredentials && adapter && typeof adapter.revokeCredentials === 'function')
      if (shouldRevoke && adapter) {
        const sharedActive = await hasActivePeerSharingProviderGrant(
          txEm,
          {
            tenantId: row.tenant_id,
            userId: row.user_id,
            channelId: row.channel_id,
            providerKey,
            externalIdentifier: row.channel_external_identifier,
            adapter,
          },
          resolveAdapter,
        )
        if (sharedActive) {
          shouldRevoke = false
        }
      }

      const leaseChannelId = shouldRevoke
        ? row.channel_id ?? await findAnchorChannelIdForOwnerFamily(txEm, {
            tenantId: row.tenant_id,
            userId: row.user_id,
            providerKey,
            getAdapter: resolveAdapter,
          })
        : null
      if (!shouldRevoke || !leaseChannelId) {
        const deleted = await hardDeleteCredentialRowIfUnreferenced(txEm, {
          id: row.id,
          integrationId: row.integration_id,
          tenantId: row.tenant_id,
          organizationId: row.organization_id,
          userId: row.user_id,
        })
        if (deleted) {
          await clearStaleChannelCredentialRef(txEm, row.tenant_id, row.id)
        }
        return { kind: 'done', deleted }
      }

      const lease = buildFenceLease({
        providerKey,
        externalIdentifier: row.channel_external_identifier,
        credentialsRef: row.id,
        ttlMs: leaseTtlMs,
        nowMs: clock(),
        getAdapter: resolveAdapter,
      })
      await writeChannelRevocationLease(txEm, {
        channelId: leaseChannelId,
        tenantId: row.tenant_id,
        lease,
      })
      return { kind: 'revoke', adapter: adapter!, lease, leaseChannelId }
    })

    if (orphanPhase1.kind === 'deferred') {
      continue
    }
    if (orphanPhase1.kind === 'done') {
      if (orphanPhase1.deleted) deletedCount += 1
      continue
    }

    // Phase 2: provider revocation runs strictly outside any DB transaction or advisory lock.
    let revokeError: unknown = null
    try {
      await performProviderRevocation({
        channelId: row.channel_id ?? row.credential_key ?? row.id,
        providerKey,
        adapter: orphanPhase1.adapter,
        credentials: decryptedCredentials!,
        scope: credScope,
        credentialsService,
      })
    } catch (err) {
      revokeError = err
    }

    // Phase 3: clear durable revocation lease and perform final locked delete,
    // isolating per-candidate DB errors so one failure does not abort the batch.
    let removed = false
    try {
      removed = await withAdvisoryXactLock(
        em,
        lockKey,
        async (txEm) => {
          if (orphanPhase1.leaseChannelId) {
            await clearChannelRevocationLease(txEm, {
              channelId: orphanPhase1.leaseChannelId,
              tenantId: row.tenant_id,
              leaseId: orphanPhase1.lease.leaseId,
            })
          }
          if (revokeError) return false
          const stillEligible = await isOrphanedCredentialStillEligibleForPurge(txEm, row, effectiveCutoff)
          if (!stillEligible) return false
          const deleted = await hardDeleteCredentialRowIfUnreferenced(txEm, {
            id: row.id,
            integrationId: row.integration_id,
            tenantId: row.tenant_id,
            organizationId: row.organization_id,
            userId: row.user_id,
          })
          if (deleted) {
            // Clear any stale credentials_ref left on legacy soft-deleted or superseded disconnected channels.
            await clearStaleChannelCredentialRef(txEm, row.tenant_id, row.id)
          }
          return deleted
        },
      )
    } catch (phase3Err) {
      logger.warn('Failed to finalize orphaned credential cleanup; lease will expire via TTL', {
        credentialId: row.id,
        providerKey,
        err: phase3Err,
      })
      reportCleanupError(phase3Err, 'communication_channels.revocation_fence_release_failed', {
        channelId: row.channel_id ?? row.credential_key ?? row.id,
        providerKey,
      })
      if (revokeError) {
        reportCleanupError(revokeError, 'communication_channels.credentials_revoke_failed', {
          channelId: row.channel_id ?? row.credential_key ?? row.id,
          providerKey,
        })
      }
      continue
    }
    if (revokeError) {
      reportCleanupError(revokeError, 'communication_channels.credentials_revoke_failed', {
        channelId: row.channel_id ?? row.credential_key ?? row.id,
        providerKey,
      })
      continue
    }
    if (removed) {
      deletedCount += 1
    }
  }

  const cursorAdvanced = Boolean(
    lastScannedCursor && !cursorsEqual(lastScannedCursor, options.cursor),
  )
  const hasMore = budgetStopped || (candidates.length >= effectiveLimit && (cursorAdvanced || deletedCount > 0))
  return {
    affected: deletedCount,
    scanned,
    hasMore,
    ...(hasMore && lastScannedCursor ? { nextCursor: lastScannedCursor } : {}),
  }
}
