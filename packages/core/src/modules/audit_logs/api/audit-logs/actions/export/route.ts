import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { defaultExportFilename, serializeExport, type PreparedExport } from '@open-mercato/shared/lib/crud/exporters'
import {
  DATA_EXPORT_ACTION_LABEL_FALLBACK,
  DATA_EXPORT_ACTION_LABEL_KEY,
  logDataExport,
} from '@open-mercato/shared/lib/crud/export-audit'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import { resolveReadScope } from '@open-mercato/core/modules/directory/utils/readScope'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { extractChangeRows } from '@open-mercato/core/modules/audit_logs/lib/changeRows'
import {
  ACTION_LOG_FILTER_TYPES,
  deriveActionLogActionType,
  deriveActionLogSource,
} from '@open-mercato/core/modules/audit_logs/lib/projections'
import { ActionLogService } from '@open-mercato/core/modules/audit_logs/services/actionLogService'
import { resolveCanonicalAuthSubject } from '@open-mercato/shared/lib/commands/actor-subject'
import { redactActionLogEntries } from '@open-mercato/core/modules/audit_logs/lib/actionLogRedaction'
import { createActionLabelLocalizer } from '@open-mercato/core/modules/audit_logs/lib/actionLabel'
import { loadAuditLogDisplayMaps } from '../../display'
import { canViewTenantAuditLogs, requireResolvedTenantScope, validateAuditLogOrganizationIdBeforeNormalization } from '../../readScope'
import {
  buildCrudErrorResponse,
  resolveAuthorizedAuditReadScope,
} from '@open-mercato/core/modules/audit_logs/lib/authorizedOrgScope'
import { listActionLogsWithReadScope } from '@open-mercato/core/modules/audit_logs/lib/readScopeBridge'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['audit_logs.view_self'] },
}

const ACTION_TYPE_TOKENS = ACTION_LOG_FILTER_TYPES
const SORT_FIELDS = ['createdAt', 'user', 'action', 'field', 'source'] as const
const SORT_DIRECTIONS = ['asc', 'desc'] as const
const csvDelimiterSchema = z.enum(['comma', 'semicolon'])

const exportQuerySchema = z.object({
  csvDelimiter: csvDelimiterSchema.describe('CSV separator; semicolon includes a UTF-8 BOM for regional spreadsheet opening. Defaults to comma.').optional(),
  organizationId: z.string().uuid().describe('Limit results to a specific organization').optional(),
  actorUserId: z
    .string()
    .describe('Filter logs created by specific actor IDs (tenant administrators only). Accepts a single UUID or a comma-separated UUID list.')
    .optional(),
  resourceKind: z.string().describe('Filter by resource kind (e.g., "order", "product")').optional(),
  resourceId: z.string().describe('Filter by resource ID (UUID of the specific record)').optional(),
  actionType: z
    .string()
    .describe('Filter by action type (`create`, `edit`, `delete`, `assign`). Accepts a single value or a comma-separated list.')
    .optional(),
  fieldName: z
    .string()
    .describe('Filter to entries where the given field changed. Accepts a single field name or a comma-separated list.')
    .optional(),
  includeRelated: z
    .enum(['true', 'false'])
    .default('false')
    .describe('When `true`, also returns changes to child entities linked via parentResourceKind/parentResourceId')
    .optional(),
  undoableOnly: z
    .enum(['true', 'false'])
    .default('false')
    .describe('When `true`, only undoable actions are returned')
    .optional(),
  limit: z.string().describe('Maximum number of records to export (default 1000, capped at 1000)').optional(),
  sortField: z
    .enum(SORT_FIELDS)
    .describe('Sort field: `createdAt`, `user`, `action`, `field`, or `source`.')
    .optional(),
  sortDir: z
    .enum(SORT_DIRECTIONS)
    .describe('Sort direction: `asc` or `desc`.')
    .optional(),
  before: z.string().describe('Return actions created before this ISO-8601 timestamp').optional(),
  after: z.string().describe('Return actions created after this ISO-8601 timestamp').optional(),
})

const responseSchema = z.object({
  file: z.literal('csv'),
})

const errorSchema = z.object({
  error: z.string(),
})

function splitCsv(value: string | null): string[] {
  if (!value) return []
  return value
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
}

function parseActionTypes(param: string | null) {
  return splitCsv(param).filter((value): value is (typeof ACTION_TYPE_TOKENS)[number] =>
    ACTION_TYPE_TOKENS.includes(value as (typeof ACTION_TYPE_TOKENS)[number]),
  )
}

function parseLimit(param: string | null): number {
  if (!param) return 1000
  const value = Number(param)
  if (!Number.isFinite(value)) return 1000
  return Math.min(Math.max(Math.trunc(value), 1), 1000)
}

