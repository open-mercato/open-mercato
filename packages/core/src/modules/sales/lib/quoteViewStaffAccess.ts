import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { CrudHttpError, forbidden, isCrudHttpError, notFound, translateCrudErrorBody } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveOrganizationScopeFilter } from '@open-mercato/core/modules/directory/utils/organizationScopeFilter'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import type { FilterQuery } from '@mikro-orm/core'
import { SalesOrder, SalesQuote, SalesQuoteView } from '../data/entities'
import { actorUserIdOrNull } from './quoteViewRoutes'
import type { QuoteViewDocumentKind } from './quoteViewTracking'

const logger = createLogger('sales').child({ component: 'quote-views' })

type Translate = (key: string, fallback?: string) => string

export function reportQuoteViewFailure(error: unknown, code: string): void {
  getTelemetryRuntime()?.reportError(error, { module: 'sales', code })
}

export type QuoteViewStaffContext = {
  container: AwilixContainer
  auth: NonNullable<AuthContext>
  tenantId: string
  em: EntityManager
  translate: Translate
  rbacOrganizationId: string | null
  organizationFilter: { organizationId?: { $in: string[] } }
  selectedOrganizationId: string | null
}

export async function resolveQuoteViewStaffContext(
  req: Request,
  auth: AuthContext,
  translate: Translate,
  container: AwilixContainer,
): Promise<QuoteViewStaffContext> {
  if (!auth || !auth.tenantId) {
    throw new CrudHttpError(401, { error: translate('sales.quote_views.errors.unauthorized', 'Unauthorized') })
  }
  const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
  const orgFilter = resolveOrganizationScopeFilter(scope, auth)
  if (Array.isArray(orgFilter.organizationIds) && orgFilter.organizationIds.length === 0) {
    throw forbidden(translate('api.errors.forbidden', 'Forbidden'))
  }
  return {
    container,
    auth,
    tenantId: auth.tenantId,
    em: container.resolve('em') as EntityManager,
    translate,
    rbacOrganizationId: orgFilter.rbacOrganizationId,
    organizationFilter: orgFilter.where as QuoteViewStaffContext['organizationFilter'],
    selectedOrganizationId: scope?.selectedId ?? null,
  }
}

export async function hasQuoteViewFeatures(
  ctx: QuoteViewStaffContext,
  features: string[],
  organizationId: string | null = ctx.rbacOrganizationId,
): Promise<boolean> {
  const rbac = ctx.container.resolve('rbacService') as RbacService
  return rbac.userHasAllFeatures(ctx.auth.sub, features, { tenantId: ctx.tenantId, organizationId })
}

export async function requireQuoteViewFeatures(
  ctx: QuoteViewStaffContext,
  features: string[],
  organizationId: string | null = ctx.rbacOrganizationId,
): Promise<void> {
  if (!(await hasQuoteViewFeatures(ctx, features, organizationId))) {
    throw forbidden(ctx.translate('api.errors.forbidden', 'Forbidden'))
  }
}

export type QuoteViewScopedDocument = { id: string; tenantId: string; organizationId: string }

export async function loadQuoteViewScopedDocument(
  ctx: QuoteViewStaffContext,
  documentKind: QuoteViewDocumentKind,
  documentId: string,
): Promise<QuoteViewScopedDocument> {
  const where = { id: documentId, tenantId: ctx.tenantId, ...ctx.organizationFilter }
  const decryptionScope = { tenantId: ctx.tenantId }
  const document =
    documentKind === 'order'
      ? await findOneWithDecryption(ctx.em, SalesOrder, { ...where, deletedAt: null }, {}, decryptionScope)
      : await findOneWithDecryption(ctx.em, SalesQuote, { ...where, deletedAt: null }, {}, decryptionScope)
  if (!document) {
    throw notFound(ctx.translate('sales.quote_views.errors.documentNotFound', 'Document not found.'))
  }
  return { id: document.id, tenantId: document.tenantId, organizationId: document.organizationId }
}

