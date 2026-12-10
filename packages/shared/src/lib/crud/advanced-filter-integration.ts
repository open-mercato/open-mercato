import { isDeepStrictEqual } from 'node:util'
import {
  deserializeAdvancedFilter,
  deserializeTree,
  flatToTree,
  convertAdvancedFilterToWhere,
} from '../query/advanced-filter'
import { compileTreeToWhere, type AdvancedFilterTree, type FilterGroup } from '../query/advanced-filter-tree'
import { createLogger } from '../logger'
import { resolveTranslations } from '../i18n/server'
import { CrudHttpError } from './errors'

function normalizeFilterField(field: string): string {
  return field.trim().replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()
}

export function readCustomFilterField(field: string): string | null {
  return /^cf[:_]([a-zA-Z0-9_][a-zA-Z0-9_.-]*)$/.exec(field)?.[1] ?? null
}

export type CrudListFieldPolicy = {
  allows: (field: string) => boolean
  registeredCustomFields?: Readonly<Record<string, readonly string[]>>
}

type FilterFieldPolicyOptions = {
  allowCustomFields: boolean
  nativeFields?: readonly unknown[]
  registeredCustomFields?: readonly string[]
}

export function isAdvancedFilterFieldParameter(key: string): boolean {
  return /^filter\[.*\]\[field\]$/.test(key)
}

export function resolveLegacyCustomFieldFilter(
  parameter: string,
  allows: (field: string) => boolean,
): { key: string; membership: boolean } | null {
  if (!parameter.startsWith('cf_')) return null
  const key = parameter.slice(3)
  if (!key) return null
  if (key.length > 2 && key.endsWith('In') && allows(`cf:${key.slice(0, -2)}`)) {
    return { key: key.slice(0, -2), membership: true }
  }
  return allows(`cf:${key}`) ? { key, membership: false } : null
}

export function buildAdvancedFilterFieldResolver(
  fields: readonly unknown[] | undefined,
  explicitFields: readonly string[] | undefined,
  options: FilterFieldPolicyOptions,
): (field: string) => string | undefined {
  const declaredFields = [...(fields ?? []), ...(explicitFields ?? [])]
    .filter((field): field is string => typeof field === 'string')
  const exactFields = new Set(declaredFields)
  const allowed = new Map<string, string>()
  for (const field of declaredFields) {
    const alias = normalizeFilterField(field)
    if (!allowed.has(alias)) allowed.set(alias, field)
  }
  const nativeFields = new Set((options.nativeFields ?? [])
    .filter((field): field is string => typeof field === 'string').map(normalizeFilterField))
  const registeredCustomFields = new Set(options.registeredCustomFields ?? [])
  const aliases = new Map<string, number>()
  for (const key of registeredCustomFields) {
    const alias = key.replace(/[^a-zA-Z0-9_]/g, '_')
    aliases.set(alias, (aliases.get(alias) ?? 0) + 1)
  }

  return (field) => {
    const normalized = normalizeFilterField(field)
    if (/^cf[:_]/i.test(field.trim())) {
      const key = readCustomFilterField(field)
      if (!options.allowCustomFields || !key || !registeredCustomFields.has(key)) return undefined
      if (aliases.get(key.replace(/[^a-zA-Z0-9_]/g, '_')) !== 1) return undefined
      const native = normalizeFilterField(key)
      return !nativeFields.has(native) || allowed.has(native) ? `cf:${key}` : undefined
    }
    const translation = /^l10n:([a-z0-9]+(?:-[a-z0-9]+)*):(.+)$/.exec(normalized)
    if (translation) {
      const [, locale, fieldAlias] = translation
      const base = !/^cf[:_]/.test(fieldAlias) && allowed.get(fieldAlias)
      return options.allowCustomFields && base ? `l10n:${locale}:${base}` : undefined
    }
    return exactFields.has(field) ? field : allowed.get(normalized)
  }
}

export function buildAdvancedFilterFieldPolicy(
  fields: readonly unknown[] | undefined,
  explicitFields: readonly string[] | undefined,
  options: FilterFieldPolicyOptions,
): (field: string) => boolean {
  const resolve = buildAdvancedFilterFieldResolver(fields, explicitFields, options)
  return (field) => resolve(field) !== undefined
}

function hasDisallowedRule(group: FilterGroup, isAllowed: (field: string) => boolean): boolean {
  return group.children.some((child) => child.type === 'group'
    ? hasDisallowedRule(child, isAllowed)
    : !isAllowed(child.field))
}

export function hasDisallowedAdvancedFilterField(
  query: Record<string, unknown>,
  isAllowed: (field: string) => boolean,
): boolean {
  const tree = deserializeTree(query)
  if (tree) return hasDisallowedRule(tree.root, isAllowed)
  return deserializeAdvancedFilter(query)?.conditions.some(({ field }) => !isAllowed(field)) ?? false
}

