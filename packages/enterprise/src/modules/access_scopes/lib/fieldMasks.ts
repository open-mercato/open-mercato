export type AccessScopeMaskRule =
  | { kind: 'keep_last'; count: number }
  | { kind: 'fixed'; text: string }
  | { kind: 'regex'; pattern: string; replacement: string }

export type AccessScopeMaskRuleIssue =
  | 'invalid_kind'
  | 'invalid_count'
  | 'text_too_long'
  | 'pattern_empty'
  | 'pattern_too_long'
  | 'replacement_too_long'
  | 'pattern_invalid'
  | 'pattern_unsafe'

export const ACCESS_SCOPE_DEFAULT_MASK = '••••'
export const ACCESS_SCOPE_MASK_KEEP_LAST_MAX = 8
export const ACCESS_SCOPE_MASK_FIXED_TEXT_MAX = 64
export const ACCESS_SCOPE_MASK_PATTERN_MAX = 200
export const ACCESS_SCOPE_MASK_REPLACEMENT_MAX = 64
export const ACCESS_SCOPE_MASK_REGEX_INPUT_MAX = 256
export const ACCESS_SCOPE_MASK_BOUNDED_REPEAT_MAX = 32
export const ACCESS_SCOPE_MASK_VARIABLE_REPEAT_MAX = 1
export const ACCESS_SCOPE_MASK_OPTIONAL_MAX = 4
export const ACCESS_SCOPE_MASK_ALTERNATION_MAX = 4

const QUANTIFIER_START = new Set(['*', '+', '?', '{'])
const BACKREFERENCE_PATTERN = /\\(?:[1-9]|k<)/

type GroupFrame = { hasQuantifier: boolean; hasAlternation: boolean }

function readBoundedRepeat(pattern: string, start: number): { end: number; unbounded: boolean; min: number; max: number } | null {
  const match = /^\{(\d+)(,(\d*))?\}/.exec(pattern.slice(start))
  if (!match) return null
  const min = Number(match[1])
  const unbounded = match[2] !== undefined && match[3] === ''
  const max = match[2] === undefined ? min : unbounded ? Number.POSITIVE_INFINITY : Number(match[3])
  return { end: start + match[0].length - 1, unbounded, min, max: Math.max(min, max) }
}

/**
 * Static guard against catastrophic backtracking: rejects backreferences, quantified groups that
 * contain a quantifier (optional ones included) or an alternation (`(a+)+`, `(a?){24}`, `(a|ab)*`), bounded repeats above the cap, more
 * than one variable-length repeat (`*`, `+`, `{n,}`, `{n,m}` with m > n, as in `\d*\d*x`) and more
 * than a few optional `?` tokens. Inputs are also capped at `ACCESS_SCOPE_MASK_REGEX_INPUT_MAX`
 * characters before matching.
 */
export function isMaskPatternSafe(pattern: string): boolean {
  if (BACKREFERENCE_PATTERN.test(pattern)) return false
  const stack: GroupFrame[] = []
  let lastClosedGroup: GroupFrame | null = null
  let inClass = false
  let variableRepeats = 0
  let optionals = 0
  let alternations = 0
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index]
    if (character === '\\') {
      index += 1
      lastClosedGroup = null
      continue
    }
    if (inClass) {
      if (character === ']') inClass = false
      continue
    }
    if (character === '[') {
      inClass = true
      lastClosedGroup = null
      continue
    }
    if (character === '(') {
      stack.push({ hasQuantifier: false, hasAlternation: false })
      if (pattern[index + 1] === '?') index += 1
      lastClosedGroup = null
      continue
    }
    if (character === ')') {
      const frame = stack.pop()
      if (!frame) return false
      const parent = stack[stack.length - 1]
      if (parent) {
        parent.hasQuantifier ||= frame.hasQuantifier
        parent.hasAlternation ||= frame.hasAlternation
      }
      lastClosedGroup = frame
      continue
    }
    if (character === '|') {
      alternations += 1
      if (alternations > ACCESS_SCOPE_MASK_ALTERNATION_MAX) return false
      const frame = stack[stack.length - 1]
      if (frame) frame.hasAlternation = true
      lastClosedGroup = null
      continue
    }
    if (QUANTIFIER_START.has(character)) {
      let repeats = character !== '?'
      let variable = character === '*' || character === '+'
      if (character === '{') {
        const bounded = readBoundedRepeat(pattern, index)
        if (!bounded) {
          lastClosedGroup = null
          continue
        }
        if (bounded.max > ACCESS_SCOPE_MASK_BOUNDED_REPEAT_MAX) return false
        repeats = bounded.max > 1
        variable = bounded.max > bounded.min
        index = bounded.end
      }
      if (character === '?') optionals += 1
      else if (variable) variableRepeats += 1
      if (variableRepeats > ACCESS_SCOPE_MASK_VARIABLE_REPEAT_MAX || optionals > ACCESS_SCOPE_MASK_OPTIONAL_MAX) return false
      if (pattern[index + 1] === '?' || pattern[index + 1] === '+') index += 1
      if (repeats && lastClosedGroup && (lastClosedGroup.hasQuantifier || lastClosedGroup.hasAlternation)) return false
      const frame = stack[stack.length - 1]
      if (frame) frame.hasQuantifier = true
      lastClosedGroup = null
      continue
    }
    lastClosedGroup = null
  }
  return stack.length === 0 && !inClass
}

