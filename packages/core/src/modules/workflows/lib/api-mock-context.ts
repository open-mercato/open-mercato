/**
 * Workflows Module — AsyncLocalStorage-backed Mock & Record-Replay Context for `CALL_API`
 *
 * Provides a deterministic, dependency-injected execution seam for `CALL_API`
 * workflow activities:
 * - `mock` mode: intercept outbound `CALL_API` calls by method, URL
 *   (exact, prefix, or wildcard/RegExp pattern), and optional `stepId` /
 *   `activityId`, returning configured responses or simulated errors while
 *   tracking hit/unused/required-unused/unmatched usage.
 * - `record` mode: execute the real `CALL_API` request (preserving SSRF,
 *   redirect, credential, and tenant guards) and capture sanitized fixtures
 *   into an injected sink/array with sensitive headers and query parameters
 *   redacted.
 * - `replay` mode: replay recorded fixtures deterministically without minting
 *   credentials or issuing any outbound network request.
 *
 * Outside an active context (`getActiveWorkflowApiMockContext() === null`),
 * production execution and unmocked dry-run refusal behavior remain 100%
 * unchanged.
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportErrorSafely } from './report-error-safely'
import {
  WORKFLOW_API_MOCK_REDACTED_VALUE,
  WORKFLOW_API_MOCK_UNMATCHED_JOURNAL_MAX,
  type WorkflowApiMockMatchMode,
  type WorkflowApiMockResponse,
  type WorkflowApiMockRuleInput,
} from './api-mock-schemas'

const logger = createLogger('workflows:api-mock-context')

export {
  WORKFLOW_API_MOCK_MAX_RULES,
  WORKFLOW_API_MOCK_REDACTED_VALUE,
  WORKFLOW_API_MOCK_UNMATCHED_JOURNAL_MAX,
  workflowApiMockMatchModeSchema,
  workflowApiMockMethodSchema,
  workflowApiMockResponseSchema,
  workflowApiMockRuleSchema,
  workflowApiMocksInputSchema,
  type WorkflowApiMockMatchMode,
  type WorkflowApiMockResponse,
  type WorkflowApiMockRuleInput,
  type WorkflowApiMocksInput,
} from './api-mock-schemas'

// ============================================================================
// Public Types
// ============================================================================

export type WorkflowApiMockRule = Omit<WorkflowApiMockRuleInput, 'urlPattern'> & {
  /** Glob pattern string (`*`, `**`) or programmatic RegExp. */
  urlPattern?: string | RegExp
}

export type WorkflowApiRequestSummary = {
  method: string
  url: string
  pathname: string
  headers: Record<string, string>
  hasBody: boolean
  bodyType: 'none' | 'object' | 'array' | 'primitive'
  bodyKeys?: string[]
  bodyBytes?: number
}

export type WorkflowApiRecordedFixture = {
  method: string
  url: string
  pathname: string
  requestSummary: WorkflowApiRequestSummary
  status: number | null
  statusText?: string
  headers?: Record<string, string>
  body?: unknown
  error?: { message: string; retriable?: boolean } | null
  stepId?: string
  activityId?: string
  occurrence: number
  recordedAt: string
}

export type WorkflowApiMockMissResolution = 'error' | 'live'

export type WorkflowApiMockHitEvent = {
  mode: 'mock' | 'replay'
  mockId: string
  method: string
  url: string
  pathname: string
  stepId?: string
  activityId?: string
  occurrence: number
}

export type WorkflowApiMockMissEvent = {
  mode: 'mock' | 'replay'
  method: string
  url: string
  pathname: string
  stepId?: string
  activityId?: string
  occurrence: number
  resolution: WorkflowApiMockMissResolution
}

export type WorkflowApiMockUsage = {
  used: Array<{
    id: string
    method: string
    matcher: string
    match: WorkflowApiMockMatchMode
    calls: number
  }>
  unused: Array<{
    id: string
    method: string
    matcher: string
    required: boolean
  }>
  unmatched: Array<{
    method: string
    url: string
    pathname: string
    stepId?: string
    activityId?: string
    occurrence: number
    resolution: WorkflowApiMockMissResolution
  }>
  unmatchedTruncated: boolean
}

export type WorkflowApiMockContextOptions =
  | {
      mode: 'mock'
      mocks: ReadonlyArray<WorkflowApiMockRule>
      defaultMatch?: WorkflowApiMockMatchMode
      onMiss?: WorkflowApiMockMissResolution
      observeHit?: (event: WorkflowApiMockHitEvent) => void
      observeMiss?: (event: WorkflowApiMockMissEvent) => void
    }
  | {
      mode: 'record'
      sink?: (fixture: WorkflowApiRecordedFixture) => void
      fixtures?: WorkflowApiRecordedFixture[]
      observeRecord?: (fixture: WorkflowApiRecordedFixture) => void
    }
  | {
      mode: 'replay'
      fixtures: ReadonlyArray<WorkflowApiRecordedFixture>
      match?: 'strict' | 'ordered'
      onMiss?: WorkflowApiMockMissResolution
      observeHit?: (event: WorkflowApiMockHitEvent) => void
      observeMiss?: (event: WorkflowApiMockMissEvent) => void
    }

export type WorkflowApiMockErrorCode =
  | 'workflow_api_mock_miss'
  | 'workflow_api_fixture_missing'
  | 'workflow_api_mock_error'

