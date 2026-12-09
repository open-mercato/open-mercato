/**
 * Resolves whether the calling user can read their Outlook contacts right now,
 * shared by the contacts routes and the import worker (spec § Fetch flow):
 * the caller's Microsoft 365 channel, the tenant opt-in flag, the per-user
 * token (refreshed through the hub helper) and the granted scope. Every gate
 * returns a stable code the routes map to `409 { code }`.
 */

import type { EntityManager } from '@mikro-orm/postgresql'
import type { ChannelAdapter } from '@open-mercato/core/modules/communication_channels/lib/adapter'
import {
  resolveChannelCredentials,
  type ChannelCredentialsService,
} from '@open-mercato/core/modules/communication_channels/lib/channel-credentials'
import { refreshCredentialsIfNeeded } from '@open-mercato/core/modules/communication_channels/lib/credential-refresh'
import { resolveOAuthClientCredentials } from '@open-mercato/core/modules/communication_channels/lib/oauth-client-config'
import { CommunicationChannel } from '@open-mercato/core/modules/communication_channels/data/entities'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { getMs365ChannelAdapter } from './adapter'
import {
  hasContactsReadScope,
  isContactsImportEnabled,
  ms365UserCredentialsSchema,
  type Ms365UserCredentials,
} from './credentials'
import { GraphApiError } from './graph-request'
import {
  getGraphContactsClient,
  isGraphContactsScopeMissingError,
  type GraphContactsClient,
  type GraphContactsCredentials,
} from './graph-contacts-client'

export const MS365_PROVIDER_KEY = 'ms365'
export const MS365_INTEGRATION_ID = 'channel_ms365'

export type ContactsAccessGateCode =
  | 'contacts_import_disabled'
  | 'channel_not_connected'
  | 'channel_without_organization'
  | 'channel_in_other_organization'
  | 'reauth_required'
  | 'contacts_scope_missing'

export type ContactsGraphFailureCode = 'contacts_scope_missing' | 'reauth_required' | 'provider_unavailable'

export type ContactsAccessScope = {
  tenantId: string
  /** The organization the caller has selected (the import's organization in the worker). */
  organizationId: string
  /** `auth.sub` on routes, the import row's `user_id` in the worker. */
  userId: string
}

export type ContactsCredentialsScope = {
  tenantId: string
  organizationId: string
  userId: string
}

export type ContactsChannelSummary = {
  id: string
  email: string | null
  status: string
  organizationId: string | null
}

type CredentialsServiceLike = ChannelCredentialsService

export type ContactsAccessDeps = {
  em: EntityManager
  /** The `integrationCredentialsService` from DI; `null` when the integrations module is unavailable. */
  credentialsService: CredentialsServiceLike | null
  adapter?: ChannelAdapter
  refreshCredentials?: typeof refreshCredentialsIfNeeded
  createClient?: (credentials: GraphContactsCredentials) => GraphContactsClient
  logger?: (...args: unknown[]) => void
}

export type ContactsAccessFacts = {
  channel: ContactsChannelSummary | null
  /** Mailbox addresses of all the caller's live Microsoft 365 channels (for `excludeDomains`). */
  mailboxEmails: string[]
  contactsImportEnabled: boolean
  /**
   * Advisory: `false` only when the credentials store the scopes Entra granted
   * and they lack `Contacts.Read`; without a stored list the Graph call decides.
   */
  scopeGranted: boolean
}

export type ContactsAccessGranted = ContactsAccessFacts & {
  ok: true
  channel: ContactsChannelSummary
  credentials: Ms365UserCredentials
  credentialsScope: ContactsCredentialsScope
  client: GraphContactsClient
  /**
   * Run a Graph call with the current client. A 401 triggers one forced
   * refresh and one retry; a second 401 (or a failed refresh) throws
   * `ContactsAccessError('reauth_required')`. A 403 throws
   * `ContactsAccessError('contacts_scope_missing')`.
   */
  withClient<T>(operation: (client: GraphContactsClient) => Promise<T>): Promise<T>
  /**
   * Adopt a freshly read credentials blob (the import worker's per-item
   * re-check): refresh it when it is inside its refresh window and swap the
   * client. `false` when the result is not a usable token.
   */
  renewCredentials(raw: Record<string, unknown>): Promise<boolean>
}

export type ContactsAccessDenied = ContactsAccessFacts &
  (
    | { ok: false; code: 'channel_in_other_organization'; organizationId: string }
    | { ok: false; code: Exclude<ContactsAccessGateCode, 'channel_in_other_organization'> }
  )

