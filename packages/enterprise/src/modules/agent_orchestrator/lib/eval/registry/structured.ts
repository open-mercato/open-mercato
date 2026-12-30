import { z } from 'zod'
import type { Json, ScorerDefinition } from '../types'
import { SKIP_REASON, skipped } from '../types'
import {
  baseConfigSchema,
  hasWildcardPath,
  jsonEquals,
  jsonSubsetMatch,
  resolvePath,
  resolvePathAll,
  sourceSchema,
  subsetScore,
  summarizeJsonValue,
  verdict,
  wildcardPrefixHasArray,
  type JsonMismatch,
} from './shared'

const I18N = 'agent_orchestrator.evalAssertions.scorer'

const jsonValidConfig = baseConfigSchema.extend({ path: z.string().optional() })
export type JsonValidConfig = z.infer<typeof jsonValidConfig>

function isJsonValidValue(value: Json | null): { valid: boolean; reason?: string } {
  if (typeof value === 'string') {
    try {
      JSON.parse(value)
      return { valid: true }
    } catch {
      return { valid: false, reason: 'string is not parseable JSON' }
    }
  }
  const structured = value !== null && typeof value === 'object'
  return structured ? { valid: true } : { valid: false, reason: 'value is not an object' }
}

export const jsonValid: ScorerDefinition<JsonValidConfig> = {
  scorerKey: 'json_valid',
  labelKey: `${I18N}.json_valid`,
  group: 'structured',
  kind: 'deterministic',
  configSchema: jsonValidConfig,
  fields: [{ name: 'path', kind: 'text', labelKey: `${I18N}.field.path`, hintKey: `${I18N}.field.path.hint` }],
  needsExpected: () => false,
  score: (run, _expected, config) => {
    if (hasWildcardPath(config.path)) {
      const matches = resolvePathAll(run.output, config.path)
      if (matches.length === 0) {
        return verdict(false, 0, { reason: 'no values matched path', matched: 0, total: 0 })
      }
      const matchedCount = matches.filter((match) => isJsonValidValue(match.value).valid).length
      const passed = matchedCount === matches.length
      return verdict(
        passed,
        matchedCount / matches.length,
        passed ? undefined : { reason: 'one or more values are not valid JSON', matched: matchedCount, total: matches.length },
      )
    }
    const check = isJsonValidValue(resolvePath(run.output, config.path))
    return verdict(check.valid, check.valid ? 1 : 0, check.valid ? undefined : { reason: check.reason ?? 'value is not an object' })
  },
}

const jsonSchemaConfig = baseConfigSchema.extend({
  schema: z.string().min(1),
  path: z.string().optional(),
})
export type JsonSchemaConfig = z.infer<typeof jsonSchemaConfig>

/**
 * Structural validation against a JSON Schema subset (type / required / properties).
 * Deliberately not a full JSON Schema engine: a new validator dependency for the
 * gate tier would widen the trusted surface, and the shapes agents emit are
 * already constrained by their registered output schema.
 */
