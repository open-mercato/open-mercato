import { LockMode, type EntityManager } from '@mikro-orm/postgresql'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { forbidden, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import {
  isExplicitlyEmptyOrganizationScope,
  resolveSingleOrganizationIdOrDeny,
} from '@open-mercato/shared/lib/auth/organizationScope'
import { SELECTED_ORGANIZATION_COOKIE } from '@open-mercato/shared/lib/scope/cookies'
import { isGuidShape } from '@open-mercato/shared/lib/crud/ids'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  isSelectionRejectedByFeatureScope,
  resolveOrganizationScopeForRequest,
  type OrganizationScope,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { WebhookDeliveryEntity, WebhookEntity } from '../data/entities'
import { redactWebhookCustomHeaders, type WebhookCustomHeadersUpdate } from '../lib/custom-headers'
import { WEBHOOK_REDACTED_URL } from '../lib/destination-redaction'

const CLEAR_SELECTED_ORG_COOKIE = `${SELECTED_ORGANIZATION_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax`

export type WebhookRequestScope = {
  container: Awaited<ReturnType<typeof createRequestContainer>>
  em: EntityManager
  tenantId: string
  organizationId: string | null
  allowedOrganizationIds: string[] | null
  auth?: AuthContext
}

export type WebhookCrudListScopeResult =
  | { kind: 'allow'; organizationIds: string[] | null; selectedOrganizationId: string | null }
  | { kind: 'empty' }
  | { kind: 'forbidden' }
  | { kind: 'selection_rejected' }

export type WebhookCrudCreateScopeResult =
  | { kind: 'allow'; organizationId: string }
  | { kind: 'org_required' }
  | { kind: 'forbidden' }
  | { kind: 'selection_rejected' }

export type WebhookCrudTenantScopeResult =
  | { kind: 'allow'; tenantId: string }
  | { kind: 'tenant_required' }
  | { kind: 'forbidden' }

function normalizeOrganizationId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function normalizeOrganizationIds(values: readonly string[] | null | undefined): string[] | null {
  if (!Array.isArray(values)) return null
  return Array.from(
    new Set(
      values
        .map((value) => normalizeOrganizationId(value))
        .filter((value): value is string => value !== null),
    ),
  )
}

function isScopeRejectedByFeature(scope: OrganizationScope): boolean {
  return (Array.isArray(scope.allowedIds) && scope.allowedIds.length === 0)
    || (typeof isSelectionRejectedByFeatureScope === 'function' && isSelectionRejectedByFeatureScope(scope))
}

export function buildOrganizationSelectionInvalidResponse(
  translate: (key: string, fallback?: string) => string,
  options: { clearCookie?: boolean } = {},
): Response {
  const headers = options.clearCookie ? { 'set-cookie': CLEAR_SELECTED_ORG_COOKIE } : undefined
  return json(
    {
      error: translate(
        'api.errors.organizationSelectionInvalid',
        'Your selected organization is no longer available. Please re-select an organization and try again.',
      ),
      code: 'organization_selection_invalid',
    },
    { status: 422, headers },
  )
}

export function resolveWebhookCrudTenantId(
  ctx: Pick<CrudCtx, 'auth' | 'organizationScope'>,
): WebhookCrudTenantScopeResult {
  const scopeTenantId = normalizeOrganizationId(ctx.organizationScope?.tenantId)
  const authTenantId = normalizeOrganizationId(ctx.auth?.tenantId)
  if (!ctx.auth?.isSuperAdmin && scopeTenantId && authTenantId && scopeTenantId !== authTenantId) {
    return { kind: 'forbidden' }
  }
  const tenantId = scopeTenantId ?? authTenantId
  if (!tenantId) {
    return { kind: 'tenant_required' }
  }
  return { kind: 'allow', tenantId }
}

export function resolveWebhookCrudListScope(
  ctx: Pick<CrudCtx, 'organizationScope' | 'organizationIds'>,
): WebhookCrudListScopeResult {
  const scope = ctx.organizationScope ?? null
  if (!scope) {
    return { kind: 'empty' }
  }

  if (scope.selectionRejected === true) {
    if (isScopeRejectedByFeature(scope)) {
      return { kind: 'forbidden' }
    }
    return { kind: 'selection_rejected' }
  }

  if (isExplicitlyEmptyOrganizationScope(scope)) {
    return { kind: 'empty' }
  }

  const ctxIds = normalizeOrganizationIds(ctx.organizationIds)
  if (ctxIds !== null && ctxIds.length === 0) {
    return { kind: 'empty' }
  }

  const selectedId = normalizeOrganizationId(scope.selectedId)
  const filterIds = normalizeOrganizationIds(scope.filterIds)
  const allowedIds = normalizeOrganizationIds(scope.allowedIds)

  if (
    selectedId
    && (
      (allowedIds !== null && !allowedIds.includes(selectedId))
      || (filterIds !== null && !filterIds.includes(selectedId))
      || (ctxIds !== null && !ctxIds.includes(selectedId))
    )
  ) {
    return { kind: 'forbidden' }
  }

  if (
    selectedId === null
    && scope.selectedId === null
    && scope.filterIds === null
    && scope.allowedIds === null
  ) {
    return {
      kind: 'allow',
      organizationIds: ctxIds,
      selectedOrganizationId: null,
    }
  }

  let scopedIds: string[] | null = null
  if (filterIds !== null) {
    const allowedScoped = allowedIds !== null
      ? filterIds.filter((id) => allowedIds.includes(id))
      : filterIds
    scopedIds = ctxIds !== null
      ? allowedScoped.filter((id) => ctxIds.includes(id))
      : allowedScoped
  } else if (selectedId !== null) {
    scopedIds = ctxIds !== null
      ? (ctxIds.includes(selectedId) ? [selectedId] : [])
      : [selectedId]
  } else if (allowedIds !== null) {
    scopedIds = ctxIds !== null
      ? allowedIds.filter((id) => ctxIds.includes(id))
      : allowedIds
  }

  if (!scopedIds || scopedIds.length === 0) {
    return { kind: 'empty' }
  }

  return {
    kind: 'allow',
    organizationIds: scopedIds,
    selectedOrganizationId: selectedId,
  }
}

export function resolveWebhookCrudCreateOrganizationId(
  ctx: Pick<CrudCtx, 'organizationScope' | 'organizationIds'>,
): WebhookCrudCreateScopeResult {
  const scope = ctx.organizationScope ?? null
  if (!scope) {
    return { kind: 'forbidden' }
  }

  if (scope.selectionRejected === true) {
    if (isScopeRejectedByFeature(scope)) {
      return { kind: 'forbidden' }
    }
    return { kind: 'selection_rejected' }
  }

  if (isExplicitlyEmptyOrganizationScope(scope)) {
    return { kind: 'forbidden' }
  }

  const ctxIds = normalizeOrganizationIds(ctx.organizationIds)
  if (ctxIds !== null && ctxIds.length === 0) {
    return { kind: 'forbidden' }
  }

  let organizationId: string | null = null
  try {
    organizationId = resolveSingleOrganizationIdOrDeny(scope, null)
  } catch (error) {
    if (isCrudHttpError(error) && error.status === 403) {
      return { kind: 'forbidden' }
    }
    throw error
  }

  if (!organizationId) {
    return { kind: 'org_required' }
  }

  if (ctxIds !== null && !ctxIds.includes(organizationId)) {
    return { kind: 'forbidden' }
  }

  return { kind: 'allow', organizationId }
}

export function json(payload: unknown, init: ResponseInit = { status: 200 }): Response {
  return new Response(JSON.stringify(payload), {
    ...init,
    headers: { 'content-type': 'application/json', ...(init.headers || {}) },
  })
}

export async function resolveWebhookRequestScope(
  request: Request,
  resolvedAuth?: AuthContext | null,
): Promise<WebhookRequestScope | Response> {
  const container = await createRequestContainer()
  const auth = resolvedAuth !== undefined ? resolvedAuth : await getAuthFromRequest(request)
  const { translate } = await resolveTranslations()

  if (!auth) {
    return json({ error: translate('api.errors.unauthorized', 'Unauthorized') }, { status: 401 })
  }

  const scope = await resolveOrganizationScopeForRequest({ container, auth, request })
  if (!scope) {
    return json({ error: translate('api.errors.forbidden', 'Forbidden') }, { status: 403 })
  }

  if (scope.selectionRejected === true) {
    if (isScopeRejectedByFeature(scope)) {
      return json({ error: translate('api.errors.forbidden', 'Forbidden') }, { status: 403 })
    }
    const method = request.method.toUpperCase()
    return buildOrganizationSelectionInvalidResponse(translate, {
      clearCookie: method === 'GET' || method === 'HEAD',
    })
  }

  const organizationId = resolveSingleOrganizationIdOrDeny(scope, null)
  const scopeTenantId = normalizeOrganizationId(scope.tenantId)
  const authTenantId = normalizeOrganizationId(auth.tenantId)
  if (!auth.isSuperAdmin && scopeTenantId && authTenantId && scopeTenantId !== authTenantId) {
    return json({ error: translate('api.errors.forbidden', 'Forbidden') }, { status: 403 })
  }
  const tenantId = scopeTenantId ?? authTenantId

  if (!tenantId) {
    return json({ error: translate('webhooks.errors.tenantRequired', 'Tenant context required') }, { status: 400 })
  }

  const filterIds = normalizeOrganizationIds(scope.filterIds)
  const allowedIds = normalizeOrganizationIds(scope.allowedIds)
  let allowedOrganizationIds: string[] | null
  if (
    organizationId === null
    && scope.selectedId === null
    && scope.filterIds === null
    && scope.allowedIds === null
  ) {
    allowedOrganizationIds = null
  } else if (filterIds !== null) {
    allowedOrganizationIds = allowedIds !== null
      ? filterIds.filter((id) => allowedIds.includes(id))
      : filterIds
  } else if (organizationId !== null) {
    allowedOrganizationIds = [organizationId]
  } else if (allowedIds !== null) {
    allowedOrganizationIds = allowedIds
  } else {
    return json({ error: translate('api.errors.forbidden', 'Forbidden') }, { status: 403 })
  }

  if (Array.isArray(allowedOrganizationIds) && allowedOrganizationIds.length === 0) {
    throw forbidden()
  }

  return {
    container,
    em: container.resolve('em') as EntityManager,
    tenantId,
    organizationId,
    allowedOrganizationIds,
    auth,
  }
}

export async function canRevealWebhookCredentialHeaders(
  container: WebhookRequestScope['container'],
  auth: AuthContext | undefined,
  record: Pick<WebhookEntity, 'tenantId' | 'organizationId'>,
): Promise<boolean> {
  if (!auth?.sub) return false
  const rbacService = container.resolve('rbacService') as RbacService
  return rbacService.userHasAllFeatures(auth.sub, ['webhooks.secrets'], {
    tenantId: record.tenantId,
    organizationId: record.organizationId,
  })
}

export function cacheWebhookSecretAccess(
  container: WebhookRequestScope['container'],
  auth: AuthContext | undefined,
) {
  const accessByScope = new Map<string, Promise<boolean>>()
  return (record: Pick<WebhookEntity, 'tenantId' | 'organizationId'>) => {
    const key = JSON.stringify([record.tenantId, record.organizationId])
    const cached = accessByScope.get(key)
    if (cached) return cached
    const access = canRevealWebhookCredentialHeaders(container, auth, record)
    accessByScope.set(key, access)
    return access
  }
}

export async function findScopedWebhook(
  em: EntityManager,
  scope: Pick<WebhookRequestScope, 'tenantId' | 'organizationId' | 'allowedOrganizationIds'>,
  webhookId: string,
  options?: { lockMode?: LockMode },
): Promise<WebhookEntity | null> {
  if (!isGuidShape(webhookId)) return null
  if (Array.isArray(scope.allowedOrganizationIds) && scope.allowedOrganizationIds.length === 0) {
    return null
  }

  const organizationWhere = Array.isArray(scope.allowedOrganizationIds)
    ? { organizationId: { $in: scope.allowedOrganizationIds } }
    : scope.organizationId
      ? { organizationId: scope.organizationId }
      : {}

  const webhook = await findOneWithDecryption(
    em,
    WebhookEntity,
    { id: webhookId, tenantId: scope.tenantId, deletedAt: null, ...organizationWhere },
    options?.lockMode ? { lockMode: options.lockMode } : {},
    { tenantId: scope.tenantId, organizationId: scope.organizationId ?? null },
  )

  if (!webhook) return null
  if (Array.isArray(scope.allowedOrganizationIds) && !scope.allowedOrganizationIds.includes(webhook.organizationId)) {
    return null
  }
  if (!Array.isArray(scope.allowedOrganizationIds) && scope.organizationId && webhook.organizationId !== scope.organizationId) {
    return null
  }

  return webhook
}

export async function findScopedDelivery(
  em: EntityManager,
  scope: Pick<WebhookRequestScope, 'tenantId' | 'organizationId' | 'allowedOrganizationIds'>,
  deliveryId: string,
): Promise<WebhookDeliveryEntity | null> {
  if (!isGuidShape(deliveryId)) return null
  if (Array.isArray(scope.allowedOrganizationIds) && scope.allowedOrganizationIds.length === 0) {
    return null
  }

  const organizationWhere = Array.isArray(scope.allowedOrganizationIds)
    ? { organizationId: { $in: scope.allowedOrganizationIds } }
    : scope.organizationId
      ? { organizationId: scope.organizationId }
      : {}

  const delivery = await findOneWithDecryption(
    em,
    WebhookDeliveryEntity,
    { id: deliveryId, tenantId: scope.tenantId, ...organizationWhere },
    {},
    { tenantId: scope.tenantId, organizationId: scope.organizationId ?? null },
  )
  if (!delivery) return null

  if (Array.isArray(scope.allowedOrganizationIds) && !scope.allowedOrganizationIds.includes(delivery.organizationId)) {
    return null
  }
  if (!Array.isArray(scope.allowedOrganizationIds) && scope.organizationId && delivery.organizationId !== scope.organizationId) {
    return null
  }

  return delivery
}

export async function translateWebhookCustomHeadersRejection(
  rejection: Extract<WebhookCustomHeadersUpdate, { ok: false }>,
): Promise<string> {
  const { translate } = await resolveTranslations()
  if (rejection.reason === 'credentialHeadersRequireReentry') {
    return translate(
      'webhooks.errors.credentialHeadersRequireReentry',
      'Header "{header}" has a hidden value. Enter it again or remove it when you change the webhook URL.',
      { header: rejection.header },
    )
  }
  return translate(
    'webhooks.errors.redactedHeaderWithoutValue',
    'Header "{header}" has a hidden value but no saved value to keep. Enter the header value.',
    { header: rejection.header },
  )
}

export function serializeWebhookListItem(item: WebhookEntity, revealSecrets = false) {
  return {
    id: item.id,
    name: item.name,
    description: item.description ?? null,
    url: revealSecrets ? item.url : WEBHOOK_REDACTED_URL,
    subscribedEvents: item.subscribedEvents,
    httpMethod: item.httpMethod,
    isActive: item.isActive,
    deliveryStrategy: item.deliveryStrategy,
    maxRetries: item.maxRetries,
    consecutiveFailures: item.consecutiveFailures,
    lastSuccessAt: item.lastSuccessAt?.toISOString() ?? null,
    lastFailureAt: item.lastFailureAt?.toISOString() ?? null,
    createdAt: item.createdAt.toISOString(),
    updatedAt: item.updatedAt.toISOString(),
  }
}

export function serializeWebhookDetail(
  item: WebhookEntity,
  options: { revealCredentialHeaders?: boolean } = {},
) {
  return {
    ...serializeWebhookListItem(item, options.revealCredentialHeaders),
    customHeaders: options.revealCredentialHeaders
      ? item.customHeaders ?? null
      : redactWebhookCustomHeaders(item.customHeaders),
    strategyConfig: options.revealCredentialHeaders ? item.strategyConfig ?? null : null,
    timeoutMs: item.timeoutMs,
    rateLimitPerMinute: item.rateLimitPerMinute,
    autoDisableThreshold: item.autoDisableThreshold,
    integrationId: item.integrationId ?? null,
    maskedSecret: maskSecret(item.secret),
    previousSecretSetAt: item.previousSecretSetAt?.toISOString() ?? null,
  }
}

export function serializeDeliveryListItem(
  item: WebhookDeliveryEntity,
  options: { webhookName?: string | null; revealSecrets?: boolean } = {},
) {
  return {
    id: item.id,
    webhookId: item.webhookId,
    webhookName: options.webhookName ?? null,
    eventType: item.eventType,
    messageId: item.messageId,
    status: item.status,
    responseStatus: item.responseStatus ?? null,
    errorMessage: options.revealSecrets ? item.errorMessage ?? null : null,
    attemptNumber: item.attemptNumber,
    maxAttempts: item.maxAttempts,
    targetUrl: options.revealSecrets ? item.targetUrl : WEBHOOK_REDACTED_URL,
    durationMs: item.durationMs ?? null,
    enqueuedAt: item.enqueuedAt.toISOString(),
    lastAttemptAt: item.lastAttemptAt?.toISOString() ?? null,
    deliveredAt: item.deliveredAt?.toISOString() ?? null,
    createdAt: item.createdAt.toISOString(),
  }
}

export function serializeDeliveryDetail(item: WebhookDeliveryEntity, revealSecrets = false) {
  return {
    ...serializeDeliveryListItem(item, { revealSecrets }),
    payload: item.payload,
    responseBody: revealSecrets ? item.responseBody ?? null : null,
    responseHeaders: revealSecrets ? item.responseHeaders ?? null : null,
    nextRetryAt: item.nextRetryAt?.toISOString() ?? null,
    updatedAt: item.updatedAt.toISOString(),
  }
}

function maskSecret(secret: string): string {
  if (!secret) return '••••••••'
  return `${secret.slice(0, 6)}••••••••`
}