export class WorkflowApiMockError extends Error {
  readonly workflowApiMockError = true
  readonly code: WorkflowApiMockErrorCode
  readonly method: string
  readonly url: string
  readonly stepId?: string
  readonly activityId?: string
  readonly retriable?: boolean
  readonly activityRefused: boolean

  constructor(params: {
    code: WorkflowApiMockErrorCode
    message: string
    method: string
    url: string
    stepId?: string
    activityId?: string
    retriable?: boolean
  }) {
    super(params.message)
    this.name = 'WorkflowApiMockError'
    this.code = params.code
    this.method = params.method
    this.url = params.url
    this.stepId = params.stepId
    this.activityId = params.activityId
    this.retriable = params.retriable
    // Deterministic misses and non-retriable simulated errors fail fast without
    // burning retry backoff while holding a workflow transaction.
    this.activityRefused = params.retriable !== true
  }
}

export function isWorkflowApiMockError(error: unknown): error is WorkflowApiMockError {
  if (!error || typeof error !== 'object') return false
  return (error as { workflowApiMockError?: unknown }).workflowApiMockError === true
}

export type WorkflowApiCallDescriptor = {
  method: string
  url: string
  headers?: Record<string, string>
  body?: unknown
  stepId?: string
  activityId?: string
}

export type WorkflowApiMockResolution =
  | {
      kind: 'response'
      mockId: string
      source: 'mock' | 'replay'
      response: {
        status: number
        statusText: string
        headers: Record<string, string>
        body: unknown
      }
    }
  | {
      kind: 'error'
      mockId: string
      source: 'mock' | 'replay'
      error: { message: string; retriable?: boolean }
    }

export type WorkflowApiMockDecision =
  | { kind: 'live' }
  | { kind: 'record'; occurrence: number }
  | { kind: 'mocked'; resolution: WorkflowApiMockResolution }

export type WorkflowApiMockSession = {
  readonly mode: WorkflowApiMockContextOptions['mode']
  run: <T>(fn: () => T) => T
  getUsage: () => WorkflowApiMockUsage
  getRequiredUnusedMockIds: () => string[]
  getRecordedFixtures: () => WorkflowApiRecordedFixture[]
}

// ============================================================================
// Secret Redaction & URL Normalization
// ============================================================================

const SENSITIVE_HEADER_NAMES = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'api-key',
  'apikey',
  'x-auth-token',
  'x-access-token',
  'x-refresh-token',
  'x-csrf-token',
  'x-xsrf-token',
  'x-session-token',
  'x-secret',
  'x-webhook-secret',
  'x-signature',
])

const SENSITIVE_HEADER_SUBSTRINGS = [
  'authorization',
  'cookie',
  'api-key',
  'apikey',
  'token',
  'secret',
  'password',
  'passwd',
  'credential',
  'private-key',
]

const SENSITIVE_QUERY_PARAM_NAMES = new Set([
  'token',
  'access_token',
  'refresh_token',
  'id_token',
  'api_key',
  'apikey',
  'key',
  'secret',
  'client_secret',
  'password',
  'passwd',
  'auth',
  'authorization',
  'signature',
  'sig',
  'jwt',
  'session',
  'credential',
])

export function isSensitiveHeaderName(name: string): boolean {
  const lower = name.trim().toLowerCase()
  if (SENSITIVE_HEADER_NAMES.has(lower)) return true
  return SENSITIVE_HEADER_SUBSTRINGS.some((needle) => lower.includes(needle))
}

export function redactWorkflowApiHeaders(
  headers: Record<string, string> | Headers | null | undefined,
): Record<string, string> {
  if (!headers) return {}
  const entries =
    typeof (headers as Headers).entries === 'function'
      ? Array.from((headers as Headers).entries())
      : Object.entries(headers)
  const redacted: Record<string, string> = {}
  for (const [name, value] of entries) {
    redacted[name] = isSensitiveHeaderName(name) ? WORKFLOW_API_MOCK_REDACTED_VALUE : String(value)
  }
  return redacted
}

function isSensitiveQueryParam(name: string): boolean {
  const lower = name.trim().toLowerCase()
  if (SENSITIVE_QUERY_PARAM_NAMES.has(lower)) return true
  return (
    lower.includes('token') ||
    lower.includes('secret') ||
    lower.includes('password') ||
    lower.includes('apikey') ||
    lower.includes('api_key')
  )
}

function parseUrlSafely(rawUrl: string): { parsed: URL; isRelative: boolean } | null {
  try {
    if (rawUrl.startsWith('/')) {
      return { parsed: new URL(rawUrl, 'http://workflow-mock.local'), isRelative: true }
    }
    return { parsed: new URL(rawUrl), isRelative: false }
  } catch {
    return null
  }
}

function formatSearchParamsRedacted(params: URLSearchParams): string {
  const parts: string[] = []
  for (const [key, value] of params.entries()) {
    const encodedKey = encodeURIComponent(key)
    const encodedValue = isSensitiveQueryParam(key)
      ? WORKFLOW_API_MOCK_REDACTED_VALUE
      : encodeURIComponent(value)
    parts.push(`${encodedKey}=${encodedValue}`)
  }
  return parts.length > 0 ? `?${parts.join('&')}` : ''
}

