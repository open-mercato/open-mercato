import { LockMode } from '@mikro-orm/core'
import { raw, type EntityManager } from '@mikro-orm/postgresql'
import { CommunicationChannel } from '@open-mercato/core/modules/communication_channels/data/entities'
import { resolveChannelCredentials, type ChannelCredentialsService } from '@open-mercato/core/modules/communication_channels/lib/channel-credentials'
import { getChannelAdapter } from '@open-mercato/core/modules/communication_channels/lib/registry'
import { refreshCredentialsIfNeeded } from '@open-mercato/core/modules/communication_channels/lib/credential-refresh'
import { markChannelRequiresReauth } from '@open-mercato/core/modules/communication_channels/lib/channel-reauth'
import { pushRegister } from '@open-mercato/core/modules/communication_channels/commands/push-register'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { CALENDAR_SYNC_BACKSTOP_GRACE_MS, readCalendarSyncConfig } from './config'
import { CalendarAuthError, CalendarProviderUnavailableError, type CalendarProviderAuthContext, type CalendarProviderContext } from './provider'

const logger = createLogger('calendar_sync').child({ component: 'channel-reader' })

export type ChannelRowSnapshot = {
  id: string
  tenantId: string
  organizationId: string | null
  userId: string | null
  providerKey: string
  channelType: string
  externalIdentifier: string | null
  credentialsRef?: string | null
  status: string
  isActive: boolean
  lifecycleGeneration: string
  channelState: Record<string, unknown> | null
  updatedAt: Date | null
  deletedAt: Date | null
}

function toSnapshot(row: CommunicationChannel): ChannelRowSnapshot {
  return {
    id: row.id,
    tenantId: row.tenantId,
    organizationId: row.organizationId ?? null,
    userId: row.userId ?? null,
    providerKey: row.providerKey,
    channelType: row.channelType,
    externalIdentifier: row.externalIdentifier ?? null,
    credentialsRef: row.credentialsRef ?? null,
    status: row.status,
    isActive: row.isActive,
    lifecycleGeneration: String(row.lifecycleGeneration ?? '0'),
    channelState: (row.channelState as Record<string, unknown> | null) ?? null,
    updatedAt: row.updatedAt ?? null,
    deletedAt: row.deletedAt ?? null,
  }
}

export async function readChannelRow(
  em: EntityManager,
  channelId: string,
  tenantId: string,
  lockMode?: LockMode,
): Promise<ChannelRowSnapshot | null> {
  const row = await em.findOne(
    CommunicationChannel,
    { id: channelId, tenantId },
    lockMode ? { lockMode } : undefined,
  )
  return row ? toSnapshot(row) : null
}

export async function readChannelForShare(
  em: EntityManager,
  channelId: string,
  tenantId: string,
): Promise<ChannelRowSnapshot | null> {
  return readChannelRow(em, channelId, tenantId, LockMode.PESSIMISTIC_READ)
}

export async function readChannelForUpdate(
  em: EntityManager,
  channelId: string,
  tenantId: string,
): Promise<ChannelRowSnapshot | null> {
  return readChannelRow(em, channelId, tenantId, LockMode.PESSIMISTIC_WRITE)
}

export async function readChannelRowsByIds(
  em: EntityManager,
  channelIds: string[],
  tenantId: string,
  organizationId?: string,
): Promise<Map<string, ChannelRowSnapshot>> {
  const unique = Array.from(new Set(channelIds.filter(Boolean)))
  const map = new Map<string, ChannelRowSnapshot>()
  if (unique.length === 0) return map
  const rows = await findWithDecryption(
    em,
    CommunicationChannel,
    {
      id: { $in: unique },
      tenantId,
      ...(organizationId ? { $or: [{ organizationId }, { organizationId: null }] } : {}),
    },
    undefined,
    { tenantId, organizationId: organizationId ?? null },
  )
  for (const row of rows) {
    map.set(row.id, toSnapshot(row))
  }
  return map
}

