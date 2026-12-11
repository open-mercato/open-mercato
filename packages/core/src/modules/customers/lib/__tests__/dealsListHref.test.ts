import type { AdvancedFilterTree, FilterGroup, FilterRule } from '@open-mercato/shared/lib/query/advanced-filter-tree'
import { makeMultiRuleTree } from '@open-mercato/shared/lib/query/advanced-filter-tree'
import { serializeAdvancedFilter, serializeTree } from '@open-mercato/shared/lib/query/advanced-filter'
import { collectDealTypeFilterTokens, readDealListFilterTreeFromParams } from '../dealsListHref'

type RuleSummary = { field: string; operator: string; value: unknown }

function rulesOf(tree: AdvancedFilterTree): RuleSummary[] {
  const out: RuleSummary[] = []
  const walk = (node: FilterGroup | FilterRule) => {
    if (node.type === 'rule') out.push({ field: node.field, operator: node.operator, value: node.value })
    else node.children.forEach(walk)
  }
  walk(tree.root)
  return out
}

describe('deal type filter hydration', () => {
  const literal = '[ "renewal" ]'

  it('keeps a JSON-looking scalar deal type token literal in tree and legacy URLs', () => {
    const tree = serializeTree(makeMultiRuleTree([
      { field: 'deal_type', operator: 'is', value: literal },
      { field: 'deal_type', operator: 'is_not', value: '{}' },
      { field: 'deal_type', operator: 'is_any_of', value: [literal, 'upsell'] },
      { field: 'status', operator: 'is', value: '["open"]' },
    ]))
    expect(rulesOf(readDealListFilterTreeFromParams(new URLSearchParams(tree)))).toEqual([
      { field: 'deal_type', operator: 'is', value: literal },
      { field: 'deal_type', operator: 'is_not', value: '{}' },
      { field: 'deal_type', operator: 'is_any_of', value: [literal, 'upsell'] },
      { field: 'status', operator: 'is', value: ['open'] },
    ])

    const legacy = serializeAdvancedFilter({
      logic: 'and',
      conditions: [{ id: 'type', field: 'deal_type', operator: 'is', value: literal, join: 'and' }],
    })
    expect(rulesOf(readDealListFilterTreeFromParams(new URLSearchParams(legacy)))).toEqual([
      { field: 'deal_type', operator: 'is', value: literal },
    ])
  })

  it('round-trips the literal token through a second reload unchanged', () => {
    const first = readDealListFilterTreeFromParams(new URLSearchParams(serializeTree(makeMultiRuleTree([
      { field: 'deal_type', operator: 'is', value: literal },
    ]))))
    const second = readDealListFilterTreeFromParams(new URLSearchParams(serializeTree(first)))
    expect(rulesOf(second)).toEqual([{ field: 'deal_type', operator: 'is', value: literal }])
  })

  it('collects every deal type token in a filter tree', () => {
    const tree = makeMultiRuleTree([
      { field: 'deal_type', operator: 'is_none_of', value: ['retired_a', 'retired_b'] },
      { field: 'deal_type', operator: 'is', value: literal },
      { field: 'deal_type', operator: 'is_empty', value: null },
      { field: 'status', operator: 'is', value: 'open' },
    ])
    expect(collectDealTypeFilterTokens(tree)).toEqual(['retired_a', 'retired_b', literal])
  })
})
