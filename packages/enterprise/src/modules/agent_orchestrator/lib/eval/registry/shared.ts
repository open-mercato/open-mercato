import { z } from 'zod'
import { testLinearRegex } from '@open-mercato/shared/lib/regex/linear'
import type { Json, ScorerVerdict } from '../types'

export const MAX_EVAL_PATTERN_LENGTH = 500

/** Every threshold-bearing scorer states its direction explicitly — never per-type folklore. */
export const directionSchema = z.enum(['gte', 'lte'])
export type ThresholdDirection = z.infer<typeof directionSchema>

/**
 * Comparison target origin. `expected` reads the eval case's expected value and is
 * unavailable online (an AgentRun has no case attached); `config` reads the
 * assertion's own `value` and works on both planes.
 */
export const sourceSchema = z.enum(['expected', 'config']).default('expected')

/** Applied centrally by the registry resolver, so no scorer implements it itself. */
export const negateSchema = z.boolean().optional()

export const baseConfigSchema = z.object({ negate: negateSchema })

export function toText(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === null || value === undefined) return ''
  try {
    return JSON.stringify(value) ?? ''
  } catch {
    return ''
  }
}

/**
 * Minimal path resolver: dot segments with optional bracket indices (`a.b[0].c`)
 * and array wildcards (`findings[*].clauseId`, `matrix[*][*].id`, `[*].name`).
 * Deliberately not full JSONPath — the surface an assertion author needs is a
 * deterministic field address aligned with `lib/guardrails/integrity/paths.ts`,
 * and malformed or unsafe paths return `[]` / `null` without throwing.
 */
/** Never traversed: a config path must not be able to reach the prototype chain. */
const UNSAFE_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype'])
const SEGMENT_PATTERN = /^([A-Za-z0-9_$-]*)((?:\[(?:\*|\d+)\])*)$/
const BRACKET_PATTERN = /\[(\*|\d+)\]/g

type EvalPathSegment =
  | { type: 'key'; name: string }
  | { type: 'wildcard' }
  | { type: 'index'; index: number }

export type EvalPathMatch = { value: Json | null; concretePath: string }

function parseEvalPath(path: string): EvalPathSegment[] | null {
  if (typeof path !== 'string' || path.length === 0) return null
  const segments: EvalPathSegment[] = []
  const parts = path.split('.')
  for (let partIndex = 0; partIndex < parts.length; partIndex += 1) {
    const part = parts[partIndex]
    const matched = SEGMENT_PATTERN.exec(part)
    if (!matched) return null
    const [, name, brackets] = matched
    if (!name && (partIndex > 0 || !brackets)) return null
    if (name) {
      if (UNSAFE_SEGMENTS.has(name)) return null
      segments.push({ type: 'key', name })
    }
    for (const bracket of brackets.matchAll(BRACKET_PATTERN)) {
      const token = bracket[1]
      if (token === '*') {
        segments.push({ type: 'wildcard' })
      } else {
        const index = Number(token)
        if (!Number.isSafeInteger(index)) return null
        segments.push({ type: 'index', index })
      }
    }
  }
  return segments
}

function formatEvalPath(segments: readonly EvalPathSegment[]): string {
  return segments.reduce((formatted, segment) => {
    if (segment.type === 'key') return formatted ? `${formatted}.${segment.name}` : segment.name
    if (segment.type === 'wildcard') return `${formatted}[*]`
    return `${formatted}[${segment.index}]`
  }, '')
}

function walkEvalPath(value: Json | null, segments: readonly EvalPathSegment[]): EvalPathMatch[] {
  let frontier: Array<{ value: Json | null; trail: EvalPathSegment[] }> = [{ value, trail: [] }]
  for (const segment of segments) {
    const next: typeof frontier = []
    for (const entry of frontier) {
      if (segment.type === 'key') {
        if (
          entry.value !== null &&
          typeof entry.value === 'object' &&
          Object.prototype.hasOwnProperty.call(entry.value, segment.name)
        ) {
          const child = (entry.value as Record<string, Json | undefined>)[segment.name]
          next.push({ value: child ?? null, trail: [...entry.trail, segment] })
        }
      } else if (Array.isArray(entry.value)) {
        if (segment.type === 'wildcard') {
          entry.value.forEach((item, itemIndex) => {
            next.push({ value: item ?? null, trail: [...entry.trail, { type: 'index', index: itemIndex }] })
          })
        } else if (segment.index < entry.value.length) {
          next.push({ value: entry.value[segment.index] ?? null, trail: [...entry.trail, segment] })
        }
      }
    }
    frontier = next
    if (frontier.length === 0) break
  }
  return frontier.map((entry) => ({ value: entry.value, concretePath: formatEvalPath(entry.trail) }))
}

