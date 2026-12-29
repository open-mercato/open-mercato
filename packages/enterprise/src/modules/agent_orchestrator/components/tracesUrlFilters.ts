import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'

export type TracesFacetKey = 'all' | 'errors' | 'needs-review' | 'not-applicable'
export type TracesSourceKey = 'all' | 'runtime' | 'eval' | 'draft'

export type TracesUrlFilters = {
  facet: TracesFacetKey | null
  agent: string | null
  source: TracesSourceKey | null
  includeReviewed: boolean | null
  topLevelOnly: boolean | null
}

const FACETS: readonly TracesFacetKey[] = ['all', 'errors', 'needs-review', 'not-applicable']
const SOURCES: readonly TracesSourceKey[] = ['all', 'runtime', 'eval', 'draft']
const MAX_AGENT_ID_LENGTH = 200

/**
 * Deep-link filters for the Traces list (`?facet=needs-review&agent=<id>&source=eval&includeReviewed=true`),
 * used by the run review notifications and filtered deep links. Unknown facets/sources and
 * oversized agent ids are ignored; the agent id is only ever sent back as a list filter.
 */
export function readTracesUrlFilters(params: { get(name: string): string | null } | null | undefined): TracesUrlFilters {
  const rawFacet = params?.get('facet') ?? null
  const facet = rawFacet && (FACETS as readonly string[]).includes(rawFacet) ? (rawFacet as TracesFacetKey) : null
  const rawAgent = params?.get('agent')?.trim() ?? ''
  const agent = rawAgent.length > 0 && rawAgent.length <= MAX_AGENT_ID_LENGTH ? rawAgent : null
  const rawSource = params?.get('source') ?? null
  const source = rawSource && (SOURCES as readonly string[]).includes(rawSource) ? (rawSource as TracesSourceKey) : null
  const includeReviewed = parseBooleanToken(params?.get('includeReviewed') ?? null)
  const topLevelOnly = parseBooleanToken(params?.get('topLevelOnly') ?? null)
  return { facet, agent, source, includeReviewed, topLevelOnly }
}

/**
 * Returns the Traces query string with `includeReviewed=true` set when the toggle is on and the
 * param removed when it is off, keeping every other param, so the "Show reviewed" state survives
 * a reload and can be shared as a link.
 */
export function buildTracesIncludeReviewedQuery(
  params: { toString(): string } | null | undefined,
  includeReviewed: boolean,
): string {
  const next = new URLSearchParams(params?.toString() ?? '')
  if (includeReviewed) next.set('includeReviewed', 'true')
  else next.delete('includeReviewed')
  return next.toString()
}

/**
 * Returns the Traces query string with `topLevelOnly=true` set when enabled and removed when off,
 * keeping every other filter param intact.
 */
export function buildTracesTopLevelOnlyQuery(
  params: { toString(): string } | null | undefined,
  topLevelOnly: boolean,
): string {
  const next = new URLSearchParams(params?.toString() ?? '')
  if (topLevelOnly) next.set('topLevelOnly', 'true')
  else next.delete('topLevelOnly')
  return next.toString()
}