export const jsonSchema: ScorerDefinition<JsonSchemaConfig> = {
  scorerKey: 'json_schema',
  labelKey: `${I18N}.json_schema`,
  group: 'structured',
  kind: 'deterministic',
  configSchema: jsonSchemaConfig,
  fields: [
    {
      name: 'schema',
      kind: 'json',
      labelKey: `${I18N}.json_schema.field.schema`,
      hintKey: `${I18N}.json_schema.field.schema.hint`,
      required: true,
    },
    { name: 'path', kind: 'text', labelKey: `${I18N}.field.path`, hintKey: `${I18N}.field.path.hint` },
  ],
  needsExpected: () => false,
  score: (run, _expected, config) => {
    let parsed: Record<string, Json>
    try {
      parsed = JSON.parse(config.schema) as Record<string, Json>
    } catch {
      return skipped(SKIP_REASON.invalidConfig, { reason: 'schema is not valid JSON' })
    }
    if (hasWildcardPath(config.path)) {
      const matches = resolvePathAll(run.output, config.path)
      if (matches.length === 0) {
        return verdict(false, 0, { problems: ['no values matched path'], matched: 0, total: 0 })
      }
      const problems: string[] = []
      let matchedCount = 0
      for (const match of matches) {
        const itemProblems = validateAgainstSchema(match.value, parsed, match.concretePath)
        if (itemProblems.length === 0) {
          matchedCount += 1
        } else {
          problems.push(...itemProblems)
        }
      }
      const passed = matchedCount === matches.length
      return verdict(
        passed,
        matchedCount / matches.length,
        problems.length ? { problems, matched: matchedCount, total: matches.length } : undefined,
      )
    }
    const value = resolvePath(run.output, config.path)
    const problems = validateAgainstSchema(value, parsed, '')
    return verdict(problems.length === 0, problems.length === 0 ? 1 : 0, problems.length ? { problems } : undefined)
  },
}

function validateAgainstSchema(value: Json | null, schema: Record<string, Json>, path: string): string[] {
  const problems: string[] = []
  const label = path || '.'
  const expectedType = typeof schema.type === 'string' ? schema.type : null

  if (expectedType) {
    const actualType = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value
    const normalized = actualType === 'number' && expectedType === 'integer' ? 'integer' : actualType
    if (normalized !== expectedType) problems.push(`${label}: expected ${expectedType}, got ${actualType}`)
  }

  if (Array.isArray(schema.required) && value !== null && typeof value === 'object' && !Array.isArray(value)) {
    for (const key of schema.required as Json[]) {
      if (typeof key === 'string' && !(key in (value as Record<string, Json>))) {
        problems.push(`${label}: missing required "${key}"`)
      }
    }
  }

  const properties = schema.properties
  if (properties && typeof properties === 'object' && value !== null && typeof value === 'object') {
    for (const [key, childSchema] of Object.entries(properties as Record<string, Json>)) {
      const child = (value as Record<string, Json>)[key]
      if (child === undefined) continue
      if (childSchema && typeof childSchema === 'object' && !Array.isArray(childSchema)) {
        problems.push(
          ...validateAgainstSchema(child, childSchema as Record<string, Json>, path ? `${path}.${key}` : key),
        )
      }
    }
  }

  return problems
}

const jsonMatchConfig = baseConfigSchema.extend({
  value: z.string().optional(),
  path: z.string().optional(),
  mode: z.enum(['exact', 'subset']).default('subset'),
  ignore: z.array(z.string()).default([]),
  source: sourceSchema,
})
export type JsonMatchConfig = z.infer<typeof jsonMatchConfig>

/**
 * Defaults to `mode: 'subset'` — an eval case's expected payload rarely enumerates
 * every field, and exact equality would make the correction flywheel useless.
 */