export function validateMaskRule(rule: unknown): AccessScopeMaskRuleIssue | null {
  if (!rule || typeof rule !== 'object') return 'invalid_kind'
  const candidate = rule as { kind?: unknown; count?: unknown; text?: unknown; pattern?: unknown; replacement?: unknown }
  if (candidate.kind === 'keep_last') {
    const count = candidate.count
    if (typeof count !== 'number' || !Number.isInteger(count) || count < 1 || count > ACCESS_SCOPE_MASK_KEEP_LAST_MAX) {
      return 'invalid_count'
    }
    return null
  }
  if (candidate.kind === 'fixed') {
    if (typeof candidate.text !== 'string' || candidate.text.length > ACCESS_SCOPE_MASK_FIXED_TEXT_MAX) return 'text_too_long'
    return null
  }
  if (candidate.kind === 'regex') {
    if (typeof candidate.pattern !== 'string' || candidate.pattern.length === 0) return 'pattern_empty'
    if (candidate.pattern.length > ACCESS_SCOPE_MASK_PATTERN_MAX) return 'pattern_too_long'
    if (typeof candidate.replacement !== 'string' || candidate.replacement.length > ACCESS_SCOPE_MASK_REPLACEMENT_MAX) {
      return 'replacement_too_long'
    }
    try {
      new RegExp(candidate.pattern, 'g')
    } catch {
      return 'pattern_invalid'
    }
    return isMaskPatternSafe(candidate.pattern) ? null : 'pattern_unsafe'
  }
  return 'invalid_kind'
}

function stringifyMaskInput(value: unknown): string | null {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString()
  return null
}

/**
 * Produces the masked form of a value. Deterministic for a given rule and value; `keep_last` and
 * the default mask use a constant-width prefix so the original length is never disclosed, and a
 * value not longer than twice the kept suffix shows no characters at all. A regex rule that leaves
 * the value unchanged (no match) falls back to the default mask so the plain value never shows.
 */
export function applyMaskRule(rule: AccessScopeMaskRule | null | undefined, value: unknown): string {
  if (!rule) return ACCESS_SCOPE_DEFAULT_MASK
  if (rule.kind === 'fixed') return rule.text
  const text = stringifyMaskInput(value)
  if (rule.kind === 'keep_last') {
    if (text === null || text.length <= rule.count * 2) return ACCESS_SCOPE_DEFAULT_MASK
    return `${ACCESS_SCOPE_DEFAULT_MASK}${text.slice(-rule.count)}`
  }
  if (text === null || text.length > ACCESS_SCOPE_MASK_REGEX_INPUT_MAX || validateMaskRule(rule) !== null) {
    return ACCESS_SCOPE_DEFAULT_MASK
  }
  const masked = text.replace(new RegExp(rule.pattern, 'g'), rule.replacement)
  return masked === text ? ACCESS_SCOPE_DEFAULT_MASK : masked
}

export function readMaskRule(value: unknown): AccessScopeMaskRule | null {
  if (value === null || value === undefined) return null
  if (validateMaskRule(value) !== null) return null
  const candidate = value as AccessScopeMaskRule
  if (candidate.kind === 'keep_last') return { kind: 'keep_last', count: candidate.count }
  if (candidate.kind === 'fixed') return { kind: 'fixed', text: candidate.text }
  return { kind: 'regex', pattern: candidate.pattern, replacement: candidate.replacement }
}
