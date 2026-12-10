/**
 * Replaces every literal in a Postgres statement with `?` so span attributes
 * keep the query shape but never the values. MikroORM inlines bound parameters
 * into the SQL text before it reaches `pg`, so `enhancedDatabaseReporting: false`
 * alone cannot keep record content, user ids or session ids out of spans.
 *
 * Kept: keywords, `"quoted identifiers"`, `$1` placeholders, operators.
 * Replaced: quoted strings (including `E'…'`, `B'…'`, `X'…'`, `N'…'`, `U&'…'`),
 * dollar-quoted strings, numeric literals and `true` / `false`.
 * Dropped: comments, since they can carry arbitrary text.
 *
 * Returns `undefined` when the text cannot be tokenized (an unterminated
 * quote or comment) so the caller can fail closed instead of exporting it.
 */
export const REDACTED_SQL_STATEMENT = '[redacted]'

export interface SanitizeSqlOptions {
  /**
   * When true, collapses comma-separated literal lists inside `IN (...)`
   * (e.g. `IN (?, ?, ?)`) into a single placeholder (`IN (?)`) for
   * lower-cardinality SQL fingerprinting. Defaults to `false`.
   */
  collapseInLists?: boolean
}

const LITERAL_PLACEHOLDER = '?'
const STRING_PREFIXES = new Set(['e', 'b', 'x', 'n'])
const BOOLEAN_LITERALS = new Set(['true', 'false'])
const PLACEHOLDER_PATTERN = /\$\d+/y
const NUMBER_PATTERN = /(?:\d[\d_]*(?:\.[\d_]*)?|\.\d[\d_]*)(?:[eE][+-]?\d+)?[A-Za-z0-9_\u0080-\uFFFF]*/y
const DOLLAR_TAG_PATTERN = /\$(?:[A-Za-z_\u0080-\uFFFF][A-Za-z0-9_\u0080-\uFFFF]*)?\$/y
const WORD_PATTERN = /[A-Za-z_\u0080-\uFFFF][A-Za-z0-9_$\u0080-\uFFFF]*/y
const UESCAPE_PATTERN = /[ \t\r\n]+uescape[ \t\r\n]+'/iy

function isWordStartCode(code: number): boolean {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code >= 0x80
  )
}

function isIdentifierCode(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code === 36 ||
    code >= 0x80
  )
}

function isWhitespaceCode(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12
}

function skipBlockComment(text: string, start: number): number | undefined {
  let depth = 0
  let index = start
  while (index < text.length) {
    if (text[index] === '/' && text[index + 1] === '*') {
      depth += 1
      index += 2
      continue
    }
    if (text[index] === '*' && text[index + 1] === '/') {
      depth -= 1
      index += 2
      if (depth === 0) return index
      continue
    }
    index += 1
  }
  return undefined
}

function skipQuotedString(text: string, start: number, backslashEscapes: boolean): number | undefined {
  let index = start + 1
  while (index < text.length) {
    const char = text[index]
    if (backslashEscapes && char === '\\') {
      index += 2
      continue
    }
    if (char === "'") {
      if (text[index + 1] === "'") {
        index += 2
        continue
      }
      return index + 1
    }
    index += 1
  }
  return undefined
}

function skipQuotedIdentifier(text: string, start: number): number | undefined {
  let index = start + 1
  while (index < text.length) {
    if (text[index] === '"') {
      if (text[index + 1] === '"') {
        index += 2
        continue
      }
      return index + 1
    }
    index += 1
  }
  return undefined
}