export type ContactsAccessResult = ContactsAccessGranted | ContactsAccessDenied

export class ContactsAccessError extends Error {
  readonly code: ContactsGraphFailureCode
  readonly retryAfterMs: number | undefined
  readonly graphError: unknown

  constructor(code: ContactsGraphFailureCode, options: { retryAfterMs?: number; graphError?: unknown } = {}) {
    super(`[internal] Microsoft 365 contacts access failed: ${code}`)
    this.name = 'ContactsAccessError'
    this.code = code
    this.retryAfterMs = options.retryAfterMs
    this.graphError = options.graphError
  }
}

/**
 * Map an error thrown by a contacts Graph call (directly or through
 * `withClient`) to the route/worker failure code, or `null` when it is not a
 * Graph failure (a programming error the caller must rethrow and report).
 */
export function classifyContactsGraphError(
  error: unknown,
): { code: ContactsGraphFailureCode; retryAfterMs?: number } | null {
  if (error instanceof ContactsAccessError) {
    return error.retryAfterMs !== undefined ? { code: error.code, retryAfterMs: error.retryAfterMs } : { code: error.code }
  }
  if (isGraphContactsScopeMissingError(error)) return { code: 'contacts_scope_missing' }
  if (error instanceof GraphApiError) {
    if (error.status === 401) return { code: 'reauth_required' }
    if (error.status === 403) return { code: 'contacts_scope_missing' }
    if (error.transient) {
      return error.retryAfterMs !== undefined
        ? { code: 'provider_unavailable', retryAfterMs: error.retryAfterMs }
        : { code: 'provider_unavailable' }
    }
  }
  return null
}

function isUnauthorized(error: unknown): boolean {
  return error instanceof GraphApiError && error.status === 401
}

function normalizeEmail(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim().toLowerCase()
  return trimmed.length > 0 ? trimmed : null
}

function connectedTime(channel: CommunicationChannel): number {
  const connected = channel.connectedAt instanceof Date ? channel.connectedAt.getTime() : Number.NaN
  if (Number.isFinite(connected)) return connected
  return channel.createdAt instanceof Date ? channel.createdAt.getTime() : 0
}

function toSummary(channel: CommunicationChannel): ContactsChannelSummary {
  return {
    id: channel.id,
    email: normalizeEmail(channel.externalIdentifier),
    status: channel.status,
    organizationId: channel.organizationId ?? null,
  }
}

function hasCredentialsRef(channel: CommunicationChannel): boolean {
  return typeof channel.credentialsRef === 'string' && channel.credentialsRef.length > 0
}

function isLiveChannel(channel: CommunicationChannel): boolean {
  return (
    !channel.deletedAt &&
    channel.isActive !== false &&
    channel.status !== 'disconnected' &&
    hasCredentialsRef(channel)
  )
}

async function loadCallerChannels(em: EntityManager, scope: ContactsAccessScope): Promise<CommunicationChannel[]> {
  const rows = await findWithDecryption(
    em,
    CommunicationChannel,
    { tenantId: scope.tenantId, userId: scope.userId, providerKey: MS365_PROVIDER_KEY, deletedAt: null },
    undefined,
    { tenantId: scope.tenantId, organizationId: scope.organizationId },
  )
  return rows.filter(isLiveChannel).sort((left, right) => connectedTime(right) - connectedTime(left))
}

/** The channel's own credentials row (its `credentialsRef`), never another mailbox's. */
async function readChannelCredentials(
  credentialsService: CredentialsServiceLike | null,
  channel: CommunicationChannel,
  scope: ContactsCredentialsScope,
): Promise<Record<string, unknown> | null> {
  if (!credentialsService) return null
  const row = await resolveChannelCredentials(
    credentialsService,
    { providerKey: MS365_PROVIDER_KEY, userId: scope.userId, credentialsRef: channel.credentialsRef },
    scope,
  )
  return row && typeof row === 'object' ? row : null
}

function parseUserCredentials(raw: Record<string, unknown> | null): Ms365UserCredentials | null {
  if (!raw) return null
  const parsed = ms365UserCredentialsSchema.safeParse(raw)
  return parsed.success ? parsed.data : null
}

/**
 * The scope gate applies only when the credentials store the list Entra
 * granted; without one (legacy rows) the Graph call is authoritative.
 */
