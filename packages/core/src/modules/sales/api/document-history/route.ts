import { z } from 'zod'
import { ActionLogService } from '@open-mercato/core/modules/audit_logs/services/actionLogService'
import { loadAuditLogActorNames } from '@open-mercato/core/modules/audit_logs/api/audit-logs/display'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import {
  resolveOrganizationScopeFilter,
  resolveSingleOrganizationIdOrDeny,
} from '@open-mercato/core/modules/directory/utils/organizationScopeFilter'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { CrudHttpError, isCrudHttpError, notFound } from '@open-mercato/shared/lib/crud/errors'
import { NextResponse } from 'next/server'
import type { EntityManager } from '@mikro-orm/postgresql'
import { redactActionLogEntries } from '@open-mercato/core/modules/audit_logs/lib/actionLogRedaction'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { buildHistoryEntries } from '../../lib/historyHelpers'
import { SalesNote, SalesOrder, SalesQuote } from '../../data/entities'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { resolveRouteRecordReadGuard } from '@open-mercato/shared/lib/access/route'
import { E } from '#generated/entities.ids.generated'

const logger = createLogger('sales')

// Spec: SPEC-006-2026-01-23-order-status-history

export const metadata = {
  GET: { requireAuth: true },
}

const querySchema = z.object({
  kind: z.enum(['order', 'quote']),
  id: z.string().uuid(),
  limit: z.coerce.number().min(1).max(100).default(50),
  before: z.string().optional(),
  after: z.string().optional(),
  types: z.string().optional(), // comma-separated: status,action,comment
})

export type DocumentHistoryEntryKind = 'status' | 'action' | 'comment'

const HISTORY_TYPES: ReadonlySet<DocumentHistoryEntryKind> = new Set(['status', 'action', 'comment'])

export function parseDocumentHistoryTypes(input: string | null | undefined): Set<DocumentHistoryEntryKind> {
  const raw = typeof input === 'string' ? input.trim() : ''
  if (!raw) return new Set()
  const values = raw
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .filter((value) => value.length > 0)
  const result = new Set<DocumentHistoryEntryKind>()
  values.forEach((value) => {
    if (HISTORY_TYPES.has(value as DocumentHistoryEntryKind)) {
      result.add(value as DocumentHistoryEntryKind)
    }
  })
  return result
}

