import type { ParameterDef } from '@open-mercato/shared/modules/reports/dsl'
import {
  REPORT_EMBED_PLACEMENTS,
  type ReportEmbedHostDeclaration,
  type ReportEmbedPlacement,
} from '@open-mercato/shared/modules/reports/embed-hosts'
import { collectConditionFields, type EmbedCondition } from './embed-visibility'

/**
 * Host registry helpers for record-page embeds (spec F17, record-page embeds
 * spec §1).
 *
 * Hosts are declared by the modules that render record pages, in their
 * `extension-points.ts` (`reportEmbedHosts`), and collected by the reports
 * generator into `reports-embed-hosts.generated.ts`. The server reads that
 * registry through `lib/embed-hosts-registry.ts`; the browser receives the
 * same normalized hosts from `GET /api/reports/embeds/hosts` (and per spot
 * from the render endpoint). Every helper here takes hosts as data so it runs
 * on both sides.
 *
 * Field paths are read from the `data` object the host page passes to its
 * `InjectionSpot`, so dotted paths such as `person.id` are resolved against
 * that shape. When that payload carries no top-level `id`, the host widget
 * fills it from the spot context's record id.
 */

export type EmbedHostFieldKind = 'id' | 'text' | 'fk'

export type EmbedHostField = {
  path: string
  labelKey: string
  label: string
  kind: EmbedHostFieldKind
  target?: string
}

export type EmbedHostSpot = {
  spotId: string
  aliases: string[]
  hostEntityId: string
  entityId: string | null
  labelKey: string
  label: string
  /** Injection spot id per supported placement. */
  placements: Partial<Record<ReportEmbedPlacement, string>>
  /** List endpoint used to pick a sample record for the configurator preview. */
  sampleListPath: string | null
  /** Detail endpoint template (`{id}`) returning the same `data` shape the host page injects. */
  sampleDetailPath: string | null
  sampleDetailShape: 'record' | 'list-item'
  /** Path of the record's display name inside the detail payload. */
  displayNamePath: string | null
  fields: EmbedHostField[]
  /** `customFields.<key>` paths are bindable. */
  allowsCustomFields: boolean
}

export const EMBED_HOST_WIDGET_ID = 'reports.injection.record-embed-host'

/** Widget rendering each placement (the host widget renders the bottom "Analytics" section). */
export const EMBED_PLACEMENT_WIDGET_IDS: Record<ReportEmbedPlacement, string> = {
  bottom: EMBED_HOST_WIDGET_ID,
}

export const EMBED_SIZES = ['compact', 'normal', 'tall'] as const
export type EmbedSize = (typeof EMBED_SIZES)[number]

export { REPORT_EMBED_PLACEMENTS }
export type { ReportEmbedPlacement }

/** Prefix of free-form custom-field paths, accepted when the host declares `customFields.*`. */
export const EMBED_CUSTOM_FIELD_PREFIX = 'customFields.'

const CUSTOM_FIELD_WILDCARD = 'customFields.*'

/** Normalize a module's host declaration into the shape the UI and validators use. */
export function normalizeEmbedHost(declaration: ReportEmbedHostDeclaration): EmbedHostSpot {
  const fields: EmbedHostField[] = []
  let allowsCustomFields = false
  for (const field of declaration.bindableFields) {
    if (field.kind === 'custom_field' || field.path === CUSTOM_FIELD_WILDCARD) {
      allowsCustomFields = true
      continue
    }
    fields.push({
      path: field.path,
      labelKey: field.labelKey ?? `reports.embedSpots.fields.${field.path}`,
      label: field.label ?? field.path,
      kind: field.kind,
      ...(field.target ? { target: field.target } : {}),
    })
  }
  const placements: Partial<Record<ReportEmbedPlacement, string>> = {}
  for (const placement of REPORT_EMBED_PLACEMENTS) {
    const spot = declaration.placements[placement]
    if (typeof spot === 'string' && spot.length > 0) placements[placement] = spot
  }
  return {
    spotId: declaration.spotId,
    aliases: [...(declaration.aliases ?? [])],
    hostEntityId: declaration.hostEntityId,
    entityId: declaration.entityId ?? null,
    labelKey: declaration.labelKey ?? `reports.embedSpots.${declaration.hostEntityId}`,
    label: declaration.label ?? declaration.hostEntityId,
    placements,
    sampleListPath: declaration.sampleListPath ?? null,
    sampleDetailPath: declaration.sampleDetailPath ?? null,
    sampleDetailShape: declaration.sampleDetailShape ?? 'record',
    displayNamePath: declaration.displayNamePath ?? null,
    fields,
    allowsCustomFields,
  }
}

