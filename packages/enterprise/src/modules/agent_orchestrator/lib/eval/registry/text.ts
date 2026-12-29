import { z } from 'zod'
import { testLinearRegex } from '@open-mercato/shared/lib/regex/linear'
import type { Json, ScorerDefinition, ScorerVerdict } from '../types'
import { SKIP_REASON, skipped } from '../types'
import {
  MAX_EVAL_PATTERN_LENGTH,
  baseConfigSchema,
  hasWildcardPath,
  resolvePath,
  resolvePathAll,
  sourceSchema,
  summarizeJsonValue,
  toText,
  verdict,
} from './shared'

const I18N = 'agent_orchestrator.evalAssertions.scorer'

/**
 * Shared config for the text family. `source` decides where the comparison target
 * comes from: the eval case's `expected` (offline only) or the assertion's own
 * `value` (works on both planes — the only mode available online).
 */
const textConfig = baseConfigSchema.extend({
  value: z.string().optional(),
  path: z.string().optional(),
  caseInsensitive: z.boolean().default(false),
  source: sourceSchema,
})
export type TextConfig = z.infer<typeof textConfig>

const textFields = (valueLabel: string) =>
  [
    {
      name: 'source',
      kind: 'select' as const,
      labelKey: `${I18N}.field.source`,
      hintKey: `${I18N}.field.source.hint`,
      default: 'expected',
      options: [
        { value: 'expected', labelKey: `${I18N}.source.expected` },
        { value: 'config', labelKey: `${I18N}.source.config` },
      ],
    },
    { name: 'value', kind: 'text' as const, labelKey: valueLabel, hintKey: `${I18N}.field.value.hint` },
    { name: 'path', kind: 'text' as const, labelKey: `${I18N}.field.path`, hintKey: `${I18N}.field.path.hint` },
    { name: 'caseInsensitive', kind: 'boolean' as const, labelKey: `${I18N}.field.caseInsensitive`, default: false },
  ] as const

function resolveTarget(expected: Json | null, config: TextConfig): { target: string | null; skip: boolean } {
  if (config.source === 'config') return { target: config.value ?? null, skip: false }
  if (expected === null) return { target: null, skip: true }
  return { target: toText(resolvePath(expected, config.path)), skip: false }
}

function normalize(value: string, caseInsensitive: boolean): string {
  return caseInsensitive ? value.toLowerCase() : value
}

function textScorer(
  scorerKey: string,
  valueLabel: string,
  compare: (actual: string, target: string) => boolean,
  wildcardMode: 'any' | 'all' = 'all',
): ScorerDefinition<TextConfig> {
  return {
    scorerKey,
    labelKey: `${I18N}.${scorerKey}`,
    group: 'text',
    kind: 'deterministic',
    configSchema: textConfig,
    fields: textFields(valueLabel),
    needsExpected: (config) => config.source === 'expected',
    score: (run, expected, config): ScorerVerdict => {
      const { target, skip } = resolveTarget(expected, config)
      if (skip) return skipped(SKIP_REASON.noExpected)
      if (target === null) return skipped(SKIP_REASON.invalidConfig, { reason: 'no comparison value' })

      if (config.source === 'config' && hasWildcardPath(config.path)) {
        const matches = resolvePathAll(run.output, config.path)
        const actualValues = matches.map((match) => match.value)
        const normalizedTarget = normalize(target, config.caseInsensitive)

        if (wildcardMode === 'any') {
          const passed = matches.some((match) =>
            compare(normalize(toText(match.value), config.caseInsensitive), normalizedTarget),
          )
          return verdict(passed, passed ? 1 : 0, { actual: actualValues, target })
        }

        if (matches.length === 0) {
          return verdict(false, 0, { actual: [], target, matched: 0, total: 0 })
        }

        const matchedCount = matches.filter((match) =>
          compare(normalize(toText(match.value), config.caseInsensitive), normalizedTarget),
        ).length
        const passed = matchedCount === matches.length
        return verdict(passed, matchedCount / matches.length, {
          actual: actualValues,
          target,
          matched: matchedCount,
          total: matches.length,
        })
      }

      const actual = toText(resolvePath(run.output, config.path))
      const passed = compare(
        normalize(actual, config.caseInsensitive),
        normalize(target, config.caseInsensitive),
      )
      return verdict(passed, passed ? 1 : 0, { actual, target })
    },
  }
}

export const equals = textScorer('equals', `${I18N}.equals.field.value`, (actual, target) => actual === target, 'all')