export async function GET(req: Request) {
  try {
    const url = new URL(req.url)
    const query = querySchema.parse(Object.fromEntries(url.searchParams))

    const container = await createRequestContainer()
    const auth = await getAuthFromRequest(req)
    const { translate } = await resolveTranslations()

    if (!auth || !auth.tenantId) {
      throw new CrudHttpError(401, { error: translate('sales.documents.errors.unauthorized', 'Unauthorized') })
    }

    const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
    // The read predicate already intersects visibility. Do not select a home organization for a list.
    resolveSingleOrganizationIdOrDeny(scope, null)
    // Resolve the organization scope the same way every other scoped read does.
    // Under "All organizations" (super-admin) `rbacOrganizationId` is null and
    // `where` is empty, so the read scopes by tenant + resource only instead of
    // failing — the document's `id` is a tenant-unique UUID, so no cross-org leak.
    const orgFilter = resolveOrganizationScopeFilter(scope, auth)
    const organizationId = orgFilter.rbacOrganizationId

    const requiredFeature = query.kind === 'order' ? 'sales.orders.view' : 'sales.quotes.view'
    const rbac = container.resolve('rbacService') as RbacService
    const hasAccess = await rbac.userHasAllFeatures(auth.sub, [requiredFeature], {
      tenantId: auth.tenantId,
      organizationId,
    })
    if (!hasAccess) {
      throw new CrudHttpError(403, { error: translate('api.errors.forbidden', 'Forbidden') })
    }

    const resourceKind = query.kind === 'order' ? 'sales.order' : 'sales.quote'

    const actionLogService = container.resolve('actionLogService') as ActionLogService
    const em = (container.resolve('em') as EntityManager).fork()

    const visibleOrganizationIds = Array.isArray(scope?.filterIds) ? scope.filterIds : orgFilter.organizationIds
    const documentWhere = {
      id: query.id,
      tenantId: auth.tenantId,
      ...(visibleOrganizationIds ? { organizationId: { $in: visibleOrganizationIds } } : {}),
      deletedAt: null,
    }
    const documentOptions = { fields: ['id', 'organizationId'] as const }
    const decryptionScope = { tenantId: auth.tenantId, organizationId: organizationId ?? undefined }
    const document = query.kind === 'order'
      ? await findOneWithDecryption(em, SalesOrder, documentWhere, documentOptions, decryptionScope)
      : await findOneWithDecryption(em, SalesQuote, documentWhere, documentOptions, decryptionScope)
    if (!document) {
      throw notFound(translate('sales.documents.detail.notFound', 'Document not found.'))
    }
    const recordAccess = resolveRouteRecordReadGuard(container, {
      request: req,
      auth,
      requiredFeatures: [requiredFeature],
    })
    const documentEntityId = query.kind === 'order' ? E.sales.sales_order : E.sales.sales_quote
    if (!(await recordAccess.canRead(documentEntityId, document.id))) {
      throw notFound(translate('sales.documents.detail.notFound', 'Document not found.'))
    }
    const actionLogOrganizationId = visibleOrganizationIds ? document.organizationId : organizationId

    const [actionLogList, notes] = await Promise.all([
      actionLogService.list({
        tenantId: auth.tenantId,
        organizationId: actionLogOrganizationId ?? undefined,
        resourceKind,
        resourceId: query.id,
        includeRelated: true,
        limit: query.limit,
        before: query.before ? new Date(query.before) : undefined,
        after: query.after ? new Date(query.after) : undefined,
      }),
      findWithDecryption(
        em,
        SalesNote,
        {
          contextType: query.kind,
          contextId: query.id,
          tenantId: auth.tenantId,
          ...(visibleOrganizationIds ? { organizationId: document.organizationId } : {}),
          deletedAt: null,
        },
        { orderBy: { createdAt: 'DESC' } },
        { tenantId: auth.tenantId, organizationId: organizationId ?? undefined },
      ),
    ])
    const logs = await redactActionLogEntries(
      container,
      em,
      { tenantId: auth.tenantId, organizationId },
      auth.sub,
      actionLogList.items,
    )

    const noteActors = notes.map((note) => ({
      id: `note:${note.id}`,
      actorUserId: note.authorUserId ?? null,
      tenantId: note.tenantId,
      organizationId: note.organizationId,
      contextJson: null,
    }))
    const actors = await loadAuditLogActorNames(em, [...logs, ...noteActors], { translate })
    const noteAuthors = Object.fromEntries(noteActors.flatMap(({ id, actorUserId }) => {
      const label = actors[id]
      return actorUserId && label ? [[actorUserId, label]] : []
    }))

    let items = buildHistoryEntries({
      actionLogs: logs,
      notes,
      kind: query.kind,
      displayUsers: noteAuthors,
      displayActionActors: actors,
    })
    const typesFilter = parseDocumentHistoryTypes(query.types)
    if (typesFilter.size > 0) {
      items = items.filter((entry) => typesFilter.has(entry.kind as DocumentHistoryEntryKind))
    }

    let nextCursor: string | undefined = undefined
    if (logs.length === query.limit && items.length > 0) {
      const last = items[items.length - 1]
      nextCursor = Buffer.from(`${last.occurredAt}|${last.id}`).toString('base64')
    }

    return NextResponse.json({ items, nextCursor })
  } catch (err) {
    if (isCrudHttpError(err)) {
      return NextResponse.json(err.body, { status: err.status })
    }
    logger.error('sales.document-history.get failed', { err })
    const { translate } = await resolveTranslations()
    return NextResponse.json(
      { error: translate('sales.documents.history.error', 'Failed to load history.') },
      { status: 400 }
    )
  }
}

const historyActorSchema = z.object({
  id: z.string().uuid().nullable(),
  label: z.string(),
})

const historyEntrySchema = z.object({
  id: z.string(),
  occurredAt: z.string().datetime(),
  kind: z.enum(['status', 'action', 'comment']),
  action: z.string(),
  actor: historyActorSchema,
  source: z.enum(['action_log', 'note']),
  metadata: z.object({
    statusFrom: z.string().nullable().optional(),
    statusTo: z.string().nullable().optional(),
    documentKind: z.enum(['order', 'quote']).optional(),
    commandId: z.string().optional(),
    changedFields: z.array(z.string()).optional(),
  }).optional(),
})

const documentHistoryResponseSchema = z.object({
  items: z.array(historyEntrySchema),
  nextCursor: z.string().optional(),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'Sales',
  summary: 'Get document change history',
  methods: {
    GET: {
      summary: 'List history entries for an order or quote',
      query: querySchema,
      responses: [
        { status: 200, description: 'History entries', schema: documentHistoryResponseSchema },
        { status: 400, description: 'Invalid query', schema: z.object({ error: z.string() }) },
        { status: 401, description: 'Unauthorized', schema: z.object({ error: z.string() }) },
        { status: 403, description: 'Forbidden', schema: z.object({ error: z.string() }) },
        { status: 404, description: 'Document not found', schema: z.object({ error: z.string() }) },
      ],
    },
  },
}
