/**
 * Shared plumbing for the `channel_ms365` contacts routes (spec § API
 * Contracts → Phase 2): request context and organization scope, stable error
 * bodies `{ error, code, organizationId?, retryAfterMs?, fieldErrors? }`,
 * wildcard-aware feature checks, soft-resolved optional peers, the per-user
 * rate limit, the opaque fetch cursor, and the unexpected-error fallback.
 */

import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import type { OrganizationScope } from '@open-mercato/shared/lib/auth/principal-service'
import {
  organizationScopeRequiredResponse,
  resolveSingleOrganizationIdOrDeny,
} from '@open-mercato/shared/lib/auth/organizationScope'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import type { ProgressService } from '@open-mercato/core/modules/progress/lib/progressService'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { readEndpointRateLimitConfig } from '@open-mercato/shared/lib/ratelimit/config'
import {
  RATE_LIMIT_ERROR_FALLBACK,
  RATE_LIMIT_ERROR_KEY,
  checkRateLimit,
} from '@open-mercato/shared/lib/ratelimit/helpers'
import type { RateLimiterService } from '@open-mercato/shared/lib/ratelimit/service'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { ContactsAccessDeps, ContactsAccessDenied } from './contacts-access'
import type { Ms365ContactImport } from '../data/entities'
import {
  resolveContactImportEffectiveStatus,
  type ContactImportJobSignal,
} from './contact-import-reconciliation'
import { GRAPH_CONTACTS_MAX_SKIP } from './graph-contacts-client'

export const CONTACTS_IMPORT_FEATURE = 'channel_ms365.contacts.import'
export const CHANNEL_MS365_CONFIGURE_FEATURE = 'channel_ms365.configure'
export const CUSTOMERS_PEOPLE_VIEW_FEATURE = 'customers.people.view'
export const CUSTOMERS_PEOPLE_MANAGE_FEATURE = 'customers.people.manage'
export const CUSTOMERS_COMPANIES_VIEW_FEATURE = 'customers.companies.view'
export const CUSTOMERS_COMPANIES_MANAGE_FEATURE = 'customers.companies.manage'
export const PROGRESS_VIEW_FEATURE = 'progress.view'
export const CONTACT_IMPORT_RESOURCE_KIND = 'channel_ms365.contact_import'
export const CONTACT_MATCH_SERVICE_NAME = 'customerContactMatchService'
export const NO_STORE_HEADERS = { 'Cache-Control': 'no-store' } as const

export const CONTACTS_FETCH_RATE_LIMIT = readEndpointRateLimitConfig('CHANNEL_MS365_CONTACTS_FETCH', {
  points: 30,
  duration: 60,
  keyPrefix: 'channel_ms365:contacts_fetch',
})

export const CONTACTS_IMPORT_RATE_LIMIT = readEndpointRateLimitConfig('CHANNEL_MS365_CONTACTS_IMPORT', {
  points: 10,
  duration: 60,
  keyPrefix: 'channel_ms365:contacts_import',
})

const logger = createLogger('channel_ms365').child({ component: 'contacts-routes' })

export type Translate = (key: string, fallback?: string, params?: Record<string, string | number>) => string

export type ContactsRouteHandlerContext = {
  auth?: AuthContext | null
  params?: Promise<Record<string, string | string[] | undefined>> | Record<string, string | string[] | undefined>
}

export type ContactsRouteContext = {
  container: AwilixContainer
  em: EntityManager
  auth: NonNullable<AuthContext>
  organizationScope: OrganizationScope
  tenantId: string
  organizationId: string
  userId: string
  translate: Translate
}

const ERROR_FALLBACKS: Record<string, string> = {
  channel_not_connected: 'Your Microsoft 365 mailbox is not connected.',
  channel_without_organization:
    'Your mailbox was connected without an organization. Remove it under Profile > Communication channels and connect it again with an organization selected.',
  channel_in_other_organization: 'Your mailbox is connected in another organization. Switch to it to import contacts.',
  contacts_import_disabled: 'Contacts import is turned off for this organization.',
  contacts_scope_missing: 'Reconnect Microsoft 365 and grant access to your contacts.',
  reauth_required: 'Reconnect your Microsoft 365 mailbox.',
  crm_unavailable: 'The CRM is not available.',
  provider_unavailable: 'Microsoft 365 is not responding. Try again in a moment.',
  invalid_cursor: 'The contact list changed. Showing the first page again.',
  import_in_progress: 'You already have an import in progress. Wait for it to finish or cancel it.',
  import_not_found: 'The import was not found.',
  company_not_found: 'One of the chosen companies no longer exists.',
  progress_unavailable: 'The import could not be started because progress tracking is unavailable.',
  enqueue_failed: 'The import could not be queued. Try again.',
  forbidden: 'You do not have permission to do this.',
  validation_failed: 'Some selected contacts could not be imported. Review the selection and try again.',
  unknown: 'Something went wrong. Try again.',
}

