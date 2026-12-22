import { NextResponse } from 'next/server'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { QueryEngine } from '@open-mercato/shared/lib/query/types'
import type { ReportDashboard } from '../data/entities'
import { dashboardLayoutSchema, type DashboardLayoutInput } from '../data/validators'
import { resolveAccessForUser, type ReportsAccess, type ReportsRequestAccess } from './access'
import { canViewDashboard, loadScopedDashboard, loadScopedEmbed } from './report-access'
import { embedBindingMissingResponse } from './run-errors'
import { embedVisibleToUser } from './embed-access'
import { findMissingBoundParams, readParameterDefs, type EmbedBindings } from './embed-spots'
import { parseDashboardFilters } from './dashboard-filters'
import { isUserBelowInOrgTree, loadRunAsCandidate, resolveTileIdentity, type ResolvedTileIdentity } from './dashboard-run-as'
import { resolveReportsCache } from './result-cache'
import type { TileRunContext } from './dashboard-tile-run'
import { reportTimeZone } from './report-timezone'

type Resolved = Extract<ReportsRequestAccess, { ok: true }>

export type DashboardRunRequest = {
  params?: Record<string, unknown>
  filters?: Record<string, unknown>
  viewAsUserId?: string
  embedId?: string
  tier?: 'interactive' | 'run'
  refresh?: boolean
  /** Report timezone for every tile (default UTC). */
  timeZone?: string
}

export type PreparedDashboardRun = {
  dashboard: ReportDashboard
  layout: DashboardLayoutInput
  identity: Extract<ResolvedTileIdentity, { ok: true }>
  context: TileRunContext
}

/**
 * Shared prologue of the dashboard run endpoints: load the dashboard in scope,
 * check the viewer's folder ACL (run-as never changes who may open it), parse
 * the layout and filters, resolve the running identity (viewer, run-as user
 * or view-as user, evaluated live) and build the tile run context.
 */
export async function prepareDashboardRun(
  resolved: Resolved,
  dashboardId: string,
  body: DashboardRunRequest,
  signal?: AbortSignal,
): Promise<PreparedDashboardRun | Response> {
  const { access, container, em } = resolved
  const dashboard = await loadScopedDashboard(em, dashboardId, access)
  if (!dashboard) {
    return NextResponse.json({ error: { code: 'DASHBOARD_NOT_FOUND', message: 'Dashboard not found' } }, { status: 404 })
  }
  if (!(await canViewDashboard(em, dashboard, access))) {
    return NextResponse.json({ error: { code: 'REPORT_FOLDER_FORBIDDEN', message: 'You do not have access to this dashboard' } }, { status: 403 })
  }
  const parsedLayout = dashboardLayoutSchema.safeParse(dashboard.layoutJson ?? { tiles: [] })
  if (!parsedLayout.success) {
    return NextResponse.json({ error: { code: 'DASHBOARD_LAYOUT_INVALID', message: 'Stored dashboard layout failed validation' } }, { status: 500 })
  }
  const dashboardParams = body.params ?? {}
  if (body.embedId) {
    const embed = await loadScopedEmbed(em, body.embedId, { type: 'dashboard', id: dashboard.id }, access)
    if (!embed || !embedVisibleToUser(embed, access.userFeatures)) {
      return NextResponse.json({ error: { code: 'REPORT_EMBED_NOT_FOUND', message: 'Embed not found' } }, { status: 404 })
    }
    const missing = findMissingBoundParams(embed.paramBindingsJson as EmbedBindings, dashboardParams)
    if (missing.length) return embedBindingMissingResponse(missing)
  }

  const identityOrError = await resolveDashboardIdentity(container, em, dashboard, access, body.viewAsUserId ?? null)
  if (identityOrError instanceof Response) return identityOrError
  const { identity, runAccess } = identityOrError

  const cacheService = resolveReportsCache(container)
  return {
    dashboard,
    layout: parsedLayout.data,
    identity,
    context: {
      em,
      container,
      queryEngine: container.resolve('queryEngine') as QueryEngine,
      cacheService,
      now: new Date(),
      dashboardId: dashboard.id,
      runAccess,
      viewerAccess: access,
      dashboardParams,
      dashboardParameterDefs: readParameterDefs(dashboard.parametersJson),
      filterConfig: parseDashboardFilters(dashboard.filtersJson),
      filterValues: body.filters,
      tier: body.tier ?? 'run',
      refresh: body.refresh === true,
      signal,
      timezone: reportTimeZone(body.timeZone),
    },
  }
}