export function redactWorkflowApiUrl(rawUrl: string): string {
  const parsedInfo = parseUrlSafely(rawUrl)
  if (!parsedInfo) return rawUrl
  const { parsed, isRelative } = parsedInfo
  const redactedSearch = formatSearchParamsRedacted(parsed.searchParams)
  const hash = parsed.hash || ''
  if (isRelative) {
    return `${parsed.pathname}${redactedSearch}${hash}`
  }
  // Never preserve embedded credentials in URLs.
  return `${parsed.origin}${parsed.pathname}${redactedSearch}${hash}`
}

function extractRedactedPathnameWithSearch(rawUrl: string): {
  fullUrl: string
  pathWithSearch: string
  pathnameOnly: string
} {
  const parsedInfo = parseUrlSafely(rawUrl)
  if (!parsedInfo) {
    return { fullUrl: rawUrl, pathWithSearch: rawUrl, pathnameOnly: rawUrl.split('?')[0] ?? rawUrl }
  }
  const { parsed, isRelative } = parsedInfo
  const redactedSearch = formatSearchParamsRedacted(parsed.searchParams)
  const pathnameOnly = parsed.pathname
  const pathWithSearch = `${pathnameOnly}${redactedSearch}`
  const fullUrl = isRelative ? pathWithSearch : `${parsed.origin}${pathWithSearch}`
  return { fullUrl, pathWithSearch, pathnameOnly }
}

export function summarizeWorkflowApiRequest(input: {
  method: string
  url: string
  headers?: Record<string, string> | Headers | null
  body?: unknown
}): WorkflowApiRequestSummary {
  const { fullUrl, pathWithSearch } = extractRedactedPathnameWithSearch(input.url)
  const method = (input.method || 'GET').trim().toUpperCase()
  const headers = redactWorkflowApiHeaders(input.headers)

  if (input.body === undefined || input.body === null) {
    return {
      method,
      url: fullUrl,
      pathname: pathWithSearch,
      headers,
      hasBody: false,
      bodyType: 'none',
    }
  }

  let bodyBytes: number | undefined
  try {
    const serialized = typeof input.body === 'string' ? input.body : JSON.stringify(input.body)
    bodyBytes = Buffer.byteLength(serialized, 'utf8')
  } catch {
    bodyBytes = undefined
  }

  if (Array.isArray(input.body)) {
    return {
      method,
      url: fullUrl,
      pathname: pathWithSearch,
      headers,
      hasBody: true,
      bodyType: 'array',
      ...(bodyBytes !== undefined ? { bodyBytes } : {}),
    }
  }

  if (typeof input.body === 'object') {
    return {
      method,
      url: fullUrl,
      pathname: pathWithSearch,
      headers,
      hasBody: true,
      bodyType: 'object',
      bodyKeys: Object.keys(input.body as Record<string, unknown>).slice(0, 50),
      ...(bodyBytes !== undefined ? { bodyBytes } : {}),
    }
  }

  return {
    method,
    url: fullUrl,
    pathname: pathWithSearch,
    headers,
    hasBody: true,
    bodyType: 'primitive',
    ...(bodyBytes !== undefined ? { bodyBytes } : {}),
  }
}

// ============================================================================
// Pattern Compilation & Matching
// ============================================================================

type GlobToken =
  | { kind: 'char'; value: string }
  | { kind: 'segmentWildcard' }
  | { kind: 'anyWildcard' }

function tokenizeGlobPattern(pattern: string): GlobToken[] {
  const wildcardCount = (pattern.match(/\*/g) ?? []).length
  if (wildcardCount > 16) {
    throw new Error('Workflow API mock urlPattern may contain at most 16 wildcards')
  }
  const tokens: GlobToken[] = []
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        // Collapse adjacent `**` runs to avoid redundant work.
        while (pattern[i + 1] === '*') i += 1
        if (tokens[tokens.length - 1]?.kind !== 'anyWildcard') {
          tokens.push({ kind: 'anyWildcard' })
        }
      } else if (tokens[tokens.length - 1]?.kind !== 'segmentWildcard') {
        tokens.push({ kind: 'segmentWildcard' })
      }
    } else {
      tokens.push({ kind: 'char', value: ch })
    }
  }
  return tokens
}

/**
 * Linear-space, worst-case O(N * M) glob matcher (`*` matches non-`/` runs,
 * `**` matches any characters). Avoids dynamic RegExp construction on
 * user-supplied patterns so ReDoS is impossible by construction.
 */
function compileGlobMatcher(pattern: string): (value: string) => boolean {
  const tokens = tokenizeGlobPattern(pattern)
  const tokenCount = tokens.length
  return (value: string): boolean => {
    const len = value.length
    let prev = new Uint8Array(len + 1)
    let curr = new Uint8Array(len + 1)
    prev[0] = 1

    for (let t = 0; t < tokenCount; t += 1) {
      const token = tokens[t]
      curr.fill(0)
      if (token.kind === 'anyWildcard') {
        let matched = false
        for (let i = 0; i <= len; i += 1) {
          if (prev[i] === 1) matched = true
          if (matched) curr[i] = 1
        }
      } else if (token.kind === 'segmentWildcard') {
        for (let i = 0; i <= len; i += 1) {
          if (prev[i] === 1) {
            curr[i] = 1
          } else if (i > 0 && curr[i - 1] === 1 && value[i - 1] !== '/') {
            curr[i] = 1
          }
        }
      } else {
        for (let i = 1; i <= len; i += 1) {
          if (prev[i - 1] === 1 && value[i - 1] === token.value) {
            curr[i] = 1
          }
        }
      }
      const swap = prev
      prev = curr
      curr = swap
    }
    return prev[len] === 1
  }
}