export function quoteViewDocumentFeature(documentKind: QuoteViewDocumentKind, action: 'view' | 'manage'): string {
  return documentKind === 'order' ? `sales.orders.${action}` : `sales.quotes.${action}`
}

export function quoteViewEraseFeatures(documentKind: QuoteViewDocumentKind): string[] {
  return ['sales.quote_views.manage', quoteViewDocumentFeature(documentKind, 'manage')]
}

export const QUOTE_VIEW_ALLOW_AGAIN_FEATURES = ['sales.quote_views.manage', 'sales.quotes.manage']

export type QuoteViewDocumentCapabilities = { canErase: boolean; canAllowAgain: boolean }

export async function resolveQuoteViewDocumentCapabilities(
  ctx: QuoteViewStaffContext,
  documentKind: QuoteViewDocumentKind,
  document: QuoteViewScopedDocument,
): Promise<QuoteViewDocumentCapabilities> {
  const [canErase, canAllowAgain] = await Promise.all([
    hasQuoteViewFeatures(ctx, quoteViewEraseFeatures(documentKind), document.organizationId),
    documentKind === 'quote'
      ? hasQuoteViewFeatures(ctx, QUOTE_VIEW_ALLOW_AGAIN_FEATURES, document.organizationId)
      : Promise.resolve(false),
  ])
  return { canErase, canAllowAgain }
}

export function quoteViewDocumentVisitsWhere(
  document: QuoteViewScopedDocument,
  documentKind: QuoteViewDocumentKind,
): FilterQuery<SalesQuoteView> {
  const base = { tenantId: document.tenantId, organizationId: document.organizationId }
  return documentKind === 'order'
    ? { ...base, $or: [{ quoteId: document.id }, { orderId: document.id }] }
    : { ...base, quoteId: document.id }
}

export function quoteViewStaffErrorResponse(err: unknown, translate: Translate, code: string): NextResponse {
  if (isCrudHttpError(err)) {
    return NextResponse.json(translateCrudErrorBody(err.body, translate), { status: err.status, headers: err.headers })
  }
  if (err instanceof z.ZodError) {
    return NextResponse.json(
      { error: translate('sales.quote_views.errors.invalidQuery', 'Invalid query parameters.') },
      { status: 400 },
    )
  }
  logger.error(`${code} failed`, { err })
  reportQuoteViewFailure(err, code)
  return NextResponse.json(
    { error: translate('sales.quote_views.errors.requestFailed', 'The request could not be completed.') },
    { status: 500 },
  )
}

type ActionLogServiceLike = {
  log: (input: Record<string, unknown>) => Promise<unknown>
}

export async function writeQuoteViewAudit(
  ctx: QuoteViewStaffContext,
  entry: {
    commandId: string
    actionLabelKey: string
    actionLabelFallback: string
    document: QuoteViewScopedDocument
    documentKind: QuoteViewDocumentKind
    context: Record<string, string | number>
  },
): Promise<void> {
  const actionLogService = tryResolve<ActionLogServiceLike>(ctx.container, 'actionLogService')
  if (!actionLogService) {
    logger.info(`${entry.commandId} completed`, entry.context)
    return
  }
  try {
    await actionLogService.log({
      tenantId: entry.document.tenantId,
      organizationId: entry.document.organizationId,
      actorUserId: actorUserIdOrNull(ctx.auth.sub),
      commandId: entry.commandId,
      actionLabel: ctx.translate(entry.actionLabelKey, entry.actionLabelFallback),
      resourceKind: entry.documentKind === 'order' ? 'sales.order' : 'sales.quote',
      resourceId: entry.document.id,
      executionState: 'done',
      context: entry.context,
    })
  } catch (auditError) {
    logger.warn(`${entry.commandId} audit_failed`, { err: auditError, ...entry.context })
    reportQuoteViewFailure(auditError, 'sales.quote_views_audit_failed')
  }
}
