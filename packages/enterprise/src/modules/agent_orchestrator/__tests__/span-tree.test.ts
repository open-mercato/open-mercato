import { buildSpanTree, flattenSpanTree, splitSpanName, type SpanTreeInput } from '../lib/trace/spanTree'

function span(id: string, parentSpanId: string | null, startedAt: string | null, sequence: number, name = id, externalSpanId: string | null = null): SpanTreeInput {
  return { id, parentSpanId, startedAt, sequence, name, externalSpanId }
}

describe('buildSpanTree', () => {
  it('nests tool spans under the llm step that requested them, ordered by start time', () => {
    const roots = buildSpanTree([
      span('llm-2', null, '2026-12-10T10:00:02.000Z', 3),
      span('tool-b', 'llm-1', '2026-12-10T10:00:01.500Z', 2),
      span('llm-1', null, '2026-12-10T10:00:00.000Z', 0),
      span('tool-a', 'llm-1', '2026-12-10T10:00:01.000Z', 1),
    ])
    expect(roots.map((node) => node.span.id)).toEqual(['llm-1', 'llm-2'])
    expect(roots[0].children.map((node) => node.span.id)).toEqual(['tool-a', 'tool-b'])
  })

  it('resolves a parent through its runtime span id', () => {
    const roots = buildSpanTree([
      span('row-1', null, '2026-12-10T10:00:00.000Z', 0, 'agent', 'ext-1'),
      span('row-2', 'ext-1', '2026-12-10T10:00:01.000Z', 1),
    ])
    expect(roots).toHaveLength(1)
    expect(roots[0].children.map((node) => node.span.id)).toEqual(['row-2'])
  })

  it('keeps a span whose parent is missing at the top level instead of dropping it', () => {
    const roots = buildSpanTree([span('orphan', 'gone', '2026-12-10T10:00:00.000Z', 0)])
    expect(roots.map((node) => node.span.id)).toEqual(['orphan'])
  })

  it('does not loop on a parent cycle', () => {
    const roots = buildSpanTree([
      span('a', 'b', '2026-12-10T10:00:00.000Z', 0),
      span('b', 'a', '2026-12-10T10:00:01.000Z', 1),
    ])
    const rows = flattenSpanTree(roots)
    expect(rows.map((row) => row.span.id).sort()).toEqual(['a', 'b'])
  })

  it('orders undated spans after dated ones, then by sequence', () => {
    const roots = buildSpanTree([
      span('undated-2', null, null, 5),
      span('undated-1', null, null, 4),
      span('dated', null, '2026-12-10T10:00:00.000Z', 9),
    ])
    expect(roots.map((node) => node.span.id)).toEqual(['dated', 'undated-1', 'undated-2'])
  })
})

describe('flattenSpanTree', () => {
  const roots = buildSpanTree([
    span('llm-1', null, '2026-12-10T10:00:00.000Z', 0, 'llm:model'),
    span('tool-a', 'llm-1', '2026-12-10T10:00:01.000Z', 1, 'catalog__get_product'),
    span('tool-b', 'llm-1', '2026-12-10T10:00:02.000Z', 2, 'crm__find_customer'),
  ])

  it('lists every span with its depth when nothing is collapsed', () => {
    expect(flattenSpanTree(roots).map((row) => [row.span.id, row.depth, row.hasChildren])).toEqual([
      ['llm-1', 0, true],
      ['tool-a', 1, false],
      ['tool-b', 1, false],
    ])
  })

  it('hides the children of a collapsed span', () => {
    const rows = flattenSpanTree(roots, { collapsed: new Set(['llm-1']) })
    expect(rows.map((row) => row.span.id)).toEqual(['llm-1'])
    expect(rows[0].expanded).toBe(false)
  })

  it('keeps matches and their ancestors, even inside a collapsed branch', () => {
    const rows = flattenSpanTree(roots, { collapsed: new Set(['llm-1']), query: 'CUSTOMER' })
    expect(rows.map((row) => row.span.id)).toEqual(['llm-1', 'tool-b'])
  })
})

describe('splitSpanName', () => {
  it('splits llm and tool names into a group and a label', () => {
    expect(splitSpanName('llm:gpt-5')).toEqual({ group: 'llm', label: 'gpt-5' })
    expect(splitSpanName('catalog__get_product')).toEqual({ group: 'catalog', label: 'get_product' })
    expect(splitSpanName('run.manifest')).toEqual({ group: null, label: 'run.manifest' })
  })
})
