import { parseCommaSeparatedList } from '@open-mercato/shared/lib/string'
import { ACCESS_SCOPE_ALL } from '../data/validators'
import { compareCodeUnits, patternsCoverFeature } from './resolution'

export type ScopeAccessLevel = 'view_edit' | 'view_only'

export type ScopeCompanyRow = {
  key: string
  organizationId: string | null
  level: ScopeAccessLevel
}

export type ScopeRestrictionMode = 'all' | 'values'

export type ScopeRestrictionRow = {
  key: string
  code: string
  mode: ScopeRestrictionMode
  values: string[]
}

export type ScopeRestrictions = Record<string, string[]>

export type ScopeDraft = {
  rows: ScopeCompanyRow[]
  featurePatterns: string[]
  replacesGeneral: boolean
  includeDescendants: boolean
  restrictions: ScopeRestrictionRow[]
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
  restrictions: ScopeRestrictions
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

let restrictionSequence = 0

export function createRestrictionRow(code: string, mode: ScopeRestrictionMode = 'values', values: readonly string[] = []): ScopeRestrictionRow {
  restrictionSequence += 1
  return { key: `restriction-${restrictionSequence}`, code, mode, values: [...values] }
}

export function restrictionsToRows(restrictions: ScopeRestrictions | null | undefined): ScopeRestrictionRow[] {
  return Object.keys(restrictions ?? {})
    .sort(compareCodeUnits)
    .map((code) => {
      const values = restrictions?.[code] ?? []
      return values.includes(ACCESS_SCOPE_ALL) ? createRestrictionRow(code, 'all') : createRestrictionRow(code, 'values', values)
    })
}

export function rowsToRestrictions(rows: readonly ScopeRestrictionRow[]): ScopeRestrictions {
  const restrictions: ScopeRestrictions = {}
  for (const row of rows) {
    if (!row.code) continue
    if (row.mode === 'all') {
      restrictions[row.code] = [ACCESS_SCOPE_ALL]
      continue
    }
    const values = Array.from(new Set(row.values.filter((value) => value.length > 0 && value !== ACCESS_SCOPE_ALL)))
    if (values.length) restrictions[row.code] = values
  }
  return restrictions
}

export function findIncompleteRestriction(rows: readonly ScopeRestrictionRow[]): ScopeRestrictionRow | null {
  return rows.find((row) => !row.code || (row.mode === 'values' && rowsToRestrictions([row])[row.code] === undefined)) ?? null
}

export function emptyScopeDraft(): ScopeDraft {
  return { rows: [], featurePatterns: [], replacesGeneral: false, includeDescendants: true, restrictions: [] }
}

function pickDraftRestrictions(grants: readonly ScopeGrantRecord[]): ScopeRestrictions {
  const preferred = grants.find((grant) => !isViewOnlyGrant(grant)) ?? grants[0]
  return preferred?.restrictions ?? {}
}

function sameSortedStrings(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false
  const a = [...left].sort(compareCodeUnits)
  const b = [...right].sort(compareCodeUnits)
  return a.every((value, index) => value === b[index])
}

export function grantsToScopeDraft(
  grants: readonly ScopeGrantRecord[],
  viewFeatures: readonly string[] = [],
): ScopeDraft {
  if (!grants.length) return emptyScopeDraft()
  const rows: ScopeCompanyRow[] = []
  let editFeaturePatterns: string[] | null = null
  let viewOnlyFeaturePatterns: string[] | null = null
  for (const grant of grants) {
    const viewOnly = isViewOnlyGrant(grant)
    const isFeatureOnly = grant.organizationIds === null
    const level: ScopeAccessLevel = viewOnly && !isFeatureOnly ? 'view_only' : 'view_edit'
    if (level === 'view_edit' && grant.featurePatterns) {
      editFeaturePatterns = [...grant.featurePatterns]
    } else if (level === 'view_only' && grant.featurePatterns) {
      const coversAllViewFeatures = viewFeatures.length > 0 && sameSortedStrings(grant.featurePatterns, viewFeatures)
      if (!coversAllViewFeatures) viewOnlyFeaturePatterns = [...grant.featurePatterns]
    }
    for (const organizationId of grant.organizationIds ?? []) rows.push(createScopeRow(organizationId, level))
  }
  return {
    rows,
    featurePatterns: editFeaturePatterns ?? viewOnlyFeaturePatterns ?? [],
    replacesGeneral: grants.some((grant) => grant.replacesGeneral),
    includeDescendants: grants.every((grant) => grant.includeDescendants),
    restrictions: restrictionsToRows(pickDraftRestrictions(grants)),
  }
}

function canonicalGrantSignature(grant: Pick<ScopeGrantPayload, 'featurePatterns' | 'organizationIds' | 'includeDescendants' | 'replacesGeneral' | 'restrictions'>): string {
  const restrictions: Record<string, string[]> = {}
  for (const code of Object.keys(grant.restrictions ?? {}).sort(compareCodeUnits)) {
    const values = Array.from(new Set(grant.restrictions[code] ?? [])).sort(compareCodeUnits)
    if (values.length > 0) restrictions[code] = values
  }
  return JSON.stringify({
    featurePatterns: grant.featurePatterns === null
      ? null
      : Array.from(new Set(grant.featurePatterns)).sort(compareCodeUnits),
    organizationIds: grant.organizationIds === null
      ? null
      : Array.from(new Set(grant.organizationIds)).sort(compareCodeUnits),
    includeDescendants: grant.includeDescendants,
    replacesGeneral: grant.replacesGeneral,
    restrictions,
  })
}

function sameGrantSet(
  existing: readonly ScopeGrantRecord[],
  payloads: readonly ScopeGrantPayload[],
): boolean {
  if (existing.length !== payloads.length) return false
  const left = existing.map(canonicalGrantSignature).sort(compareCodeUnits)
  const right = payloads.map(canonicalGrantSignature).sort(compareCodeUnits)
  return left.every((signature, index) => signature === right[index])
}

/**
 * True when `grants` can be losslessly represented and saved by the single-draft `LimitScopeEditor`
 * without merging distinct grants or dropping per-grant rules.
 */
export function canEditAsSingleScopeDraft(
  grants: readonly ScopeGrantRecord[],
  viewFeatures: readonly string[],
): boolean {
  if (grants.length === 0) return true
  const draft = grantsToScopeDraft(grants, viewFeatures)
  const payloads = scopeDraftToPayloads(draft, viewFeatures)
  return sameGrantSet(grants, payloads)
}

export function isScopeDraftUnchanged(
  grants: readonly ScopeGrantRecord[],
  draft: ScopeDraft,
  viewFeatures: readonly string[],
): boolean {
  return sameGrantSet(grants, scopeDraftToPayloads(draft, viewFeatures))
}

export function isScopeDraftEmpty(draft: ScopeDraft): boolean {
  return !draft.rows.some((row) => row.organizationId)
    && !draft.featurePatterns.length
    && !draft.replacesGeneral
    && Object.keys(rowsToRestrictions(draft.restrictions)).length === 0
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
  const restrictions = rowsToRestrictions(draft.restrictions)
  const shared = { includeDescendants: draft.includeDescendants, replacesGeneral: draft.replacesGeneral }
  const payloads: ScopeGrantPayload[] = []
  const hasCompanies = editOrganizations.length > 0 || viewOrganizations.length > 0
  if (editOrganizations.length || !hasCompanies) {
    payloads.push({
      level: 'view_edit',
      featurePatterns: draft.featurePatterns.length ? [...draft.featurePatterns] : null,
      organizationIds: editOrganizations.length ? editOrganizations : null,
      ...shared,
      restrictions: { ...restrictions },
    })
  }
  if (viewOrganizations.length) {
    const patterns = viewOnlyPatterns(viewFeatures, draft.featurePatterns)
    if (patterns.length) {
      payloads.push({ level: 'view_only', featurePatterns: patterns, organizationIds: viewOrganizations, ...shared, restrictions: { ...restrictions } })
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