export const contains = textScorer(
  'contains',
  `${I18N}.contains.field.value`,
  (actual, target) => actual.includes(target),
  'any',
)

export const startsWith = textScorer(
  'starts_with',
  `${I18N}.starts_with.field.value`,
  (actual, target) => actual.startsWith(target),
  'all',
)

const regexConfig = baseConfigSchema.extend({
  pattern: z.string().min(1).superRefine((pattern, ctx) => {
    if (pattern.length > MAX_EVAL_PATTERN_LENGTH) {
      ctx.addIssue({ code: 'too_big', origin: 'string', maximum: MAX_EVAL_PATTERN_LENGTH, inclusive: true })
    }
  }),
  path: z.string().optional(),
  caseInsensitive: z.boolean().default(false),
})
export type RegexConfig = z.infer<typeof regexConfig>

export const regex: ScorerDefinition<RegexConfig> = {
  scorerKey: 'regex',
  labelKey: `${I18N}.regex`,
  group: 'text',
  kind: 'deterministic',
  configSchema: regexConfig,
  fields: [
    {
      name: 'pattern',
      kind: 'text',
      labelKey: `${I18N}.regex.field.pattern`,
      hintKey: `${I18N}.regex.field.pattern.hint`,
      required: true,
      maxLength: MAX_EVAL_PATTERN_LENGTH,
    },
    { name: 'path', kind: 'text', labelKey: `${I18N}.field.path`, hintKey: `${I18N}.field.path.hint` },
    { name: 'caseInsensitive', kind: 'boolean', labelKey: `${I18N}.field.caseInsensitive`, default: false },
  ],
  needsExpected: () => false,
  score: (run, _expected, config) => {
    if (!config.pattern) return skipped(SKIP_REASON.invalidConfig)
    const flags = config.caseInsensitive ? '(?i)' : ''
    const compiledPattern = `${flags}${config.pattern}`
    const maxPatternLength = MAX_EVAL_PATTERN_LENGTH + flags.length

    if (hasWildcardPath(config.path)) {
      const matches = resolvePathAll(run.output, config.path)
      if (matches.length === 0) {
        const validation = testLinearRegex(compiledPattern, '', { maxPatternLength })
        if (!validation.ok) {
          return skipped(SKIP_REASON.invalidConfig, { pattern: config.pattern, reason: validation.reason })
        }
        return verdict(false, 0, { pattern: config.pattern, matched: 0, total: 0 })
      }
      let matchedCount = 0
      for (const match of matches) {
        const result = testLinearRegex(compiledPattern, toText(match.value), { maxPatternLength })
        if (!result.ok) {
          return skipped(SKIP_REASON.invalidConfig, { pattern: config.pattern, reason: result.reason })
        }
        if (result.matched) matchedCount += 1
      }
      const passed = matchedCount === matches.length
      return verdict(passed, matchedCount / matches.length, {
        pattern: config.pattern,
        matched: matchedCount,
        total: matches.length,
      })
    }

    const actual = toText(resolvePath(run.output, config.path))
    const result = testLinearRegex(compiledPattern, actual, { maxPatternLength })
    if (!result.ok) {
      return skipped(SKIP_REASON.invalidConfig, { pattern: config.pattern, reason: result.reason })
    }
    const matched = result.matched
    return verdict(matched, matched ? 1 : 0, { pattern: config.pattern })
  },
}

const MAX_MISSING_QUOTES = 25

const inputQuoteMatchConfig = baseConfigSchema.extend({
  path: z.string().min(1),
  inputPath: z.string().optional(),
  normalizeWhitespace: z.boolean().default(true),
  caseInsensitive: z.boolean().default(true),
  minMatchRatio: z.number().min(0).max(1).default(1),
  allowEmpty: z.boolean().default(false),
})
export type InputQuoteMatchConfig = z.infer<typeof inputQuoteMatchConfig>

function collectStringLeaves(value: Json | null, out: string[]): void {
  if (typeof value === 'string') {
    if (value.length > 0) out.push(value)
    return
  }
  if (value === null || typeof value !== 'object') return
  if (Array.isArray(value)) {
    for (const item of value) collectStringLeaves(item ?? null, out)
    return
  }
  for (const child of Object.values(value)) {
    collectStringLeaves(child ?? null, out)
  }
}

function collectNonEmptyQuotes(value: Json | null, out: string[]): void {
  if (typeof value === 'string') {
    if (value.trim().length > 0) out.push(value)
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) collectNonEmptyQuotes(item ?? null, out)
  }
}

