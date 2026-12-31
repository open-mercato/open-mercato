import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import { User, UserRole } from '@open-mercato/core/modules/auth/data/entities'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { ACCESS_SCOPE_ALL } from '../data/validators'
import type {
  AccessScopeDimensionItem,
  AccessScopeEffectiveAccessGrant,
  AccessScopeEffectiveAccessQuery,
  AccessScopeEffectiveAccessRelationshipLayer,
  AccessScopeEffectiveAccessResponse,
  AccessScopeEffectiveAccessRestrictionsLayer,
} from '../data/validators'
import { listAllDimensions } from '../services/dimensionCatalog'
import type {
  ExplainFeatureAccessInput,
  FeatureAccessExplanation,
  FeatureAccessGrantExplanation,
} from '../services/enterpriseRbacService'
import { compareCodeUnits, type ResolvedGrant } from './resolution'

export type EffectiveAccessExplainer = {
  explainFeatureAccess: (input: ExplainFeatureAccessInput) => Promise<FeatureAccessExplanation>
}

export type EffectiveAccessRelationshipExplainer = (input: {
  tenantId: string
  userId: string
  entityId: string | null
  recordId: string | null
  callerOrganizationIds?: readonly string[] | null
}) => Promise<AccessScopeEffectiveAccessRelationshipLayer>

export type EffectiveAccessFieldExplainer = (input: {
  tenantId: string
  userId: string
  entityId: string | null
  recordId: string | null
  organizationId: string | null
  field: string | null
  callerOrganizationIds?: readonly string[] | null
}) => Promise<AccessScopeEffectiveAccessResponse['layers']['fields']>

export type EffectiveAccessReportResult =
  | { ok: true; report: AccessScopeEffectiveAccessResponse }
  | { ok: false; reason: 'user_not_found' | 'organization_not_found' }

type OrganizationEntry = { id: string; name: string; ancestorIds: string[] }

type RoleLabels = { byRole: Map<string, string> }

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
  const labels: RoleLabels = { byRole: new Map() }
  for (const link of Array.isArray(links) ? links : []) {
    const role = readRole(link.role)
    if (!role.id) continue
    const name = role.name || role.id
    labels.byRole.set(role.id, name)
  }
  return labels
}

function subjectLabel(grant: ResolvedGrant, labels: RoleLabels, userLabel: string): string | null {
  const { origin, subjectId } = grant
  if (origin === 'oss_user_acl' || origin === 'user') return userLabel
  if (!subjectId) return null
  return labels.byRole.get(subjectId) ?? null
}

type CallerOrganizationView = {
  callerOrgSet: ReadonlySet<string> | null
  organizations: readonly OrganizationEntry[]
}

/** The grant's companies the caller may see; a company outside the caller's scope is replaced by the visible descendants it reaches. */
function visibleGrantOrganizationIds(grant: ResolvedGrant, view: CallerOrganizationView): string[] | null {
  if (grant.organizationIds === null) return null
  const { callerOrgSet } = view
  if (callerOrgSet === null) return [...grant.organizationIds]
  const visible = new Set(grant.organizationIds.filter((id) => id === ACCESS_SCOPE_ALL || callerOrgSet.has(id)))
  if (grant.includeDescendants) {
    const concealed = new Set(grant.organizationIds.filter((id) => !visible.has(id)))
    for (const organization of view.organizations) {
      if (callerOrgSet.has(organization.id) && organization.ancestorIds.some((id) => concealed.has(id))) visible.add(organization.id)
    }
  }
  return [...visible]
}

function isGrantVisible(grant: ResolvedGrant, view: CallerOrganizationView): boolean {
  return grant.organizationIds === null
    || grant.organizationIds.length === 0
    || visibleGrantOrganizationIds(grant, view)?.length !== 0
}