export async function consumeAuthorizedAdvancedFilterState(
  query: Record<string, unknown>,
  isAllowed: (field: string) => boolean,
): Promise<AdvancedFilterTree | null> {
  const tree = consumeAdvancedFilterState(query)
  if (tree && hasDisallowedRule(tree.root, isAllowed)) {
    const { translate } = await resolveTranslations()
    throw new CrudHttpError(400, { code: 'invalid_advanced_filter', error: translate('errors.invalid_input', 'Invalid input') })
  }
  return tree
}

const logger = createLogger('shared').child({ component: 'crud' })

/**
 * Parse advanced filter query params (v2 tree, or legacy v1 flat) and merge with existing Where filters.
 * Call this in buildFilters callback to support advanced filter query params.
 */
export function mergeAdvancedFilters(
  existingFilters: Record<string, unknown>,
  query: Record<string, unknown>,
): Record<string, unknown> {
  const tree = deserializeTree(query)
  if (tree) return mergeAdvancedFilterTree(existingFilters, tree)

  const advancedState = deserializeAdvancedFilter(query)
  if (!advancedState) return existingFilters

  const advancedWhere = convertAdvancedFilterToWhere(advancedState)
  if (!Object.keys(advancedWhere).length) return existingFilters

  if (!Object.keys(existingFilters).length) return advancedWhere
  return { $and: [existingFilters, advancedWhere] }
}

/**
 * Combine route-side filters with an advanced filter tree by AND.
 *
 * The compiled tree may itself contain nested `$and`/`$or` — the query engine's
 * normalize step (`compileToDnf` in join-utils.ts) expands those into Disjunctive
 * Normal Form, so the engine sees a single OR group with disjuncts that AND'd
 * leaves. Common-clause lifting in normalize keeps shared predicates ungrouped
 * (preserving the search-tokens optimization).
 */
export function mergeAdvancedFilterTree(
  routeFilters: Record<string, unknown>,
  tree: AdvancedFilterTree | null,
): Record<string, unknown> {
  if (!tree) return routeFilters
  const treeWhere = compileTreeToWhere(tree)
  if (!treeWhere) return routeFilters
  if (Object.keys(routeFilters).length === 0) return treeWhere
  if (isDeepStrictEqual(routeFilters, treeWhere)) return routeFilters
  if (Array.isArray(routeFilters.$and) && routeFilters.$and.some((clause) => isDeepStrictEqual(clause, treeWhere))) {
    return routeFilters
  }
  // AND-combine via $and so any nested $and/$or in either side reaches normalize unchanged.
  return { $and: [routeFilters, treeWhere] }
}

/**
 * Read-old-write-new helper: parse the request `query` for either a v2 tree URL
 * or a legacy v1 flat URL (auto-upgraded via flatToTree under SQL precedence),
 * and AND-combine the result with the route's existing filters.
 */
export function mergeAdvancedFiltersFromQuery(
  routeFilters: Record<string, unknown>,
  query: Record<string, unknown>,
): Record<string, unknown> {
  const v2 = deserializeTree(query)
  if (v2) return mergeAdvancedFilterTree(routeFilters, v2)
  const flat = deserializeAdvancedFilter(query)
  if (!flat) return routeFilters
  return mergeAdvancedFilterTree(routeFilters, flatToTree(flat))
}

/**
 * Returns the request's advanced filter as a tree, after stripping the
 * `filter[...]` keys from the query map. Mirrors `mergeAdvancedFiltersFromQuery`
 * but exposes the tree so callers can apply additional shaping (e.g. mapping to
 * `query.ids`, narrowing by feature flags, or surfacing the tree to enrichers)
 * before merging into the route filter.
 *
 * - Detects v2 tree URL params first.
 * - Falls back to legacy v1 flat params, upgraded via `flatToTree` under
 *   standard SQL precedence (AND binds tighter than OR).
 * - Mutates `query` in place: every `filter[...]` key is removed after parsing.
 *
 * Returns `null` when no advanced-filter query params are present.
 */
export function consumeAdvancedFilterState(query: Record<string, unknown>): AdvancedFilterTree | null {
  let tree: AdvancedFilterTree | null = deserializeTree(query)
  if (!tree) {
    const flat = deserializeAdvancedFilter(query)
    if (flat) {
      tree = flatToTree(flat)
      if (process.env.NODE_ENV !== 'production') {
        const sentinel = '__OM_FILTER_V1_WARNED'
        const g = globalThis as Record<string, unknown>
        if (!g[sentinel]) {
          g[sentinel] = true
          // eslint-disable-next-line no-console
          logger.warn('Legacy v1 advanced-filter URL detected; auto-upgraded to v2 tree')
        }
      }
    }
  }

  for (const key of Object.keys(query)) {
    if (key.startsWith('filter[')) {
      delete query[key]
    }
  }

  return tree
}
