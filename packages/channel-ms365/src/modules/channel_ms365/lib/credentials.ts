import { z } from 'zod'
import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'

/**
 * Default Entra ID authority segment. `organizations` accepts work/school
 * accounts from any directory and rejects personal Microsoft accounts
 * (Outlook.com / Hotmail). Admins pin a directory (tenant) GUID or verified
 * domain to restrict consent to their own directory, or set `common` to also
 * accept personal accounts (Outlook.com uses the same Graph mail API, so the
 * adapter works unchanged). See spec D8.
 */
export const MS365_DEFAULT_TENANT = 'organizations'

/**
 * Tenant segment of the authority URL: a directory GUID, a verified domain
 * (`contoso.onmicrosoft.com`) or one of the well-known aliases. Anything else
 * would be interpolated into the login URL, so keep it to a strict charset.
 */
const TENANT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9.-]{0,254}$/

/**
 * Tenant-level OAuth client configuration. Stored on `IntegrationCredentials`
 * for the `ms365` provider (`integration_id = channel_ms365`, `user_id = NULL`)
 * once an admin registers the Entra app under Integrations. Per-user tokens
 * layer on top via `ms365UserCredentialsSchema`.
 */
export const ms365ClientCredentialsSchema = z
  .object({
    clientId: z.string({ error: 'OAuth Client ID required' }).min(1, 'OAuth Client ID required'),
    clientSecret: z.string({ error: 'OAuth Client Secret required' }).min(1, 'OAuth Client Secret required'),
    /** Blank falls back to `MS365_DEFAULT_TENANT` (`organizations`). */
    tenantId: z
      .string()
      .optional()
      .transform((value) => {
        const trimmed = typeof value === 'string' ? value.trim() : ''
        return trimmed.length > 0 ? trimmed : MS365_DEFAULT_TENANT
      })
      .refine((value) => TENANT_ID_PATTERN.test(value), {
        message: 'Tenant ID must be a directory GUID, a verified domain, or common / organizations / consumers',
      }),
    /** Space/comma-separated scopes; blank uses defaults. */
    scopes: z.string().optional(),
    /** Opt-in Outlook contacts import; adds the delegated `Contacts.Read` scope to new consents. */
    contactsImportEnabled: z.union([z.boolean(), z.string()]).optional(),
  })
  .strict()

export type Ms365ClientCredentials = z.infer<typeof ms365ClientCredentialsSchema>

/**
 * Per-user OAuth tokens stored on the per-user `IntegrationCredentials` row
 * (encrypted). The hub injects the tenant client_id / client_secret at
 * exchange/refresh time; the per-channel blob only persists the user-bound
 * tokens plus the mailbox identity.
 */
export const ms365UserCredentialsSchema = z
  .object({
    accessToken: z.string({ error: 'Access token required' }).min(1, 'Access token required'),
    /**
     * Entra issues a refresh token whenever `offline_access` is consented and
     * ROTATES it on every refresh. Optional in the schema so a legacy row that
     * never received one still parses — the runtime treats absence as
     * `requires_reauth` at the first refresh.
     */
    refreshToken: z.string().optional(),
    /** ISO timestamp of access-token expiry. */
    expiresAt: z.string().datetime().optional(),
    /** Scopes actually granted, as echoed by Entra (short names). */
    scopes: z.array(z.string()).optional(),
    /**
     * Full scope list (with resource URIs) requested at consent time. Refreshes
     * re-request exactly this list so a sovereign-cloud consent is never
     * swapped for the public-cloud defaults. Absent on legacy rows.
     */
    requestedScopes: z.array(z.string()).optional(),
    /** Primary SMTP address of the connected mailbox (`mail` ?? `userPrincipalName`). */
    email: z.string().email().optional(),
    /** Display name from the Graph profile. */
    displayName: z.string().optional(),
    /** Entra directory the user authenticated against (`tid` claim) — diagnostics only. */
    tenantId: z.string().optional(),
  })
  .passthrough()

export type Ms365UserCredentials = z.infer<typeof ms365UserCredentialsSchema>

/**
 * Per-channel sync state stored on `CommunicationChannel.channelState`.
 *
 *   deltaLink          — opaque Graph delta link for the Inbox; the terminal
 *                        cursor, advanced only after a full page drain.
 *   nextLink           — opaque Graph next link, present only while a
 *                        multi-page drain is in progress (mid-drain resume).
 *   deltaFloor         — fixed lower timestamp bound for the current unfiltered
 *                        Graph delta sequence. Older cursors have a Graph-side filter.
 *   receivedWatermark  — highest committed received timestamp, seeded at connect.
 *                        It becomes the next delta floor after a `410 Gone`.
 *   pendingWatermark   — highest `receivedDateTime` seen so far in an
 *                        in-progress multi-page drain; promoted to
 *                        `receivedWatermark` when the drain reaches a deltaLink.
 *
 * See `.ai/specs/2026-09-04-ms365-graph-email-channel.md` § Inbound sync model.
 */
export const ms365ChannelStateSchema = z
  .object({
    deltaLink: z.string().optional(),
    nextLink: z.string().optional(),
    deltaFloor: z.string().datetime().optional(),
    receivedWatermark: z.string().datetime().optional(),
    pendingWatermark: z.string().datetime().optional(),
    lastSyncedAt: z.string().datetime().optional(),
  })
  .partial()
  .passthrough()

export type Ms365ChannelState = z.infer<typeof ms365ChannelStateSchema>

