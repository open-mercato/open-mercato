import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import { withAdvisoryXactLock } from '@open-mercato/shared/lib/db/advisoryLock'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { extractAffectedRowCount, type RetentionMutationResult } from '@open-mercato/shared/lib/retention/prune'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { CommunicationChannel } from '../data/entities'
import type { ChannelAdapter, OAuthClientConfig } from './adapter'
import { getChannelAdapter } from './adapter-registry-singleton'
import type { ChannelCredentialsService } from './channel-credentials'
import { channelConnectionLockKey } from './channel-restore'
import { resolveOAuthClientCredentials } from './oauth-client-config'
import { COMMUNICATION_CHANNELS_QUEUES, getCommunicationChannelsQueue } from './queue'

const logger = createLogger('communication_channels').child({ component: 'credential-cleanup' })

const MINUTE_MS = 60_000
const MAX_UNDO_WINDOW_MINUTES = 7 * 24 * 60 // 7 days
const MAX_ORPHANED_PURGE_SLICE = 25
const NON_NEGATIVE_INTEGER_RE = /^\d+$/
const CHANNEL_INTEGRATION_PREFIX = 'channel_'

export const CHANNEL_CREDENTIAL_UNDO_WINDOW_ENV_VAR =
  'OM_COMMUNICATION_CHANNELS_CREDENTIAL_UNDO_WINDOW_MINUTES'
export const DEFAULT_CHANNEL_CREDENTIAL_UNDO_WINDOW_MINUTES = 15

const GLOBAL_WARNED_KEY = Symbol.for('@open-mercato/communication_channels.undoWindowWarned.v1')