function isScopeGranted(credentials: Ms365UserCredentials): boolean {
  if (!Array.isArray(credentials.scopes) || credentials.scopes.length === 0) return true
  return hasContactsReadScope(credentials.scopes)
}

/**
 * A stored email that differs from the channel's mailbox means the row holds
 * another mailbox's token; credentials without an email are accepted.
 */
function credentialsMatchChannel(channel: CommunicationChannel, credentials: Ms365UserCredentials): boolean {
  const mailbox = normalizeEmail(credentials.email)
  return !mailbox || mailbox === normalizeEmail(channel.externalIdentifier)
}

/** The tenant opt-in flag for the organization, read from the OAuth client config. */
export async function resolveContactsImportEnabled(
  scope: { tenantId: string; organizationId: string },
  credentialsService: CredentialsServiceLike | null,
): Promise<boolean> {
  const clientConfig = await resolveOAuthClientCredentials(credentialsService, MS365_PROVIDER_KEY, {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
  })
  return isContactsImportEnabled(clientConfig)
}

/**
 * Resolve the caller's contacts access. Gates, in order (the route checks
 * `crm_unavailable` before calling this): `contacts_import_disabled` →
 * `channel_not_connected` → `channel_without_organization` →
 * `channel_in_other_organization` → `reauth_required` (no usable token on the
 * most recently connected channel in the organization, a stored token of
 * another mailbox, or a channel the hub flagged) → `contacts_scope_missing`.
 * Tokens are read from and refreshed into that channel's own credentials row
 * (`credentialsRef`) only when every gate passes; the channel status itself is
 * left to the hub poller.
 */
export async function resolveContactsAccess(
  scope: ContactsAccessScope,
  deps: ContactsAccessDeps,
): Promise<ContactsAccessResult> {
  const contactsImportEnabled = await resolveContactsImportEnabled(scope, deps.credentialsService)
  const channels = await loadCallerChannels(deps.em, scope)
  const mailboxEmails = Array.from(
    new Set(channels.map((channel) => normalizeEmail(channel.externalIdentifier)).filter((email): email is string => email !== null)),
  )
  const inOrganization = channels.filter((channel) => channel.organizationId === scope.organizationId)
  const mostRecent = inOrganization[0] ?? channels[0] ?? null
  const facts: ContactsAccessFacts = {
    channel: mostRecent ? toSummary(mostRecent) : null,
    mailboxEmails,
    contactsImportEnabled,
    scopeGranted: false,
  }
  if (!contactsImportEnabled) return { ...facts, ok: false, code: 'contacts_import_disabled' }
  if (!mostRecent) return { ...facts, ok: false, code: 'channel_not_connected' }
  if (inOrganization.length === 0) {
    if (!mostRecent.organizationId) return { ...facts, ok: false, code: 'channel_without_organization' }
    return { ...facts, ok: false, code: 'channel_in_other_organization', organizationId: mostRecent.organizationId }
  }

  const credentialsScope: ContactsCredentialsScope = {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    userId: scope.userId,
  }
  const channel = inOrganization[0]
  const rawCredentials = await readChannelCredentials(deps.credentialsService, channel, credentialsScope)
  const storedCredentials = parseUserCredentials(rawCredentials)
  if (!rawCredentials || !storedCredentials) return { ...facts, ok: false, code: 'reauth_required' }
  if (!credentialsMatchChannel(channel, storedCredentials)) return { ...facts, ok: false, code: 'reauth_required' }
  const resolvedFacts: ContactsAccessFacts = {
    ...facts,
    channel: toSummary(channel),
    scopeGranted: isScopeGranted(storedCredentials),
  }
  if (channel.status === 'requires_reauth') return { ...resolvedFacts, ok: false, code: 'reauth_required' }
  if (!resolvedFacts.scopeGranted) return { ...resolvedFacts, ok: false, code: 'contacts_scope_missing' }

  const adapter = deps.adapter ?? getMs365ChannelAdapter()
  const refresh = deps.refreshCredentials ?? refreshCredentialsIfNeeded
  const createClient = deps.createClient ?? getGraphContactsClient
  const refreshDeps = { credentialsService: deps.credentialsService, logger: deps.logger }

  const initial = await refresh({ adapter, channelId: channel.id, credentialsRef: channel.credentialsRef, credentials: rawCredentials, scope: credentialsScope }, refreshDeps)
  let currentRaw = initial.credentials
  const current = parseUserCredentials(currentRaw)
  if (!current) return { ...resolvedFacts, ok: false, code: 'reauth_required' }

  const granted: ContactsAccessGranted = {
    ...resolvedFacts,
    ok: true,
    channel: toSummary(channel),
    credentials: current,
    credentialsScope,
    client: createClient(toClientCredentials(currentRaw, current)),
    async withClient<T>(operation: (client: GraphContactsClient) => Promise<T>): Promise<T> {
      try {
        return await runMapped(operation, granted.client)
      } catch (error) {
        if (!(error instanceof ContactsAccessError) || error.code !== 'reauth_required' || !isUnauthorized(error.graphError)) {
          throw error
        }
        const forced = await refresh(
          { adapter, channelId: channel.id, credentialsRef: channel.credentialsRef, credentials: currentRaw, scope: credentialsScope, force: true },
          refreshDeps,
        )
        const next = forced.refreshed ? parseUserCredentials(forced.credentials) : null
        if (!next) throw error
        currentRaw = forced.credentials
        granted.credentials = next
        granted.client = createClient(toClientCredentials(currentRaw, next))
        return runMapped(operation, granted.client)
      }
    },
    async renewCredentials(raw: Record<string, unknown>): Promise<boolean> {
      const renewed = await refresh(
        { adapter, channelId: channel.id, credentialsRef: channel.credentialsRef, credentials: raw, scope: credentialsScope },
        refreshDeps,
      )
      const next = parseUserCredentials(renewed.credentials)
      if (!next) return false
      currentRaw = renewed.credentials
      granted.credentials = next
      granted.client = createClient(toClientCredentials(currentRaw, next))
      return true
    },
  }
  return granted
}