function toReportGrant(
  entry: FeatureAccessGrantExplanation,
  labels: RoleLabels,
  userLabel: string,
  view: CallerOrganizationView,
): AccessScopeEffectiveAccessGrant {
  const { grant } = entry
  return {
    grantId: grant.grantId ?? null,
    origin: grant.origin,
    subjectId: grant.subjectId ?? null,
    subjectLabel: subjectLabel(grant, labels, userLabel),
    featurePatterns: grant.featurePatterns ? [...grant.featurePatterns] : null,
    organizationIds: visibleGrantOrganizationIds(grant, view),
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

function buildRestrictionsLayer(
  explanation: FeatureAccessExplanation,
  dimensions: ReadonlyMap<string, AccessScopeDimensionItem>,
  labels: RoleLabels,
  userLabel: string,
  view: CallerOrganizationView,
): AccessScopeEffectiveAccessRestrictionsLayer {
  if (!explanation.featureGranted) return { status: 'not_applicable', dimensions: [] }
  const entries = explanation.restrictions?.dimensions ?? []
  const listed = entries
    .map((entry) => {
      const dimension = dimensions.get(entry.dimension)
      return {
        code: entry.dimension,
        label: dimension?.label ?? null,
        labelKey: dimension?.labelKey ?? null,
        unrestricted: entry.unrestricted,
        values: [...entry.values].sort(compareCodeUnits),
        grants: entry.contributors.filter((contribution) => isGrantVisible(contribution.grant, view)).map((contribution) => ({
          grantId: contribution.grant.grantId ?? null,
          origin: contribution.grant.origin,
          subjectId: contribution.grant.subjectId ?? null,
          subjectLabel: subjectLabel(contribution.grant, labels, userLabel),
          values: [...contribution.values],
        })),
      }
    })
    .sort((left, right) => compareCodeUnits(left.code, right.code))
  return {
    status: listed.some((entry) => !entry.unrestricted) ? 'restricted' : 'unrestricted',
    dimensions: listed,
  }
}

async function loadDimensionIndex(
  em: EntityManager,
  tenantId: string,
  explanation: FeatureAccessExplanation,
): Promise<Map<string, AccessScopeDimensionItem>> {
  if (!explanation.restrictions?.dimensions.length) return new Map()
  const items = await listAllDimensions(em, tenantId)
  return new Map(items.map((item) => [item.code, item]))
}

export async function buildEffectiveAccessReport(input: {
  em: EntityManager
  explainer: EffectiveAccessExplainer
  tenantId: string
  callerOrganizationIds?: readonly string[] | null
  query: AccessScopeEffectiveAccessQuery
  explainRelationship?: EffectiveAccessRelationshipExplainer
  explainFields?: EffectiveAccessFieldExplainer
}): Promise<EffectiveAccessReportResult> {
  const { em, explainer, tenantId, callerOrganizationIds = null, query, explainRelationship, explainFields } = input
  const callerOrgSet = callerOrganizationIds === null ? null : new Set(callerOrganizationIds)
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
  if (
    organizationId
    && (
      !organizations.some((organization) => organization.id === organizationId)
      || (callerOrgSet !== null && !callerOrgSet.has(organizationId))
    )
  ) {
    return { ok: false, reason: 'organization_not_found' }
  }

  const explanation = await explainer.explainFeatureAccess({
    userId: user.id,
    tenantId,
    feature: query.feature,
    organizationId,
    organizations: organizations.map((organization) => ({ id: organization.id, ancestorIds: organization.ancestorIds })),
  })
  const labels = explanation.grants.length > 0 || Boolean(explanation.restrictions?.dimensions.length)
    ? await loadRoleLabels(em, tenantId, user.id)
    : { byRole: new Map<string, string>() }
  const userLabel = (typeof user.name === 'string' && user.name.trim().length > 0 ? user.name.trim() : null)
    ?? (typeof user.email === 'string' && user.email.length > 0 ? user.email : user.id)

  const organizationView: CallerOrganizationView = { callerOrgSet, organizations }
  const callerVisibleOrganizations = callerOrgSet === null
    ? organizations
    : organizations.filter((organization) => callerOrgSet.has(organization.id))
  const names = new Map(callerVisibleOrganizations.map((organization) => [organization.id, organization.name]))
  const visibleOrganizationIds = explanation.organizationIds === null
    ? callerVisibleOrganizations.map((organization) => organization.id)
    : explanation.organizationIds.filter((id) => names.has(id))
  const listedOrganizations = visibleOrganizationIds
    .map((id) => ({ id, name: names.get(id) ?? id }))
    .sort((left, right) => compareCodeUnits(left.name, right.name) || compareCodeUnits(left.id, right.id))

  const notes: AccessScopeEffectiveAccessResponse['notes'] = []
  if (explanation.isSuperAdmin) notes.push('super_admin')
  if (explanation.source === 'oss') notes.push('oss_scope')
  notes.push('api_keys_clamped')

  const relationship: AccessScopeEffectiveAccessRelationshipLayer = explainRelationship
    ? await explainRelationship({
      tenantId,
      userId: user.id,
      entityId: query.entityId ?? null,
      recordId: query.recordId ?? null,
      callerOrganizationIds,
    })
    : { status: 'not_evaluated' }

  const fields: AccessScopeEffectiveAccessResponse['layers']['fields'] = explainFields
    ? await explainFields({
      tenantId,
      userId: user.id,
      entityId: query.entityId ?? null,
      recordId: query.recordId ?? null,
      organizationId,
      field: query.field ?? null,
      callerOrganizationIds,
    })
    : { status: 'not_evaluated' }

  return {
    ok: true,
    report: {
      userId: user.id,
      userLabel,
      feature: query.feature,
      organizationId,
      decision: explanation.allowed ? 'allowed' : 'denied',
      complete: relationship.status !== 'not_evaluated' && fields.status !== 'not_evaluated',
      notes,
      layers: {
        feature: { status: explanation.featureGranted ? 'allowed' : 'denied', isSuperAdmin: explanation.isSuperAdmin },
        companies: {
          status: companiesStatus(explanation),
          source: explanation.source,
          replacingApplied: explanation.replacingApplied,
          organizationIds: explanation.organizationIds === null ? null : visibleOrganizationIds,
          organizations: listedOrganizations,
          grants: explanation.grants
            .filter((entry) => isGrantVisible(entry.grant, organizationView))
            .map((entry) => toReportGrant(entry, labels, userLabel, organizationView)),
        },
        restrictions: buildRestrictionsLayer(explanation, await loadDimensionIndex(em, tenantId, explanation), labels, userLabel, organizationView),
        relationship,
        fields,
      },
    },
  }
}
