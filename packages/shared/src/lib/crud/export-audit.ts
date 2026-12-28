import type { AwilixContainer } from 'awilix'
import type { AuthContext } from '../auth/server'
import { runOnPrimary } from '../db/read-routing'
import { resolveTranslations } from '../i18n/server'
import { createLogger } from '../logger'
import { reportTelemetryError } from '../telemetry/runtime'

const logger = createLogger('shared').child({ component: 'export-audit' })

export const DATA_EXPORT_COMMAND_ID = 'data.export'
export const DATA_EXPORT_ACTION_LABEL_KEY = 'audit_logs.actions.dataExport'
export const DATA_EXPORT_ACTION_LABEL_FALLBACK = 'Data export'

export type DataExportAuditScope = 'page' | 'full'

export type DataExportAuditContext = {
  format: string
  scope: DataExportAuditScope
  rowCount: number
  filtered: boolean
}

type ActionLogServiceLike = {
  log: (input: Record<string, unknown>) => Promise<unknown> | unknown
}

export type ExportAuditContainer = Pick<AwilixContainer, 'resolve'> & {
  hasRegistration?: (name: string) => boolean
  registrations?: Record<string, unknown>
}

export type LogDataExportOptions = {
  container: ExportAuditContainer | null | undefined
  auth: AuthContext | null | undefined
  resourceKind: string
  tenantId?: string | null
  organizationId?: string | null
  actorUserId?: string | null
  format: string
  scope: DataExportAuditScope
  rowCount: number
  filtered: boolean
  actionLabel?: string
}

const NON_FILTER_EXPORT_QUERY_KEYS = new Set([
  'page',
  'pageSize',
  'page_size',
  'sortField',
  'sort_field',
  'sortDir',
  'sort_dir',
  'sort',
  'format',
  'exportScope',
  'export_scope',
  'full',
  'locale',
])

function hasNonEmptyValue(value: unknown): boolean {
  if (value === undefined || value === null) return false
  if (typeof value === 'string') return value.trim().length > 0
  if (typeof value === 'number' || typeof value === 'boolean') return true
  if (Array.isArray(value)) return value.some(hasNonEmptyValue)
  if (typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).some(hasNonEmptyValue)
  }
  return false
}

function hasNonEmptyFilterParam(source: Record<string, unknown> | null | undefined): boolean {
  if (!source || typeof source !== 'object') return false
  for (const [key, value] of Object.entries(source)) {
    if (NON_FILTER_EXPORT_QUERY_KEYS.has(key)) continue
    if (hasNonEmptyValue(value)) return true
  }
  return false
}

export function hasCrudExportFilters(options: {
  rawQueryParams?: Record<string, unknown> | null
  exportFullRequested: boolean
  interceptorRewroteQuery?: boolean
  interceptorQuery?: Record<string, unknown> | null
  idsParamProvided?: boolean
}): boolean {
  if (options.exportFullRequested) {
    if (!options.interceptorRewroteQuery) return false
    return hasNonEmptyFilterParam(options.interceptorQuery)
  }
  if (options.idsParamProvided) return true
  if (hasNonEmptyFilterParam(options.rawQueryParams)) return true
  if (options.interceptorRewroteQuery && hasNonEmptyFilterParam(options.interceptorQuery)) return true
  return false
}

function resolveExportActor(auth: AuthContext | null | undefined, explicitActor?: string | null): string | null {
  if (explicitActor !== undefined) return explicitActor
  if (!auth) return null
  if (typeof auth.sub === 'string' && auth.sub.trim().length > 0) return auth.sub.trim()
  if (auth.isApiKey && typeof auth.keyId === 'string' && auth.keyId.trim().length > 0) {
    return `api_key:${auth.keyId.trim()}`
  }
  if (typeof auth.keyId === 'string' && auth.keyId.trim().length > 0) return auth.keyId.trim()
  return null
}