/** OpenID Connect scopes — always requested so we get an id_token + refresh token. */
export const MS365_OIDC_SCOPES = ['offline_access', 'openid', 'profile', 'email']

export const MS365_DEFAULT_GRAPH_BASE_URL = 'https://graph.microsoft.com/v1.0'

/**
 * Sovereign-cloud override for the Graph base URL (e.g.
 * `https://graph.microsoft.us/v1.0`). Lives here rather than in `oauth.ts`
 * because the default scopes below are derived from it and `oauth.ts` already
 * imports this module.
 */
export function resolveGraphBaseUrl(): string {
  const raw = process.env.OM_CHANNEL_MS365_GRAPH_BASE_URL?.trim()
  if (raw && /^https:\/\/[^\s]+$/i.test(raw)) return raw.replace(/\/+$/, '')
  return MS365_DEFAULT_GRAPH_BASE_URL
}

/**
 * Graph delegated permissions the adapter needs, scoped to the Graph host the
 * deployment talks to. The resource in a v2.0 scope is the token audience, so
 * a US Government or China tenant must consent to `graph.microsoft.us/...`
 * (not `graph.microsoft.com/...`) or every Graph call answers 401.
 */
export function buildGraphScopes(graphBaseUrl: string = resolveGraphBaseUrl()): string[] {
  const origin = new URL(graphBaseUrl).origin
  return [`${origin}/User.Read`, `${origin}/Mail.ReadWrite`, `${origin}/Mail.Send`]
}

/** Default scopes for the public cloud; `defaultScopes()` honours the sovereign-cloud override. */
export const MS365_GRAPH_SCOPES = buildGraphScopes(MS365_DEFAULT_GRAPH_BASE_URL)
export const MS365_DEFAULT_SCOPES = [...MS365_OIDC_SCOPES, ...MS365_GRAPH_SCOPES]

export const MS365_CONTACTS_READ_SCOPE = 'Contacts.Read'

export type Ms365ScopeOptions = {
  /** Append the delegated `Contacts.Read` scope (consent path only, never on refresh). */
  contactsImport?: boolean
}

/**
 * Whether the tenant OAuth client config opts into the contacts import. A
 * boolean is returned as is; a string (written through the credentials API)
 * is parsed with `parseBooleanWithDefault`; anything else means `false`.
 */
export function isContactsImportEnabled(config: unknown): boolean {
  if (!config || typeof config !== 'object') return false
  const value = (config as { contactsImportEnabled?: unknown }).contactsImportEnabled
  if (typeof value === 'boolean') return value
  if (typeof value === 'string') return parseBooleanWithDefault(value, false)
  return false
}

/** `Contacts.Read` in the resource-qualified form `buildGraphScopes` uses for the Graph host. */
export function buildContactsReadScope(graphBaseUrl: string = resolveGraphBaseUrl()): string {
  return `${new URL(graphBaseUrl).origin}/${MS365_CONTACTS_READ_SCOPE}`
}

/**
 * Reduce a scope to its comparable name: the Graph resource origin
 * (the inverse of `buildGraphScopes`) is stripped and the name lowercased, so
 * Entra's short-name echo and the requested resource-URI list compare equal.
 */
export function normalizeGraphScopeName(scope: string, graphBaseUrl: string = resolveGraphBaseUrl()): string {
  const trimmed = scope.trim()
  const prefix = `${new URL(graphBaseUrl).origin}/`
  const withoutOrigin = trimmed.toLowerCase().startsWith(prefix.toLowerCase()) ? trimmed.slice(prefix.length) : trimmed
  return withoutOrigin.toLowerCase()
}

const CONTACTS_READ_GRANTING_SCOPES = new Set(['contacts.read', 'contacts.readwrite'])

/** True when the scope list carries a grant that allows reading the user's contacts. */
export function hasContactsReadScope(scopes: readonly string[] | null | undefined, graphBaseUrl: string = resolveGraphBaseUrl()): boolean {
  if (!Array.isArray(scopes)) return false
  return scopes.some(
    (scope) => typeof scope === 'string' && CONTACTS_READ_GRANTING_SCOPES.has(normalizeGraphScopeName(scope, graphBaseUrl)),
  )
}

function withContactsScope(scopes: string[], options: Ms365ScopeOptions | undefined): string[] {
  if (!options?.contactsImport) return scopes
  const graphBaseUrl = resolveGraphBaseUrl()
  const contactsScope = buildContactsReadScope(graphBaseUrl)
  const normalizedContacts = normalizeGraphScopeName(contactsScope, graphBaseUrl)
  if (scopes.some((scope) => normalizeGraphScopeName(scope, graphBaseUrl) === normalizedContacts)) return scopes
  return [...scopes, contactsScope]
}

/** The scopes requested when the admin leaves the override blank. */
export function defaultScopes(options?: Ms365ScopeOptions): string[] {
  return withContactsScope([...MS365_OIDC_SCOPES, ...buildGraphScopes()], options)
}

/**
 * Parse the admin's optional scope override. `offline_access` is re-added when
 * missing because without it Entra never issues a refresh token and every
 * channel would flip to `requires_reauth` after one hour.
 */
export function parseScopes(value: string | undefined, options?: Ms365ScopeOptions): string[] {
  if (!value || !value.trim()) return defaultScopes(options)
  const scopes = value
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
  if (!scopes.includes('offline_access')) scopes.unshift('offline_access')
  return withContactsScope(Array.from(new Set(scopes)), options)
}
