import { parseCommaSeparatedList } from '@open-mercato/shared/lib/string'
import { compareCodeUnits, patternsCoverFeature } from './resolution'

export type ScopeAccessLevel = 'view_edit' | 'view_only'

export type ScopeCompanyRow = {
  key: string
  organizationId: string | null
  level: ScopeAccessLevel
}

export type ScopeDraft = {
  rows: ScopeCompanyRow[]
  featurePatterns: string[]
  replacesGeneral: boolean
  includeDescendants: boolean
}

export type ScopeGrantRecord = {
  id: string
  subjectKind: 'role_assignment' | 'role' | 'user'
  subjectId: string
  featurePatterns: string[] | null
  organizationIds: string[] | null
  includeDescendants: boolean
  replacesGeneral: boolean
  restrictions: Record<string, string[]>
  source: 'manual' | 'sso' | 'integration'
  note: string | null
  updatedAt: string
}

export type ScopeGrantPayload = {
  level: ScopeAccessLevel
  featurePatterns: string[] | null
  organizationIds: string[] | null
  includeDescendants: boolean
  replacesGeneral: boolean
}

export type ScopeGrantWrite =
  | { kind: 'create'; payload: ScopeGrantPayload }
  | { kind: 'update'; grant: ScopeGrantRecord; payload: ScopeGrantPayload }
  | { kind: 'delete'; grant: ScopeGrantRecord }

const VIEW_SUFFIX = '.view'

export function isExactViewFeature(feature: string): boolean {
  return feature.endsWith(VIEW_SUFFIX) && !feature.includes('*')
}

export function expandViewFeatures(
  roleFeatures: readonly string[],
  registeredFeatures: readonly string[],
  isSuperAdmin: boolean,
): string[] {
  const result = new Set<string>()
  for (const feature of registeredFeatures) {
    if (!isExactViewFeature(feature)) continue
    if (isSuperAdmin || patternsCoverFeature(feature, roleFeatures)) result.add(feature)
  }
  for (const feature of roleFeatures) {
    if (isExactViewFeature(feature)) result.add(feature)
  }
  return Array.from(result).sort(compareCodeUnits)
}

export function isViewOnlyGrant(grant: Pick<ScopeGrantRecord, 'featurePatterns'>): boolean {
  const patterns = grant.featurePatterns
  return Array.isArray(patterns) && patterns.length > 0 && patterns.every(isExactViewFeature)
}

export function parseFeaturePatterns(value: string): string[] {
  return Array.from(new Set(parseCommaSeparatedList(value)))
}

let rowSequence = 0

export function createScopeRow(organizationId: string | null, level: ScopeAccessLevel): ScopeCompanyRow {
  rowSequence += 1
  return { key: `row-${rowSequence}`, organizationId, level }
}

export function emptyScopeDraft(): ScopeDraft {
  return { rows: [], featurePatterns: [], replacesGeneral: false, includeDescendants: true }
}

export function grantsToScopeDraft(grants: readonly ScopeGrantRecord[]): ScopeDraft {
  if (!grants.length) return emptyScopeDraft()
  const rows: ScopeCompanyRow[] = []
  let featurePatterns: string[] = []
  for (const grant of grants) {
    const level: ScopeAccessLevel = isViewOnlyGrant(grant) ? 'view_only' : 'view_edit'
    if (level === 'view_edit' && grant.featurePatterns) featurePatterns = [...grant.featurePatterns]
    for (const organizationId of grant.organizationIds ?? []) rows.push(createScopeRow(organizationId, level))
  }
  return {
    rows,
    featurePatterns,
    replacesGeneral: grants.some((grant) => grant.replacesGeneral),
    includeDescendants: grants.every((grant) => grant.includeDescendants),
  }
}

export function isScopeDraftEmpty(draft: ScopeDraft): boolean {
  return !draft.rows.some((row) => row.organizationId) && !draft.featurePatterns.length && !draft.replacesGeneral
}

function organizationsFor(draft: ScopeDraft, level: ScopeAccessLevel): string[] {
  const ids = draft.rows
    .filter((row) => row.level === level && row.organizationId)
    .map((row) => row.organizationId as string)
  return Array.from(new Set(ids))
}

export function viewOnlyPatterns(viewFeatures: readonly string[], featurePatterns: readonly string[]): string[] {
  if (!featurePatterns.length) return [...viewFeatures]
  return viewFeatures.filter((feature) => patternsCoverFeature(feature, featurePatterns))
}

export function scopeDraftToPayloads(draft: ScopeDraft, viewFeatures: readonly string[]): ScopeGrantPayload[] {
  if (isScopeDraftEmpty(draft)) return []
  const editOrganizations = organizationsFor(draft, 'view_edit')
  const viewOrganizations = organizationsFor(draft, 'view_only')
  const shared = { includeDescendants: draft.includeDescendants, replacesGeneral: draft.replacesGeneral }
  const payloads: ScopeGrantPayload[] = []
  const hasCompanies = editOrganizations.length > 0 || viewOrganizations.length > 0
  if (editOrganizations.length || !hasCompanies) {
    payloads.push({
      level: 'view_edit',
      featurePatterns: draft.featurePatterns.length ? [...draft.featurePatterns] : null,
      organizationIds: editOrganizations.length ? editOrganizations : null,
      ...shared,
    })
  }
  if (viewOrganizations.length) {
    const patterns = viewOnlyPatterns(viewFeatures, draft.featurePatterns)
    if (patterns.length) {
      payloads.push({ level: 'view_only', featurePatterns: patterns, organizationIds: viewOrganizations, ...shared })
    }
  }
  return payloads
}

export function planScopeGrantWrites(
  existing: readonly ScopeGrantRecord[],
  payloads: readonly ScopeGrantPayload[],
): ScopeGrantWrite[] {
  const remaining = [...existing]
  const writes: ScopeGrantWrite[] = []
  for (const payload of payloads) {
    const index = remaining.findIndex((grant) => (isViewOnlyGrant(grant) ? 'view_only' : 'view_edit') === payload.level)
    const pickedIndex = index >= 0 ? index : remaining.length ? 0 : -1
    if (pickedIndex >= 0) {
      const [grant] = remaining.splice(pickedIndex, 1)
      writes.push({ kind: 'update', grant, payload })
    } else {
      writes.push({ kind: 'create', payload })
    }
  }
  for (const grant of remaining) writes.push({ kind: 'delete', grant })
  return writes
}