export type ContactsImportChannelCheckCode = 'channel_not_connected' | 'channel_changed' | 'reauth_required'

export type ContactsImportChannelCheck =
  | {
      ok: true
      channel: ContactsChannelSummary
      /** The raw credentials blob, for `refreshCredentialsIfNeeded` before the item. */
      credentials: Record<string, unknown>
      credentialsScope: ContactsCredentialsScope
    }
  | { ok: false; code: ContactsImportChannelCheckCode }

/**
 * Per-item re-check for the import worker (spec § Import flow): re-read the
 * import's channel by id (deleted, inactive, disconnected or without
 * `credentials_ref` → `channel_not_connected`), then read that channel's own
 * credentials row exactly as the fetch flow does. Credentials whose stored
 * email differs from the channel's mailbox → `channel_changed`; no usable user
 * credentials → `reauth_required`.
 */
export async function verifyContactsImportChannel(
  input: ContactsAccessScope & { channelId: string },
  deps: Pick<ContactsAccessDeps, 'em' | 'credentialsService'>,
): Promise<ContactsImportChannelCheck> {
  const channel = await findOneWithDecryption(
    deps.em,
    CommunicationChannel,
    {
      id: input.channelId,
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      userId: input.userId,
      providerKey: MS365_PROVIDER_KEY,
    },
    undefined,
    { tenantId: input.tenantId, organizationId: input.organizationId },
  )
  if (!channel || !isLiveChannel(channel)) return { ok: false, code: 'channel_not_connected' }
  const credentialsScope: ContactsCredentialsScope = {
    tenantId: input.tenantId,
    organizationId: channel.organizationId ?? input.tenantId,
    userId: input.userId,
  }
  const rawCredentials = await readChannelCredentials(deps.credentialsService, channel, credentialsScope)
  const storedCredentials = parseUserCredentials(rawCredentials)
  if (!rawCredentials || !storedCredentials) return { ok: false, code: 'reauth_required' }
  if (!credentialsMatchChannel(channel, storedCredentials)) return { ok: false, code: 'channel_changed' }
  return { ok: true, channel: toSummary(channel), credentials: rawCredentials, credentialsScope }
}

function toClientCredentials(raw: Record<string, unknown>, parsed: Ms365UserCredentials): GraphContactsCredentials {
  return {
    accessToken: parsed.accessToken,
    testContacts: raw.testContacts,
    testGraphStatus: raw.testGraphStatus,
    testGraphDelayMs: raw.testGraphDelayMs,
  }
}

async function runMapped<T>(operation: (client: GraphContactsClient) => Promise<T>, client: GraphContactsClient): Promise<T> {
  try {
    return await operation(client)
  } catch (error) {
    const classified = classifyContactsGraphError(error)
    if (!classified || error instanceof ContactsAccessError) throw error
    throw new ContactsAccessError(classified.code, { retryAfterMs: classified.retryAfterMs, graphError: error })
  }
}