function parseDate(value: string | null): Date | undefined {
  if (!value) return undefined
  const timestamp = Date.parse(value)
  if (Number.isNaN(timestamp)) return undefined
  return new Date(timestamp)
}

function formatValue(value: unknown): string {
  if (value == null) return ''
  if (value instanceof Date) return value.toISOString()
  if (Array.isArray(value)) return value.map((entry) => formatValue(entry)).filter(Boolean).join(', ')
  if (typeof value === 'object') return JSON.stringify(value)
  return String(value)
}

export async function GET(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const canonicalAuthSubject = resolveCanonicalAuthSubject(auth)
  if (!canonicalAuthSubject) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const tenantScopeGuard = requireResolvedTenantScope(auth)
  if (tenantScopeGuard) return tenantScopeGuard

  const container = await createRequestContainer()
  const url = new URL(req.url)
  const csvDelimiter = csvDelimiterSchema.optional().safeParse(url.searchParams.get('csvDelimiter') ?? undefined)
  if (!csvDelimiter.success || url.searchParams.getAll('csvDelimiter').length > 1) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('audit_logs.export.invalid_delimiter') }, { status: 400 })
  }
  const queryOrgId = url.searchParams.get('organizationId')
  const { scope: rawReadScope, organizationId, featureContext } = await resolveReadScope({
    container,
    auth,
    request: req,
    requestedOrganizationId: queryOrgId,
  })
  let authorizedScope: ReturnType<typeof resolveAuthorizedAuditReadScope>
  try {
    authorizedScope = resolveAuthorizedAuditReadScope({
      auth,
      featureContext,
      readScope: rawReadScope,
      organizationId,
      request: req,
      emptyScopeBehavior: 'forbid',
    })
  } catch (err) {
    if (isCrudHttpError(err)) {
      const { translate } = await resolveTranslations()
      return buildCrudErrorResponse(err, { translate })
    }
    throw err
  }
  const { readScope, scopedAuth, tenantId: effectiveTenantId, authorizedOrganizationId } = authorizedScope
  const rbac = container.resolve('rbacService') as RbacService
  const actionLogs = container.resolve('actionLogService') as ActionLogService
  const em = container.resolve('em') as EntityManager

  const actorQuery = url.searchParams.get('actorUserId')
  const resourceKind = url.searchParams.get('resourceKind') ?? undefined
  const resourceId = url.searchParams.get('resourceId') ?? undefined
  const actionTypes = parseActionTypes(url.searchParams.get('actionType'))
  const fieldNames = splitCsv(url.searchParams.get('fieldName'))
  const includeRelated = parseBooleanToken(url.searchParams.get('includeRelated')) === true
  const undoableOnly = parseBooleanToken(url.searchParams.get('undoableOnly')) === true
  const limit = parseLimit(url.searchParams.get('limit'))
  const sortField = SORT_FIELDS.find((value) => value === url.searchParams.get('sortField')) ?? 'createdAt'
  const sortDir = SORT_DIRECTIONS.find((value) => value === url.searchParams.get('sortDir')) ?? 'desc'
  const before = parseDate(url.searchParams.get('before'))
  const after = parseDate(url.searchParams.get('after'))

  const canViewTenant = await canViewTenantAuditLogs({ rbac, auth: scopedAuth, organizationId, requestedOrganizationId: queryOrgId })

  const actorSubject = canViewTenant ? undefined : canonicalAuthSubject.subject
  let actorUserId: string | undefined
  let actorUserIds: string[] | undefined
  if (canViewTenant && actorQuery) {
    const parsedActorUserIds = splitCsv(actorQuery)
    if (parsedActorUserIds.length === 1) {
      actorUserId = parsedActorUserIds[0]
    } else if (parsedActorUserIds.length > 1) {
      actorUserId = undefined
      actorUserIds = parsedActorUserIds
    }
  }

  let entriesResult: Awaited<ReturnType<ActionLogService['listScoped']>>
  try {
    validateAuditLogOrganizationIdBeforeNormalization(organizationId)
    entriesResult = await listActionLogsWithReadScope(actionLogs, readScope, {
      actorSubject,
      actorUserId,
      actorUserIds,
      resourceKind,
      resourceId,
      actionTypes,
      fieldNames,
      includeRelated,
      undoableOnly,
      sortField,
      sortDir,
      limit,
      before,
      after,
    })
  } catch (err) {
    if (err instanceof z.ZodError) {
      return NextResponse.json({ error: 'Validation failed', details: err.issues }, { status: 400 })
    }
    throw err
  }
  // Redaction is a generic extension point an optional module (e.g. `customers`)
  // registers into (#8887, #8978) — this route never statically imports or names
  // that module (see `packages/core/AGENTS.md` § Cross-Module Coupling and
  // `audit_logs/lib/actionLogRedaction.ts`).
  let entries: Awaited<ReturnType<typeof redactActionLogEntries>>
  try {
    entries = await redactActionLogEntries(
      container,
      em,
      { tenantId: effectiveTenantId ?? '', organizationId: authorizedOrganizationId },
      scopedAuth.sub,
      entriesResult.items,
    )
  } catch (err) {
    if (isCrudHttpError(err)) return buildCrudErrorResponse(err)
    throw err
  }

  const { locale, dict, translate } = await resolveTranslations()
  const displayMaps = await loadAuditLogDisplayMaps(em, entries, { translate })
  const hasSystemEntries = entries.some((entry) => deriveActionLogActionType(entry) === 'system')
  const localizeActionLabel = hasSystemEntries
    ? await createActionLabelLocalizer({ viewerLocale: locale, viewerDict: dict })
    : (entry: { commandId: string; actionLabel: string | null }) => entry.actionLabel

  const rows = entries.flatMap((entry) => {
    const actionType = deriveActionLogActionType(entry)
    const actionLabel = actionType === 'system'
      ? localizeActionLabel({ commandId: entry.commandId, actionLabel: entry.actionLabel }) ?? 'System'
      : actionType.charAt(0).toUpperCase() + actionType.slice(1)
    const baseRow = {
      when: entry.createdAt?.toISOString?.() ?? '',
      user: entry.actorUserId
        ? displayMaps.actors[entry.id] ?? translate('audit_logs.actor.unknown_user', 'Unknown user')
        : 'System',
      action: actionLabel,
      source: deriveActionLogSource(entry.contextJson, entry.actorUserId).toUpperCase(),
    }
    const changes = extractChangeRows(entry.changesJson, entry.snapshotBefore)

    if (changes.length === 0) {
      return [{
        ...baseRow,
        field: '',
        oldValue: '',
        newValue: '',
      }]
    }

    return changes.map((change) => {
      return {
        ...baseRow,
        field: change.field,
        oldValue: formatValue(change.from),
        newValue: formatValue(change.to),
      }
    })
  })

  const prepared: PreparedExport = {
    columns: [
      { field: 'when', header: 'When' },
      { field: 'user', header: 'User' },
      { field: 'action', header: 'Action' },
      { field: 'field', header: 'Field' },
      { field: 'oldValue', header: 'Old Value' },
      { field: 'newValue', header: 'New Value' },
      { field: 'source', header: 'Source' },
    ],
    rows,
  }

  const serialized = serializeExport(prepared, 'csv', csvDelimiter.data === 'semicolon'
    ? { delimiter: ';', utf8Bom: true }
    : undefined)
  const filename = defaultExportFilename('changelog-export', 'csv')

  const filtered = Boolean(
    (canViewTenant && Boolean(actorUserId || (actorUserIds && actorUserIds.length > 0)))
    || resourceKind
    || resourceId
    || actionTypes.length > 0
    || fieldNames.length > 0
    || includeRelated
    || undoableOnly
    || before
    || after,
  )

  await logDataExport({
    container,
    auth: scopedAuth,
    tenantId: effectiveTenantId,
    organizationId: authorizedOrganizationId,
    actorUserId: canonicalAuthSubject.subject,
    resourceKind: 'audit_logs:action_log',
    actionLabel: translate(DATA_EXPORT_ACTION_LABEL_KEY, DATA_EXPORT_ACTION_LABEL_FALLBACK),
    format: 'csv',
    scope: 'full',
    rowCount: rows.length,
    filtered,
  })

  return new Response(serialized.body, {
    headers: {
      'content-type': serialized.contentType,
      'content-disposition': `attachment; filename="${filename}"`,
    },
  })
}

export const openApi: OpenApiRouteDoc = {
  summary: 'Export action audit logs',
  description: 'Exports filtered action audit log entries for the current tenant as CSV.',
  methods: {
    GET: {
      summary: 'Export action logs as CSV',
      description:
        'Returns a CSV attachment containing filtered action audit log entries. Tenant administrators can widen the scope to other actors or organizations.',
      query: exportQuerySchema,
      responses: [
        { status: 200, description: 'CSV export generated successfully', schema: responseSchema },
      ],
      errors: [
        { status: 400, description: 'Invalid filter values', schema: errorSchema },
        { status: 401, description: 'Authentication required', schema: errorSchema },
        { status: 403, description: 'Caller has no resolved tenant scope and is not a superadmin, or its organization scope is explicitly empty', schema: errorSchema },
        { status: 422, description: 'Selected organization is no longer available', schema: errorSchema },
        { status: 500, description: 'A registered action-log redactor failed; no entries are returned (code ACTION_LOG_REDACTION_FAILED)', schema: errorSchema },
      ],
    },
  },
}
