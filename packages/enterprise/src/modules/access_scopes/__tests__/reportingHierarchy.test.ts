/** @jest-environment node */

import { describe, expect, it } from '@jest/globals'
import {
  DEFAULT_REPORTING_CAPS,
  depthCapValues,
  normalizeReportingCap,
  planReportingMove,
  type ClosureEdge,
  type ReportingCaps,
} from '../lib/reportingHierarchy'
import { compareCodeUnits } from '../lib/resolution'

type Closure = ClosureEdge[]

function edgeKey(edge: ClosureEdge): string {
  return `${edge.ancestorUserId}>${edge.descendantUserId}@${edge.depth}`
}

function sorted(closure: Closure): string[] {
  return closure.map(edgeKey).sort(compareCodeUnits)
}

function move(closure: Closure, userId: string, managerUserId: string | null, caps: ReportingCaps = DEFAULT_REPORTING_CAPS) {
  const reachOf = new Map<string, number>()
  for (const edge of closure) reachOf.set(edge.ancestorUserId, (reachOf.get(edge.ancestorUserId) ?? 0) + 1)
  const plan = planReportingMove({
    userId,
    managerUserId,
    subtree: closure.filter((edge) => edge.ancestorUserId === userId),
    userAncestors: closure.filter((edge) => edge.descendantUserId === userId),
    managerAncestors: managerUserId ? closure.filter((edge) => edge.descendantUserId === managerUserId) : [],
    reachOf,
    caps,
  })
  if (plan.kind !== 'ok') return { plan, closure }
  const removeAncestors = new Set(plan.removeAncestorIds)
  const removeDescendants = new Set(plan.removeDescendantIds)
  const next = closure
    .filter((edge) => !(removeAncestors.has(edge.ancestorUserId) && removeDescendants.has(edge.descendantUserId)))
    .concat(plan.insert)
  return { plan, closure: next }
}

function build(lines: Array<[string, string]>, caps?: ReportingCaps): Closure {
  let closure: Closure = []
  for (const [userId, managerUserId] of lines) {
    const result = move(closure, userId, managerUserId, caps)
    if (result.plan.kind !== 'ok') throw new Error(`[internal] unexpected ${result.plan.kind}`)
    closure = result.closure
  }
  return closure
}

describe('reporting closure planning', () => {
  it('inserts a line and every transitive ancestor row', () => {
    const closure = build([['b', 'a'], ['c', 'b']])
    expect(sorted(closure)).toEqual(['a>b@1', 'a>c@2', 'b>c@1'])
  })

  it('attaches an existing subtree under a new manager with correct depths', () => {
    const closure = build([['c', 'b'], ['d', 'c'], ['b', 'a']])
    expect(sorted(closure)).toEqual(['a>b@1', 'a>c@2', 'a>d@3', 'b>c@1', 'b>d@2', 'c>d@1'])
  })

  it('moves a subtree to another manager and reports old and new ancestors as affected', () => {
    const closure = build([['b', 'a'], ['c', 'b'], ['d', 'c'], ['x', 'root']])
    const result = move(closure, 'c', 'x')
    expect(result.plan.kind).toBe('ok')
    expect(sorted(result.closure)).toEqual(['a>b@1', 'c>d@1', 'root>c@2', 'root>d@3', 'root>x@1', 'x>c@1', 'x>d@2'])
    expect(result.plan.kind === 'ok' && result.plan.affectedAncestorIds).toEqual(['a', 'b', 'root', 'x'])
  })

  it('removes a line together with the subtree rows of every former ancestor', () => {
    const closure = build([['b', 'a'], ['c', 'b'], ['d', 'c']])
    const result = move(closure, 'c', null)
    expect(sorted(result.closure)).toEqual(['a>b@1', 'c>d@1'])
    expect(result.plan.kind === 'ok' && result.plan.affectedAncestorIds).toEqual(['a', 'b'])
  })

  it('treats clearing a user without a manager as a no-op', () => {
    const result = move([], 'a', null)
    expect(result.plan).toEqual({ kind: 'ok', removeAncestorIds: [], removeDescendantIds: [], insert: [], affectedAncestorIds: [] })
  })

  it('rejects cycles: self-management and a manager inside the subtree', () => {
    const closure = build([['b', 'a'], ['c', 'b']])
    expect(move(closure, 'a', 'a').plan).toEqual({ kind: 'cycle' })
    expect(move(closure, 'a', 'c').plan).toEqual({ kind: 'cycle' })
    expect(move(closure, 'a', 'b').plan).toEqual({ kind: 'cycle' })
  })

  it('enforces the depth cap across the manager chain and the moved subtree', () => {
    const caps = { depth: 3, reach: 500 }
    const closure = build([['b', 'a'], ['c', 'b'], ['y', 'x']], caps)
    expect(move(closure, 'd', 'c', caps).plan.kind).toBe('ok')
    expect(move(closure, 'x', 'c', caps).plan).toEqual({ kind: 'depth_exceeded', depth: 4, cap: 3 })
  })

  it('enforces the reach cap on every new ancestor and ignores moves within the same ancestor', () => {
    const caps = { depth: 5, reach: 2 }
    const closure = build([['b', 'a'], ['c', 'a']], caps)
    expect(move(closure, 'd', 'a', caps).plan).toEqual({ kind: 'reach_exceeded', managerUserId: 'a', reach: 3, cap: 2 })
    expect(move(closure, 'c', 'b', caps).plan.kind).toBe('ok')
    expect(move(closure, 'd', 'b', caps).plan).toEqual({ kind: 'reach_exceeded', managerUserId: 'a', reach: 3, cap: 2 })
  })
})

describe('reporting caps', () => {
  it('falls back to the default for missing, invalid or out-of-range values', () => {
    expect(normalizeReportingCap(undefined, 5, 50)).toBe(5)
    expect(normalizeReportingCap('3', 5, 50)).toBe(3)
    expect(normalizeReportingCap(0, 5, 50)).toBe(5)
    expect(normalizeReportingCap(2.5, 5, 50)).toBe(5)
    expect(normalizeReportingCap(51, 5, 50)).toBe(5)
    expect(normalizeReportingCap(7, 5, 50)).toBe(7)
  })

  it('lists the admitted closure depths', () => {
    expect(depthCapValues(3)).toEqual([1, 2, 3])
    expect(DEFAULT_REPORTING_CAPS).toEqual({ depth: 5, reach: 500 })
  })
})