export function contactsErrorMessage(translate: Translate, code: string): string {
  return translate(`channel_ms365.contactsImport.errors.${code}`, ERROR_FALLBACKS[code] ?? ERROR_FALLBACKS.unknown)
}

export function contactsErrorResponse(
  translate: Translate,
  status: number,
  code: string,
  extra: { organizationId?: string | null; retryAfterMs?: number; fieldErrors?: Record<string, string> } = {},
): NextResponse {
  const body: Record<string, unknown> = { error: contactsErrorMessage(translate, code), code }
  if (extra.organizationId !== undefined) body.organizationId = extra.organizationId
  if (extra.retryAfterMs !== undefined) body.retryAfterMs = extra.retryAfterMs
  if (extra.fieldErrors !== undefined) body.fieldErrors = extra.fieldErrors
  return NextResponse.json(body, { status, headers: NO_STORE_HEADERS })
}

export type ContactsStatusGateCode = ContactsAccessDenied['code'] | 'crm_unavailable'

export type ContactsStatusGate = { code: ContactsStatusGateCode; organizationId?: string }

/** The first failing gate as `GET contacts/status` reports it (`crm_unavailable` first). */
export function contactsStatusGate(input: {
  crmAvailable: boolean
  access: ContactsAccessDenied | { ok: true }
}): ContactsStatusGate | null {
  if (!input.crmAvailable) return { code: 'crm_unavailable' }
  const { access } = input
  if (access.ok) return null
  if (access.code === 'channel_in_other_organization') return { code: access.code, organizationId: access.organizationId }
  return { code: access.code }
}

export function accessGateResponse(translate: Translate, denied: ContactsAccessDenied): NextResponse {
  if (denied.code === 'channel_in_other_organization') {
    return contactsErrorResponse(translate, 409, denied.code, { organizationId: denied.organizationId })
  }
  return contactsErrorResponse(translate, 409, denied.code)
}

export function validationErrorResponse(translate: Translate, error: z.ZodError, prefix?: string): NextResponse {
  const fieldErrors: Record<string, string> = {}
  for (const issue of error.issues) {
    const path = [...(prefix ? [prefix] : []), ...issue.path.map(String)].join('.') || 'body'
    if (!(path in fieldErrors)) fieldErrors[path] = issue.code === 'custom' ? issue.message : issue.code
  }
  return contactsErrorResponse(translate, 400, 'validation_failed', { fieldErrors })
}

export function notFoundResponse(translate: Translate): NextResponse {
  return contactsErrorResponse(translate, 404, 'import_not_found')
}

export function jsonNoStore(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: NO_STORE_HEADERS })
}

export function withNoStore(response: Response): Response {
  const headers = new Headers(response.headers)
  headers.set('Cache-Control', NO_STORE_HEADERS['Cache-Control'])
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
}

function resolveUserId(auth: NonNullable<AuthContext>): string | null {
  if (typeof auth.sub === 'string' && auth.sub.trim().length > 0) return auth.sub
  return null
}

/**
 * Authenticated caller, one request container, and the single selected
 * organization. `write: true` additionally refuses a selection the scope
 * resolver rejected, so a mutation never targets a fallback organization.
 */
export async function resolveContactsRouteContext(
  req: Request,
  context: ContactsRouteHandlerContext | undefined,
  options: { write?: boolean } = {},
): Promise<ContactsRouteContext | Response> {
  const { translate } = await resolveTranslations()
  const auth = context?.auth ?? null
  const userId = auth ? resolveUserId(auth) : null
  if (!auth || !auth.tenantId || !userId) {
    return NextResponse.json({ error: translate('api.errors.unauthorized', 'Unauthorized') }, { status: 401, headers: NO_STORE_HEADERS })
  }
  const container = await createRequestContainer()
  const organizationScope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
  const organizationId = resolveSingleOrganizationIdOrDeny(organizationScope, auth)
  if (!organizationId) return withNoStore(organizationScopeRequiredResponse())
  if (options.write && organizationScope?.selectionRejected) return withNoStore(organizationScopeRequiredResponse())
  const em = container.resolve('em') as EntityManager
  return {
    container,
    em,
    auth,
    organizationScope,
    tenantId: auth.tenantId,
    organizationId,
    userId,
    translate,
  }
}

