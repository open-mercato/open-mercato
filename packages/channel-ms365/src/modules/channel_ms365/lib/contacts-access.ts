/**
 * Resolves whether the calling user can read their Outlook contacts right now,
 * shared by the contacts routes and the import worker (spec § Fetch flow):
 * the caller's Microsoft 365 channel, the tenant opt-in flag, the per-user
 * token (refreshed through the hub helper) and the granted scope. Every gate
 * returns a stable code the routes map to `409 { code }`.
 */

import type { EntityManager } from '@mikro-orm/postgresql'
import type { ChannelAdapter } from '@open-mercato/core/modules/communication_channels/lib/adapter'
import { refreshCredentialsIfNeeded } from '@open-mercato/core/modules/communication_channels/lib/credential-refresh'
import { resolveOAuthClientCredentials } from '@open-mercato/core/modules/communication_channels/lib/oauth-client-config'
import { CommunicationChannel } from '@open-mercato/core/modules/communication_channels/data/entities'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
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
  | 'channel_not_connected'
  | 'channel_in_other_organization'
  | 'contacts_import_disabled'
  | 'contacts_scope_missing'
  | 'reauth_required'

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

type CredentialsServiceLike = {
  resolve: (
    integrationId: string,
    scope: { tenantId: string; organizationId: string; userId?: string | null },
  ) => Promise<Record<string, unknown> | null>
  save?: (
    integrationId: string,
    credentials: Record<string, unknown>,
    scope: { tenantId: string; organizationId: string; userId?: string | null },
  ) => Promise<void>
}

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
  /** Advisory: derived from the scopes stored at the last token exchange. */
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
}

export type ContactsAccessDenied = ContactsAccessFacts &
  (
    | { ok: false; code: 'channel_in_other_organization'; organizationId: string | null }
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

function isLiveChannel(channel: CommunicationChannel): boolean {
  return channel.isActive !== false && channel.status !== 'disconnected'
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

async function readUserCredentials(
  credentialsService: CredentialsServiceLike | null,
  scope: ContactsCredentialsScope,
): Promise<Record<string, unknown> | null> {
  if (!credentialsService) return null
  const row = await credentialsService.resolve(MS365_INTEGRATION_ID, scope)
  return row && typeof row === 'object' ? row : null
}

function parseUserCredentials(raw: Record<string, unknown> | null): Ms365UserCredentials | null {
  if (!raw) return null
  const parsed = ms365UserCredentialsSchema.safeParse(raw)
  return parsed.success ? parsed.data : null
}

function grantedScopeList(credentials: Ms365UserCredentials | null): string[] {
  if (!credentials) return []
  if (Array.isArray(credentials.scopes) && credentials.scopes.length > 0) return credentials.scopes
  return Array.isArray(credentials.requestedScopes) ? credentials.requestedScopes : []
}

function pickChannel(channels: CommunicationChannel[], credentials: Ms365UserCredentials | null): CommunicationChannel {
  const mailbox = normalizeEmail(credentials?.email)
  if (mailbox) {
    const matching = channels.find((channel) => normalizeEmail(channel.externalIdentifier) === mailbox)
    if (matching) return matching
  }
  return channels[0]
}

/**
 * Resolve the caller's contacts access. Gates, in order:
 * `channel_not_connected` → `channel_in_other_organization` →
 * `contacts_import_disabled` → `reauth_required` (no usable token, or the hub
 * flagged the channel) → `contacts_scope_missing`. Tokens are refreshed only
 * when every gate passes; the channel status itself is left to the hub poller.
 */
export async function resolveContactsAccess(
  scope: ContactsAccessScope,
  deps: ContactsAccessDeps,
): Promise<ContactsAccessResult> {
  const channels = await loadCallerChannels(deps.em, scope)
  const mailboxEmails = Array.from(
    new Set(channels.map((channel) => normalizeEmail(channel.externalIdentifier)).filter((email): email is string => email !== null)),
  )
  const facts: ContactsAccessFacts = { channel: null, mailboxEmails, contactsImportEnabled: false, scopeGranted: false }
  if (channels.length === 0) return { ...facts, ok: false, code: 'channel_not_connected' }

  const inOrganization = channels.filter((channel) => channel.organizationId === scope.organizationId)
  if (inOrganization.length === 0) {
    const elsewhere = channels[0]
    return {
      ...facts,
      channel: toSummary(elsewhere),
      ok: false,
      code: 'channel_in_other_organization',
      organizationId: elsewhere.organizationId ?? null,
    }
  }

  const credentialsScope: ContactsCredentialsScope = {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    userId: scope.userId,
  }
  const rawCredentials = await readUserCredentials(deps.credentialsService, credentialsScope)
  const storedCredentials = parseUserCredentials(rawCredentials)
  const channel = pickChannel(inOrganization, storedCredentials)
  const clientConfig = await resolveOAuthClientCredentials(deps.credentialsService, MS365_PROVIDER_KEY, {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
  })
  const resolvedFacts: ContactsAccessFacts = {
    channel: toSummary(channel),
    mailboxEmails,
    contactsImportEnabled: isContactsImportEnabled(clientConfig),
    scopeGranted: hasContactsReadScope(grantedScopeList(storedCredentials)),
  }
  if (!resolvedFacts.contactsImportEnabled) return { ...resolvedFacts, ok: false, code: 'contacts_import_disabled' }
  if (!storedCredentials || !rawCredentials || channel.status === 'requires_reauth') {
    return { ...resolvedFacts, ok: false, code: 'reauth_required' }
  }
  if (!resolvedFacts.scopeGranted) return { ...resolvedFacts, ok: false, code: 'contacts_scope_missing' }

  const adapter = deps.adapter ?? getMs365ChannelAdapter()
  const refresh = deps.refreshCredentials ?? refreshCredentialsIfNeeded
  const createClient = deps.createClient ?? getGraphContactsClient
  const refreshDeps = { credentialsService: deps.credentialsService, logger: deps.logger }

  const initial = await refresh({ adapter, channelId: channel.id, credentials: rawCredentials, scope: credentialsScope }, refreshDeps)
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
          { adapter, channelId: channel.id, credentials: currentRaw, scope: credentialsScope, force: true },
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
  }
  return granted
}

function toClientCredentials(raw: Record<string, unknown>, parsed: Ms365UserCredentials): GraphContactsCredentials {
  return { accessToken: parsed.accessToken, testContacts: raw.testContacts }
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