export type DashboardIdentityErrorCode = 'run_as_user_missing' | 'view_as_forbidden' | 'run_as_user_invalid'

export type DashboardIdentityResult =
  | { ok: true; identity: Extract<ResolvedTileIdentity, { ok: true }>; runAccess: ReportsAccess }
  | { ok: false; code: DashboardIdentityErrorCode }

type IdentityResolver = Parameters<typeof resolveAccessForUser>[0]

/**
 * Whose data a dashboard's tiles show for `viewer` (the viewer, the run-as
 * user or a view-as user), evaluated live: a deleted or moved running user
 * answers `run_as_user_invalid` instead of widening access. Plain result, so
 * it serves the HTTP routes and the export worker alike. The caller has
 * already checked the viewer may open the dashboard.
 */
export async function resolveDashboardRunIdentity(
  container: IdentityResolver,
  em: EntityManager,
  dashboard: Pick<ReportDashboard, 'runAsMode' | 'runAsUserId' | 'allowViewAs'>,
  viewer: ReportsAccess,
  viewAsUserId: string | null,
): Promise<DashboardIdentityResult> {
  const scope = { tenantId: viewer.tenantId, organizationId: viewer.organizationId }
  const viewAsAllowed =
    viewAsUserId && viewAsUserId !== viewer.userId && dashboard.allowViewAs
      ? await isUserBelowInOrgTree(em, viewer.userId, viewAsUserId, scope)
      : false
  const identity = resolveTileIdentity({
    dashboard: { runAsMode: dashboard.runAsMode, runAsUserId: dashboard.runAsUserId ?? null, allowViewAs: dashboard.allowViewAs },
    viewer,
    viewAsUserId,
    viewAsAllowed,
  })
  if (!identity.ok) return { ok: false, code: identity.code }
  if (identity.userId === viewer.userId) return { ok: true, identity, runAccess: viewer }
  const candidate = await loadRunAsCandidate(em, identity.userId, scope, { includeDescendantOrganizations: identity.kind === 'view_as' })
  if (!candidate) return { ok: false, code: 'run_as_user_invalid' }
  const runAccess = await resolveAccessForUser(container, em, identity.userId, scope)
  return { ok: true, identity, runAccess }
}

const IDENTITY_ERRORS: Record<DashboardIdentityErrorCode, { status: number; message: string }> = {
  view_as_forbidden: { status: 403, message: 'You cannot view this dashboard as that user' },
  run_as_user_missing: { status: 409, message: 'The dashboard run-as user is not set' },
  run_as_user_invalid: { status: 409, message: 'The user this dashboard runs as is no longer available' },
}

/** HTTP answer of a failed identity resolution (403 `view_as_forbidden`, 409 for the run-as user codes). */
export function dashboardIdentityErrorResponse(code: DashboardIdentityErrorCode): Response {
  const error = IDENTITY_ERRORS[code]
  return NextResponse.json({ error: { code, message: error.message } }, { status: error.status })
}

async function resolveDashboardIdentity(
  container: Resolved['container'],
  em: EntityManager,
  dashboard: ReportDashboard,
  viewer: ReportsAccess,
  viewAsUserId: string | null,
): Promise<{ identity: Extract<ResolvedTileIdentity, { ok: true }>; runAccess: ReportsAccess } | Response> {
  const result = await resolveDashboardRunIdentity(container, em, dashboard, viewer, viewAsUserId)
  if (result.ok) return { identity: result.identity, runAccess: result.runAccess }
  return dashboardIdentityErrorResponse(result.code)
}