export const jsonMatch: ScorerDefinition<JsonMatchConfig> = {
  scorerKey: 'json_match',
  labelKey: `${I18N}.json_match`,
  group: 'structured',
  kind: 'deterministic',
  configSchema: jsonMatchConfig,
  fields: [
    {
      name: 'source',
      kind: 'select',
      labelKey: `${I18N}.field.source`,
      hintKey: `${I18N}.field.source.hint`,
      default: 'expected',
      options: [
        { value: 'expected', labelKey: `${I18N}.source.expected` },
        { value: 'config', labelKey: `${I18N}.source.config` },
      ],
    },
    { name: 'value', kind: 'json', labelKey: `${I18N}.json_match.field.value`, hintKey: `${I18N}.field.value.hint` },
    { name: 'path', kind: 'text', labelKey: `${I18N}.field.path`, hintKey: `${I18N}.field.path.hint` },
    {
      name: 'mode',
      kind: 'select',
      labelKey: `${I18N}.json_match.field.mode`,
      default: 'subset',
      options: [
        { value: 'subset', labelKey: `${I18N}.mode.subset` },
        { value: 'exact', labelKey: `${I18N}.mode.exact` },
      ],
    },
    { name: 'ignore', kind: 'string-list', labelKey: `${I18N}.json_match.field.ignore`, hintKey: `${I18N}.json_match.field.ignore.hint` },
  ],
  needsExpected: (config) => config.source === 'expected',
  score: (run, expected, config) => {
    let target: Json | null
    if (config.source === 'config') {
      if (!config.value) return skipped(SKIP_REASON.invalidConfig, { reason: 'no comparison value' })
      try {
        target = JSON.parse(config.value) as Json
      } catch {
        return skipped(SKIP_REASON.invalidConfig, { reason: 'value is not valid JSON' })
      }
    } else {
      if (expected === null) return skipped(SKIP_REASON.noExpected)
      target = resolvePath(expected, config.path)
    }

    const actual = resolvePath(run.output, config.path)

    if (config.mode === 'exact') {
      const matched = jsonEquals(actual, target)
      return verdict(
        matched,
        matched ? 1 : 0,
        matched
          ? undefined
          : {
              reason: 'values differ',
              expected: summarizeJsonValue(target),
              actual: summarizeJsonValue(actual),
            },
      )
    }

    const { matched, mismatches, mismatchDetails, mismatchedLeaves, comparedLeaves } = jsonSubsetMatch(
      actual,
      target,
      config.ignore,
    )
    return {
      passed: matched,
      // Denominator is what was actually COMPARED, not the target's leaf count:
      // arrays compare as one unit and ignored paths are not compared at all.
      score: subsetScore(mismatchedLeaves, comparedLeaves),
      // `mismatches` (paths only) is kept for callers that already read it;
      // `diff` adds the expected/actual pair so a failure is diagnosable without
      // opening the trace and re-deriving the golden value by hand.
      evidence: mismatches.length ? { mismatches, ...diffEvidence(mismatchDetails) } : undefined,
    }
  },
}

/** Evidence is stored per result, so the diff is capped — and says so when cut. */
const MAX_DIFF_ENTRIES = 25

function diffEvidence(details: JsonMismatch[]): Record<string, Json> {
  const diff = details.slice(0, MAX_DIFF_ENTRIES) as unknown as Json
  const omitted = details.length - MAX_DIFF_ENTRIES
  return omitted > 0 ? { diff, diffOmitted: omitted } : { diff }
}