export const readChannelsByIds = readChannelRowsByIds

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function buildAllowedChannelScopeCondition(
  allowedOrganizationIds: readonly string[],
): Record<string, unknown> {
  const validOrganizationIds = Array.from(
    new Set(
      allowedOrganizationIds
        .map((id) => id.trim())
        .filter((id) => UUID_RE.test(id)),
    ),
  )
  const pgUuidArrayLiteral = `{${validOrganizationIds.join(',')}}`
  return {
    [raw(
      (alias) => `not exists (
        select 1 from "communication_channels" ch
        where ch."id" = ${alias}."channel_id"
          and ch."tenant_id" = ${alias}."tenant_id"
          and ch."organization_id" is not null
          and not (ch."organization_id" = any(?::uuid[]))
      )`,
      [pgUuidArrayLiteral],
    )]: [],
  }
}

export async function resolveUserHomeOrganizationId(
  em: EntityManager,
  userId: string,
  tenantId: string,
): Promise<string | null> {
  if (!userId || !tenantId) return null
  const user = await findOneWithDecryption(
    em,
    User,
    { id: userId, tenantId, deletedAt: null },
    { fields: ['id', 'organizationId'] },
    { tenantId, organizationId: null },
  )
  return (user?.organizationId as string | null | undefined) ?? null
}

/**
 * Returns `true` only when the calendar connection's owning user exists in the
 * tenant, is not deleted, and is active (`isConfirmed: true`) (issue #13938).
 */
export async function isCalendarOwnerActive(
  em: EntityManager,
  userId: string | null | undefined,
  tenantId: string,
): Promise<boolean> {
  if (!userId || !tenantId) return false
  const user = await findOneWithDecryption(
    em,
    User,
    { id: userId, tenantId, deletedAt: null, isConfirmed: true },
    { fields: ['id'] },
    { tenantId, organizationId: null },
  )
  return Boolean(user)
}

/**
 * Batch-resolves which calendar connection owner IDs belong to active
 * (`isConfirmed: true`, non-deleted) users in the tenant.
 */
export async function findActiveCalendarOwnerIds(
  em: EntityManager,
  userIds: Iterable<string | null | undefined>,
  tenantId: string,
): Promise<Set<string>> {
  if (!tenantId) return new Set()
  const uniqueIds = Array.from(
    new Set(
      Array.from(userIds).filter((value): value is string => typeof value === 'string' && value.length > 0),
    ),
  )
  if (uniqueIds.length === 0) return new Set()
  const users = await findWithDecryption(
    em,
    User,
    { id: { $in: uniqueIds }, tenantId, deletedAt: null, isConfirmed: true },
    { fields: ['id'] },
    { tenantId, organizationId: null },
  )
  return new Set(users.map((user) => String(user.id)))
}

export async function markBackingChannelRequiresReauth(
  em: EntityManager,
  input: { channelId: string; tenantId: string; organizationId: string | null; reason: string },
): Promise<{ updated: boolean; matched: boolean; emitAfterCommit: () => Promise<void> }> {
  const result = await markChannelRequiresReauth(em, input)
  return {
    updated: result.matched,
    matched: result.matched,
    emitAfterCommit: result.emitAfterCommit,
  }
}

export type CredentialsServiceLike = ChannelCredentialsService & {
  resolveUpdatedAt?: (
    integrationId: string,
    scope: { organizationId: string | null; tenantId: string; userId?: string | null },
  ) => Promise<Date | null>
}

function calendarCredentialScope(channel: ChannelRowSnapshot) {
  return {
    tenantId: channel.tenantId,
    organizationId: channel.organizationId ?? channel.tenantId,
    userId: channel.userId,
  }
}

export async function resolveCalendarProviderCredentials(
  credentialsService?: CredentialsServiceLike | null,
  channel?: ChannelRowSnapshot | null,
): Promise<{ accessToken: string | null; credentials: Record<string, unknown> }> {
  if (!credentialsService || !channel) return { accessToken: null, credentials: {} }
  const channelAdapter = getChannelAdapter(channel.providerKey)
  const credScope = calendarCredentialScope(channel)

  const resolved = await resolveChannelCredentials(credentialsService, channel, credScope)
  if (!resolved && channel.userId) {
    throw new CalendarAuthError('Calendar authorization is missing')
  }
  let credentials = resolved ?? {}

  if (channelAdapter && typeof channelAdapter.refreshCredentials === 'function') {
    const refreshed = await refreshCredentialsIfNeeded(
      {
        adapter: channelAdapter,
        channelId: channel.id,
        credentialsRef: channel.credentialsRef,
        credentials,
        scope: credScope,
      },
      { credentialsService },
    )
    if (refreshed?.credentials && typeof refreshed.credentials === 'object') {
      credentials = refreshed.credentials
    }
  }

  const accessToken = typeof credentials.accessToken === 'string'
    ? credentials.accessToken
    : typeof credentials.access_token === 'string'
      ? credentials.access_token
      : null
  return { accessToken, credentials }
}

