import { resolveActorUserId } from '../lib/actor'
export { resolveActorUserId } from '../lib/actor'
import { NextResponse } from 'next/server'
import {
  ATTACHMENT_STORAGE_ERROR_DESCRIPTION,
  attachmentStorageErrorResponse,
  attachmentStorageErrorSchema,
} from '@open-mercato/core/modules/attachments/lib/storageErrors'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { z } from 'zod'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { hasAllFeatures } from '@open-mercato/shared/lib/auth/featureMatch'
import {
  isExplicitlyEmptyOrganizationScope,
  ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE,
} from '@open-mercato/shared/lib/auth/organizationScope'
import {
  isAllOrganizationsSelection,
  parseSelectedOrganizationCookie,
  SELECTED_ORGANIZATION_COOKIE,
} from '@open-mercato/shared/lib/scope/cookies'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import {
  runRouteMutationGuards,
  type RouteMutationGuardPassed,
} from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type { OpenApiHttpMethod, OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import {
  Document,
  DocumentContent,
  DocumentFolder,
  DocumentShare,
} from '../data/entities'
import {
  deriveDocumentCapabilities,
  type DocumentCapabilities,
} from '../lib/capabilities'
import {
  resolveActiveSubjectRoleIds,
  resolvePermission,
  type DocumentTier,
} from '../lib/permissions'
import { hasResolvedDocumentsOrganizationAccess } from '../lib/organizationAccess'
import { containsCanonicalUuid } from '../lib/displayLabels'
import {
  DOCUMENTS_JSON_BODY_LIMITS,
  readBoundedJsonBody,
} from '../lib/requestBody'
import { resolveOrganizationScopeService } from '../lib/platformServices'

const logger = createLogger('documents').child({ component: 'api' })
const CLEAR_SELECTED_ORG_COOKIE = `${SELECTED_ORGANIZATION_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax`

export type DocumentsAuthContext = NonNullable<AuthContext> & {
  features: string[]
  roleIds: string[]
  resolvedRoleIds: string[]
  organizationId: string
}

export type DocumentsRouteContext = {
  container: AwilixContainer
  em: EntityManager
  auth: DocumentsAuthContext
  tenantId: string
  organizationId: string
  request: Request
}

type RbacServiceLike = {
  loadAcl: (
    userId: string,
    scope: { tenantId: string | null; organizationId: string | null },
  ) => Promise<{
    isSuperAdmin: boolean
    features: string[]
    organizations: string[] | null
  }>
}

export type MutationGuardResult = RouteMutationGuardPassed

export type DocumentCapabilityProjection = {
  relationshipTier: DocumentTier | null
  capabilities: DocumentCapabilities
}

/**
 * Every documents error body carries a translated `error` message. Some also
 * carry a machine-readable `code` discriminator: without it a client cannot
 * tell an unresolved organization scope (recoverable — pick an organization)
 * apart from an ordinary validation rejection, since both are a 400.
 */
export const routeErrorSchema = z.object({ error: z.string(), code: z.string().optional() })

export const ATTACHMENT_SERVICE_UNAVAILABLE_DESCRIPTION =
  `Attachment service unavailable, or ${ATTACHMENT_STORAGE_ERROR_DESCRIPTION}`

export const attachmentServiceUnavailableErrorSchema = z.union([routeErrorSchema, attachmentStorageErrorSchema])

export const ORGANIZATION_SCOPE_REQUIRED_DESCRIPTION =
  `Organization scope could not be resolved (\`code: ${ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE}\`)`

export const ORGANIZATION_SELECTION_INVALID_ERROR_CODE = 'organization_selection_invalid'

export const ORGANIZATION_SELECTION_INVALID_DESCRIPTION =
  `The selected organization no longer resolves (\`code: ${ORGANIZATION_SELECTION_INVALID_ERROR_CODE}\`)`

/**
 * `resolveDocumentsContext` answers 400 with the
 * `organization_scope_required` discriminator whenever an unrestricted caller
 * (a super-admin viewing a foreign tenant with "all organizations" selected)
 * has no resolvable organization. Every route that resolves a documents
 * context can therefore return it, including methods whose own contract
 * declares no 400 at all — so the contract has to say so, or generated clients
 * and the API reference cannot model the recovery path.
 *
 * Responses are keyed by status when the document is built, so a route that
 * already documents a 400 must merge rather than append a second entry.
 */
export function withDocumentsContextErrors(doc: OpenApiRouteDoc): OpenApiRouteDoc {
  const methods: OpenApiRouteDoc['methods'] = {}
  for (const method of Object.keys(doc.methods) as OpenApiHttpMethod[]) {
    const methodDoc = doc.methods[method]
    if (!methodDoc) continue
    const merge = (
      errors: NonNullable<typeof methodDoc.errors>,
      status: number,
      description: string,
    ): NonNullable<typeof methodDoc.errors> => (
      errors.some((error) => error.status === status)
        ? errors.map((error) => (error.status === status
          ? {
              ...error,
              description: error.description
                ? `${error.description}, or ${description}`
                : description,
              schema: error.schema ?? routeErrorSchema,
            }
          : error))
        : [...errors, { status, description, schema: routeErrorSchema }]
    )
    // `resolveDocumentsContext` answers 400 `organization_scope_required` and
    // 422 `organization_selection_invalid` from the same call, so both ride on
    // every route that resolves a documents context.
    let errors = merge(methodDoc.errors ?? [], 400, ORGANIZATION_SCOPE_REQUIRED_DESCRIPTION)
    errors = merge(errors, 422, ORGANIZATION_SELECTION_INVALID_DESCRIPTION)
    methods[method] = { ...methodDoc, errors }
  }
  return { ...doc, methods }
}

export const ROUTE_ERROR_TRANSLATIONS: Record<string, { key: string; fallback: string }> = {
  Unauthorized: { key: 'api.errors.unauthorized', fallback: 'Unauthorized' },
  Forbidden: { key: 'api.errors.forbidden', fallback: 'Forbidden' },
  'Organization context is required': {
    key: 'documents.errors.organizationRequired',
    fallback: 'Organization context is required',
  },
  'Validation failed': { key: 'api.errors.invalidPayload', fallback: 'Invalid payload.' },
  'Internal server error': { key: 'api.errors.internal', fallback: 'Internal server error' },
  'Record changed by another user': {
    key: 'documents.errors.recordChanged',
    fallback: 'Record changed by another user',
  },
  'Document not found': { key: 'documents.documents.notFound', fallback: 'Document not found.' },
  'documents.content.notFound': {
    key: 'documents.content.notFound',
    fallback: 'Document content not found.',
  },
  'documents.versions.notFound': {
    key: 'documents.versions.notFound',
    fallback: 'Version not found.',
  },
  'documents.folders.error.invalidPlacement': {
    key: 'documents.folders.error.invalidPlacement',
    fallback: 'This folder cannot be placed there.',
  },
  'Folder not found': { key: 'documents.folders.notFound', fallback: 'Folder not found.' },
  'Share not found': { key: 'documents.share.notFound', fallback: 'Share not found.' },
  'Comment not found': { key: 'documents.comments.notFound', fallback: 'Comment not found.' },
  'Document comment limit reached': {
    key: 'documents.comments.limitExceeded',
    fallback: 'This document has reached its comment limit.',
  },
  'Document version history storage limit exceeded': {
    key: 'documents.versions.quotaExceeded',
    fallback: 'Version history could not retain this snapshot within the document storage limit.',
  },
  'documents.errors.requestBodyTooLarge': {
    key: 'documents.errors.requestBodyTooLarge',
    fallback: 'Request body is too large.',
  },
  'Share principal not found in this organization': {
    key: 'documents.share.principalNotFound',
    fallback: 'Share principal not found in this organization',
  },
  'Private attachment partition is not configured': {
    key: 'documents.attachments.partitionUnavailable',
    fallback: 'Private attachment partition is not configured',
  },
  'Expected multipart/form-data': {
    key: 'documents.attachments.multipartRequired',
    fallback: 'Expected multipart/form-data',
  },
  'File is required': { key: 'documents.attachments.fileRequired', fallback: 'File is required' },
  'Attachment exceeds the maximum upload size.': {
    key: 'documents.attachments.tooLarge',
    fallback: 'Attachment exceeds the maximum upload size.',
  },
  'Executable file types are not allowed as attachments.': {
    key: 'documents.attachments.executableBlocked',
    fallback: 'Executable file types are not allowed as attachments.',
  },
  'Active content uploads are not allowed.': {
    key: 'documents.attachments.activeContentBlocked',
    fallback: 'Active content uploads are not allowed.',
  },
  'Attachment storage quota exceeded for this tenant.': {
    key: 'documents.attachments.quotaExceeded',
    fallback: 'Attachment storage quota exceeded for this tenant.',
  },
  'Attachment not found': { key: 'documents.attachments.notFound', fallback: 'Attachment not found' },
  'Partition misconfigured': {
    key: 'documents.attachments.partitionMisconfigured',
    fallback: 'Attachment partition is misconfigured',
  },
  'File not available': {
    key: 'documents.attachments.fileUnavailable',
    fallback: 'File not available',
  },
  'Unsupported format': { key: 'documents.export.unsupportedFormat', fallback: 'Unsupported format' },
  'documents.export.runtimeUnavailable': {
    key: 'documents.export.runtimeUnavailable',
    fallback: 'PDF export is temporarily unavailable.',
  },
  'documents.errors.organizationSelectionInvalid': {
    key: 'documents.errors.organizationSelectionInvalid',
    fallback: 'Your selected organization is no longer available. Please re-select an organization and try again.',
  },
}

const ROUTE_ERROR_KEY_FALLBACKS = Object.fromEntries(
  Object.values(ROUTE_ERROR_TRANSLATIONS).map(({ key, fallback }) => [key, fallback]),
) as Record<string, string>

function normalizeStrings(values: unknown): string[] {
  if (!Array.isArray(values)) return []
  return Array.from(
    new Set(
      values
        .map((value) => (typeof value === 'string' ? value.trim() : ''))
        .filter((value) => value.length > 0),
    ),
  )
}

function normalizeNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function readRequestedOrganizationCookie(request: Request): string | null {
  const cookieContainer = (request as { cookies?: { get?: (name: string) => { value?: string } | undefined } }).cookies
  if (cookieContainer && typeof cookieContainer.get === 'function') {
    const raw = cookieContainer.get(SELECTED_ORGANIZATION_COOKIE)?.value
    return normalizeNonEmptyString(raw)
  }
  const cookieHeader = typeof request.headers?.get === 'function' ? request.headers.get('cookie') : null
  return normalizeNonEmptyString(parseSelectedOrganizationCookie(cookieHeader))
}

function resolveSelectedOrganization(
  scopeAuth: NonNullable<AuthContext> & { isSuperAdmin: boolean },
  scope: { selectedId?: string | null; filterIds?: string[] | null; allowedIds?: string[] | null; tenantId?: string | null },
  actorTenantId: string | null,
): string | null {
  const filterIds = Array.isArray(scope.filterIds) ? scope.filterIds : null
  const allowedIds = Array.isArray(scope.allowedIds) ? scope.allowedIds : null
  const isPermitted = (candidate: string): boolean =>
    (!filterIds || filterIds.includes(candidate))
    && (!allowedIds || allowedIds.includes(candidate))

  const selectedId = normalizeNonEmptyString(scope.selectedId)
  if (selectedId) {
    return isPermitted(selectedId) ? selectedId : null
  }

  const candidates = filterIds ?? allowedIds
  if (candidates) {
    for (const candidate of candidates) {
      const normalized = normalizeNonEmptyString(candidate)
      if (normalized && isPermitted(normalized)) return normalized
    }
    return null
  }

  // Every document row carries one organization, so there is no "all
  // organizations" view of this module. For a live-verified superadmin viewing
  // their own tenant with "all organizations" selected, `applySuperAdminScope`
  // clears `auth.orgId` and preserves the operator's account organization in
  // `actorOrgId`. Keep them on that organization only while on their own tenant;
  // switching to a foreign tenant returns null so the caller gets 400
  // `organization_scope_required`. Non-superadmins never fall back to any raw
  // home-org claim.
  if (
    scopeAuth.isSuperAdmin === true
    && actorTenantId
    && scope.tenantId === actorTenantId
  ) {
    return readAuthScopeId(scopeAuth, 'actorOrgId')
  }
  return null
}

function readAuthScopeId(auth: NonNullable<AuthContext>, key: 'actorTenantId' | 'actorOrgId'): string | null {
  const value = auth[key]
  if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  return null
}

export function hasDocumentsFeature(auth: DocumentsAuthContext, feature: string): boolean {
  if (auth.isSuperAdmin === true) return true
  return hasAllFeatures([feature], auth.features)
}

export function hasAnyDocumentsFeature(auth: DocumentsAuthContext, features: string[]): boolean {
  if (auth.isSuperAdmin === true) return true
  return features.some((feature) => hasAllFeatures([feature], auth.features))
}

export function deriveCapabilitiesForContext(
  ctx: DocumentsRouteContext,
  relationshipTier: DocumentTier | null,
  options: { archived?: boolean } = {},
): DocumentCapabilities {
  return deriveDocumentCapabilities({
    relationshipTier,
    managerOverride: hasDocumentsFeature(ctx.auth, 'documents.manage'),
    archived: options.archived === true,
    userFeatures: ctx.auth.features,
  })
}

export async function resolveDocumentCapabilityProjection(
  ctx: DocumentsRouteContext,
  documentId: string,
  options: { archived?: boolean } = {},
): Promise<DocumentCapabilityProjection> {
  const relationshipTier = await resolvePermission(ctx.em, documentId, ctx.auth)
  return {
    relationshipTier,
    capabilities: deriveCapabilitiesForContext(ctx, relationshipTier, options),
  }
}

export async function loadDocumentArchivedState(
  ctx: DocumentsRouteContext,
  documentId: string,
): Promise<{ archivedAt: Date | null }> {
  const document = await findOneWithDecryption(
    ctx.em,
    Document,
    {
      id: documentId,
      tenantId: ctx.tenantId,
      organizationId: ctx.organizationId,
      deletedAt: null,
    },
    { fields: ['id', 'archivedAt'] },
    { tenantId: ctx.tenantId, organizationId: ctx.organizationId },
  )
  if (!document) throw new CrudHttpError(404, { error: 'documents.documents.notFound' })
  return { archivedAt: document.archivedAt ?? null }
}

export async function assertDocumentNotArchived(
  ctx: DocumentsRouteContext,
  documentId: string,
): Promise<void> {
  const state = await loadDocumentArchivedState(ctx, documentId)
  if (state.archivedAt !== null) {
    throw new CrudHttpError(403, { error: 'documents.errors.documentArchived' })
  }
}

export async function resolveDocumentsContext(
  request: Request,
  requiredFeatures: string[],
  requestAuth?: AuthContext,
): Promise<DocumentsRouteContext> {
  const container = await createRequestContainer()
  const em = container.resolve('em') as EntityManager
  const auth = requestAuth === undefined ? await getAuthFromRequest(request) : requestAuth
  if (!auth || !auth.tenantId) {
    throw new CrudHttpError(401, { error: 'api.errors.unauthorized' })
  }

  const authenticatedActorUserId = resolveActorUserId(auth)
  const actorTenantId = readAuthScopeId(auth, 'actorTenantId') ?? auth.tenantId
  const rbacService = container.resolve('rbacService') as RbacServiceLike
  const actorAcl = await rbacService.loadAcl(auth.sub, {
    tenantId: actorTenantId,
    organizationId: null,
  })
  // Organization scope resolution historically accepts the authenticated
  // superadmin bit to support tenant/org switching. Replace that potentially
  // stale token bit with the live RBAC decision before asking the shared scope
  // resolver to expand parent grants into descendant organizations.
  const scopeAuth = {
    ...auth,
    // API-key authentication validates both keyId and any backing user. Keep
    // the prefixed subject for ACL while projecting its UUID domain actor for
    // ownership/share/audit helpers. An unbound key uses its own key UUID.
    userId: authenticatedActorUserId,
    isSuperAdmin: actorAcl.isSuperAdmin === true,
  }
  const organizationScopeService = resolveOrganizationScopeService(container)
  if (!organizationScopeService) {
    throw new CrudHttpError(403, { error: 'api.errors.forbidden' })
  }
  const scope = await organizationScopeService.resolveForRequest({ auth: scopeAuth, request })
  const scopeTenantId = normalizeNonEmptyString(scope?.tenantId)
  if (!scope || !scopeTenantId) {
    throw new CrudHttpError(403, { error: 'api.errors.forbidden' })
  }
  if (!actorAcl.isSuperAdmin && scopeTenantId !== auth.tenantId) {
    throw new CrudHttpError(403, { error: 'api.errors.forbidden' })
  }
  if (Array.isArray(scope.allowedIds) && scope.allowedIds.length === 0) {
    throw new CrudHttpError(403, { error: 'api.errors.forbidden' })
  }
  const requestedOrganizationId = readRequestedOrganizationCookie(request)
  const hasConcreteSelectionRequest = Boolean(
    requestedOrganizationId && !isAllOrganizationsSelection(requestedOrganizationId),
  )
  // The caller explicitly selected an organization that no longer resolves to a
  // real, accessible org (stale selected-org cookie after a delete or an access
  // loss). The scope resolver falls back to another allowed org, so continuing
  // would silently read and write against an organization the caller never
  // chose. Fail loud on every documents operation instead — the same contract
  // `makeCrudRoute` enforces via `rejectInvalidOrgSelection` (#3936).
  if (scope.selectionRejected || (hasConcreteSelectionRequest && requestedOrganizationId !== normalizeNonEmptyString(scope.selectedId))) {
    const headers = request.method?.toUpperCase() === 'GET'
      ? { 'set-cookie': CLEAR_SELECTED_ORG_COOKIE }
      : undefined
    throw new CrudHttpError(
      422,
      {
        error: 'documents.errors.organizationSelectionInvalid',
        code: ORGANIZATION_SELECTION_INVALID_ERROR_CODE,
      },
      headers ? { headers } : undefined,
    )
  }
  if (isExplicitlyEmptyOrganizationScope(scope)) {
    throw new CrudHttpError(403, { error: 'api.errors.forbidden' })
  }
  const tenantId = scopeTenantId
  const organizationId = resolveSelectedOrganization(scopeAuth, scope, actorTenantId)
  if (!organizationId) {
    // An unrestricted caller with no resolvable organization (a super-admin
    // viewing a foreign tenant with "all organizations" selected, or a
    // tenant-wide caller with "all organizations" selected) is a 400, not a
    // 401 (which `apiFetch` would turn into a refresh loop) and not a 403 (the
    // caller is allowed in; they only need to pick an organization). A caller
    // whose grants expand to no organization at all stays a 403.
    const unrestricted = (scope.filterIds ?? scope.allowedIds ?? null) === null
    if (unrestricted) {
      throw new CrudHttpError(400, {
        error: 'documents.errors.organizationRequired',
        code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE,
      })
    }
    throw new CrudHttpError(403, { error: 'api.errors.forbidden' })
  }

  const acl = await rbacService.loadAcl(auth.sub, { tenantId, organizationId })
  if (!hasResolvedDocumentsOrganizationAccess(acl, organizationId, scope)) {
    throw new CrudHttpError(403, { error: 'api.errors.forbidden' })
  }
  const roleIds = await resolveActiveSubjectRoleIds(
    container,
    { tenantId, organizationId },
    auth.sub,
  )
  const documentsAuth: DocumentsAuthContext = {
    ...scopeAuth,
    tenantId,
    orgId: organizationId,
    organizationId,
    roleIds,
    resolvedRoleIds: roleIds,
    // JWT/trusted-request claims are only authentication hints. The current
    // RBAC projection is authoritative for features and superadmin status so
    // a revoked grant cannot survive in a long-lived token.
    features: acl.isSuperAdmin === true ? ['*'] : normalizeStrings(acl.features),
    isSuperAdmin: acl.isSuperAdmin === true,
  }

  if (!hasAnyDocumentsFeature(documentsAuth, requiredFeatures)) {
    throw new CrudHttpError(403, { error: 'api.errors.forbidden' })
  }

  return {
    container,
    em,
    auth: documentsAuth,
    tenantId,
    organizationId,
    request,
  }
}

export async function readBody(
  request: Request,
  maxBytes = DOCUMENTS_JSON_BODY_LIMITS.standard,
): Promise<Record<string, unknown>> {
  return (await readBoundedJsonBody<Record<string, unknown>>(request, maxBytes, {})) ?? {}
}

async function localizeRouteErrorBody(body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const rawError = typeof body.error === 'string' ? body.error : null
  if (!rawError) return body

  if (containsCanonicalUuid(rawError)) {
    const { key, fallback } = ROUTE_ERROR_TRANSLATIONS['Internal server error']!
    try {
      const { translate } = await resolveTranslations()
      return { ...body, error: translate(key, fallback) }
    } catch {
      return { ...body, error: fallback }
    }
  }

  const literal = ROUTE_ERROR_TRANSLATIONS[rawError]
  const key = literal?.key ?? rawError
  const fallback = literal?.fallback ?? ROUTE_ERROR_KEY_FALLBACKS[key]
  // Attachment failures reach these routes as the attachments module's own
  // catalogued keys. The locale dictionary is merged across modules, so they
  // resolve here; without this prefix the raw key would reach the client.
  if (
    !key.startsWith('documents.')
    && !key.startsWith('api.')
    && !key.startsWith('attachments.')
  ) return body

  try {
    const { translate } = await resolveTranslations()
    return { ...body, error: translate(key, fallback) }
  } catch {
    return { ...body, error: fallback ?? key }
  }
}

export async function handleDocumentsRouteError(error: unknown, label: string): Promise<Response> {
  const storageResponse = await attachmentStorageErrorResponse(error)
  if (storageResponse) return storageResponse
  if (isCrudHttpError(error)) {
    const body = error.body && typeof error.body === 'object' && !Array.isArray(error.body)
      ? error.body as Record<string, unknown>
      : { error: 'api.errors.internal' }
    return NextResponse.json(await localizeRouteErrorBody(body), {
      status: error.status,
      ...(error.headers ? { headers: error.headers } : {}),
    })
  }
  const interceptorRejection = getCommandInterceptorHttpRejection(error)
  if (interceptorRejection) {
    return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
  }
  if (error instanceof z.ZodError) {
    return NextResponse.json(
      await localizeRouteErrorBody({ error: 'api.errors.invalidPayload', details: error.issues }),
      { status: 400 },
    )
  }
  logger.error(`${label} failed`, { err: error })
  return NextResponse.json(
    await localizeRouteErrorBody({ error: 'api.errors.internal' }),
    { status: 500 },
  )
}

const documentIdSchema = z.string().uuid()

export function assertDocumentId(id: string): void {
  if (!documentIdSchema.safeParse(id).success) {
    throw new CrudHttpError(404, { error: 'documents.documents.notFound' })
  }
}

export async function loadScopedDocument(ctx: DocumentsRouteContext, id: string): Promise<Document> {
  const document = await findOneWithDecryption(ctx.em, Document, {
    id,
    tenantId: ctx.tenantId,
    organizationId: ctx.organizationId,
    deletedAt: null,
  }, undefined, { tenantId: ctx.tenantId, organizationId: ctx.organizationId })
  if (!document) throw new CrudHttpError(404, { error: 'documents.documents.notFound' })
  return document
}

/**
 * Only the owner (or a documents manager) may learn that a document was
 * removed, e.g. after undoing its creation; everyone else keeps the
 * existence-hiding 403 so deleted ids stay indistinguishable from foreign ones.
 */
export async function isRemovedDocumentVisibleToActor(ctx: DocumentsRouteContext, id: string): Promise<boolean> {
  const document = await findOneWithDecryption(ctx.em, Document, {
    id,
    tenantId: ctx.tenantId,
    organizationId: ctx.organizationId,
    deletedAt: { $ne: null },
  }, { fields: ['id', 'ownerUserId'] }, { tenantId: ctx.tenantId, organizationId: ctx.organizationId })
  if (!document) return false
  if (hasDocumentsFeature(ctx.auth, 'documents.manage')) return true
  return document.ownerUserId === resolveActorUserId(ctx.auth)
}

export async function loadScopedShare(
  ctx: DocumentsRouteContext,
  documentId: string,
  shareId: string,
): Promise<DocumentShare> {
  const share = await findOneWithDecryption(ctx.em, DocumentShare, {
    id: shareId,
    documentId,
    tenantId: ctx.tenantId,
    organizationId: ctx.organizationId,
    deletedAt: null,
  }, undefined, { tenantId: ctx.tenantId, organizationId: ctx.organizationId })
  if (!share) throw new CrudHttpError(404, { error: 'documents.share.notFound' })
  return share
}

export function serializeDocument(document: Document): Record<string, unknown> {
  return {
    id: document.id,
    title: document.title,
    folderId: document.folderId ?? null,
    ownerUserId: document.ownerUserId,
    createdByUserId: document.createdByUserId,
    isActive: document.isActive,
    createdAt: document.createdAt.toISOString(),
    updatedAt: document.updatedAt.toISOString(),
  }
}

export function serializeContent(content: DocumentContent | null): Record<string, unknown> {
  return {
    contentHtml: content?.contentHtml ?? '',
    contentText: content?.contentText ?? '',
    updatedAt: content?.updatedAt ? content.updatedAt.toISOString() : null,
  }
}

export function serializeFolder(folder: DocumentFolder): Record<string, unknown> {
  return {
    id: folder.id,
    name: folder.name,
    parentFolderId: folder.parentFolderId ?? null,
    ownerUserId: folder.ownerUserId,
    createdAt: folder.createdAt.toISOString(),
    updatedAt: folder.updatedAt.toISOString(),
  }
}

export function serializeShare(share: DocumentShare): Record<string, unknown> {
  return {
    id: share.id,
    documentId: share.documentId,
    principalType: share.principalType,
    principalId: share.principalId,
    permission: share.permission,
    createdByUserId: share.createdByUserId,
    createdAt: share.createdAt.toISOString(),
    updatedAt: share.updatedAt.toISOString(),
  }
}

export async function validateMutationGuard(
  ctx: DocumentsRouteContext,
  input: {
    resourceKind: string
    resourceId: string
    operation: 'create' | 'update' | 'delete' | 'custom'
    mutationPayload?: Record<string, unknown> | null
    /**
     * Re-parses a guard's `modifiedPayload` before it reaches the command. A
     * registry guard may rewrite the payload, and the route's own schema is the
     * only thing that still guarantees the command receives a shape it can trust.
     */
    mutationPayloadSchema?: { parse: (value: unknown) => Record<string, unknown> }
  },
): Promise<MutationGuardResult> {
  // `runRouteMutationGuards` runs EVERY registered guard plus the bridged legacy
  // DI service. The deprecated `validateCrudMutationGuard` /
  // `runCrudMutationGuardAfterSuccess` pair used here before resolved only the
  // single DI-registered guard service, so every guard a module contributed
  // through the registry — along with its payload transformation and its
  // after-success callback — was silently skipped on Documents writes.
  const guardResult = await runRouteMutationGuards({
    container: ctx.container,
    req: ctx.request,
    auth: {
      tenantId: ctx.tenantId,
      organizationId: ctx.organizationId,
      userId: resolveActorUserId(ctx.auth),
      userFeatures: ctx.auth.features,
    },
    input: {
      resourceKind: input.resourceKind,
      resourceId: input.resourceId,
      operation: input.operation,
      mutationPayload: input.mutationPayload ?? null,
    },
  })
  if (!guardResult.ok) {
    throw new CrudHttpError(guardResult.errorStatus, guardResult.errorBody)
  }
  if (guardResult.modifiedPayload && input.mutationPayload) {
    const transformed = input.mutationPayloadSchema
      ? input.mutationPayloadSchema.parse(guardResult.modifiedPayload)
      : guardResult.modifiedPayload
    // Routes read the object they handed in, so the transformation has to land
    // there rather than only on the guard result.
    for (const key of Object.keys(input.mutationPayload)) delete input.mutationPayload[key]
    Object.assign(input.mutationPayload, transformed)
  }
  return guardResult
}

export async function runMutationGuardAfterSuccess(
  _ctx: DocumentsRouteContext,
  guardResult: MutationGuardResult,
  _input: {
    resourceKind: string
    resourceId: string
    operation: 'create' | 'update' | 'delete' | 'custom'
  },
): Promise<void> {
  await guardResult.runAfterSuccess()
}
