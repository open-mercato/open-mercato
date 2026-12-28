import { z } from 'zod'
import { badRequest } from '@open-mercato/shared/lib/crud/errors'
import { hashForLookup, lookupHashCandidates } from '@open-mercato/shared/lib/encryption/aes'
import { isTenantDataEncryptionEnabled } from '@open-mercato/shared/lib/encryption/toggles'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { AdvancedFilterTree, FilterGroup } from '@open-mercato/shared/lib/query/advanced-filter-tree'
import { normalizeRelationshipHealth, RELATIONSHIP_HEALTH_MAX_LENGTH } from './relationshipHealthConstants'

type Translate = (key: string) => string

const relationshipHealthField = 'relationship_health'

export const relationshipHealthQuerySchema = z.preprocess(
  (value) => typeof value === 'string' && !value.trim() ? undefined : value,
  z.string().trim().min(1).max(RELATIONSHIP_HEALTH_MAX_LENGTH).optional(),
).describe('Filter by native relationship health, ignoring case. Blank values are ignored.')

export const relationshipHealthFilterDescription =
  'Advanced filters on relationship_health accept is, is_not, is_any_of, is_none_of, is_empty and is_not_empty. Other operators, non-text values, values longer than 150 characters and rules without a non-blank value return 400; blank list entries are ignored.'

export function hasRelationshipHealthLookupPepper(): boolean {
  return hashForLookup('').startsWith('v2:')
}

export function assertRelationshipHealthFilterAvailable(translate: Translate): void {
  if (isTenantDataEncryptionEnabled() && !hasRelationshipHealthLookupPepper()) {
    throw badRequest(translate('customers.errors.relationship_health_filter_unavailable'))
  }
}

export function buildRelationshipHealthFilter(tokens: string[], mode: 'any' | 'none') {
  const candidates = new Set<string>()
  for (const token of tokens) {
    const normalized = normalizeRelationshipHealth(token)
    if (!normalized) continue
    for (const hash of lookupHashCandidates(normalized)) candidates.add(hash)
  }
  return { relationship_health_hash: mode === 'any' ? { $in: [...candidates] } : { $nin: [...candidates] } }
}

export function readRelationshipHealthFilterTokens(value: unknown, translate: Translate): string[] {
  const values: unknown[] = Array.isArray(value) ? value : [value]
  const tokens = values.map(normalizeRelationshipHealth).filter((token): token is string => token !== null)
  const valid = values.every((entry) => typeof entry === 'string')
    && tokens.length > 0
    && tokens.every((token) => token.length <= RELATIONSHIP_HEALTH_MAX_LENGTH)
  if (!valid) throw badRequest(translate('customers.errors.relationship_health_filter_value'))
  return tokens
}

export function hasRelationshipHealthFilterRule(tree: AdvancedFilterTree): boolean {
  const visit = (group: FilterGroup): boolean => group.children.some((child) =>
    child.type === 'group' ? visit(child) : child.field === relationshipHealthField,
  )
  return visit(tree.root)
}

export function rewriteRelationshipHealthFilterRules(tree: AdvancedFilterTree, translate: Translate): AdvancedFilterTree {
  function rewriteGroup(group: FilterGroup): void {
    for (const child of group.children) {
      if (child.type === 'group') {
        rewriteGroup(child)
        continue
      }
      if (child.field !== relationshipHealthField) continue
      const { operator, value } = child
      if (operator === 'is_empty' || operator === 'is_not_empty') continue
      const excluded = operator === 'is_not' || operator === 'is_none_of'
      if (!excluded && operator !== 'is' && operator !== 'is_any_of') {
        throw badRequest(translate('customers.errors.relationship_health_filter_operator'))
      }
      const tokens = readRelationshipHealthFilterTokens(value, translate)
      assertRelationshipHealthFilterAvailable(translate)
      const predicate = buildRelationshipHealthFilter(tokens, excluded ? 'none' : 'any').relationship_health_hash
      child.field = 'relationship_health_hash'
      child.operator = excluded ? 'is_none_of' : 'is_any_of'
      child.value = predicate.$in ?? predicate.$nin
    }
  }
  rewriteGroup(tree.root)
  return tree
}

export async function applyRelationshipHealthFilters(
  filters: Record<string, unknown>,
  tree: AdvancedFilterTree | null,
  value: string | undefined,
): Promise<void> {
  const hasRule = tree && hasRelationshipHealthFilterRule(tree)
  if (!value && !hasRule) return
  const { translate } = await resolveTranslations()
  if (tree && hasRule) rewriteRelationshipHealthFilterRules(tree, translate)
  if (value) {
    assertRelationshipHealthFilterAvailable(translate)
    const existing = Array.isArray(filters.$and) ? filters.$and : []
    filters.$and = [...existing, buildRelationshipHealthFilter([value], 'any')]
  }
}
