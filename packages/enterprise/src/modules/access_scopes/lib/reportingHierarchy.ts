import { compareCodeUnits } from './resolution'

export const ACCESS_SCOPES_CONFIG_MODULE = 'access_scopes'
export const REPORTING_DEPTH_CAP_KEY = 'reporting_depth_cap'
export const REPORTING_REACH_CAP_KEY = 'reporting_reach_cap'

export const DEFAULT_REPORTING_DEPTH_CAP = 5
export const DEFAULT_REPORTING_REACH_CAP = 500
export const MAX_REPORTING_DEPTH_CAP = 50
export const MAX_REPORTING_REACH_CAP = 100_000

export const ACCESS_SCOPE_REPORTING_CYCLE = 'ACCESS_SCOPE_REPORTING_CYCLE'
export const ACCESS_SCOPE_REPORTING_DEPTH_EXCEEDED = 'ACCESS_SCOPE_REPORTING_DEPTH_EXCEEDED'
export const ACCESS_SCOPE_REPORTING_REACH_EXCEEDED = 'ACCESS_SCOPE_REPORTING_REACH_EXCEEDED'

export type ReportingCaps = { depth: number; reach: number }

export const DEFAULT_REPORTING_CAPS: ReportingCaps = {
  depth: DEFAULT_REPORTING_DEPTH_CAP,
  reach: DEFAULT_REPORTING_REACH_CAP,
}

export type ClosureEdge = { ancestorUserId: string; descendantUserId: string; depth: number }

export type ReportingMoveInput = {
  userId: string
  managerUserId: string | null
  subtree: readonly ClosureEdge[]
  userAncestors: readonly ClosureEdge[]
  managerAncestors: readonly ClosureEdge[]
  reachOf: ReadonlyMap<string, number>
  caps: ReportingCaps
}

export type ReportingMovePlan =
  | { kind: 'cycle' }
  | { kind: 'depth_exceeded'; depth: number; cap: number }
  | { kind: 'reach_exceeded'; managerUserId: string; reach: number; cap: number }
  | {
    kind: 'ok'
    removeAncestorIds: string[]
    removeDescendantIds: string[]
    insert: ClosureEdge[]
    affectedAncestorIds: string[]
  }

export function normalizeReportingCap(value: unknown, fallback: number, max: number): number {
  const numeric = typeof value === 'string' && value.trim().length > 0 ? Number(value) : value
  if (typeof numeric !== 'number' || !Number.isInteger(numeric) || numeric < 1 || numeric > max) return fallback
  return numeric
}

export function depthCapValues(depthCap: number): number[] {
  return Array.from({ length: Math.max(0, depthCap) }, (_, index) => index + 1)
}

function sortedUnique(values: Iterable<string>): string[] {
  return Array.from(new Set(values)).sort(compareCodeUnits)
}

function maxDepth(edges: readonly ClosureEdge[]): number {
  return edges.reduce((current, edge) => Math.max(current, edge.depth), 0)
}

export function planReportingMove(input: ReportingMoveInput): ReportingMovePlan {
  const { userId, managerUserId, caps } = input
  const subtree = new Map<string, number>([[userId, 0]])
  for (const edge of input.subtree) {
    if (edge.ancestorUserId === userId && edge.descendantUserId !== userId) subtree.set(edge.descendantUserId, edge.depth)
  }
  const oldAncestorIds = sortedUnique(
    input.userAncestors
      .filter((edge) => edge.descendantUserId === userId && edge.ancestorUserId !== userId)
      .map((edge) => edge.ancestorUserId),
  )
  const subtreeIds = sortedUnique(subtree.keys())
  if (managerUserId === null) {
    return {
      kind: 'ok',
      removeAncestorIds: oldAncestorIds,
      removeDescendantIds: oldAncestorIds.length > 0 ? subtreeIds : [],
      insert: [],
      affectedAncestorIds: oldAncestorIds,
    }
  }
  if (subtree.has(managerUserId)) return { kind: 'cycle' }
  const managerChain = new Map<string, number>([[managerUserId, 0]])
  for (const edge of input.managerAncestors) {
    if (edge.descendantUserId === managerUserId && edge.ancestorUserId !== managerUserId) {
      managerChain.set(edge.ancestorUserId, edge.depth)
    }
  }
  if (managerChain.has(userId)) return { kind: 'cycle' }
  const longest = maxDepth(input.managerAncestors.filter((edge) => edge.descendantUserId === managerUserId))
    + 1
    + maxDepth(input.subtree.filter((edge) => edge.ancestorUserId === userId))
  if (longest > caps.depth) return { kind: 'depth_exceeded', depth: longest, cap: caps.depth }
  const previous = new Set(oldAncestorIds)
  const newAncestorIds = sortedUnique(managerChain.keys())
  for (const ancestorId of newAncestorIds) {
    const current = input.reachOf.get(ancestorId) ?? 0
    const reach = previous.has(ancestorId) ? current : current + subtree.size
    if (reach > caps.reach) return { kind: 'reach_exceeded', managerUserId: ancestorId, reach, cap: caps.reach }
  }
  const insert: ClosureEdge[] = []
  for (const ancestorId of newAncestorIds) {
    const ancestorDepth = managerChain.get(ancestorId) ?? 0
    for (const descendantId of subtreeIds) {
      insert.push({
        ancestorUserId: ancestorId,
        descendantUserId: descendantId,
        depth: ancestorDepth + 1 + (subtree.get(descendantId) ?? 0),
      })
    }
  }
  return {
    kind: 'ok',
    removeAncestorIds: oldAncestorIds,
    removeDescendantIds: oldAncestorIds.length > 0 ? subtreeIds : [],
    insert,
    affectedAncestorIds: sortedUnique([...oldAncestorIds, ...newAncestorIds]),
  }
}
