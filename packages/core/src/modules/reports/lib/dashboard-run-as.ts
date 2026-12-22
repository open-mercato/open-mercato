import type { EntityManager } from '@mikro-orm/postgresql'
import type { Dataset, ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { hasReportFeature } from './feature-access'
import { redactHiddenDetailFields, validateDefinitionAgainstAcl } from './field-redact'
import type { ReportsAccess } from './access'

/**
 * Dashboard identity (spec 5 §7, decision D6). `viewer` (default): tiles run
 * as whoever opens the dashboard. `specified_user`: tiles run as
 * `runAsUserId`; with `allowViewAs`, viewers holding `reports.dashboard.view_as`
 * may switch the running user to themselves or to a user below them in the
 * organization tree. Field ACL is always the intersection of the running user
 * and the viewer, so a run-as dashboard never reveals a field the viewer may
 * not see.
 */

export const RUN_AS_FEATURE = 'reports.dashboard.run_as'
export const VIEW_AS_FEATURE = 'reports.dashboard.view_as'

export type DashboardIdentityConfig = {
  runAsMode: 'viewer' | 'specified_user'
  runAsUserId?: string | null
  allowViewAs?: boolean
}

export type ResolvedTileIdentity =
  | { ok: true; kind: 'viewer' | 'run_as' | 'view_as'; userId: string }
  | { ok: false; code: 'run_as_user_missing' | 'view_as_forbidden' }

/**
 * Whose data a dashboard's tiles show for this request. `viewAsAllowed` is the
 * result of the organization-tree check for `viewAsUserId` (self is always
 * allowed); it is only consulted when the dashboard allows view-as and the
 * viewer holds `reports.dashboard.view_as`.
 */
export function resolveTileIdentity(input: {
  dashboard: DashboardIdentityConfig
  viewer: Pick<ReportsAccess, 'userId' | 'userFeatures'>
  viewAsUserId?: string | null
  viewAsAllowed?: boolean
}): ResolvedTileIdentity {
  const { dashboard, viewer } = input
  if (dashboard.runAsMode !== 'specified_user') return { ok: true, kind: 'viewer', userId: viewer.userId }
  if (!dashboard.runAsUserId) return { ok: false, code: 'run_as_user_missing' }
  const requested = input.viewAsUserId ?? null
  if (!requested || requested === dashboard.runAsUserId) return { ok: true, kind: 'run_as', userId: dashboard.runAsUserId }
  if (!dashboard.allowViewAs || !hasReportFeature(viewer.userFeatures, VIEW_AS_FEATURE)) return { ok: false, code: 'view_as_forbidden' }
  if (requested === viewer.userId) return { ok: true, kind: 'view_as', userId: requested }
  if (input.viewAsAllowed !== true) return { ok: false, code: 'view_as_forbidden' }
  return { ok: true, kind: 'view_as', userId: requested }
}

export type RunAsChangeDecision =
  | { ok: true }
  | { ok: false; code: 'run_as_feature_required' | 'run_as_user_invalid' | 'run_as_tile_forbidden' | 'run_as_limit_reached'; tileIds?: string[] }

/**
 * Rules for changing a dashboard's identity (spec 5 §7):
 * - only holders of `reports.dashboard.run_as` set `specified_user` (or change
 *   the user / view-as flag of one); switching back to `viewer` needs it too;
 * - the run-as user must be active in the dashboard's tenant and organization;
 * - the setter must be able to view every tile report;
 * - at most `limit` run-as dashboards per tenant (the current one excluded).
 */
export function decideRunAsChange(input: {
  setterFeatures: ReadonlySet<string>
  next: DashboardIdentityConfig
  runAsUserValid: boolean
  forbiddenTileIds: readonly string[]
  otherRunAsDashboards: number
  limit: number
}): RunAsChangeDecision {
  if (!hasReportFeature(input.setterFeatures, RUN_AS_FEATURE)) return { ok: false, code: 'run_as_feature_required' }
  if (input.next.runAsMode === 'viewer') return { ok: true }
  if (!input.next.runAsUserId || !input.runAsUserValid) return { ok: false, code: 'run_as_user_invalid' }
  if (input.forbiddenTileIds.length) return { ok: false, code: 'run_as_tile_forbidden', tileIds: [...input.forbiddenTileIds] }
  if (input.otherRunAsDashboards >= input.limit) return { ok: false, code: 'run_as_limit_reached' }
  return { ok: true }
}

export function readRunAsDashboardsPerTenant(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.OM_REPORTS_RUN_AS_DASHBOARDS_PER_TENANT)
  return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 50
}

