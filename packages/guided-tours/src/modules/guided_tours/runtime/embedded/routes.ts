import type { TourAnchorDefinition } from '@open-mercato/shared/lib/guided-tours/registry'
import { matchRoutePattern, substituteRouteParams } from '@open-mercato/shared/lib/guided-tours/route-pattern'
import type { ProtocolParams } from '../../lib/protocol'

function paramSegmentCount(pattern: string): number {
  return pattern.split('/').filter((segment) => segment.startsWith(':')).length
}

export function anchorMatchesPath(definition: TourAnchorDefinition, pathname: string): boolean {
  return definition.routes.some((pattern) => matchRoutePattern(pattern, pathname) !== null)
}

export function anchorsForPath(registry: Map<string, TourAnchorDefinition>, pathname: string): string[] {
  const ids: string[] = []
  for (const definition of registry.values()) {
    if (anchorMatchesPath(definition, pathname)) ids.push(definition.id)
  }
  return ids
}

export function resolveRoutePattern(patterns: Iterable<string>, pathname: string): string {
  let best: string | null = null
  for (const pattern of patterns) {
    if (matchRoutePattern(pattern, pathname) === null) continue
    if (best === null || paramSegmentCount(pattern) < paramSegmentCount(best)) best = pattern
  }
  return best ?? pathname
}

export function collectRoutePatterns(registry: Map<string, TourAnchorDefinition>, navAllowlist: string[]): string[] {
  const patterns = new Set<string>()
  for (const definition of registry.values()) {
    for (const route of definition.routes) patterns.add(route)
  }
  for (const pattern of navAllowlist) patterns.add(pattern)
  return Array.from(patterns)
}

function isSafeAppPath(path: string): boolean {
  if (!path.startsWith('/') || path.startsWith('//')) return false
  if (path.includes('\\') || path.includes('?') || path.includes('#')) return false
  const segments = path.split('/').slice(1)
  return segments.every((segment, index) => {
    if (segment === '.' || segment === '..') return false
    return segment.length > 0 || (index === segments.length - 1 && segments.length === 1)
  })
}

export function resolveAllowedNavigation(
  route: string,
  params: ProtocolParams | undefined,
  navAllowlist: string[],
): string | null {
  let path: string
  try {
    path = substituteRouteParams(route, params ?? {})
  } catch {
    return null
  }
  if (!isSafeAppPath(path)) return null
  return navAllowlist.some((pattern) => matchRoutePattern(pattern, path) !== null) ? path : null
}

export function sanitizeParams(
  definition: TourAnchorDefinition,
  params: ProtocolParams | undefined,
): ProtocolParams {
  const declared = definition.params ?? {}
  const result: ProtocolParams = {}
  if (!params) return result
  for (const [key, value] of Object.entries(params)) {
    if (Object.prototype.hasOwnProperty.call(declared, key)) result[key] = value
  }
  return result
}