export async function readRouteParam(context: ContactsRouteHandlerContext | undefined, name: string): Promise<string | null> {
  const params = context?.params ? await context.params : undefined
  const value = params?.[name]
  if (Array.isArray(value)) return value[0] ?? null
  return typeof value === 'string' && value.length > 0 ? value : null
}

type RbacServiceLike = {
  userHasAllFeatures: (
    userId: string,
    required: string[],
    scope: { tenantId: string | null; organizationId: string | null },
  ) => Promise<boolean>
}

/** Wildcard- and super-admin-aware check through `rbacService.userHasAllFeatures`. */
export async function callerHasFeatures(ctx: ContactsRouteContext, features: string[]): Promise<boolean> {
  if (features.length === 0) return true
  const rbac = tryResolve<RbacServiceLike>(ctx.container, 'rbacService')
  if (!rbac || typeof rbac.userHasAllFeatures !== 'function') return false
  return rbac.userHasAllFeatures(ctx.userId, features, {
    tenantId: ctx.tenantId,
    organizationId: ctx.organizationId,
  })
}

/** Structural view of the customers `customerContactMatchService` (no static customers import). */
export type ContactMatchServiceLike = {
  matchContacts(
    candidates: Array<{ key: string; emails: string[] }>,
    scope: { tenantId: string; organizationId: string },
    options?: { em?: EntityManager; excludeDomains?: string[] },
  ): Promise<
    Array<{
      key: string
      state: 'new' | 'existing'
      existingPeople: Array<{ entityId: string; displayName: string; email: string; source?: string | null; createdAt?: string }>
      company:
        | { type: 'existing'; domain: string; companies: Array<{ entityId: string; displayName: string }> }
        | { type: 'new'; domain: string }
        | { type: 'none'; reason: 'free_mail' | 'no_email' | 'invalid_domain' | 'own_domain' }
    }>
  >
  filterLivePersonIds(
    ids: string[],
    scope: { tenantId: string; organizationId: string },
    options?: { em?: EntityManager },
  ): Promise<string[]>
  filterLiveCompanyIds(
    ids: string[],
    scope: { tenantId: string; organizationId: string },
    options?: { em?: EntityManager },
  ): Promise<string[]>
}

/**
 * The customers match service, or `null` only when it is not registered
 * (customers disabled → `crm_unavailable`). A construction error propagates.
 */
export function resolveContactMatchService(container: AwilixContainer): ContactMatchServiceLike | null {
  return tryResolve<ContactMatchServiceLike>(container, CONTACT_MATCH_SERVICE_NAME) ?? null
}

export function resolveCredentialsService(container: AwilixContainer): ContactsAccessDeps['credentialsService'] {
  return tryResolve<NonNullable<ContactsAccessDeps['credentialsService']>>(container, 'integrationCredentialsService') ?? null
}

export function contactsAccessDeps(ctx: ContactsRouteContext): ContactsAccessDeps {
  return { em: ctx.em, credentialsService: resolveCredentialsService(ctx.container) }
}

export function contactsAccessScope(ctx: ContactsRouteContext) {
  return { tenantId: ctx.tenantId, organizationId: ctx.organizationId, userId: ctx.userId }
}

export function resolveProgressService(container: AwilixContainer): ProgressService | null {
  return tryResolve<ProgressService>(container, 'progressService') ?? null
}

export function progressContextFor(ctx: Pick<ContactsRouteContext, 'tenantId' | 'organizationId'>, userId: string) {
  return { tenantId: ctx.tenantId, organizationId: ctx.organizationId, userId }
}

/** The import's `ProgressJob` signal for a non-terminal row, read best-effort (reported, never thrown). */
export async function readImportJobSignal(
  progressService: ProgressService | null,
  ctx: Pick<ContactsRouteContext, 'tenantId' | 'organizationId'>,
  row: Pick<Ms365ContactImport, 'id' | 'userId' | 'status' | 'progressJobId'>,
): Promise<ContactImportJobSignal | null> {
  if (!progressService || !row.progressJobId) return null
  if (row.status !== 'queued' && row.status !== 'running') return null
  try {
    const job = await progressService.getJob(row.progressJobId, progressContextFor(ctx, row.userId))
    return job ? { status: job.status, cancelRequestedAt: job.cancelRequestedAt ?? null } : null
  } catch (error) {
    reportContactsRouteError(error, 'channel_ms365.contacts_progress_read_failed', { importId: row.id })
    return null
  }
}

