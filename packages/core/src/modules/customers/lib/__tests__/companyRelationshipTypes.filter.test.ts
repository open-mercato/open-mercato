import type { EntityManager } from '@mikro-orm/postgresql'
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
} from 'kysely'
import { compileTreeToWhere, type AdvancedFilterTree, type FilterRule } from '@open-mercato/shared/lib/query/advanced-filter-tree'
import { COMPANY_RELATIONSHIP_TYPE_FILTER_FIELD } from '../companyRelationshipTypeConstants'
import { hasCompanyRelationshipTypeFilterRule, rewriteCompanyRelationshipTypeFilterRules } from '../companyRelationshipTypes'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string) => `translated:${key}` }),
}))

function database(ids: string[] = []) {
  const executeQuery = jest.fn<Promise<{ rows: { company_entity_id: string }[] }>, [CompiledQuery]>()
    .mockResolvedValue({ rows: ids.map((id) => ({ company_entity_id: id })) })
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery }) as unknown as DatabaseConnection
  const db = new Kysely({
    dialect: {
      createDriver: () => driver,
      createAdapter: () => new PostgresAdapter(),
      createQueryCompiler: () => new PostgresQueryCompiler(),
      createIntrospector: (instance) => new PostgresIntrospector(instance),
    },
  })
  const em = { getKysely: () => db } as unknown as EntityManager
  return { scope: { em, tenantId: 'tenant', organizationIds: ['parent', 'child'] }, executeQuery }
}

function treeOf(...children: AdvancedFilterTree['root']['children']): AdvancedFilterTree {
  return { root: { id: 'root', type: 'group', combinator: 'and', children } }
}

function rule(operator: FilterRule['operator'], value: unknown, field: string = COMPANY_RELATIONSHIP_TYPE_FILTER_FIELD): FilterRule {
  return { id: `${field}-${operator}`, type: 'rule', field, operator, value }
}

function translatedError(key: string) {
  return { status: 400, body: { error: `translated:customers.companies.relationshipTypes.errors.${key}` } }
}