function normalizeQuoteText(value: string, normalizeWhitespace: boolean, caseInsensitive: boolean): string {
  const spaced = normalizeWhitespace ? value.replace(/\s+/g, ' ').trim() : value
  return caseInsensitive ? spaced.toLowerCase() : spaced
}

export const inputQuoteMatch: ScorerDefinition<InputQuoteMatchConfig> = {
  scorerKey: 'input_quote_match',
  labelKey: `${I18N}.input_quote_match`,
  group: 'text',
  kind: 'deterministic',
  configSchema: inputQuoteMatchConfig,
  fields: [
    {
      name: 'path',
      kind: 'text',
      labelKey: `${I18N}.field.path`,
      hintKey: `${I18N}.input_quote_match.field.path.hint`,
      required: true,
    },
    {
      name: 'inputPath',
      kind: 'text',
      labelKey: `${I18N}.input_quote_match.field.inputPath`,
      hintKey: `${I18N}.input_quote_match.field.inputPath.hint`,
    },
    {
      name: 'normalizeWhitespace',
      kind: 'boolean',
      labelKey: `${I18N}.input_quote_match.field.normalizeWhitespace`,
      hintKey: `${I18N}.input_quote_match.field.normalizeWhitespace.hint`,
      default: true,
    },
    { name: 'caseInsensitive', kind: 'boolean', labelKey: `${I18N}.field.caseInsensitive`, default: true },
    {
      name: 'minMatchRatio',
      kind: 'slider',
      labelKey: `${I18N}.input_quote_match.field.minMatchRatio`,
      hintKey: `${I18N}.input_quote_match.field.minMatchRatio.hint`,
      min: 0,
      max: 1,
      step: 0.05,
      default: 1,
    },
    {
      name: 'allowEmpty',
      kind: 'boolean',
      labelKey: `${I18N}.input_quote_match.field.allowEmpty`,
      hintKey: `${I18N}.input_quote_match.field.allowEmpty.hint`,
      default: false,
    },
  ],
  needsExpected: () => false,
  score: (run, _expected, config) => {
    if (run.input === null || run.input === undefined) {
      return skipped(SKIP_REASON.notApplicable, { reason: 'no_input' })
    }

    const inputPath = config.inputPath?.trim() || undefined
    const inputSources = inputPath
      ? resolvePathAll(run.input, inputPath).map((match) => match.value)
      : [run.input]

    const rawCorpusStrings: string[] = []
    for (const source of inputSources) {
      collectStringLeaves(source, rawCorpusStrings)
    }
    if (rawCorpusStrings.length === 0) {
      for (const source of inputSources) {
        const fallback = toText(source)
        if (fallback.length > 0) rawCorpusStrings.push(fallback)
      }
    }

    const quotes: string[] = []
    for (const match of resolvePathAll(run.output, config.path)) {
      collectNonEmptyQuotes(match.value, quotes)
    }

    if (quotes.length === 0) {
      return config.allowEmpty
        ? verdict(true, 1, {
            matched: 0,
            total: 0,
            ratio: 1,
            minMatchRatio: config.minMatchRatio,
            missingQuotes: [],
          })
        : skipped(SKIP_REASON.notApplicable, { reason: 'no_quotes_found' })
    }

    const normalizedLeaves = rawCorpusStrings.map((entry) =>
      normalizeQuoteText(entry, config.normalizeWhitespace, config.caseInsensitive),
    )
    const normalizedJoined = normalizeQuoteText(
      rawCorpusStrings.join('\n'),
      config.normalizeWhitespace,
      config.caseInsensitive,
    )

    const missing: string[] = []
    let matchedCount = 0
    for (const quote of quotes) {
      const normalizedQuote = normalizeQuoteText(quote, config.normalizeWhitespace, config.caseInsensitive)
      const matched =
        normalizedLeaves.some((leaf) => leaf.includes(normalizedQuote)) ||
        normalizedJoined.includes(normalizedQuote)
      if (matched) {
        matchedCount += 1
      } else {
        missing.push(quote)
      }
    }

    const ratio = matchedCount / quotes.length
    const passed = ratio >= config.minMatchRatio
    return verdict(passed, ratio, {
      matched: matchedCount,
      total: quotes.length,
      ratio,
      minMatchRatio: config.minMatchRatio,
      missingQuotes: missing.slice(0, MAX_MISSING_QUOTES).map(summarizeJsonValue),
      ...(missing.length > MAX_MISSING_QUOTES ? { missingOmitted: missing.length - MAX_MISSING_QUOTES } : {}),
    })
  },
}

export const textScorers = [equals, contains, regex, startsWith, inputQuoteMatch] as const