function redactUrlsInMessage(message: string): string {
  return message.replace(/https?:\/\/[^\s"'<>]+/gi, (match) => redactWorkflowApiUrl(match))
}

function defaultStatusText(status: number): string {
  switch (status) {
    case 200:
      return 'OK'
    case 201:
      return 'Created'
    case 202:
      return 'Accepted'
    case 204:
      return 'No Content'
    case 400:
      return 'Bad Request'
    case 401:
      return 'Unauthorized'
    case 403:
      return 'Forbidden'
    case 404:
      return 'Not Found'
    case 408:
      return 'Request Timeout'
    case 409:
      return 'Conflict'
    case 422:
      return 'Unprocessable Entity'
    case 429:
      return 'Too Many Requests'
    case 500:
      return 'Internal Server Error'
    case 502:
      return 'Bad Gateway'
    case 503:
      return 'Service Unavailable'
    case 504:
      return 'Gateway Timeout'
    default:
      return ''
  }
}

type CompiledApiMockRule = {
  id: string
  method: string
  matcherLabel: string
  match: WorkflowApiMockMatchMode
  maxCalls: number | null
  required: boolean
  stepId?: string
  activityId?: string
  matchesUrl: (target: { fullUrl: string; pathWithSearch: string; pathnameOnly: string }) => boolean
  outcome:
    | {
        kind: 'response'
        response: {
          status: number
          statusText: string
          headers: Record<string, string>
          body: unknown
        }
      }
    | {
        kind: 'error'
        error: { message: string; retriable?: boolean }
      }
}

function normalizeRuleResponse(rule: WorkflowApiMockRule): CompiledApiMockRule['outcome'] {
  if (rule.error !== undefined) {
    return {
      kind: 'error',
      error: {
        message: rule.error,
        ...(rule.retriable !== undefined ? { retriable: rule.retriable } : {}),
      },
    }
  }

  const rawResponse: Partial<WorkflowApiMockResponse> = rule.response ?? {
    status: rule.status,
    statusText: rule.statusText,
    headers: rule.headers,
    body: rule.body,
  }
  const status = rawResponse.status ?? 200
  const statusText = rawResponse.statusText ?? defaultStatusText(status)
  const headers = rawResponse.headers ? { ...rawResponse.headers } : {}
  const body = rawResponse.body !== undefined ? rawResponse.body : null

  return {
    kind: 'response',
    response: { status, statusText, headers, body },
  }
}

function buildUrlMatcher(rule: WorkflowApiMockRule): {
  label: string
  matchesUrl: CompiledApiMockRule['matchesUrl']
} {
  const checks: Array<CompiledApiMockRule['matchesUrl']> = []
  const labels: string[] = []

  if (rule.url !== undefined) {
    const normalizedRuleUrl = extractRedactedPathnameWithSearch(rule.url)
    const ruleIsAbsolute = /^https?:\/\//i.test(rule.url)
    const ruleHasQuery = rule.url.includes('?')
    labels.push(normalizedRuleUrl.fullUrl)
    checks.push((target) => {
      if (ruleIsAbsolute) {
        return target.fullUrl === normalizedRuleUrl.fullUrl
      }
      if (ruleHasQuery) {
        return target.pathWithSearch === normalizedRuleUrl.pathWithSearch
      }
      return (
        target.pathWithSearch === normalizedRuleUrl.pathWithSearch ||
        target.pathnameOnly === normalizedRuleUrl.pathnameOnly
      )
    })
  }

  if (rule.urlPrefix !== undefined) {
    const prefix = redactWorkflowApiUrl(rule.urlPrefix)
    const prefixIsAbsolute = /^https?:\/\//i.test(rule.urlPrefix)
    labels.push(`prefix:${prefix}`)
    checks.push((target) =>
      prefixIsAbsolute
        ? target.fullUrl.startsWith(prefix)
        : target.pathWithSearch.startsWith(prefix),
    )
  }

  if (rule.urlPattern !== undefined) {
    if (rule.urlPattern instanceof RegExp) {
      const regex = new RegExp(rule.urlPattern.source, rule.urlPattern.flags.replace(/[gy]/g, ''))
      labels.push(`pattern:${rule.urlPattern.toString()}`)
      checks.push((target) => regex.test(target.fullUrl) || regex.test(target.pathWithSearch))
    } else {
      const pattern = rule.urlPattern
      const matchGlob = compileGlobMatcher(pattern)
      const patternIsAbsolute = /^https?:\/\//i.test(pattern)
      const patternHasQuery = pattern.includes('?')
      labels.push(`pattern:${pattern}`)
      checks.push((target) => {
        if (patternIsAbsolute) return matchGlob(target.fullUrl)
        if (patternHasQuery) return matchGlob(target.pathWithSearch)
        return matchGlob(target.pathWithSearch) || matchGlob(target.pathnameOnly)
      })
    }
  }

  if (checks.length === 0) {
    throw new Error('Workflow API mock rule must specify at least one of url, urlPrefix, or urlPattern')
  }

  return {
    label: labels.join(' & '),
    matchesUrl: (target) => checks.every((check) => check(target)),
  }
}

function compileApiMockRules(
  rules: ReadonlyArray<WorkflowApiMockRule>,
  defaultMatch: WorkflowApiMockMatchMode = 'strict',
): CompiledApiMockRule[] {
  return rules.map((rule, index) => {
    const method = (rule.method ?? '*').trim().toUpperCase()
    const match = rule.match ?? defaultMatch
    const { label, matchesUrl } = buildUrlMatcher(rule)
    const maxCalls =
      rule.times !== undefined
        ? rule.times
        : match === 'any'
          ? null
          : 1
    return {
      id: rule.id ?? `${method}:${label}#${index}`,
      method,
      matcherLabel: label,
      match,
      maxCalls,
      required: rule.required === true,
      stepId: rule.stepId,
      activityId: rule.activityId,
      matchesUrl,
      outcome: normalizeRuleResponse(rule),
    }
  })
}

// ============================================================================
// Scope State & AsyncLocalStorage
// ============================================================================

type WorkflowApiMockScope = {
  options: WorkflowApiMockContextOptions
  compiledMocks: CompiledApiMockRule[]
  mockCallCounts: number[]
  replayFixtures: WorkflowApiRecordedFixture[]
  replayConsumed: Set<number>
  replayCallCounts: number[]
  occurrencesByKey: Map<string, number>
  recordedFixtures: WorkflowApiRecordedFixture[]
  unmatched: WorkflowApiMockUsage['unmatched']
  unmatchedTruncated: boolean
}

const WORKFLOW_API_MOCK_STORAGE_KEY = Symbol.for('@open-mercato/core/workflows/api-mock-context')

type GlobalWithWorkflowApiMockStorage = typeof globalThis & {
  [WORKFLOW_API_MOCK_STORAGE_KEY]?: AsyncLocalStorage<WorkflowApiMockScope>
}

function resolveWorkflowApiMockStorage(): AsyncLocalStorage<WorkflowApiMockScope> {
  const globalScope = globalThis as GlobalWithWorkflowApiMockStorage
  if (!globalScope[WORKFLOW_API_MOCK_STORAGE_KEY]) {
    globalScope[WORKFLOW_API_MOCK_STORAGE_KEY] = new AsyncLocalStorage<WorkflowApiMockScope>()
  }
  return globalScope[WORKFLOW_API_MOCK_STORAGE_KEY]
}

const workflowApiMockStorage = resolveWorkflowApiMockStorage()

function createScope(options: WorkflowApiMockContextOptions): WorkflowApiMockScope {
  const compiledMocks =
    options.mode === 'mock'
      ? compileApiMockRules(options.mocks, options.defaultMatch ?? 'strict')
      : []
  const replayFixtures =
    options.mode === 'replay' ? options.fixtures.map((fixture) => ({ ...fixture })) : []

  return {
    options,
    compiledMocks,
    mockCallCounts: compiledMocks.map(() => 0),
    replayFixtures,
    replayConsumed: new Set<number>(),
    replayCallCounts: replayFixtures.map(() => 0),
    occurrencesByKey: new Map<string, number>(),
    recordedFixtures: [],
    unmatched: [],
    unmatchedTruncated: false,
  }
}

function computeScopeUsage(scope: WorkflowApiMockScope): WorkflowApiMockUsage {
  if (scope.options.mode === 'replay') {
    return {
      used: scope.replayFixtures.flatMap((fixture, index) =>
        scope.replayCallCounts[index] > 0
          ? [
              {
                id: `fixture#${index}`,
                method: fixture.method,
                matcher: fixture.pathname || fixture.url,
                match: scope.options.mode === 'replay' ? (scope.options.match ?? 'strict') : 'strict',
                calls: scope.replayCallCounts[index],
              },
            ]
          : [],
      ),
      unused: scope.replayFixtures.flatMap((fixture, index) =>
        scope.replayCallCounts[index] === 0
          ? [
              {
                id: `fixture#${index}`,
                method: fixture.method,
                matcher: fixture.pathname || fixture.url,
                required: false,
              },
            ]
          : [],
      ),
      unmatched: scope.unmatched.map((entry) => ({ ...entry })),
      unmatchedTruncated: scope.unmatchedTruncated,
    }
  }

  return {
    used: scope.compiledMocks.flatMap((rule, index) =>
      scope.mockCallCounts[index] > 0
        ? [
            {
              id: rule.id,
              method: rule.method,
              matcher: rule.matcherLabel,
              match: rule.match,
              calls: scope.mockCallCounts[index],
            },
          ]
        : [],
    ),
    unused: scope.compiledMocks.flatMap((rule, index) =>
      scope.mockCallCounts[index] === 0
        ? [
            {
              id: rule.id,
              method: rule.method,
              matcher: rule.matcherLabel,
              required: rule.required,
            },
          ]
        : [],
    ),
    unmatched: scope.unmatched.map((entry) => ({ ...entry })),
    unmatchedTruncated: scope.unmatchedTruncated,
  }
}

export function requiredUnusedWorkflowApiMockIds(usage: WorkflowApiMockUsage): string[] {
  return usage.unused.filter((entry) => entry.required).map((entry) => entry.id)
}

/**
 * Create a reusable session handle bound to one mock/record/replay configuration.
 * Inspect `getUsage()`, `getRequiredUnusedMockIds()`, and `getRecordedFixtures()`
 * after `session.run(...)` completes.
 */
export function createWorkflowApiMockSession(
  options: WorkflowApiMockContextOptions,
): WorkflowApiMockSession {
  const scope = createScope(options)
  return {
    mode: options.mode,
    run<T>(fn: () => T): T {
      return workflowApiMockStorage.run(scope, fn)
    },
    getUsage(): WorkflowApiMockUsage {
      return computeScopeUsage(scope)
    },
    getRequiredUnusedMockIds(): string[] {
      return requiredUnusedWorkflowApiMockIds(computeScopeUsage(scope))
    },
    getRecordedFixtures(): WorkflowApiRecordedFixture[] {
      return scope.recordedFixtures.map((fixture) => ({ ...fixture }))
    },
  }
}

/**
 * Bind a workflow `CALL_API` mock/record/replay context for all async/sync work
 * executed inside `fn`. Nested calls receive isolated state and counters.
 */
export function withWorkflowApiMockContext<T>(
  options: WorkflowApiMockContextOptions,
  fn: () => T,
): T {
  const scope = createScope(options)
  return workflowApiMockStorage.run(scope, fn)
}

/**
 * Return the active workflow API mock/record/replay context, or `null` when
 * running outside any bound context.
 */
export function getActiveWorkflowApiMockContext(): WorkflowApiMockContextOptions | null {
  return workflowApiMockStorage.getStore()?.options ?? null
}

/**
 * Return a snapshot of usage statistics for the currently active context, or
 * `null` when no context is bound.
 */
export function getActiveWorkflowApiMockUsage(): WorkflowApiMockUsage | null {
  const scope = workflowApiMockStorage.getStore()
  if (!scope) return null
  return computeScopeUsage(scope)
}

// ============================================================================
// Runtime Interception Helpers (used by activity-executor & test-step)
// ============================================================================

function claimOccurrence(scope: WorkflowApiMockScope, method: string, pathWithSearch: string): number {
  const key = `${method}\u0000${pathWithSearch}`
  const occurrence = scope.occurrencesByKey.get(key) ?? 0
  scope.occurrencesByKey.set(key, occurrence + 1)
  return occurrence
}

function recordUnmatched(
  scope: WorkflowApiMockScope,
  entry: WorkflowApiMockUsage['unmatched'][number],
): void {
  if (scope.unmatched.length >= WORKFLOW_API_MOCK_UNMATCHED_JOURNAL_MAX) {
    scope.unmatchedTruncated = true
    return
  }
  scope.unmatched.push(entry)
}

function cloneMockBody(body: unknown): unknown {
  if (body === null || body === undefined || typeof body !== 'object') {
    return body
  }
  try {
    return structuredClone(body)
  } catch {
    return body
  }
}

function notifyHit(
  options: Extract<WorkflowApiMockContextOptions, { mode: 'mock' | 'replay' }>,
  event: WorkflowApiMockHitEvent,
): void {
  if (!options.observeHit) return
  try {
    options.observeHit(event)
  } catch (error) {
    logger.warn('Workflow API mock observeHit hook failed', { err: error })
    reportErrorSafely(error, { module: 'workflows', code: 'workflows.api_mock_observer_failed' })
  }
}

function notifyMiss(
  options: Extract<WorkflowApiMockContextOptions, { mode: 'mock' | 'replay' }>,
  event: WorkflowApiMockMissEvent,
): void {
  if (!options.observeMiss) return
  try {
    options.observeMiss(event)
  } catch (error) {
    logger.warn('Workflow API mock observeMiss hook failed', { err: error })
    reportErrorSafely(error, { module: 'workflows', code: 'workflows.api_mock_observer_failed' })
  }
}

function ruleMatchesCall(
  rule: CompiledApiMockRule,
  method: string,
  target: { fullUrl: string; pathWithSearch: string; pathnameOnly: string },
  stepId: string | undefined,
  activityId: string | undefined,
): boolean {
  if (rule.method !== '*' && rule.method !== method) return false
  if (rule.stepId !== undefined && rule.stepId !== stepId) return false
  if (rule.activityId !== undefined && rule.activityId !== activityId) return false
  return rule.matchesUrl(target)
}

function isRuleAvailable(scope: WorkflowApiMockScope, index: number): boolean {
  const maxCalls = scope.compiledMocks[index].maxCalls
  return maxCalls === null || scope.mockCallCounts[index] < maxCalls
}

function pickMockRuleIndex(
  scope: WorkflowApiMockScope,
  method: string,
  target: { fullUrl: string; pathWithSearch: string; pathnameOnly: string },
  stepId: string | undefined,
  activityId: string | undefined,
): number {
  const strictIndex = scope.compiledMocks.findIndex(
    (rule, index) =>
      rule.match === 'strict' &&
      isRuleAvailable(scope, index) &&
      ruleMatchesCall(rule, method, target, stepId, activityId),
  )
  if (strictIndex >= 0) return strictIndex

  const orderedIndex = scope.compiledMocks.findIndex(
    (rule, index) =>
      rule.match === 'ordered' &&
      isRuleAvailable(scope, index) &&
      ruleMatchesCall(rule, method, target, stepId, activityId),
  )
  if (orderedIndex >= 0) return orderedIndex

  return scope.compiledMocks.findIndex(
    (rule, index) =>
      rule.match === 'any' &&
      isRuleAvailable(scope, index) &&
      ruleMatchesCall(rule, method, target, stepId, activityId),
  )
}

function fixtureMatchesCall(
  fixture: WorkflowApiRecordedFixture,
  method: string,
  target: { fullUrl: string; pathWithSearch: string; pathnameOnly: string },
  stepId: string | undefined,
  activityId: string | undefined,
): boolean {
  if (fixture.method.trim().toUpperCase() !== method) return false
  if (fixture.stepId !== undefined && stepId !== undefined && fixture.stepId !== stepId) return false
  if (fixture.activityId !== undefined && activityId !== undefined && fixture.activityId !== activityId) {
    return false
  }
  const fixtureTarget = extractRedactedPathnameWithSearch(fixture.url)
  const fixturePathname = fixture.pathname || fixtureTarget.pathWithSearch
  return (
    fixtureTarget.fullUrl === target.fullUrl ||
    fixturePathname === target.pathWithSearch
  )
}

function pickReplayFixtureIndex(
  scope: WorkflowApiMockScope,
  matchMode: 'strict' | 'ordered',
  method: string,
  target: { fullUrl: string; pathWithSearch: string; pathnameOnly: string },
  stepId: string | undefined,
  activityId: string | undefined,
  occurrence: number,
): number {
  if (matchMode === 'ordered') {
    return scope.replayFixtures.findIndex(
      (fixture, index) =>
        !scope.replayConsumed.has(index) &&
        fixtureMatchesCall(fixture, method, target, stepId, activityId),
    )
  }

  return scope.replayFixtures.findIndex(
    (fixture, index) =>
      !scope.replayConsumed.has(index) &&
      fixture.occurrence === occurrence &&
      fixtureMatchesCall(fixture, method, target, stepId, activityId),
  )
}

/**
 * Evaluate the active mock/record/replay context for one resolved `CALL_API` call.
 *
 * When `options.isDryRun` is true, a miss NEVER falls through to `'live'` and
 * `'record'` mode never executes live calls (dry-run isolation guarantee).
 */
export function resolveActiveWorkflowApiMockCall(
  descriptor: WorkflowApiCallDescriptor,
  options?: { isDryRun?: boolean },
): WorkflowApiMockDecision {
  const scope = workflowApiMockStorage.getStore()
  if (!scope) return { kind: 'live' }

  const method = (descriptor.method || 'GET').trim().toUpperCase()
  const target = extractRedactedPathnameWithSearch(descriptor.url)
  const occurrence = claimOccurrence(scope, method, target.pathWithSearch)

  if (scope.options.mode === 'record') {
    return { kind: 'record', occurrence }
  }

  if (scope.options.mode === 'mock') {
    const matchIndex = pickMockRuleIndex(
      scope,
      method,
      target,
      descriptor.stepId,
      descriptor.activityId,
    )
    if (matchIndex >= 0) {
      const rule = scope.compiledMocks[matchIndex]
      scope.mockCallCounts[matchIndex] += 1
      notifyHit(scope.options, {
        mode: 'mock',
        mockId: rule.id,
        method,
        url: target.fullUrl,
        pathname: target.pathWithSearch,
        stepId: descriptor.stepId,
        activityId: descriptor.activityId,
        occurrence,
      })

      if (rule.outcome.kind === 'error') {
        return {
          kind: 'mocked',
          resolution: {
            kind: 'error',
            mockId: rule.id,
            source: 'mock',
            error: { ...rule.outcome.error },
          },
        }
      }

      return {
        kind: 'mocked',
        resolution: {
          kind: 'response',
          mockId: rule.id,
          source: 'mock',
          response: {
            status: rule.outcome.response.status,
            statusText: rule.outcome.response.statusText,
            headers: { ...rule.outcome.response.headers },
            body: cloneMockBody(rule.outcome.response.body),
          },
        },
      }
    }

    const effectiveOnMiss: WorkflowApiMockMissResolution =
      options?.isDryRun === true ? 'error' : (scope.options.onMiss ?? 'error')
    recordUnmatched(scope, {
      method,
      url: target.fullUrl,
      pathname: target.pathWithSearch,
      stepId: descriptor.stepId,
      activityId: descriptor.activityId,
      occurrence,
      resolution: effectiveOnMiss,
    })
    notifyMiss(scope.options, {
      mode: 'mock',
      method,
      url: target.fullUrl,
      pathname: target.pathWithSearch,
      stepId: descriptor.stepId,
      activityId: descriptor.activityId,
      occurrence,
      resolution: effectiveOnMiss,
    })

    if (effectiveOnMiss === 'live') {
      return { kind: 'live' }
    }

    throw new WorkflowApiMockError({
      code: 'workflow_api_mock_miss',
      method,
      url: target.fullUrl,
      stepId: descriptor.stepId,
      activityId: descriptor.activityId,
      message: `No CALL_API mock matched ${method} ${target.pathWithSearch}${
        descriptor.stepId ? ` (step=${descriptor.stepId})` : ''
      }${descriptor.activityId ? ` (activity=${descriptor.activityId})` : ''}`,
    })
  }

  // mode === 'replay'
  const matchMode = scope.options.match ?? 'strict'
  const fixtureIndex = pickReplayFixtureIndex(
    scope,
    matchMode,
    method,
    target,
    descriptor.stepId,
    descriptor.activityId,
    occurrence,
  )
  if (fixtureIndex >= 0) {
    const fixture = scope.replayFixtures[fixtureIndex]
    scope.replayConsumed.add(fixtureIndex)
    scope.replayCallCounts[fixtureIndex] += 1
    const mockId = `fixture#${fixtureIndex}`

    notifyHit(scope.options, {
      mode: 'replay',
      mockId,
      method,
      url: target.fullUrl,
      pathname: target.pathWithSearch,
      stepId: descriptor.stepId,
      activityId: descriptor.activityId,
      occurrence,
    })

    if (fixture.error && fixture.status === null) {
      return {
        kind: 'mocked',
        resolution: {
          kind: 'error',
          mockId,
          source: 'replay',
          error: {
            message: fixture.error.message,
            ...(fixture.error.retriable !== undefined ? { retriable: fixture.error.retriable } : {}),
          },
        },
      }
    }

    const status = fixture.status ?? 200
    return {
      kind: 'mocked',
      resolution: {
        kind: 'response',
        mockId,
        source: 'replay',
        response: {
          status,
          statusText: fixture.statusText ?? defaultStatusText(status),
          headers: redactWorkflowApiHeaders(fixture.headers),
          body: fixture.body !== undefined ? cloneMockBody(fixture.body) : null,
        },
      },
    }
  }

  const effectiveOnMiss: WorkflowApiMockMissResolution =
    options?.isDryRun === true ? 'error' : (scope.options.onMiss ?? 'error')
  recordUnmatched(scope, {
    method,
    url: target.fullUrl,
    pathname: target.pathWithSearch,
    stepId: descriptor.stepId,
    activityId: descriptor.activityId,
    occurrence,
    resolution: effectiveOnMiss,
  })
  notifyMiss(scope.options, {
    mode: 'replay',
    method,
    url: target.fullUrl,
    pathname: target.pathWithSearch,
    stepId: descriptor.stepId,
    activityId: descriptor.activityId,
    occurrence,
    resolution: effectiveOnMiss,
  })

  if (effectiveOnMiss === 'live') {
    return { kind: 'live' }
  }

  throw new WorkflowApiMockError({
    code: 'workflow_api_fixture_missing',
    method,
    url: target.fullUrl,
    stepId: descriptor.stepId,
    activityId: descriptor.activityId,
    message: `No recorded CALL_API fixture matched ${method} ${target.pathWithSearch} (occurrence ${occurrence})${
      descriptor.stepId ? ` (step=${descriptor.stepId})` : ''
    }${descriptor.activityId ? ` (activity=${descriptor.activityId})` : ''}`,
  })
}

/**
 * Record a sanitized fixture into the active `record`-mode context.
 * No-ops when no `record` context is active.
 */
export function recordWorkflowApiCallFixture(
  descriptor: WorkflowApiCallDescriptor,
  occurrence: number,
  outcome:
    | {
        status: number
        statusText?: string
        headers?: Record<string, string> | Headers | null
        body: unknown
      }
    | {
        error: { message: string; retriable?: boolean }
      },
): WorkflowApiRecordedFixture | null {
  const scope = workflowApiMockStorage.getStore()
  if (!scope || scope.options.mode !== 'record') return null

  const requestSummary = summarizeWorkflowApiRequest({
    method: descriptor.method,
    url: descriptor.url,
    headers: descriptor.headers,
    body: descriptor.body,
  })

  const fixture: WorkflowApiRecordedFixture =
    'error' in outcome
      ? {
          method: requestSummary.method,
          url: requestSummary.url,
          pathname: requestSummary.pathname,
          requestSummary,
          status: null,
          body: null,
          error: {
            message: redactUrlsInMessage(outcome.error.message),
            ...(outcome.error.retriable !== undefined ? { retriable: outcome.error.retriable } : {}),
          },
          ...(descriptor.stepId ? { stepId: descriptor.stepId } : {}),
          ...(descriptor.activityId ? { activityId: descriptor.activityId } : {}),
          occurrence,
          recordedAt: new Date().toISOString(),
        }
      : {
          method: requestSummary.method,
          url: requestSummary.url,
          pathname: requestSummary.pathname,
          requestSummary,
          status: outcome.status,
          statusText: outcome.statusText ?? defaultStatusText(outcome.status),
          headers: redactWorkflowApiHeaders(outcome.headers),
          body: outcome.body,
          error: null,
          ...(descriptor.stepId ? { stepId: descriptor.stepId } : {}),
          ...(descriptor.activityId ? { activityId: descriptor.activityId } : {}),
          occurrence,
          recordedAt: new Date().toISOString(),
        }

  scope.recordedFixtures.push(fixture)

  if (Array.isArray(scope.options.fixtures)) {
    scope.options.fixtures.push(fixture)
  }
  if (scope.options.sink) {
    try {
      scope.options.sink(fixture)
    } catch (error) {
      logger.warn('Workflow API record sink failed', { err: error })
      reportErrorSafely(error, { module: 'workflows', code: 'workflows.api_mock_sink_failed' })
    }
  }
  if (scope.options.observeRecord) {
    try {
      scope.options.observeRecord(fixture)
    } catch (error) {
      logger.warn('Workflow API observeRecord hook failed', { err: error })
      reportErrorSafely(error, { module: 'workflows', code: 'workflows.api_mock_observer_failed' })
    }
  }

  return fixture
}