export function sanitizeSqlStatement(text: string, options?: SanitizeSqlOptions): string | undefined {
  const collapseInLists = options?.collapseInLists === true
  let output = ''
  let index = 0
  const inList: {
    state: 'none' | 'expect_placeholder' | 'expect_comma_or_close'
    count: number
    buffer: string
  } = {
    state: 'none',
    count: 0,
    buffer: '',
  }
  let lastKeywordIsIn = false

  const flushInList = () => {
    if (inList.state !== 'none') {
      output += inList.buffer
      inList.buffer = ''
      inList.state = 'none'
      inList.count = 0
    }
  }

  const emitLiteral = () => {
    if (inList.state === 'expect_placeholder') {
      inList.buffer += LITERAL_PLACEHOLDER
      inList.count += 1
      inList.state = 'expect_comma_or_close'
    } else {
      flushInList()
      output += LITERAL_PLACEHOLDER
    }
    lastKeywordIsIn = false
  }

  const emitWhitespace = (ws: string) => {
    if (inList.state !== 'none') {
      inList.buffer += ws
    } else {
      output += ws
    }
  }

  const emitToken = (token: string) => {
    flushInList()
    output += token
    lastKeywordIsIn = false
  }

  while (index < text.length) {
    const char = text[index]
    const code = text.charCodeAt(index)
    const previousIsIdentifier = index > 0 && isIdentifierCode(text.charCodeAt(index - 1))

    if (char === "'") {
      const end = skipQuotedString(text, index, false)
      if (end === undefined) return undefined
      emitLiteral()
      index = end
      continue
    }

    if (char === '"') {
      const end = skipQuotedIdentifier(text, index)
      if (end === undefined) return undefined
      emitToken(text.slice(index, end))
      index = end
      continue
    }

    if (char === '-' && text[index + 1] === '-') {
      const newline = text.indexOf('\n', index)
      index = newline === -1 ? text.length : newline
      continue
    }

    if (char === '/' && text[index + 1] === '*') {
      const end = skipBlockComment(text, index)
      if (end === undefined) return undefined
      emitWhitespace(' ')
      index = end
      continue
    }

    if (char === '$' && !previousIsIdentifier) {
      PLACEHOLDER_PATTERN.lastIndex = index
      const placeholder = PLACEHOLDER_PATTERN.exec(text)
      if (placeholder) {
        emitToken(placeholder[0])
        index += placeholder[0].length
        continue
      }
      DOLLAR_TAG_PATTERN.lastIndex = index
      const tag = DOLLAR_TAG_PATTERN.exec(text)
      if (tag) {
        const end = text.indexOf(tag[0], index + tag[0].length)
        if (end === -1) return undefined
        emitLiteral()
        index = end + tag[0].length
        continue
      }
    }

    if (!previousIsIdentifier && ((code >= 48 && code <= 57) || code === 46)) {
      if (code >= 48 && code <= 57) {
        let end = index + 1
        while (end < text.length) {
          const next = text.charCodeAt(end)
          if (next < 48 || next > 57) break
          end += 1
        }
        const stopCode = end < text.length ? text.charCodeAt(end) : 0
        if (stopCode !== 46 && !isIdentifierCode(stopCode)) {
          emitLiteral()
          index = end
          continue
        }
      }
      NUMBER_PATTERN.lastIndex = index
      const number = NUMBER_PATTERN.exec(text)
      if (number) {
        emitLiteral()
        index += number[0].length
        continue
      }
    }

    if (!previousIsIdentifier && isWordStartCode(code)) {
      if ((char === 'U' || char === 'u') && text[index + 1] === '&' && text[index + 2] === "'") {
        let end = skipQuotedString(text, index + 2, false)
        if (end === undefined) return undefined
        UESCAPE_PATTERN.lastIndex = end
        const uescape = UESCAPE_PATTERN.exec(text)
        if (uescape) {
          end = skipQuotedString(text, UESCAPE_PATTERN.lastIndex - 1, false)
          if (end === undefined) return undefined
        }
        emitLiteral()
        index = end
        continue
      }

      WORD_PATTERN.lastIndex = index
      const word = WORD_PATTERN.exec(text)?.[0] ?? char
      const lowered = word.toLowerCase()
      const afterWord = index + word.length
      if (STRING_PREFIXES.has(lowered) && text[afterWord] === "'") {
        const end = skipQuotedString(text, afterWord, lowered === 'e')
        if (end === undefined) return undefined
        emitLiteral()
        index = end
        continue
      }
      if (BOOLEAN_LITERALS.has(lowered)) {
        emitLiteral()
      } else {
        flushInList()
        output += word
        lastKeywordIsIn = collapseInLists && lowered === 'in' && (index === 0 || text[index - 1] !== '.')
      }
      index = afterWord
      continue
    }

    if (isWhitespaceCode(code)) {
      emitWhitespace(char)
      index += 1
      continue
    }

    if (collapseInLists) {
      if (char === '(' && lastKeywordIsIn && inList.state === 'none') {
        output += '('
        inList.state = 'expect_placeholder'
        inList.count = 0
        inList.buffer = ''
        lastKeywordIsIn = false
        index += 1
        continue
      }
      if (char === ',' && inList.state === 'expect_comma_or_close') {
        inList.buffer += ','
        inList.state = 'expect_placeholder'
        lastKeywordIsIn = false
        index += 1
        continue
      }
      if (char === ')' && inList.state === 'expect_comma_or_close' && inList.count > 0) {
        output += `${LITERAL_PLACEHOLDER})`
        inList.buffer = ''
        inList.state = 'none'
        inList.count = 0
        lastKeywordIsIn = false
        index += 1
        continue
      }
    }

    emitToken(char)
    index += 1
  }

  flushInList()
  return output
}