export const channelCredentialCleanupPayloadSchema = z.object({
  channelId: z.string().uuid(),
  credentialsRef: z.string().uuid(),
  providerKey: z.string().min(1),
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

export type PurgeOrphanedChannelCredentialsResult = {
  affected: number
  scanned: number
  hasMore: boolean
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

function providerFamilyKeys(providerKey: string, adapter: ChannelAdapter | undefined): Set<string> {
  const keys = new Set<string>([providerKey])
  for (const fallback of adapter?.oauthClientFallbackProviderKeys ?? []) {
    if (fallback) keys.add(fallback)
  }
  return keys
}

function sharesProviderOAuthFamily(
  candidateProviderKey: string,
  candidateAdapter: ChannelAdapter | undefined,
  otherProviderKey: string,
  otherAdapter: ChannelAdapter | undefined,
): boolean {
  if (candidateProviderKey === otherProviderKey) return true
  const left = providerFamilyKeys(candidateProviderKey, candidateAdapter)
  const right = providerFamilyKeys(otherProviderKey, otherAdapter)
  for (const key of left) {
    if (right.has(key)) return true
  }
  return false
}

function sameAccountForRevocation(
  candidateIdentifier: string | null | undefined,
  otherIdentifier: string | null | undefined,
): boolean {
  const a = typeof candidateIdentifier === 'string' ? candidateIdentifier.trim().toLowerCase() : ''
  const b = typeof otherIdentifier === 'string' ? otherIdentifier.trim().toLowerCase() : ''
  // Conservative: when either identifier is absent we cannot prove the two channels
  // belong to distinct upstream accounts, so treat them as potentially sharing a grant.
  if (!a || !b) return true
  return a === b
}

/**
 * Providers such as Google OAuth2 revoke the entire user-to-client grant when a
 * refresh token is revoked. Before revoking at the provider, verify that this user
 * does not have another active channel for the same external account in the same
 * OAuth client family (e.g. a reconnected mailbox or a Google Calendar channel
 * sharing the Gmail OAuth client).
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
  const peers = await em.find(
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
  )
  return peers.some((peer) => {
    const peerAdapter = getAdapter(peer.providerKey)
    if (!sharesProviderOAuthFamily(input.providerKey, input.adapter, peer.providerKey, peerAdapter)) {
      return false
    }
    return sameAccountForRevocation(input.externalIdentifier, peer.externalIdentifier ?? null)
  })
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
          fallbackProviderKeys: adapter.oauthClientFallbackProviderKeys,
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
    await adapter.revokeCredentials({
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
  'status' | 'deletedAt' | 'credentialsRef' | 'lifecycleGeneration'
>

function evaluateChannelCleanupGuard(
  channel: ChannelCleanupGuardRow | null,
  payload: ChannelCredentialCleanupPayload,
): ChannelCleanupGuardReason | null {
  if (!channel) return null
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
    // `lifecycleGeneration` without restoring credentials or opening a new
    // credential undo window, so the original disconnect cleanup must proceed.
    const deletedWhileAlreadyDisconnected =
      channel.status === 'disconnected' && channel.deletedAt !== null && channel.credentialsRef === null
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
  // Atomic SQL guard inside the owner advisory-lock transaction: never deletes a
  // row that a concurrent undo or reconnect re-attached to an active channel.
  const result = await txEm.execute(
    `delete from integration_credentials ic
     where ic.id = ?
       and ic.integration_id = ?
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

export async function cleanupDisconnectedChannelCredentials(
  deps: {
    em: EntityManager
    credentialsService?: ChannelCredentialsService | null
    getAdapter?: (providerKey: string) => ChannelAdapter | undefined
  },
  rawPayload: unknown,
): Promise<ChannelCredentialCleanupResult> {
  const payload = channelCredentialCleanupPayloadSchema.parse(rawPayload)
  const { em, credentialsService } = deps

  const channel = await em.findOne(
    CommunicationChannel,
    { id: payload.channelId, tenantId: payload.tenantId },
    { fields: [...CHANNEL_CLEANUP_FIELDS] },
  )

  const precheckSkip = evaluateChannelCleanupGuard(channel, payload)
  if (precheckSkip) {
    return { status: 'skipped', reason: precheckSkip }
  }

  const liveReferences = await em.count(CommunicationChannel, {
    tenantId: payload.tenantId,
    credentialsRef: payload.credentialsRef,
    deletedAt: null,
    status: { $ne: 'disconnected' },
  })
  if (liveReferences > 0) {
    return { status: 'skipped', reason: 'credentials_referenced' }
  }

  const integrationId = `${CHANNEL_INTEGRATION_PREFIX}${payload.providerKey}`
  const credScope = {
    tenantId: payload.tenantId,
    organizationId: payload.organizationId ?? payload.tenantId,
    userId: payload.userId,
  }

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

  // Provider revocation runs OUTSIDE any database transaction or advisory lock.
  const revocation = await revokeChannelCredentialsBestEffort(em, {
    channelId: payload.channelId,
    providerKey: payload.providerKey,
    externalIdentifier: channel?.externalIdentifier ?? null,
    credentials: decryptedCredentials,
    scope: credScope,
    credentialsService,
    getAdapter: deps.getAdapter,
  })

  // Serialize final re-check + hard-delete against disconnect/delete undo and
  // reconnect under the owner connection advisory lock.
  const lockedOutcome = await withAdvisoryXactLock(
    em,
    channelConnectionLockKey(payload.tenantId, payload.userId),
    async (txEm): Promise<{ skipped?: ChannelCleanupGuardReason; deleted?: boolean }> => {
      const currentChannel = await txEm.findOne(
        CommunicationChannel,
        { id: payload.channelId, tenantId: payload.tenantId },
        { fields: [...CHANNEL_CLEANUP_FIELDS] },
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
  channel_id: string | null
  channel_external_identifier: string | null
}

/**
 * Operational retention sweep invoked by `integrations:credentials-pruner` via DI
 * (`communicationChannelsPurgeOrphanedCredentials`).
 *
 * Finds per-user `channel_%` rows in `integration_credentials` that are no longer
 * linked to an active channel and whose disconnect/delete undo window has elapsed,
 * attempts best-effort provider token revocation outside any open DB transaction,
 * and hard-deletes each row under the owner advisory lock with a final unreferenced guard.
 */
export async function purgeOrphanedChannelCredentials(options: {
  em: EntityManager
  cutoff: Date
  batchSize: number
  now: Date
  remainingBudgetMs?: number
  clock?: () => number
  credentialsService?: ChannelCredentialsService | null
  env?: Readonly<Record<string, string | undefined>>
  getAdapter?: (providerKey: string) => ChannelAdapter | undefined
}): Promise<PurgeOrphanedChannelCredentialsResult> {
  const { em, batchSize, now, credentialsService } = options
  if (batchSize <= 0) return { affected: 0, scanned: 0, hasMore: false }

  const clock = options.clock ?? (() => Date.now())
  const deadlineMs = options.remainingBudgetMs !== undefined
    ? clock() + Math.max(0, options.remainingBudgetMs)
    : null
  const effectiveLimit = Math.min(batchSize, MAX_ORPHANED_PURGE_SLICE)

  const undoCutoff = new Date(now.getTime() - readChannelCredentialUndoWindowMs(options.env))
  const effectiveCutoff = options.cutoff.getTime() < undoCutoff.getTime()
    ? options.cutoff
    : undoCutoff

  const candidates = await em.execute<OrphanedCredentialCandidateRow[]>(
    `select
       ic.id,
       ic.integration_id,
       ic.tenant_id,
       ic.organization_id,
       ic.user_id,
       ic.credential_key,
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
       )
     order by ic.updated_at asc, ic.id asc
     limit ?`,
    [
      effectiveCutoff,
      effectiveCutoff,
      effectiveCutoff,
      effectiveCutoff,
      effectiveCutoff,
      effectiveLimit,
    ],
  )

  let deletedCount = 0
  let scanned = 0
  let budgetStopped = false
  for (const row of candidates) {
    if (deadlineMs !== null && scanned > 0 && clock() >= deadlineMs) {
      budgetStopped = true
      break
    }
    scanned += 1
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

    // Revocation runs outside any DB transaction or advisory lock.
    await revokeChannelCredentialsBestEffort(em, {
      channelId: row.channel_id ?? row.credential_key ?? row.id,
      providerKey,
      externalIdentifier: row.channel_external_identifier,
      credentials: decryptedCredentials,
      scope: credScope,
      credentialsService,
      getAdapter: options.getAdapter,
    })

    const removed = await withAdvisoryXactLock(
      em,
      channelConnectionLockKey(row.tenant_id, row.user_id),
      async (txEm) => {
        const deleted = await hardDeleteCredentialRowIfUnreferenced(txEm, {
          id: row.id,
          integrationId: row.integration_id,
          tenantId: row.tenant_id,
          organizationId: row.organization_id,
          userId: row.user_id,
        })
        if (deleted) {
          // Clear any stale credentials_ref left on legacy soft-deleted or superseded disconnected channels.
          await txEm.execute(
            `update communication_channels
             set credentials_ref = null
             where tenant_id = ?
               and credentials_ref = ?
               and (deleted_at is not null or status = 'disconnected')`,
            [row.tenant_id, row.id],
            'run',
          )
        }
        return deleted
      },
    )
    if (removed) {
      deletedCount += 1
    }
  }

  return {
    affected: deletedCount,
    scanned,
    hasMore: budgetStopped || candidates.length >= effectiveLimit,
  }
}