const jsonPathCompareConfig = baseConfigSchema.extend({
  path: z.string().min(1),
  operator: z.enum(['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'in', 'contains']),
  value: z.string(),
})
export type JsonPathCompareConfig = z.infer<typeof jsonPathCompareConfig>

export const jsonPathCompare: ScorerDefinition<JsonPathCompareConfig> = {
  scorerKey: 'json_path_compare',
  labelKey: `${I18N}.json_path_compare`,
  group: 'structured',
  kind: 'deterministic',
  configSchema: jsonPathCompareConfig,
  fields: [
    {
      name: 'path',
      kind: 'text',
      labelKey: `${I18N}.field.path`,
      hintKey: `${I18N}.field.path.hint`,
      required: true,
    },
    {
      name: 'operator',
      kind: 'select',
      labelKey: `${I18N}.json_path_compare.field.operator`,
      required: true,
      options: (['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'in', 'contains'] as const).map((op) => ({
        value: op,
        labelKey: `${I18N}.operator.${op}`,
      })),
    },
    {
      name: 'value',
      kind: 'text',
      labelKey: `${I18N}.json_path_compare.field.value`,
      hintKey: `${I18N}.json_path_compare.field.value.hint`,
      required: true,
    },
  ],
  needsExpected: () => false,
  score: (run, _expected, config) => {
    if (hasWildcardPath(config.path)) {
      const matches = resolvePathAll(run.output, config.path)
      const actualValues = matches.map((match) => match.value)
      if (config.operator === 'contains') {
        const passed = matches.some((match) =>
          Array.isArray(match.value)
            ? match.value.some((item) => String(item) === config.value)
            : String(match.value) === config.value,
        )
        return verdict(passed, passed ? 1 : 0, {
          actual: actualValues,
          operator: config.operator,
          value: config.value,
        })
      }
      if (matches.length === 0) {
        return verdict(false, 0, { actual: [], operator: config.operator, value: config.value })
      }
      const matchedCount = matches.filter((match) => applyOperator(match.value, config.operator, config.value)).length
      const passed = matchedCount === matches.length
      return verdict(passed, matchedCount / matches.length, {
        actual: actualValues,
        operator: config.operator,
        value: config.value,
        matched: matchedCount,
        total: matches.length,
      })
    }
    const actual = resolvePath(run.output, config.path)
    const passed = applyOperator(actual, config.operator, config.value)
    return verdict(passed, passed ? 1 : 0, { actual, operator: config.operator, value: config.value })
  },
}

function applyOperator(actual: Json | null, operator: JsonPathCompareConfig['operator'], raw: string): boolean {
  if (operator === 'in') {
    const options = raw.split(',').map((item) => item.trim())
    return options.includes(String(actual))
  }
  if (operator === 'contains') {
    if (Array.isArray(actual)) return actual.some((item) => String(item) === raw)
    return String(actual ?? '').includes(raw)
  }
  if (operator === 'eq') return String(actual) === raw
  if (operator === 'ne') return String(actual) !== raw

  const left = typeof actual === 'number' ? actual : Number(actual)
  const right = Number(raw)
  if (!Number.isFinite(left) || !Number.isFinite(right)) return false
  if (operator === 'gt') return left > right
  if (operator === 'gte') return left >= right
  if (operator === 'lt') return left < right
  return left <= right
}

const listRecallConfig = baseConfigSchema.extend({
  source: sourceSchema,
  value: z.string().optional(),
  path: z.string().optional(),
  keyField: z.string().optional(),
  caseInsensitive: z.boolean().default(false),
  minRecall: z.number().min(0).max(1).default(1),
})
export type ListRecallConfig = z.infer<typeof listRecallConfig>

function listValuesEqual(left: Json | null, right: Json | null, caseInsensitive: boolean): boolean {
  if (caseInsensitive && typeof left === 'string' && typeof right === 'string') {
    return left.toLowerCase() === right.toLowerCase()
  }
  return jsonEquals(left, right)
}

function listItemMatches(
  actualItem: Json | null,
  expectedItem: Json | null,
  keyField: string | undefined,
  caseInsensitive: boolean,
): boolean {
  if (keyField) {
    const actualMatches = resolvePathAll(actualItem, keyField)
    const expectedMatches = resolvePathAll(expectedItem, keyField)
    if (!actualMatches.length || !expectedMatches.length) return false
    if (!hasWildcardPath(keyField)) {
      return listValuesEqual(actualMatches[0]?.value ?? null, expectedMatches[0]?.value ?? null, caseInsensitive)
    }
    return (
      actualMatches.length === expectedMatches.length &&
      actualMatches.every((match, index) =>
        listValuesEqual(match.value, expectedMatches[index]?.value ?? null, caseInsensitive),
      )
    )
  }
  if (expectedItem !== null && typeof expectedItem === 'object' && !Array.isArray(expectedItem)) {
    return jsonSubsetMatch(actualItem, expectedItem).matched
  }
  return listValuesEqual(actualItem, expectedItem, caseInsensitive)
}

export const listRecall: ScorerDefinition<ListRecallConfig> = {
  scorerKey: 'list_recall',
  labelKey: `${I18N}.list_recall`,
  group: 'structured',
  kind: 'deterministic',
  configSchema: listRecallConfig,
  fields: [
    {
      name: 'source',
      kind: 'select',
      labelKey: `${I18N}.field.source`,
      hintKey: `${I18N}.field.source.hint`,
      default: 'expected',
      options: [
        { value: 'expected', labelKey: `${I18N}.source.expected` },
        { value: 'config', labelKey: `${I18N}.source.config` },
      ],
    },
    {
      name: 'value',
      kind: 'json',
      labelKey: `${I18N}.list_recall.field.value`,
      hintKey: `${I18N}.list_recall.field.value.hint`,
    },
    { name: 'path', kind: 'text', labelKey: `${I18N}.field.path`, hintKey: `${I18N}.field.path.hint` },
    {
      name: 'keyField',
      kind: 'text',
      labelKey: `${I18N}.list_recall.field.keyField`,
      hintKey: `${I18N}.list_recall.field.keyField.hint`,
    },
    { name: 'caseInsensitive', kind: 'boolean', labelKey: `${I18N}.field.caseInsensitive`, default: false },
    {
      name: 'minRecall',
      kind: 'slider',
      labelKey: `${I18N}.list_recall.field.minRecall`,
      hintKey: `${I18N}.list_recall.field.minRecall.hint`,
      min: 0,
      max: 1,
      step: 0.05,
      default: 1,
    },
  ],
  needsExpected: (config) => config.source === 'expected',
  score: (run, expected, config) => {
    let expectedList: Array<Json | null>
    if (config.source === 'config') {
      if (!config.value) return skipped(SKIP_REASON.invalidConfig, { reason: 'no comparison value' })
      let parsed: unknown
      try {
        parsed = JSON.parse(config.value)
      } catch {
        return skipped(SKIP_REASON.invalidConfig, { reason: 'value is not valid JSON' })
      }
      if (!Array.isArray(parsed)) {
        return skipped(SKIP_REASON.invalidConfig, { reason: 'value must be a JSON array' })
      }
      expectedList = parsed as Array<Json | null>
    } else {
      if (expected === null) return skipped(SKIP_REASON.noExpected)
      if (hasWildcardPath(config.path)) {
        if (!wildcardPrefixHasArray(expected, config.path)) {
          return skipped(SKIP_REASON.invalidConfig, { reason: 'expected path did not resolve to an array' })
        }
        expectedList = resolvePathAll(expected, config.path).map((match) => match.value)
      } else {
        const rawExpected = resolvePath(expected, config.path)
        if (!Array.isArray(rawExpected)) {
          return skipped(SKIP_REASON.invalidConfig, { reason: 'expected path did not resolve to an array' })
        }
        expectedList = rawExpected
      }
    }

    if (expectedList.length === 0) {
      return verdict(true, 1, {
        recall: 1,
        minRecall: config.minRecall,
        matched: 0,
        total: 0,
        missing: [],
      })
    }

    const actualList: Array<Json | null> = hasWildcardPath(config.path)
      ? resolvePathAll(run.output, config.path).map((match) => match.value)
      : (() => {
          const rawActual = resolvePath(run.output, config.path)
          return Array.isArray(rawActual) ? rawActual : []
        })()

    const keyField = config.keyField?.trim() || undefined
    const missingItems: Array<Json | null> = []
    let matchedCount = 0

    for (const expItem of expectedList) {
      const found = actualList.some((actItem) =>
        listItemMatches(actItem, expItem, keyField, config.caseInsensitive),
      )
      if (found) {
        matchedCount += 1
      } else {
        missingItems.push(expItem)
      }
    }

    const recall = matchedCount / expectedList.length
    const passed = recall >= config.minRecall
    return verdict(passed, recall, {
      recall,
      minRecall: config.minRecall,
      matched: matchedCount,
      total: expectedList.length,
      missing: missingItems.slice(0, MAX_DIFF_ENTRIES).map(summarizeJsonValue),
      ...(missingItems.length > MAX_DIFF_ENTRIES ? { missingOmitted: missingItems.length - MAX_DIFF_ENTRIES } : {}),
    })
  },
}

export const structuredScorers = [jsonValid, jsonSchema, jsonMatch, jsonPathCompare, listRecall] as const
