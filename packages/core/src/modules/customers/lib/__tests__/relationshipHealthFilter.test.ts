import { hashForLookup, lookupHashCandidates } from '@open-mercato/shared/lib/encryption/aes'
import { compileTreeToWhere, type AdvancedFilterTree, type FilterRule } from '@open-mercato/shared/lib/query/advanced-filter-tree'
import {
  applyRelationshipHealthFilters,
  assertRelationshipHealthFilterAvailable,
  buildRelationshipHealthFilter,
  hasRelationshipHealthFilterRule,
  relationshipHealthQuerySchema,
  rewriteRelationshipHealthFilterRules,
} from '../relationshipHealthFilter'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string) => `translated:${key}` }),
}))

const translate = (key: string) => `translated:${key}`

function rule(operator: FilterRule['operator'], value: unknown, field = 'relationship_health'): FilterRule {
  return { type: 'rule', id: `${field}-${operator}`, field, operator, value }
}

function treeOf(...children: AdvancedFilterTree['root']['children']): AdvancedFilterTree {
  return { root: { type: 'group', id: 'root', combinator: 'and', children } }
}

describe('relationship health filters', () => {
  beforeEach(() => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      TENANT_DATA_ENCRYPTION: 'yes',
      LOOKUP_HASH_PEPPER: 'health-filter-current',
      LOOKUP_HASH_OLD_PEPPER: 'health-filter-previous',
      TENANT_DATA_ENCRYPTION_FALLBACK_KEY: '',
      TENANT_DATA_ENCRYPTION_KEY: '',
    })
  })

  afterEach(() => jest.restoreAllMocks())

  it('accepts a trimmed token up to 150 characters and treats blank query values as absent', () => {
    const token = 'A'.repeat(150)
    expect(relationshipHealthQuerySchema.parse(` ${token} `)).toBe(token)
    expect(relationshipHealthQuerySchema.safeParse(`${token}a`).success).toBe(false)
    expect(relationshipHealthQuerySchema.parse('  ')).toBeUndefined()
    expect(relationshipHealthQuerySchema.parse(undefined)).toBeUndefined()
  })

  it.each([['any', '$in'], ['none', '$nin']] as const)('builds a unique union of current, previous and legacy hashes for %s', (mode, predicate) => {
    const candidates = [...lookupHashCandidates('healthy'), ...lookupHashCandidates('monitor')]
    expect(candidates).toHaveLength(6)
    expect(buildRelationshipHealthFilter([' Healthy ', 'HEALTHY', '', '  ', 'monitor'], mode)).toEqual({
      relationship_health_hash: { [predicate]: candidates },
    })
  })

  it.each([
    ['is', 'is_any_of', '$in'],
    ['is_not', 'is_none_of', '$nin'],
    ['is_any_of', 'is_any_of', '$in'],
    ['is_none_of', 'is_none_of', '$nin'],
  ] as const)('rewrites %s to a hash predicate in place', (operator, rewritten, predicate) => {
    const single = operator === 'is' || operator === 'is_not'
    const health = rule(operator, single ? ' Monitor ' : [' Monitor ', 'at_risk', 'MONITOR'])
    const input = treeOf(health)
    const hashes = single ? lookupHashCandidates('monitor') : [...lookupHashCandidates('monitor'), ...lookupHashCandidates('at_risk')]
    expect(rewriteRelationshipHealthFilterRules(input, translate)).toBe(input)
    expect(health).toEqual({ ...rule(operator, null), field: 'relationship_health_hash', operator: rewritten, value: hashes })
    expect(compileTreeToWhere(input)).toEqual({ relationship_health_hash: { [predicate]: hashes } })
  })

  it.each([['is_empty', false], ['is_not_empty', true]] as const)('keeps %s on the value column without a pepper', (operator, exists) => {
    delete process.env.LOOKUP_HASH_PEPPER
    const input = treeOf(rule(operator, null))
    rewriteRelationshipHealthFilterRules(input, translate)
    expect(input).toEqual(treeOf(rule(operator, null)))
    expect(compileTreeToWhere(input)).toEqual({ relationship_health: { $exists: exists } })
  })

  it('preserves nested groups, rule positions and legacy custom field filters', () => {
    const legacy = rule('is', 'old', 'cf_relationship_health')
    const input = treeOf(legacy, {
      type: 'group', id: 'alternatives', combinator: 'or', children: [
        rule('is', 'healthy'),
        { type: 'group', id: 'both', combinator: 'and', children: [rule('is_not', 'monitor'), rule('is_not_empty', null)] },
      ],
    })
    expect(hasRelationshipHealthFilterRule(treeOf(legacy))).toBe(false)
    expect(hasRelationshipHealthFilterRule(input)).toBe(true)
    rewriteRelationshipHealthFilterRules(input, translate)
    expect(input.root.children[0]).toBe(legacy)
    expect(compileTreeToWhere(input)).toEqual({ $and: [
      { cf_relationship_health: { $eq: 'old' } },
      { $or: [
        buildRelationshipHealthFilter(['healthy'], 'any'),
        { $and: [buildRelationshipHealthFilter(['monitor'], 'none'), { relationship_health: { $exists: true } }] },
      ] },
    ] })
  })

  it.each(['contains', 'equals', 'has_any_of'] as const)('rejects %s with a translated 400', (operator) => {
    expect(() => rewriteRelationshipHealthFilterRules(treeOf(rule(operator, 'healthy')), translate)).toThrow(
      expect.objectContaining({ status: 400, body: { error: 'translated:customers.errors.relationship_health_filter_operator' } }),
    )
  })

  it.each([
    ['is', '   '],
    ['is', 42],
    ['is', null],
    ['is_not', { value: 'healthy' }],
    ['is_any_of', []],
    ['is_any_of', ['', '  ']],
    ['is_none_of', ['healthy', 7]],
    ['is_any_of', ['x'.repeat(151)]],
  ] as const)('rejects %s with the operand %j instead of dropping the filter', (operator, value) => {
    expect(() => rewriteRelationshipHealthFilterRules(treeOf(rule(operator, value)), translate)).toThrow(
      expect.objectContaining({ status: 400, body: { error: 'translated:customers.errors.relationship_health_filter_value' } }),
    )
  })

  it('accepts a 150 character operand once trimmed and ignores blank list entries the filter editor allows', () => {
    const token = 'x'.repeat(150)
    const tree = rewriteRelationshipHealthFilterRules(treeOf(rule('is_any_of', [`  ${token}  `, '', '  '])), translate)
    expect(tree.root.children[0]).toMatchObject({ field: 'relationship_health_hash', operator: 'is_any_of', value: lookupHashCandidates(token) })
  })

  it('rejects query and advanced value filters when encryption is enabled without a current pepper', async () => {
    delete process.env.LOOKUP_HASH_PEPPER
    const unavailable = expect.objectContaining({
      status: 400, body: { error: 'translated:customers.errors.relationship_health_filter_unavailable' },
    })
    expect(() => assertRelationshipHealthFilterAvailable(translate)).toThrow(unavailable)
    await expect(applyRelationshipHealthFilters({}, null, 'healthy')).rejects.toThrow(unavailable)
    await expect(applyRelationshipHealthFilters({}, treeOf(rule('is', 'healthy')), undefined)).rejects.toThrow(unavailable)
  })

  it('allows the legacy digest when encryption is disabled without a pepper', () => {
    delete process.env.LOOKUP_HASH_PEPPER
    delete process.env.LOOKUP_HASH_OLD_PEPPER
    process.env.TENANT_DATA_ENCRYPTION = 'no'
    const input = treeOf(rule('is', 'healthy'))
    rewriteRelationshipHealthFilterRules(input, translate)
    expect(compileTreeToWhere(input)).toEqual({ relationship_health_hash: { $in: [hashForLookup('healthy')] } })
  })

  it('appends a query predicate alongside search and existing clauses while rewriting the advanced tree', async () => {
    const search = [{ display_name: { $ilike: '%acme%' } }]
    const status = { status: { $eq: 'active' } }
    const filters = { $or: search, $and: [status] }
    const input = treeOf(rule('is_not', 'monitor'))
    await applyRelationshipHealthFilters(filters, input, 'healthy')
    expect(filters).toEqual({ $or: search, $and: [status, buildRelationshipHealthFilter(['healthy'], 'any')] })
    expect(compileTreeToWhere(input)).toEqual(buildRelationshipHealthFilter(['monitor'], 'none'))
  })
})