export async function resolveImportEffectiveStatus(
  progressService: ProgressService | null,
  ctx: Pick<ContactsRouteContext, 'tenantId' | 'organizationId'>,
  row: Pick<Ms365ContactImport, 'id' | 'userId' | 'status' | 'progressJobId' | 'createdAt' | 'updatedAt' | 'cancelRequestedAt'>,
) {
  const job = await readImportJobSignal(progressService, ctx, row)
  return resolveContactImportEffectiveStatus(row, job)
}

export async function enforceContactsRateLimit(
  ctx: ContactsRouteContext,
  config: typeof CONTACTS_FETCH_RATE_LIMIT,
): Promise<Response | null> {
  const service = tryResolve<RateLimiterService>(ctx.container, 'rateLimiterService')
  if (!service) return null
  const limited = await checkRateLimit(
    service,
    config,
    `${ctx.tenantId}:${ctx.userId}`,
    ctx.translate(RATE_LIMIT_ERROR_KEY, RATE_LIMIT_ERROR_FALLBACK),
  )
  return limited ? withNoStore(limited) : null
}

export function reportContactsRouteError(error: unknown, code: string, attributes?: Record<string, string>): void {
  logger.error('Microsoft 365 contacts route failed', { err: error, code, ...attributes })
  getTelemetryRuntime()?.reportError(error, {
    module: 'channel_ms365',
    code,
    ...(attributes ? { attributes } : {}),
  })
}

/** CRUD / interceptor errors keep their status; anything else is reported and answered with 500. */
export async function handleContactsRouteError(error: unknown, code: string): Promise<Response> {
  if (error instanceof Response) return withNoStore(error)
  if (isCrudHttpError(error)) return NextResponse.json(error.body, { status: error.status, headers: NO_STORE_HEADERS })
  const rejection = getCommandInterceptorHttpRejection(error)
  if (rejection) return NextResponse.json(rejection.body, { status: rejection.status, headers: NO_STORE_HEADERS })
  reportContactsRouteError(error, code)
  const { translate } = await resolveTranslations()
  return NextResponse.json(
    { error: translate('api.errors.internal', 'Internal server error') },
    { status: 500, headers: NO_STORE_HEADERS },
  )
}

const contactsCursorSchema = z
  .object({
    v: z.literal(1),
    offset: z.number().int().min(0).max(GRAPH_CONTACTS_MAX_SKIP),
    folderId: z.string().min(1).optional(),
  })
  .strict()

export type ContactsCursor = z.infer<typeof contactsCursorSchema>

export function encodeContactsCursor(offset: number): string {
  return Buffer.from(JSON.stringify({ v: 1, offset }), 'utf8').toString('base64url')
}

/**
 * Decode the opaque `cursor` (base64url JSON `{ v: 1, offset }`). `null` for
 * anything else, including a `folderId` (folder-scoped review is Phase 3).
 */
export function decodeContactsCursor(raw: string): ContactsCursor | null {
  if (!/^[A-Za-z0-9_-]+$/.test(raw)) return null
  let decoded: unknown
  try {
    decoded = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
  } catch {
    return null
  }
  const parsed = contactsCursorSchema.safeParse(decoded)
  if (!parsed.success || parsed.data.folderId !== undefined) return null
  return parsed.data
}

/**
 * Paging over one Graph read of `$top = pageSize + 1` rows from `offset`.
 * More than `pageSize` rows → the next page starts after the returned ones;
 * otherwise Graph's own `nextLink` decides, and the cursor advances by the raw
 * rows actually consumed. No cursor past the Graph `$skip` ceiling.
 */
export function computeContactsPaging(input: {
  offset: number
  pageSize: number
  fetchedCount: number
  hasMoreFromGraph: boolean
}): { returnedCount: number; hasMore: boolean; nextCursor: string | null } {
  const returnedCount = Math.min(input.fetchedCount, input.pageSize)
  const more = input.fetchedCount > input.pageSize || (input.hasMoreFromGraph && input.fetchedCount > 0)
  const nextOffset = input.offset + returnedCount
  if (!more || nextOffset > GRAPH_CONTACTS_MAX_SKIP) return { returnedCount, hasMore: false, nextCursor: null }
  return { returnedCount, hasMore: true, nextCursor: encodeContactsCursor(nextOffset) }
}

export function isGuid(value: string | null): value is string {
  return value !== null && z.guid().safeParse(value).success
}
