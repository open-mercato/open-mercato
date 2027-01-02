import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'

export type TracesFacetKey = 'all' | 'errors' | 'needs-review' | 'not-applicable'
export type TracesSourceKey = 'all' | 'runtime' | 'eval' | 'draft'

export type TracesUrlFilters = {
  facet: TracesFacetKey | null
  agent: string | null
  parentRunId: string | null
  source: TracesSourceKey | null
  includeReviewed: boolean | null
  topLevelOnly: boolean | null
}

const FACETS: readonly TracesFacetKey[] = ['all', 'errors', 'needs-review', 'not-applicable']
const SOURCES: readonly TracesSourceKey[] = ['all', 'runtime', 'eval', 'draft']
const MAX_AGENT_ID_LENGTH = 200
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Deep-link filters for the Traces list (`?facet=needs-review&agent=<id>&parentRunId=<uuid>&source=eval&includeReviewed=true&topLevelOnly=false`),
 * used by the run review notifications and filtered deep links. Unknown facets/sources,
 * non-UUID parentRunIds, and oversized agent ids are ignored; the agent id is only ever sent back as a list filter.
 */
export function readTracesUrlFilters(params: { get(name: string): string | null } | null | undefined): TracesUrlFilters {
  const rawFacet = params?.get('facet') ?? null
  const facet = rawFacet && (FACETS as readonly string[]).includes(rawFacet) ? (rawFacet as TracesFacetKey) : null
  const rawAgent = params?.get('agent')?.trim() ?? ''
  const agent = rawAgent.length > 0 && rawAgent.length <= MAX_AGENT_ID_LENGTH ? rawAgent : null
  const rawParentRunId = params?.get('parentRunId')?.trim() ?? ''
  const parentRunId = UUID_PATTERN.test(rawParentRunId) ? rawParentRunId : null
  const rawSource = params?.get('source') ?? null
  const source = rawSource && (SOURCES as readonly string[]).includes(rawSource) ? (rawSource as TracesSourceKey) : null
  const includeReviewed = parseBooleanToken(params?.get('includeReviewed') ?? null)
  const topLevelOnly = parseBooleanToken(params?.get('topLevelOnly') ?? null)
  return { facet, agent, parentRunId, source, includeReviewed, topLevelOnly }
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
 * Returns the Traces query string with `topLevelOnly=false` set when the user turns off the
 * default top-level filter, and removes the param when re-enabled (matching the UI default of
 * `true`), keeping every other filter param intact.
 */
export function buildTracesTopLevelOnlyQuery(
  params: { toString(): string } | null | undefined,
  topLevelOnly: boolean,
): string {
  const next = new URLSearchParams(params?.toString() ?? '')
  if (topLevelOnly) next.delete('topLevelOnly')
  else next.set('topLevelOnly', 'false')
  return next.toString()
}

/**
 * Whether the Traces UI must bypass `topLevelOnly` so sub-agent runs remain discoverable:
 * - filtering by a specific `agentId` (e.g. inspecting a sub-agent's runs)
 * - filtering by `parentRunId` (listing children of a parent run)
 * - searching by a run-id prefix (`idPrefix`)
 * - viewing the `Errors` tab (so failed sub-agent runs are never silently hidden)
 */
export function isTracesTopLevelOnlyBypassed(input: {
  facet: TracesFacetKey
  agentFilter: string | null
  parentRunId: string | null
  idPrefix: string | null
}): boolean {
  return Boolean(input.agentFilter || input.parentRunId || input.idPrefix || input.facet === 'errors')
}

export function resolveTracesTopLevelOnly(input: {
  preference: boolean
  facet: TracesFacetKey
  agentFilter: string | null
  parentRunId: string | null
  idPrefix: string | null
}): boolean {
  return input.preference && !isTracesTopLevelOnlyBypassed(input)
}