/** Normalize and de-duplicate declarations (first declaration of a spot id wins). */
export function buildEmbedHostList(declarations: readonly ReportEmbedHostDeclaration[]): EmbedHostSpot[] {
  const seen = new Set<string>()
  const out: EmbedHostSpot[] = []
  for (const declaration of declarations) {
    if (!declaration?.spotId || seen.has(declaration.spotId)) continue
    seen.add(declaration.spotId)
    out.push(normalizeEmbedHost(declaration))
  }
  return out
}

export function getEmbedHostSpot(hosts: readonly EmbedHostSpot[], spotId: string | null | undefined): EmbedHostSpot | undefined {
  if (!spotId) return undefined
  return hosts.find((spot) => spot.spotId === spotId)
    ?? hosts.find((spot) => spot.aliases.includes(spotId) || Object.values(spot.placements).includes(spotId))
}

export function getEmbedHostSpotForEntity(hosts: readonly EmbedHostSpot[], hostEntityId: string | null | undefined): EmbedHostSpot | undefined {
  if (!hostEntityId) return undefined
  return hosts.find((spot) => spot.hostEntityId === hostEntityId)
}

/** Host for a stored embed spot id or, failing that, the page's resource kind. */
export function resolveEmbedHost(
  hosts: readonly EmbedHostSpot[],
  input: { spot?: string | null; entity?: string | null },
): EmbedHostSpot | undefined {
  return getEmbedHostSpot(hosts, input.spot) ?? getEmbedHostSpotForEntity(hosts, input.entity)
}

export function isKnownEmbedSpot(hosts: readonly EmbedHostSpot[], spotId: string | null | undefined): boolean {
  return getEmbedHostSpot(hosts, spotId) !== undefined
}

export function findEmbedHostField(spot: EmbedHostSpot | undefined, path: string): EmbedHostField | undefined {
  return spot?.fields.find((field) => field.path === path)
}

export function isAllowedRecordField(spot: EmbedHostSpot, path: string): boolean {
  if (findEmbedHostField(spot, path)) return true
  return spot.allowsCustomFields && path.startsWith(EMBED_CUSTOM_FIELD_PREFIX) && path.length > EMBED_CUSTOM_FIELD_PREFIX.length
}

/** Detail URL of a sample record (`{id}` replaced), or null when the host declares none. */
export function sampleDetailUrl(spot: EmbedHostSpot, recordId: string): string | null {
  if (!spot.sampleDetailPath) return null
  return spot.sampleDetailPath.split('{id}').join(encodeURIComponent(recordId))
}

/** Unwrap a sample-record response into the `data` shape the host page injects. */
export function readSampleDetail(spot: EmbedHostSpot, payload: unknown): unknown {
  if (spot.sampleDetailShape !== 'list-item') return payload ?? null
  if (!payload || typeof payload !== 'object') return null
  const items = (payload as { items?: unknown }).items
  return Array.isArray(items) && items.length > 0 ? items[0] : null
}

/** Host payload with a top-level `id` filled from the spot context when the payload has none. */
export function withHostRecordId(data: unknown, recordId: string | null): unknown {
  if (!recordId) return data
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { id: recordId }
  const record = data as Record<string, unknown>
  if (typeof record.id === 'string' && record.id.length > 0) return data
  return { ...record, id: recordId }
}

/** Read a dotted path from the host record payload. */
export function readHostRecordField(data: unknown, path: string): unknown {
  let cursor: unknown = data
  for (const segment of path.split('.')) {
    if (cursor === null || cursor === undefined || typeof cursor !== 'object') return undefined
    cursor = (cursor as Record<string, unknown>)[segment]
  }
  return cursor
}

export type EmbedBinding =
  | { source: 'literal'; value: unknown }
  | { source: 'record-field'; recordField: string }

export type EmbedBindings = Record<string, EmbedBinding>

/** Resolve an embed's parameter bindings against a host record. */
export function resolveEmbedParams(bindings: EmbedBindings | undefined, data: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (!bindings) return out
  for (const [paramKey, binding] of Object.entries(bindings)) {
    if (binding.source === 'literal') {
      out[paramKey] = binding.value
    } else {
      const value = readHostRecordField(data, binding.recordField)
      if (value !== undefined && value !== null && value !== '') out[paramKey] = value
    }
  }
  return out
}

function isEmptyBindingValue(value: unknown): boolean {
  if (value === undefined || value === null) return true
  if (typeof value === 'string') return value.trim().length === 0
  if (Array.isArray(value)) return value.length === 0
  return false
}