export function hasWildcardPath(path?: string | null): boolean {
  if (!path) return false
  const segments = parseEvalPath(path)
  if (!segments) return false
  return segments.some((segment) => segment.type === 'wildcard')
}

/**
 * Returns `true` when the prefix before the first `[*]` wildcard resolves to at
 * least one array container in `value`. Distinguishes a genuine empty array
 * (`findings: []`) from a missing or non-array path (`{}` or `findings: "x"`).
 */
export function wildcardPrefixHasArray(value: Json | null, path?: string | null): boolean {
  if (!path) return false
  const segments = parseEvalPath(path)
  if (!segments) return false
  const wildcardIndex = segments.findIndex((segment) => segment.type === 'wildcard')
  if (wildcardIndex === -1) return false
  const prefix = segments.slice(0, wildcardIndex)
  if (prefix.length === 0) return Array.isArray(value)
  return walkEvalPath(value, prefix).some((match) => Array.isArray(match.value))
}

export function resolvePathAll(value: Json | null, path?: string | null): EvalPathMatch[] {
  if (!path) return [{ value, concretePath: '' }]
  const segments = parseEvalPath(path)
  if (!segments) return []
  return walkEvalPath(value, segments)
}

export function resolvePath(value: Json | null, path?: string | null): Json | null {
  if (!path) return value
  const segments = parseEvalPath(path)
  if (!segments) return null
  const matches = walkEvalPath(value, segments)
  if (segments.some((segment) => segment.type === 'wildcard')) {
    return matches.map((match) => match.value)
  }
  return matches.length > 0 ? matches[0].value : null
}

export function verdict(passed: boolean, score?: number, evidence?: Json): ScorerVerdict {
  return { passed, score: score ?? (passed ? 1 : 0), evidence }
}

export function compareThreshold(
  actual: number | null,
  threshold: number,
  direction: ThresholdDirection,
): boolean {
  if (actual === null) return false
  return direction === 'gte' ? actual >= threshold : actual <= threshold
}

/** Structural equality over JSON values, key-order independent. */
export function jsonEquals(left: Json | null, right: Json | null): boolean {
  if (left === right) return true
  if (left === null || right === null) return false
  if (typeof left !== typeof right) return false
  if (Array.isArray(left) !== Array.isArray(right)) return false
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((item, index) => jsonEquals(item, right[index] ?? null))
  }
  if (typeof left === 'object' && typeof right === 'object') {
    const leftKeys = Object.keys(left as object)
    const rightKeys = Object.keys(right as object)
    if (leftKeys.length !== rightKeys.length) return false
    return leftKeys.every((key) =>
      jsonEquals((left as Record<string, Json>)[key] ?? null, (right as Record<string, Json>)[key] ?? null),
    )
  }
  return false
}

/** One diverging path with both sides, so a failure is readable without the trace. */
export type JsonMismatch = { path: string; expected: Json | null; actual: Json | null }

/** Evidence is persisted (encrypted) per result, so a quoted value is bounded. */
const MISMATCH_VALUE_MAX_CHARS = 200

/**
 * Bounded rendering of a mismatched value. Scalars pass through untouched so the
 * UI can still show `null` vs `"unknown"` as distinct; only oversized strings and
 * containers collapse to a truncated preview.
 */
export function summarizeJsonValue(value: Json | null): Json | null {
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value
  if (typeof value === 'string') {
    return value.length > MISMATCH_VALUE_MAX_CHARS ? `${value.slice(0, MISMATCH_VALUE_MAX_CHARS)}…` : value
  }
  const serialized = JSON.stringify(value) ?? ''
  return serialized.length > MISMATCH_VALUE_MAX_CHARS
    ? `${serialized.slice(0, MISMATCH_VALUE_MAX_CHARS)}…`
    : value
}