function isUnregisteredResolutionError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return error.name === 'AwilixResolutionError' || /Could not resolve ['"]?actionLogService['"]?/i.test(error.message)
}

function resolveOptionalActionLogService(container: ExportAuditContainer | null | undefined): {
  registered: boolean
  service: ActionLogServiceLike | null
} {
  if (!container || typeof container.resolve !== 'function') {
    return { registered: false, service: null }
  }

  if (typeof container.hasRegistration === 'function') {
    if (!container.hasRegistration('actionLogService')) {
      return { registered: false, service: null }
    }
    const service = container.resolve('actionLogService') as ActionLogServiceLike | null | undefined
    return {
      registered: true,
      service: service && typeof service.log === 'function' ? service : null,
    }
  }

  if (container.registrations && typeof container.registrations === 'object') {
    if (!Object.prototype.hasOwnProperty.call(container.registrations, 'actionLogService')) {
      return { registered: false, service: null }
    }
    const service = container.resolve('actionLogService') as ActionLogServiceLike | null | undefined
    return {
      registered: true,
      service: service && typeof service.log === 'function' ? service : null,
    }
  }

  try {
    const service = container.resolve('actionLogService') as ActionLogServiceLike | null | undefined
    if (service && typeof service.log === 'function') {
      return { registered: true, service }
    }
    return { registered: false, service: null }
  } catch (error) {
    if (isUnregisteredResolutionError(error)) {
      return { registered: false, service: null }
    }
    throw error
  }
}

async function resolveDataExportActionLabel(explicitLabel?: string): Promise<string> {
  if (typeof explicitLabel === 'string' && explicitLabel.trim().length > 0) {
    return explicitLabel.trim()
  }
  try {
    const { translate } = await resolveTranslations()
    return translate(DATA_EXPORT_ACTION_LABEL_KEY, DATA_EXPORT_ACTION_LABEL_FALLBACK)
  } catch {
    return DATA_EXPORT_ACTION_LABEL_FALLBACK
  }
}

export async function logDataExport(options: LogDataExportOptions): Promise<boolean> {
  const format = String(options.format || '').trim().toLowerCase() || 'unknown'
  const scope: DataExportAuditScope = options.scope === 'full' ? 'full' : 'page'
  const rowCount = Number.isFinite(options.rowCount) && options.rowCount >= 0 ? Math.trunc(options.rowCount) : 0
  const filtered = Boolean(options.filtered)
  const resourceKind = options.resourceKind.trim()

  try {
    const resolved = resolveOptionalActionLogService(options.container)
    if (!resolved.registered || !resolved.service) {
      return false
    }

    const actionLabel = await resolveDataExportActionLabel(options.actionLabel)
    const tenantId = options.tenantId !== undefined ? options.tenantId : (options.auth?.tenantId ?? null)
    const organizationId = options.organizationId !== undefined ? options.organizationId : (options.auth?.orgId ?? null)
    const actorUserId = resolveExportActor(options.auth, options.actorUserId)
    const context: DataExportAuditContext = {
      format,
      scope,
      rowCount,
      filtered,
    }

    const payload: Record<string, unknown> = {
      tenantId,
      organizationId,
      actorUserId,
      commandId: DATA_EXPORT_COMMAND_ID,
      actionLabel,
      resourceKind,
      context,
    }

    await runOnPrimary(() => Promise.resolve(resolved.service!.log(payload)))
    return true
  } catch (error) {
    try {
      logger.error('Failed to record data export audit log', {
        err: error,
        resourceKind,
        format,
        scope,
      })
    } catch {
      // Logging must never break the export response.
    }
    try {
      reportTelemetryError(error, {
        module: 'shared',
        code: 'shared.data_export_audit_log_failed',
        attributes: {
          resourceKind,
          format,
          scope,
        },
      })
    } catch {
      // Telemetry reporting must never break the export response.
    }
    return false
  }
}