/**
 * Parameter keys whose `record-field` binding resolves to an empty value on
 * the host record. An embed with any missing binding must not run: the
 * dropped parameter would otherwise widen the query to the whole tenant.
 */
export function findMissingEmbedBindings(bindings: EmbedBindings | undefined, data: unknown): string[] {
  if (!bindings) return []
  const missing: string[] = []
  for (const [paramKey, binding] of Object.entries(bindings)) {
    if (binding.source !== 'record-field') continue
    if (isEmptyBindingValue(readHostRecordField(data, binding.recordField))) missing.push(paramKey)
  }
  return missing
}

/** Server-side counterpart: record-field-bound keys absent or empty in the run params. */
export function findMissingBoundParams(
  bindings: EmbedBindings | undefined,
  params: Record<string, unknown> | undefined,
): string[] {
  if (!bindings) return []
  const missing: string[] = []
  for (const [paramKey, binding] of Object.entries(bindings)) {
    if (binding.source !== 'record-field') continue
    if (isEmptyBindingValue(params?.[paramKey])) missing.push(paramKey)
  }
  return missing
}

export type EmbedConfigIssueCode =
  | 'unknown_spot'
  | 'entity_mismatch'
  | 'undeclared_parameter'
  | 'unknown_record_field'
  | 'empty_literal'
  | 'required_parameter_unbound'
  | 'unsupported_placement'
  | 'unknown_condition_field'

export type EmbedConfigIssue = {
  code: EmbedConfigIssueCode
  /** Field path in the embed payload (`hostSpotId`, `paramBindings.<key>`). */
  path: string
  /** Default English message; the UI translates via `reports.embeds.validation.<code>`. */
  message: string
  param?: string
}

function isEmptyLiteral(value: unknown): boolean {
  if (value === undefined || value === null) return true
  if (typeof value === 'string') return value.trim().length === 0
  if (Array.isArray(value)) return value.length === 0
  return false
}

/**
 * Validate an embed's host spot and parameter bindings against the host-spot
 * registry and the artifact's declared parameters. Shared by the embed
 * commands (server) and the configurator (client) so both reject the same
 * configurations.
 */
export function validateEmbedConfig(input: {
  hosts: readonly EmbedHostSpot[]
  hostSpotId: string
  hostEntityId?: string | null
  paramBindings?: EmbedBindings
  parameters: readonly ParameterDef[]
  placement?: ReportEmbedPlacement | null
  condition?: EmbedCondition | null
}): EmbedConfigIssue[] {
  const issues: EmbedConfigIssue[] = []
  const spot = getEmbedHostSpot(input.hosts, input.hostSpotId)
  if (!spot) {
    issues.push({
      code: 'unknown_spot',
      path: 'hostSpotId',
      message: `Unknown embed spot '${input.hostSpotId}'. Pick one of: ${input.hosts.map((s) => s.spotId).join(', ')}`,
    })
  } else if (input.hostEntityId && input.hostEntityId !== spot.hostEntityId) {
    issues.push({
      code: 'entity_mismatch',
      path: 'hostEntityId',
      message: `Spot '${spot.spotId}' renders '${spot.hostEntityId}', not '${input.hostEntityId}'`,
    })
  }
  if (spot && input.placement && !spot.placements[input.placement]) {
    issues.push({
      code: 'unsupported_placement',
      path: 'placement',
      param: input.placement,
      message: `Spot '${spot.spotId}' does not support the '${input.placement}' placement`,
    })
  }
  if (spot && input.condition) {
    for (const field of collectConditionFields(input.condition)) {
      if (isAllowedRecordField(spot, field)) continue
      issues.push({
        code: 'unknown_condition_field',
        path: 'visibility.condition',
        param: field,
        message: `Condition field '${field}' is not available on '${spot.hostEntityId}'`,
      })
    }
  }
  const declared = new Map(input.parameters.map((param) => [param.key, param]))
  const bindings = input.paramBindings ?? {}
  for (const [paramKey, binding] of Object.entries(bindings)) {
    const path = `paramBindings.${paramKey}`
    if (!declared.has(paramKey)) {
      issues.push({ code: 'undeclared_parameter', path, param: paramKey, message: `Parameter '${paramKey}' is not declared by the artifact` })
      continue
    }
    if (binding.source === 'record-field') {
      if (spot && !isAllowedRecordField(spot, binding.recordField)) {
        issues.push({
          code: 'unknown_record_field',
          path,
          param: paramKey,
          message: `Record field '${binding.recordField}' is not available on '${spot.hostEntityId}'`,
        })
      }
    } else if (isEmptyLiteral(binding.value)) {
      issues.push({ code: 'empty_literal', path, param: paramKey, message: `Fixed value for '${paramKey}' is empty` })
    }
  }
  for (const param of input.parameters) {
    if (!param.required) continue
    if (bindings[param.key]) continue
    if (param.defaultValue !== undefined && param.defaultValue !== null && param.defaultValue !== '') continue
    issues.push({
      code: 'required_parameter_unbound',
      path: `paramBindings.${param.key}`,
      param: param.key,
      message: `Required parameter '${param.key}' has no binding`,
    })
  }
  return issues
}