export async function buildCalendarProviderAuthContext(params: {
  em: EntityManager
  credentialsService: CredentialsServiceLike
  channel: ChannelRowSnapshot
  timeoutMs?: number
}): Promise<{
  authCtx: CalendarProviderAuthContext
  credentialsUpdatedAt: Date | null
  cleanup: () => void
}> {
  const { credentialsService, channel } = params
  const timeoutMs = params.timeoutMs ?? readCalendarSyncConfig().adapterCallTimeoutMs
  const { accessToken, credentials } = await resolveCalendarProviderCredentials(credentialsService, channel)
  const credentialsUpdatedAt = typeof credentialsService.resolveUpdatedAt === 'function'
    ? await credentialsService.resolveUpdatedAt(`channel_${channel.providerKey}`, calendarCredentialScope(channel))
    : null

  const deadline = Date.now() + timeoutMs
  const controller = new AbortController()
  const backstopTimer = setTimeout(() => {
    controller.abort(new CalendarProviderUnavailableError('Adapter call backstop timeout exceeded'))
  }, timeoutMs + CALENDAR_SYNC_BACKSTOP_GRACE_MS)

  return {
    authCtx: {
      accessToken,
      credentials,
      accountIdentifier: channel.externalIdentifier,
      signal: controller.signal,
      deadline,
    },
    credentialsUpdatedAt,
    cleanup: () => clearTimeout(backstopTimer),
  }
}

export async function buildCalendarProviderContext(params: {
  em: EntityManager
  credentialsService: CredentialsServiceLike
  channel: ChannelRowSnapshot
  externalCalendarId: string
  timeoutMs?: number
}): Promise<{
  ctx: CalendarProviderContext
  credentialsUpdatedAt: Date | null
  cleanup: () => void
}> {
  const { authCtx, credentialsUpdatedAt, cleanup } = await buildCalendarProviderAuthContext(params)
  return {
    ctx: {
      ...authCtx,
      externalCalendarId: params.externalCalendarId,
    },
    credentialsUpdatedAt,
    cleanup,
  }
}

/**
 * Ensures push registration is active via the provider-agnostic `communication_channels`
 * push lifecycle (`pushRegister`), skipping cleanly if the adapter has no push support or
 * `resolvePushNotificationUrl` returns null.
 */
export async function ensureCalendarPushRegistered(params: {
  em: EntityManager
  credentialsService: CredentialsServiceLike
  channel: ChannelRowSnapshot
  organizationId: string
}): Promise<void> {
  const { em, credentialsService, channel, organizationId } = params
  const channelAdapter = getChannelAdapter(channel.providerKey)
  if (!channelAdapter?.capabilities.realtimePush || typeof channelAdapter.registerPush !== 'function') {
    return
  }
  const pushStatus = channel.channelState?.pushStatus
  const expiresAt = channel.channelState?.pushExpiresAt
  const expirationMs = channel.channelState?.watchExpirationMs ?? (typeof expiresAt === 'string' ? Date.parse(expiresAt) : null)
  if (pushStatus === 'active' && (expirationMs == null || (typeof expirationMs === 'number' && expirationMs > Date.now()))) return

  try {
    const miniContainer = {
      resolve: (name: string) => {
        if (name === 'em') return em
        if (name === 'integrationCredentialsService') return credentialsService
        throw new Error(`Unregistered dependency in calendar push helper: ${name}`)
      },
    }
    await pushRegister({
      container: miniContainer as never,
      scope: {
        tenantId: channel.tenantId,
        organizationId,
        userId: channel.userId,
      },
      input: { channelId: channel.id },
    })
  } catch (err) {
    logger.warn('Calendar push registration failed (polling remains active)', {
      channelId: channel.id,
      providerKey: channel.providerKey,
      err,
    })
  }
}