describe('rewriteCompanyRelationshipTypeFilterRules', () => {
  it.each([
    ['has_any_of', '$in'], ['has_all_of', '$in'], ['has_none_of', '$nin'], ['is_empty', '$nin'],
  ] as const)('compiles %s to a scoped company ID predicate', async (operator, predicate) => {
    const ids = ['company-a', 'company-b']
    const { scope, executeQuery } = database(ids)
    const inputRule = rule(operator, operator === 'is_empty' ? null : [' Partner ', 'PARTNER', 'reseller, west'])
    const input = treeOf(inputRule)
    const output = await rewriteCompanyRelationshipTypeFilterRules(input, scope)
    expect(compileTreeToWhere(output)).toEqual({ id: { [predicate]: ids } })
    expect(input.root.children[0]).toBe(inputRule)
    expect(inputRule.field).toBe(COMPANY_RELATIONSHIP_TYPE_FILTER_FIELD)
    expect(executeQuery).toHaveBeenCalledTimes(1)
    const [{ sql, parameters }] = executeQuery.mock.calls[0]
    expect(sql).toContain('from customer_company_relationship_types')
    expect(sql).toContain('company.id = assignment.company_entity_id')
    expect(sql).toContain('company.tenant_id = assignment.tenant_id')
    expect(sql).toContain('company.organization_id = assignment.organization_id')
    expect(sql).toContain('company.deleted_at is null')
    expect(sql).toContain('tenant_id = $1 and organization_id = any($2::uuid[])')
    expect(sql).toContain('group by company_entity_id')
    if (operator === 'is_empty') {
      expect(sql).not.toContain('relationship_type =')
      expect(parameters).toEqual(['tenant', ['parent', 'child'], 20_001])
    } else {
      expect(sql).toContain('relationship_type = any($3::text[])')
      if (operator === 'has_all_of') {
        expect(sql).toContain('having count(distinct relationship_type) = $4')
        expect(parameters).toEqual(['tenant', ['parent', 'child'], ['partner', 'reseller, west'], 2, 20_001])
      } else {
        expect(sql).not.toContain('having')
        expect(parameters).toEqual(['tenant', ['parent', 'child'], ['partner', 'reseller, west'], 20_001])
      }
    }
  })

  it('retains the position and identity of unrelated rules in nested OR and AND groups', async () => {
    const { scope, executeQuery } = database()
    executeQuery
      .mockResolvedValueOnce({ rows: [{ company_entity_id: 'any' }] })
      .mockResolvedValueOnce({ rows: [{ company_entity_id: 'all' }] })
      .mockResolvedValueOnce({ rows: [] })
    const other = rule('is', 'name', 'display_name')
    const input = treeOf(other, {
      type: 'group', id: 'alternatives', combinator: 'or', children: [
        rule('has_any_of', ['supplier']),
        { type: 'group', id: 'both', combinator: 'and', children: [rule('has_all_of', ['a', 'b']), rule('has_none_of', ['c'])] },
      ],
    })
    const output = await rewriteCompanyRelationshipTypeFilterRules(input, scope)
    expect(output.root.children[0]).toBe(other)
    expect(output.root.children[1]).toMatchObject({ id: 'alternatives', combinator: 'or' })
    expect(compileTreeToWhere(output)).toEqual({ $and: [
      { display_name: { $eq: 'name' } },
      { $or: [{ id: { $in: ['any'] } }, { $and: [{ id: { $in: ['all'] } }, { id: { $exists: true } }] }] },
    ] })
    expect(executeQuery).toHaveBeenCalledTimes(3)
  })

  it.each([
    ['has_any_of', false], ['has_all_of', false], ['has_none_of', true], ['is_empty', true],
  ] as const)('preserves the meaning of %s when there are no matching IDs', async (operator, matchesEveryId) => {
    const { scope } = database()
    const output = await rewriteCompanyRelationshipTypeFilterRules(treeOf(rule(operator, ['missing'])), scope)
    expect(compileTreeToWhere(output)).toEqual({ id: { $exists: matchesEveryId } })
  })

  it('keeps tenant isolation for unrestricted lists and an explicit empty organization scope', async () => {
    const { scope, executeQuery } = database()
    const tree = treeOf(rule('is_empty', null))
    await rewriteCompanyRelationshipTypeFilterRules(tree, { ...scope, organizationIds: null })
    await rewriteCompanyRelationshipTypeFilterRules(tree, { ...scope, organizationIds: [] })
    const [tenantOnly, noOrganizations] = executeQuery.mock.calls.map(([query]) => query)
    expect(tenantOnly.sql).not.toContain('organization_id = any(')
    expect(tenantOnly.sql).toContain('company.organization_id = assignment.organization_id')
    expect(tenantOnly.parameters).toEqual(['tenant', 20_001])
    expect(noOrganizations.sql).toContain('organization_id = any($2::uuid[])')
    expect(noOrganizations.parameters).toEqual(['tenant', [], 20_001])
  })

  it('returns an untouched tree by reference and issues no queries for other fields', async () => {
    const { scope, executeQuery } = database()
    const tree = treeOf({ type: 'group', id: 'group', combinator: 'or', children: [rule('contains', 'Smith', 'name')] })
    expect(await rewriteCompanyRelationshipTypeFilterRules(tree, scope)).toBe(tree)
    expect(executeQuery).not.toHaveBeenCalled()
  })

  it.each([
    { operator: 'is', value: ['a'], error: 'unsupportedOperator' },
    { operator: 'has_any_of', value: [], error: 'invalid' },
    { operator: 'has_any_of', value: null, error: 'invalid' },
    { operator: 'has_any_of', value: [' '], error: 'invalid' },
    { operator: 'has_any_of', value: ['part\u0000ner'], error: 'invalid' },
    { operator: 'has_all_of', value: ['a', 2], error: 'invalid' },
    { operator: 'has_all_of', value: ['x'.repeat(151)], error: 'tooLong' },
    { operator: 'has_none_of', value: Array.from({ length: 33 }, (_, index) => String(index)), error: 'tooMany' },
  ] as const)('returns translated $error for $operator with an invalid rule', async ({ operator, value, error }) => {
    const { scope, executeQuery } = database()
    await expect(rewriteCompanyRelationshipTypeFilterRules(treeOf(rule(operator, value)), scope)).rejects.toMatchObject(translatedError(error))
    expect(executeQuery).not.toHaveBeenCalled()
  })

  it('accepts 32 tokens and 20,000 IDs, and rejects one additional company', async () => {
    const ids = Array.from({ length: 20_000 }, (_, index) => String(index))
    const { scope, executeQuery } = database(ids)
    const tree = treeOf(rule('has_any_of', ids.slice(0, 32)))
    const output = await rewriteCompanyRelationshipTypeFilterRules(tree, scope)
    expect(output.root.children[0]).toMatchObject({ field: 'id', operator: 'is_any_of', value: ids })
    executeQuery.mockResolvedValueOnce({ rows: [...ids, 'extra'].map((id) => ({ company_entity_id: id })) })
    await expect(rewriteCompanyRelationshipTypeFilterRules(tree, scope)).rejects.toMatchObject(translatedError('filterTooBroad'))
  })

  it('caps the IDs materialized across every rule of one tree, not per rule', async () => {
    const ids = Array.from({ length: 12_000 }, (_, index) => String(index))
    const { scope, executeQuery } = database(ids)
    const tree = treeOf(rule('has_any_of', ['partner']), { id: 'or', type: 'group', combinator: 'or', children: [rule('has_none_of', ['supplier'])] })
    await expect(rewriteCompanyRelationshipTypeFilterRules(tree, scope)).rejects.toMatchObject(translatedError('filterTooBroad'))
    expect(executeQuery).toHaveBeenCalledTimes(2)
    expect(executeQuery.mock.calls[0][0].parameters).toContain(20_001)
    expect(executeQuery.mock.calls[1][0].parameters).toContain(8_001)
  })

  it('detects relationship type rules anywhere in the tree', () => {
    const nested = treeOf({ id: 'or', type: 'group', combinator: 'or', children: [rule('is', 'acme', 'display_name'), rule('has_any_of', ['partner'])] })
    expect(hasCompanyRelationshipTypeFilterRule(nested)).toBe(true)
    expect(hasCompanyRelationshipTypeFilterRule(treeOf(rule('is', 'acme', 'display_name')))).toBe(false)
    expect(hasCompanyRelationshipTypeFilterRule(treeOf())).toBe(false)
  })
})