/** Narrow an artifact's stored `parameters_json` into `ParameterDef[]`. */
export function readParameterDefs(raw: unknown): ParameterDef[] {
  if (!Array.isArray(raw)) return []
  const out: ParameterDef[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue
    const candidate = entry as Partial<ParameterDef>
    if (typeof candidate.key !== 'string' || typeof candidate.kind !== 'string') continue
    out.push(candidate as ParameterDef)
  }
  return out
}

export type EmbedBindingDraft =
  | { source: 'none' }
  | { source: 'record-field'; recordField: string }
  | { source: 'literal'; value: unknown }

/** Convert configurator rows into stored bindings; unbound rows are omitted. */
export function draftsToBindings(drafts: Readonly<Record<string, EmbedBindingDraft>>): EmbedBindings {
  const out: EmbedBindings = {}
  for (const [paramKey, draft] of Object.entries(drafts)) {
    if (draft.source === 'record-field') {
      if (draft.recordField) out[paramKey] = { source: 'record-field', recordField: draft.recordField }
    } else if (draft.source === 'literal') {
      out[paramKey] = { source: 'literal', value: draft.value }
    }
  }
  return out
}

/**
 * Default row for a parameter: an existing binding wins; otherwise an `fk`
 * parameter whose key names a host field (`companyId` → `Company ID`) or the
 * host record's own id is pre-bound to that field.
 */
export function suggestBindingDraft(
  spot: EmbedHostSpot | undefined,
  param: ParameterDef,
  existing?: EmbedBinding,
): EmbedBindingDraft {
  if (existing?.source === 'record-field') return { source: 'record-field', recordField: existing.recordField }
  if (existing?.source === 'literal') return { source: 'literal', value: existing.value }
  if (!spot || param.kind !== 'fk') return { source: 'none' }
  const normalize = (value: string) => value.toLowerCase().replace(/[^a-z]/g, '').replace(/entity/g, '')
  const normalizedKey = normalize(param.key)
  const byName = spot.fields.find((field) => {
    const tail = field.path.split('.').pop() ?? ''
    return (field.kind === 'id' || field.kind === 'fk') && (normalize(tail) === normalizedKey || normalize(field.path) === normalizedKey)
  })
  const fallback = spot.fields.find((field) => field.kind === 'id')
  const match = byName ?? fallback
  return match ? { source: 'record-field', recordField: match.path } : { source: 'none' }
}

type IndexGuardDataset = { large?: boolean; indexedFields?: readonly string[] }
type IndexGuardFilter = { kind: string; field?: string; parameter?: string; children?: readonly IndexGuardFilter[] }

function collectParameterFilterFields(filters: readonly IndexGuardFilter[] | undefined, out: Map<string, Set<string>>): void {
  for (const filter of filters ?? []) {
    if (filter.kind === 'group') {
      collectParameterFilterFields(filter.children, out)
      continue
    }
    if (filter.kind !== 'parameter' || !filter.parameter || !filter.field) continue
    const fields = out.get(filter.parameter) ?? new Set<string>()
    fields.add(filter.field)
    out.set(filter.parameter, fields)
  }
}

/**
 * Index guard (record-page embeds spec §4): dataset fields a record-field
 * binding filters on that are not in the dataset's `indexedFields`, when the
 * dataset is marked `large`. Such embeds likely scan the table on every
 * record open, so the configurator warns and they default to collapsed.
 */
export function findUnindexedBindingFields(
  definition: { filters?: readonly IndexGuardFilter[] } | null | undefined,
  dataset: IndexGuardDataset | null | undefined,
  bindings: EmbedBindings | undefined,
): string[] {
  if (!dataset?.large || !definition || !bindings) return []
  const indexed = new Set(dataset.indexedFields ?? [])
  const byParameter = new Map<string, Set<string>>()
  collectParameterFilterFields(definition.filters, byParameter)
  const out = new Set<string>()
  for (const [paramKey, binding] of Object.entries(bindings)) {
    if (binding.source !== 'record-field') continue
    for (const field of byParameter.get(paramKey) ?? []) {
      if (!indexed.has(field)) out.add(field)
    }
  }
  return Array.from(out).sort((left, right) => left.localeCompare(right))
}