/**
 * Subset match: every key present in `expected` must match in `actual`; extra keys
 * in `actual` are ignored. This is the default for `json_match` because an expected
 * payload rarely enumerates every field, and exact equality would make the
 * correction flywheel useless in practice.
 */
export function jsonSubsetMatch(
  actual: Json | null,
  expected: Json | null,
  ignore: ReadonlyArray<string> = [],
): {
  matched: boolean
  mismatches: string[]
  mismatchDetails: JsonMismatch[]
  mismatchedLeaves: number
  comparedLeaves: number
} {
  const mismatches: string[] = []
  const mismatchDetails: JsonMismatch[] = []
  const ignored = new Set(ignore)
  let mismatchedLeaves = 0
  // Counted DURING the walk, not from the target tree: `walk` descends only into
  // plain objects, so an array on the expected side is ONE comparison while
  // `countLeaves` would expand it to N — and ignored paths are never compared.
  // Using the target's leaf count as the denominator scored a total mismatch of a
  // 10-element array as 0.9.
  let comparedLeaves = 0

  const record = (path: string, left: Json | null, right: Json | null): void => {
    const label = path || '.'
    mismatches.push(label)
    mismatchDetails.push({
      path: label,
      expected: summarizeJsonValue(right),
      actual: summarizeJsonValue(left),
    })
  }

  const walk = (left: Json | null, right: Json | null, path: string): void => {
    if (ignored.has(path)) return
    if (right !== null && typeof right === 'object' && !Array.isArray(right)) {
      if (left === null || typeof left !== 'object' || Array.isArray(left)) {
        record(path, left, right)
        // A diverging SUBTREE counts as all of its leaves, not as one mismatch:
        // otherwise `{a:{x,y,z}}` vs `{a:5}` scores 0.67 while matching nothing.
        const leaves = countLeaves(right)
        mismatchedLeaves += leaves
        comparedLeaves += leaves
        return
      }
      for (const key of Object.keys(right as object)) {
        const childPath = path ? `${path}.${key}` : key
        walk(
          (left as Record<string, Json>)[key] ?? null,
          (right as Record<string, Json>)[key] ?? null,
          childPath,
        )
      }
      return
    }
    comparedLeaves += 1
    if (!jsonEquals(left, right)) {
      record(path, left, right)
      mismatchedLeaves += 1
    }
  }

  walk(actual, expected, '')
  return { matched: mismatches.length === 0, mismatches, mismatchDetails, mismatchedLeaves, comparedLeaves }
}

/** Scores a partial match as the fraction of compared leaves that agreed. */
export function subsetScore(mismatches: number, comparedLeaves: number): number {
  if (comparedLeaves <= 0) return mismatches === 0 ? 1 : 0
  return Math.max(0, (comparedLeaves - mismatches) / comparedLeaves)
}

export function countLeaves(value: Json | null): number {
  if (value === null || typeof value !== 'object') return 1
  if (Array.isArray(value)) return value.reduce<number>((sum, item) => sum + countLeaves(item), 0) || 1
  const keys = Object.keys(value as object)
  if (!keys.length) return 1
  return keys.reduce<number>((sum, key) => sum + countLeaves((value as Record<string, Json>)[key] ?? null), 0)
}

export function matchesNameOrPattern(candidate: string, name?: string, pattern?: string): boolean {
  if (name) return candidate === name
  // No selector matches nothing rather than everything: a blank step in a
  // `tool_sequence` must not silently match any tool. Callers that mean "all"
  // skip this helper entirely.
  if (!pattern || pattern.length + 2 > MAX_EVAL_PATTERN_LENGTH) return false
  // Glob-style: `*` matches any run of characters. Anchored so `search*` does not
  // accidentally match `research_tool`.
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')
  const result = testLinearRegex(`^${escaped}$`, candidate, { maxPatternLength: MAX_EVAL_PATTERN_LENGTH })
  return result.ok && result.matched
}