/**
 * Field-ACL intersection: the running user's ACL is enforced by the executor;
 * this adds the viewer's, so a field hidden from the viewer stays hidden even
 * when the run-as user may see it. Throws `FieldAclDeniedError`.
 */
export function assertViewerFieldAcl(
  definition: ReportDefinition,
  dataset: Dataset,
  identity: { runUserId: string; viewer: Pick<ReportsAccess, 'userId' | 'userFeatures'> },
): void {
  if (identity.runUserId === identity.viewer.userId) return
  validateDefinitionAgainstAcl(redactHiddenDetailFields(definition, dataset, identity.viewer.userFeatures), dataset, identity.viewer.userFeatures)
}

type Scope = { tenantId: string; organizationId: string }

async function descendantOrganizationIds(em: EntityManager, scope: Scope): Promise<string[]> {
  const organization = await em.findOne(Organization, { id: scope.organizationId, tenant: scope.tenantId } as Record<string, unknown>)
  return Array.isArray(organization?.descendantIds) ? organization!.descendantIds : []
}

/**
 * A user that may be a dashboard's running user: not deleted, same tenant,
 * home organization unset or equal to the scope's. A view-as target
 * (`includeDescendantOrganizations`) may also live in an organization below
 * the scope's, since view-as reaches users below the viewer in the org tree.
 */
export async function loadRunAsCandidate(
  em: EntityManager,
  userId: string,
  scope: Scope,
  options: { includeDescendantOrganizations?: boolean } = {},
): Promise<{ id: string; name: string | null; email: string; organizationId: string | null } | null> {
  const user = await findOneWithDecryption(em, User, { id: userId, tenantId: scope.tenantId, deletedAt: null } as Record<string, unknown>, {}, scope)
  if (!user) return null
  const homeOrganizationId = user.organizationId ?? null
  if (homeOrganizationId && homeOrganizationId !== scope.organizationId) {
    if (!options.includeDescendantOrganizations) return null
    if (!(await descendantOrganizationIds(em, scope)).includes(homeOrganizationId)) return null
  }
  return { id: String(user.id), name: user.name ?? null, email: user.email, organizationId: homeOrganizationId }
}

/**
 * Is `targetUserId` below `viewerUserId` in the organization tree? True when
 * the target's home organization is a descendant of the viewer's home
 * organization. Users without a home organization are below nobody.
 */
export async function isUserBelowInOrgTree(em: EntityManager, viewerUserId: string, targetUserId: string, scope: Scope): Promise<boolean> {
  const [viewer, target] = await Promise.all([
    findOneWithDecryption(em, User, { id: viewerUserId, tenantId: scope.tenantId, deletedAt: null } as Record<string, unknown>, {}, scope),
    findOneWithDecryption(em, User, { id: targetUserId, tenantId: scope.tenantId, deletedAt: null } as Record<string, unknown>, {}, scope),
  ])
  const viewerOrg = viewer?.organizationId ?? null
  const targetOrg = target?.organizationId ?? null
  if (!viewerOrg || !targetOrg || viewerOrg === targetOrg) return false
  return (await descendantOrganizationIds(em, { tenantId: scope.tenantId, organizationId: viewerOrg })).includes(targetOrg)
}
