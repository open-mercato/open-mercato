/**
 * Span hierarchy for the trace explorer.
 *
 * The run detail payload already carries the hierarchy (`parentSpanId`: an llm
 * step owns the tool calls it requested), so the tree is derived here instead of
 * asking the server for another shape. A parent id may name either the span's
 * row id or its runtime id (`externalSpanId`, ingested traces), and a parent that
 * does not resolve — a partial ingest — attaches the span at the top level
 * rather than hiding it: a trace view that drops spans lies about the run.
 */

export type SpanTreeInput = {
  id: string
  externalSpanId?: string | null
  parentSpanId: string | null
  sequence: number
  name: string
  startedAt: string | null
}

export type SpanTreeNode<Span extends SpanTreeInput> = {
  span: Span
  children: SpanTreeNode<Span>[]
}

export type SpanTreeRow<Span extends SpanTreeInput> = {
  span: Span
  depth: number
  hasChildren: boolean
  expanded: boolean
}

function startOf(span: SpanTreeInput): number {
  if (!span.startedAt) return Number.POSITIVE_INFINITY
  const parsed = Date.parse(span.startedAt)
  return Number.isFinite(parsed) ? parsed : Number.POSITIVE_INFINITY
}

function compareSpans(left: SpanTreeInput, right: SpanTreeInput): number {
  const leftStart = startOf(left)
  const rightStart = startOf(right)
  if (leftStart !== rightStart) return leftStart < rightStart ? -1 : 1
  return left.sequence - right.sequence
}

export function buildSpanTree<Span extends SpanTreeInput>(spans: readonly Span[]): SpanTreeNode<Span>[] {
  const nodes = new Map<string, SpanTreeNode<Span>>()
  const byAnyId = new Map<string, SpanTreeNode<Span>>()
  for (const span of spans) {
    const node: SpanTreeNode<Span> = { span, children: [] }
    nodes.set(span.id, node)
    byAnyId.set(span.id, node)
    if (span.externalSpanId && !byAnyId.has(span.externalSpanId)) byAnyId.set(span.externalSpanId, node)
  }

  const roots: SpanTreeNode<Span>[] = []
  for (const node of nodes.values()) {
    const parentId = node.span.parentSpanId
    const parent = parentId ? byAnyId.get(parentId) : undefined
    if (parent && parent !== node && !isDescendant(parent, node)) parent.children.push(node)
    else roots.push(node)
  }

  const sortDeep = (list: SpanTreeNode<Span>[]) => {
    list.sort((left, right) => compareSpans(left.span, right.span))
    for (const child of list) sortDeep(child.children)
  }
  sortDeep(roots)
  return roots
}

function isDescendant<Span extends SpanTreeInput>(candidate: SpanTreeNode<Span>, ancestor: SpanTreeNode<Span>): boolean {
  const stack = [...ancestor.children]
  while (stack.length > 0) {
    const next = stack.pop()!
    if (next === candidate) return true
    stack.push(...next.children)
  }
  return false
}

function matches(name: string, query: string): boolean {
  return name.toLowerCase().includes(query)
}

function subtreeMatches<Span extends SpanTreeInput>(node: SpanTreeNode<Span>, query: string): boolean {
  if (matches(node.span.name, query)) return true
  return node.children.some((child) => subtreeMatches(child, query))
}

/**
 * Visible rows in display order. A non-empty `query` keeps every span whose name
 * matches plus the ancestors that lead to it, and ignores `collapsed` so a match
 * is never hidden inside a closed branch.
 */
export function flattenSpanTree<Span extends SpanTreeInput>(
  roots: readonly SpanTreeNode<Span>[],
  options: { collapsed?: ReadonlySet<string>; query?: string } = {},
): SpanTreeRow<Span>[] {
  const query = (options.query ?? '').trim().toLowerCase()
  const collapsed = options.collapsed ?? new Set<string>()
  const rows: SpanTreeRow<Span>[] = []

  const visit = (node: SpanTreeNode<Span>, depth: number) => {
    if (query && !subtreeMatches(node, query)) return
    const expanded = query ? true : !collapsed.has(node.span.id)
    rows.push({ span: node.span, depth, hasChildren: node.children.length > 0, expanded })
    if (!expanded) return
    for (const child of node.children) visit(child, depth + 1)
  }
  for (const root of roots) visit(root, 0)
  return rows
}

/**
 * Splits a span name into a group and a label for display: `llm:gpt-5` →
 * `llm` › `gpt-5`, `catalog__get_product` → `catalog` › `get_product`. The full
 * name stays the source of truth for search and copy.
 */
export function splitSpanName(name: string): { group: string | null; label: string } {
  const colon = name.indexOf(':')
  if (colon > 0 && colon < name.length - 1) return { group: name.slice(0, colon), label: name.slice(colon + 1) }
  const separator = name.indexOf('__')
  if (separator > 0 && separator < name.length - 2) return { group: name.slice(0, separator), label: name.slice(separator + 2) }
  return { group: null, label: name }
}
