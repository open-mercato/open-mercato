import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import { User, UserRole } from '@open-mercato/core/modules/auth/data/entities'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type {
  AccessScopeEffectiveAccessGrant,
  AccessScopeEffectiveAccessQuery,
  AccessScopeEffectiveAccessResponse,
} from '../data/validators'
import type {
  ExplainFeatureAccessInput,
  FeatureAccessExplanation,
  FeatureAccessGrantExplanation,
} from '../services/enterpriseRbacService'
import { compareCodeUnits } from './resolution'

export type EffectiveAccessExplainer = {
  explainFeatureAccess: (input: ExplainFeatureAccessInput) => Promise<FeatureAccessExplanation>
}

export type EffectiveAccessReportResult =
  | { ok: true; report: AccessScopeEffectiveAccessResponse }
  | { ok: false; reason: 'user_not_found' | 'organization_not_found' }

type OrganizationEntry = { id: string; name: string; ancestorIds: string[] }

type RoleLabels = { byAssignment: Map<string, string>; byRole: Map<string, string> }

export function isEffectiveAccessExplainer(value: unknown): value is EffectiveAccessExplainer {
  return typeof value === 'object'
    && value !== null
    && typeof (value as { explainFeatureAccess?: unknown }).explainFeatureAccess === 'function'
}

function readStringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : []
}

function readRole(value: unknown): { id: string | null; name: string } {
  if (typeof value === 'string') return { id: value, name: '' }
  if (value && typeof value === 'object') {
    const record = value as { id?: unknown; name?: unknown }
    return {
      id: typeof record.id === 'string' ? record.id : null,
      name: typeof record.name === 'string' ? record.name : '',
    }
  }
  return { id: null, name: '' }
}

async function loadOrganizations(em: EntityManager, tenantId: string): Promise<OrganizationEntry[]> {
  const rows = await findWithDecryption(
    em,
    Organization,
    { tenant: tenantId, deletedAt: null } as FilterQuery<Organization>,
    { fields: ['id', 'name', 'ancestorIds'], orderBy: { id: 'asc' } },
    { tenantId, organizationId: null },
  )
  return (Array.isArray(rows) ? rows : []).map((row) => ({
    id: String(row.id),
    name: typeof row.name === 'string' && row.name.length > 0 ? row.name : String(row.id),
    ancestorIds: readStringList(row.ancestorIds),
  }))
}

async function loadRoleLabels(em: EntityManager, tenantId: string, userId: string): Promise<RoleLabels> {
  const links = await findWithDecryption(
    em,
    UserRole,
    { user: userId, deletedAt: null, role: { tenantId, deletedAt: null } } as FilterQuery<UserRole>,
    { populate: ['role'] },
    { tenantId, organizationId: null },
  )
  const labels: RoleLabels = { byAssignment: new Map(), byRole: new Map() }
  for (const link of Array.isArray(links) ? links : []) {
    const role = readRole(link.role)
    if (!role.id) continue
    const name = role.name || role.id
    labels.byRole.set(role.id, name)
    labels.byAssignment.set(String(link.id), name)
  }
  return labels
}

function subjectLabel(entry: FeatureAccessGrantExplanation, labels: RoleLabels, userLabel: string): string | null {
  const { origin, subjectId } = entry.grant
  if (origin === 'oss_user_acl' || origin === 'user') return userLabel
  if (!subjectId) return null
  if (origin === 'role_assignment') return labels.byAssignment.get(subjectId) ?? null
  return labels.byRole.get(subjectId) ?? null
}

function toReportGrant(
  entry: FeatureAccessGrantExplanation,
  labels: RoleLabels,
  userLabel: string,
): AccessScopeEffectiveAccessGrant {
  const { grant } = entry
  return {
    grantId: grant.grantId ?? null,
    origin: grant.origin,
    subjectId: grant.subjectId ?? null,
    subjectLabel: subjectLabel(entry, labels, userLabel),
    featurePatterns: grant.featurePatterns ? [...grant.featurePatterns] : null,
    organizationIds: grant.organizationIds ? [...grant.organizationIds] : null,
    includeDescendants: grant.includeDescendants,
    replacesGeneral: grant.replacesGeneral,
    applies: entry.applies,
    coversOrganization: entry.coversOrganization,
    decides: entry.applies && entry.coversOrganization !== false,
  }
}

function companiesStatus(explanation: FeatureAccessExplanation): 'allowed' | 'denied' | 'not_applicable' {
  if (!explanation.featureGranted) return 'not_applicable'
  return explanation.allowed ? 'allowed' : 'denied'
}

export async function buildEffectiveAccessReport(input: {
  em: EntityManager
  explainer: EffectiveAccessExplainer
  tenantId: string
  query: AccessScopeEffectiveAccessQuery
}): Promise<EffectiveAccessReportResult> {
  const { em, explainer, tenantId, query } = input
  const user = await findOneWithDecryption(
    em,
    User,
    { id: query.userId, tenantId, deletedAt: null } as FilterQuery<User>,
    {},
    { tenantId, organizationId: null },
  )
  if (!user || user.tenantId !== tenantId) return { ok: false, reason: 'user_not_found' }

  const organizations = await loadOrganizations(em, tenantId)
  const organizationId = query.organizationId ?? null
  if (organizationId && !organizations.some((organization) => organization.id === organizationId)) {
    return { ok: false, reason: 'organization_not_found' }
  }

  const explanation = await explainer.explainFeatureAccess({
    userId: user.id,
    tenantId,
    feature: query.feature,
    organizationId,
    organizations: organizations.map((organization) => ({ id: organization.id, ancestorIds: organization.ancestorIds })),
  })
  const labels = explanation.grants.length > 0
    ? await loadRoleLabels(em, tenantId, user.id)
    : { byAssignment: new Map<string, string>(), byRole: new Map<string, string>() }
  const userLabel = (typeof user.name === 'string' && user.name.trim().length > 0 ? user.name.trim() : null)
    ?? (typeof user.email === 'string' && user.email.length > 0 ? user.email : user.id)

  const names = new Map(organizations.map((organization) => [organization.id, organization.name]))
  const visibleOrganizationIds = explanation.organizationIds === null
    ? organizations.map((organization) => organization.id)
    : explanation.organizationIds.filter((id) => names.has(id))
  const listedOrganizations = visibleOrganizationIds
    .map((id) => ({ id, name: names.get(id) ?? id }))
    .sort((left, right) => compareCodeUnits(left.name, right.name) || compareCodeUnits(left.id, right.id))

  const notes: AccessScopeEffectiveAccessResponse['notes'] = []
  if (explanation.isSuperAdmin) notes.push('super_admin')
  if (explanation.source === 'oss') notes.push('oss_scope')
  notes.push('api_keys_clamped')

  return {
    ok: true,
    report: {
      userId: user.id,
      userLabel,
      feature: query.feature,
      organizationId,
      decision: explanation.allowed ? 'allowed' : 'denied',
      complete: false,
      notes,
      layers: {
        feature: { status: explanation.featureGranted ? 'allowed' : 'denied', isSuperAdmin: explanation.isSuperAdmin },
        companies: {
          status: companiesStatus(explanation),
          source: explanation.source,
          replacingApplied: explanation.replacingApplied,
          organizationIds: explanation.organizationIds === null ? null : visibleOrganizationIds,
          organizations: listedOrganizations,
          grants: explanation.grants.map((entry) => toReportGrant(entry, labels, userLabel)),
        },
        restrictions: { status: 'not_evaluated' },
        relationship: { status: 'not_evaluated' },
        fields: { status: 'not_evaluated' },
      },
    },
  }
}
