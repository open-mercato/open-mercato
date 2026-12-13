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
export const PG_STATEMENT_MAX_SCAN_BYTES = 65_536
export const TRUNCATED_SQL_MARKER = ' /* truncated */'

export interface SanitizeSqlOptions {
  /**
   * When true, collapses comma-separated literal and `$N` placeholder lists
   * inside `IN (...)` into `IN (?)`, `ARRAY[...]` into `ARRAY[?]`, and
   * multi-row `VALUES (...), (...)` into `VALUES (...), ...` for
   * lower-cardinality SQL fingerprinting. After a collapsed consecutive, non-overlapping `$min..$max`
   * placeholder list, every later `$n` with `n > max` is renumbered to
   * `$(n - (max - min))`, so trailing parameters do not depend on list length.
   * Defaults to `false`.
   */
  collapseLists?: boolean
  /**
   * @deprecated Use `collapseLists` instead (`earliest-removal=0.12.0`).
   * Retained as an IN-only fallback when `collapseLists` is omitted.
   */
  collapseInLists?: boolean
  /**
   * Maximum number of input bytes (UTF-8) to scan before stopping at the last
   * complete token boundary and appending ` /* truncated *\/`. When omitted or
   * non-finite, scanning is unbounded. Truncating a valid long statement never
   * returns `undefined` (fail-closed redaction) and never cuts mid-token.
   */
  maxScanBytes?: number
}

type SkipResult = number | 'truncated' | undefined

const LITERAL_PLACEHOLDER = '?'
const VALUES_COLLAPSE_MARKER = ', ...'
const STRING_PREFIXES = new Set(['e', 'b', 'x', 'n'])
const BOOLEAN_LITERALS = new Set(['true', 'false'])
const PLACEHOLDER_PATTERN = /\$\d+/y
const NUMBER_PATTERN = /(?:\d[\d_]*(?:\.[\d_]*)?|\.\d[\d_]*)(?:[eE][+-]?\d+)?[A-Za-z0-9_\u0080-\uFFFF]*/y
const DOLLAR_TAG_PATTERN = /\$(?:[A-Za-z_\u0080-\uFFFF][A-Za-z0-9_\u0080-\uFFFF]*)?\$/y
const WORD_PATTERN = /[A-Za-z_\u0080-\uFFFF][A-Za-z0-9_$\u0080-\uFFFF]*/y
const UESCAPE_PATTERN = /[ \t\r\n\f]+uescape[ \t\r\n\f]*'/iy
const UESCAPE_PREFIX_PATTERN = /[ \t\r\n\f]+(?:([a-z]+)([ \t\r\n\f]*))?$/iy
const LOOKAHEAD_CHARS = 4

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

/**
 * Returns the largest UTF-16 index in `text` whose UTF-8 byte length is
 * `<= maxBytes`, without splitting a surrogate pair. Runs in O(maxBytes).
 */
function findUtf8ByteLimitIndex(text: string, maxBytes: number): number {
  let bytes = 0
  let index = 0
  while (index < text.length) {
    const code = text.charCodeAt(index)
    let charBytes: number
    let step = 1
    if (code <= 0x7f) {
      charBytes = 1
    } else if (code <= 0x7ff) {
      charBytes = 2
    } else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      const next = text.charCodeAt(index + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        charBytes = 4
        step = 2
      } else {
        charBytes = 3
      }
    } else {
      charBytes = 3
    }
    if (bytes + charBytes > maxBytes) {
      return index
    }
    bytes += charBytes
    index += step
  }
  return text.length
}

function skipBlockComment(
  text: string,
  start: number,
  limit: number,
  isBounded: boolean,
): SkipResult {
  let depth = 0
  let index = start
  while (index < limit) {
    if (text[index] === '/' && text[index + 1] === '*') {
      if (index + 1 >= limit) return isBounded ? 'truncated' : undefined
      depth += 1
      index += 2
      continue
    }
    if (text[index] === '*' && text[index + 1] === '/') {
      if (index + 1 >= limit) return isBounded ? 'truncated' : undefined
      depth -= 1
      index += 2
      if (depth === 0) return index
      continue
    }
    index += 1
  }
  return isBounded ? 'truncated' : undefined
}

function skipQuotedString(
  text: string,
  start: number,
  backslashEscapes: boolean,
  limit: number,
  isBounded: boolean,
): SkipResult {
  let index = start + 1
  while (index < limit) {
    const char = text[index]
    if (backslashEscapes && char === '\\') {
      if (index + 1 >= limit) return isBounded ? 'truncated' : undefined
      index += 2
      continue
    }
    if (char === "'") {
      if (text[index + 1] === "'") {
        if (index + 1 >= limit) return isBounded ? 'truncated' : undefined
        index += 2
        continue
      }
      return index + 1
    }
    index += 1
  }
  return isBounded ? 'truncated' : undefined
}

function skipQuotedIdentifier(
  text: string,
  start: number,
  limit: number,
  isBounded: boolean,
): SkipResult {
  let index = start + 1
  while (index < limit) {
    if (text[index] === '"') {
      if (text[index + 1] === '"') {
        if (index + 1 >= limit) return isBounded ? 'truncated' : undefined
        index += 2
        continue
      }
      return index + 1
    }
    index += 1
  }
  return isBounded ? 'truncated' : undefined
}

function findDollarTagEnd(
  text: string,
  tag: string,
  searchStart: number,
  limit: number,
  isBounded: boolean,
): SkipResult {
  const lastPossibleStart = limit - tag.length
  let pos = searchStart
  while (pos <= lastPossibleStart) {
    if (text.charCodeAt(pos) === 36 && text.startsWith(tag, pos)) {
      return pos + tag.length
    }
    pos += 1
  }
  return isBounded ? 'truncated' : undefined
}

export function sanitizeSqlStatement(text: string, options?: SanitizeSqlOptions): string | undefined {
  const collapseInLists = options?.collapseLists ?? options?.collapseInLists ?? false
  const collapseLists = options?.collapseLists === true
  const hasMaxScanBytes = typeof options?.maxScanBytes === 'number' && Number.isFinite(options.maxScanBytes)
  const maxScanBytes = hasMaxScanBytes ? Math.max(0, Math.floor(options.maxScanBytes!)) : undefined

  let scanLimitIndex = text.length
  if (maxScanBytes !== undefined && text.length * 3 > maxScanBytes) {
    scanLimitIndex = findUtf8ByteLimitIndex(text, maxScanBytes)
  }
  const isBounded = scanLimitIndex < text.length
  const scanText = isBounded
    ? text.slice(0, Math.min(text.length, scanLimitIndex + LOOKAHEAD_CHARS))
    : text

  let output = ''
  let index = 0
  let truncated = false

  const literalList: {
    state: 'none' | 'expect_placeholder' | 'expect_comma_or_close'
    closeChar: ')' | ']' | ''
    count: number
    buffer: string
    minPlaceholder: number
    maxPlaceholder: number
    consecutivePlaceholders: boolean
  } = {
    state: 'none',
    closeChar: '',
    count: 0,
    buffer: '',
    minPlaceholder: 0,
    maxPlaceholder: 0,
    consecutivePlaceholders: true,
  }

  const collapsedPlaceholderRanges: Array<{ max: number; shift: number }> = []

  const renumberPlaceholder = (token: string): string => {
    if (collapsedPlaceholderRanges.length === 0) return token
    const original = Number(token.slice(1))
    if (!Number.isSafeInteger(original)) return token
    let lower = 0
    let upper = collapsedPlaceholderRanges.length
    while (lower < upper) {
      const middle = Math.floor((lower + upper) / 2)
      if (collapsedPlaceholderRanges[middle].max < original) lower = middle + 1
      else upper = middle
    }
    const shift = collapsedPlaceholderRanges[lower - 1]?.shift ?? 0
    return shift > 0 ? `$${original - shift}` : token
  }

  const values: {
    state:
      | 'none'
      | 'expect_first_row_open'
      | 'in_first_row'
      | 'after_row'
      | 'expect_next_row_open'
      | 'skip_row'
    depth: number
    skippedRows: number
    pendingWs: string
    pendingAfterComma: string
  } = {
    state: 'none',
    depth: 0,
    skippedRows: 0,
    pendingWs: '',
    pendingAfterComma: '',
  }

  let lastKeyword: 'none' | 'in' | 'array' = 'none'

  const flushLiteralList = (isTruncated = false) => {
    if (literalList.state !== 'none') {
      if (isTruncated && literalList.count > 0) {
        output += literalList.count > 1 ? `${LITERAL_PLACEHOLDER}${VALUES_COLLAPSE_MARKER}` : LITERAL_PLACEHOLDER
      } else {
        output += literalList.buffer
      }
      literalList.buffer = ''
      literalList.state = 'none'
      literalList.closeChar = ''
      literalList.count = 0
      literalList.minPlaceholder = 0
      literalList.maxPlaceholder = 0
      literalList.consecutivePlaceholders = true
    }
  }

  const finishValuesClause = (emitTrailingBuffer: boolean) => {
    if (values.state === 'after_row') {
      if (values.skippedRows > 0) output += VALUES_COLLAPSE_MARKER
      if (emitTrailingBuffer && values.pendingWs) output += values.pendingWs
    } else if (values.state === 'expect_next_row_open') {
      if (values.skippedRows > 0) output += VALUES_COLLAPSE_MARKER
      if (emitTrailingBuffer) {
        output += `${values.pendingWs},${values.pendingAfterComma}`
      }
    } else if (values.state === 'skip_row') {
      if (values.skippedRows > 0) output += VALUES_COLLAPSE_MARKER
    }
    values.state = 'none'
    values.depth = 0
    values.skippedRows = 0
    values.pendingWs = ''
    values.pendingAfterComma = ''
  }

  const cancelValuesWaitBeforeToken = () => {
    if (values.state === 'expect_first_row_open') {
      values.state = 'none'
    } else if (values.state === 'after_row' || values.state === 'expect_next_row_open') {
      finishValuesClause(true)
    }
  }

  const emitLiteral = () => {
    if (values.state === 'skip_row') return
    cancelValuesWaitBeforeToken()
    if (literalList.state === 'expect_placeholder') {
      literalList.buffer += LITERAL_PLACEHOLDER
      literalList.count += 1
      literalList.state = 'expect_comma_or_close'
    } else {
      flushLiteralList()
      output += LITERAL_PLACEHOLDER
    }
    lastKeyword = 'none'
  }

  const emitPlaceholder = (token: string) => {
    if (values.state === 'skip_row') return
    cancelValuesWaitBeforeToken()
    if (literalList.state === 'expect_placeholder') {
      const original = Number(token.slice(1))
      if (!Number.isSafeInteger(original) || original < 1) {
        literalList.consecutivePlaceholders = false
      } else {
        if (literalList.minPlaceholder === 0) literalList.minPlaceholder = original
        else if (original !== literalList.maxPlaceholder + 1) literalList.consecutivePlaceholders = false
        literalList.maxPlaceholder = original
      }
      literalList.buffer += renumberPlaceholder(token)
      literalList.count += 1
      literalList.state = 'expect_comma_or_close'
    } else {
      flushLiteralList()
      output += renumberPlaceholder(token)
    }
    lastKeyword = 'none'
  }

  const emitWhitespace = (ws: string) => {
    if (values.state === 'skip_row') return
    if (values.state === 'after_row') {
      values.pendingWs += ws
      return
    }
    if (values.state === 'expect_next_row_open') {
      values.pendingAfterComma += ws
      return
    }
    if (literalList.state !== 'none') {
      literalList.buffer += ws
    } else {
      output += ws
    }
  }

  const emitToken = (token: string) => {
    if (values.state === 'skip_row') return
    cancelValuesWaitBeforeToken()
    flushLiteralList()
    output += token
    lastKeyword = 'none'
  }

  while (index < scanLimitIndex) {
    const char = scanText[index]
    const code = scanText.charCodeAt(index)
    const previousIsIdentifier = index > 0 && isIdentifierCode(scanText.charCodeAt(index - 1))

    if (char === "'") {
      const end = skipQuotedString(scanText, index, false, scanLimitIndex, isBounded)
      if (end === undefined) return undefined
      if (end === 'truncated') {
        truncated = true
        break
      }
      emitLiteral()
      index = end
      continue
    }

    if (char === '"') {
      const end = skipQuotedIdentifier(scanText, index, scanLimitIndex, isBounded)
      if (end === undefined) return undefined
      if (end === 'truncated') {
        truncated = true
        break
      }
      emitToken(scanText.slice(index, end))
      index = end
      continue
    }

    if (char === '-' && scanText[index + 1] === '-') {
      if (index + 1 >= scanLimitIndex) {
        truncated = true
        break
      }
      let newline = index + 2
      while (newline < scanLimitIndex && scanText.charCodeAt(newline) !== 10) {
        newline += 1
      }
      if (newline >= scanLimitIndex) {
        if (isBounded) {
          truncated = true
          break
        }
        index = scanLimitIndex
        continue
      }
      index = newline
      continue
    }

    if (char === '/' && scanText[index + 1] === '*') {
      const end = skipBlockComment(scanText, index, scanLimitIndex, isBounded)
      if (end === undefined) return undefined
      if (end === 'truncated') {
        truncated = true
        break
      }
      emitWhitespace(' ')
      index = end
      continue
    }

    if (char === '$' && !previousIsIdentifier) {
      PLACEHOLDER_PATTERN.lastIndex = index
      const placeholder = PLACEHOLDER_PATTERN.exec(scanText)
      if (placeholder) {
        const end = index + placeholder[0].length
        if (end > scanLimitIndex) {
          truncated = true
          break
        }
        emitPlaceholder(placeholder[0])
        index = end
        continue
      }
      DOLLAR_TAG_PATTERN.lastIndex = index
      const tag = DOLLAR_TAG_PATTERN.exec(scanText)
      if (tag) {
        const tagEnd = index + tag[0].length
        if (tagEnd > scanLimitIndex) {
          truncated = true
          break
        }
        const end = findDollarTagEnd(scanText, tag[0], tagEnd, scanLimitIndex, isBounded)
        if (end === undefined) return undefined
        if (end === 'truncated') {
          truncated = true
          break
        }
        emitLiteral()
        index = end
        continue
      }
      if (isBounded) {
        let probe = index + 1
        if (probe < scanText.length && isWordStartCode(scanText.charCodeAt(probe))) {
          probe += 1
          while (
            probe < scanText.length &&
            isIdentifierCode(scanText.charCodeAt(probe)) &&
            scanText.charCodeAt(probe) !== 36
          ) {
            probe += 1
          }
          if (probe >= scanLimitIndex) {
            truncated = true
            break
          }
        }
      }
    }

    if (!previousIsIdentifier && ((code >= 48 && code <= 57) || code === 46)) {
      if (code >= 48 && code <= 57) {
        let end = index + 1
        while (end < scanText.length) {
          const next = scanText.charCodeAt(end)
          if (next < 48 || next > 57) break
          end += 1
        }
        const stopCode = end < scanText.length ? scanText.charCodeAt(end) : 0
        if (stopCode !== 46 && !isIdentifierCode(stopCode)) {
          if (end > scanLimitIndex) {
            truncated = true
            break
          }
          emitLiteral()
          index = end
          continue
        }
      }
      NUMBER_PATTERN.lastIndex = index
      const number = NUMBER_PATTERN.exec(scanText)
      if (number) {
        const end = index + number[0].length
        if (end > scanLimitIndex) {
          truncated = true
          break
        }
        emitLiteral()
        index = end
        continue
      }
    }

    if (!previousIsIdentifier && isWordStartCode(code)) {
      if ((char === 'U' || char === 'u') && scanText[index + 1] === '&' && scanText[index + 2] === "'") {
        let end = skipQuotedString(scanText, index + 2, false, scanLimitIndex, isBounded)
        if (end === undefined) return undefined
        if (end === 'truncated') {
          truncated = true
          break
        }
        UESCAPE_PATTERN.lastIndex = end
        const uescape = UESCAPE_PATTERN.exec(scanText)
        if (uescape) {
          const uescapeEnd = skipQuotedString(
            scanText,
            UESCAPE_PATTERN.lastIndex - 1,
            false,
            scanLimitIndex,
            isBounded,
          )
          if (uescapeEnd === undefined) return undefined
          if (uescapeEnd === 'truncated') {
            truncated = true
            break
          }
          end = uescapeEnd
        } else if (isBounded && scanText.length < text.length) {
          UESCAPE_PREFIX_PATTERN.lastIndex = end
          const prefix = UESCAPE_PREFIX_PATTERN.exec(scanText)
          const keywordPrefix = prefix?.[1]?.toLowerCase() ?? ''
          if (
            prefix &&
            (prefix[2] ? keywordPrefix === 'uescape' : 'uescape'.startsWith(keywordPrefix))
          ) {
            truncated = true
            break
          }
        }
        emitLiteral()
        index = end
        continue
      }

      WORD_PATTERN.lastIndex = index
      const word = WORD_PATTERN.exec(scanText)?.[0] ?? char
      const lowered = word.toLowerCase()
      const afterWord = index + word.length
      if (STRING_PREFIXES.has(lowered) && scanText[afterWord] === "'") {
        const end = skipQuotedString(scanText, afterWord, lowered === 'e', scanLimitIndex, isBounded)
        if (end === undefined) return undefined
        if (end === 'truncated') {
          truncated = true
          break
        }
        emitLiteral()
        index = end
        continue
      }
      if (afterWord > scanLimitIndex) {
        truncated = true
        break
      }
      if (BOOLEAN_LITERALS.has(lowered)) {
        emitLiteral()
      } else if (values.state !== 'skip_row') {
        cancelValuesWaitBeforeToken()
        flushLiteralList()
        output += word
        const notAfterDot = index === 0 || scanText[index - 1] !== '.'
        if (notAfterDot) {
          if (collapseInLists && lowered === 'in') {
            lastKeyword = 'in'
          } else if (collapseLists && lowered === 'array') {
            lastKeyword = 'array'
          } else {
            lastKeyword = 'none'
          }
          if (collapseLists && lowered === 'values' && values.state === 'none') {
            values.state = 'expect_first_row_open'
          }
        } else {
          lastKeyword = 'none'
        }
      }
      index = afterWord
      continue
    }

    if (isWhitespaceCode(code)) {
      emitWhitespace(char)
      index += 1
      continue
    }

    if (values.state === 'skip_row') {
      if (char === '(') {
        values.depth += 1
      } else if (char === ')') {
        values.depth -= 1
        if (values.depth === 0) {
          values.state = 'after_row'
          values.pendingWs = ''
          values.pendingAfterComma = ''
        }
      }
      index += 1
      continue
    }

    if (collapseLists || collapseInLists) {
      if (char === '(' && values.state === 'expect_first_row_open') {
        flushLiteralList()
        output += '('
        values.state = 'in_first_row'
        values.depth = 1
        lastKeyword = 'none'
        index += 1
        continue
      }
      if (char === ',' && values.state === 'after_row') {
        values.state = 'expect_next_row_open'
        values.pendingAfterComma = ''
        lastKeyword = 'none'
        index += 1
        continue
      }
      if (char === '(' && values.state === 'expect_next_row_open') {
        values.pendingWs = ''
        values.pendingAfterComma = ''
        values.state = 'skip_row'
        values.depth = 1
        values.skippedRows += 1
        lastKeyword = 'none'
        index += 1
        continue
      }
      if (
        ((char === '(' && lastKeyword === 'in') || (char === '[' && lastKeyword === 'array')) &&
        literalList.state === 'none'
      ) {
        output += char
        literalList.state = 'expect_placeholder'
        literalList.closeChar = char === '(' ? ')' : ']'
        literalList.count = 0
        literalList.buffer = ''
        literalList.minPlaceholder = 0
        literalList.maxPlaceholder = 0
        literalList.consecutivePlaceholders = true
        if (char === '(' && values.state === 'in_first_row') {
          values.depth += 1
        }
        lastKeyword = 'none'
        index += 1
        continue
      }
      if (char === ',' && literalList.state === 'expect_comma_or_close') {
        literalList.buffer += ','
        literalList.state = 'expect_placeholder'
        lastKeyword = 'none'
        index += 1
        continue
      }
      if (
        char === literalList.closeChar &&
        literalList.state === 'expect_comma_or_close' &&
        literalList.count > 0
      ) {
        output += `${LITERAL_PLACEHOLDER}${literalList.closeChar}`
        const previousRange = collapsedPlaceholderRanges.at(-1)
        if (
          literalList.consecutivePlaceholders &&
          literalList.maxPlaceholder > literalList.minPlaceholder &&
          literalList.minPlaceholder > (previousRange?.max ?? 0)
        ) {
          collapsedPlaceholderRanges.push({
            max: literalList.maxPlaceholder,
            shift: (previousRange?.shift ?? 0) + literalList.maxPlaceholder - literalList.minPlaceholder,
          })
        }
        literalList.buffer = ''
        literalList.state = 'none'
        literalList.closeChar = ''
        literalList.count = 0
        literalList.minPlaceholder = 0
        literalList.maxPlaceholder = 0
        literalList.consecutivePlaceholders = true
        if (char === ')' && values.state === 'in_first_row') {
          values.depth -= 1
          if (values.depth === 0) {
            values.state = 'after_row'
            values.skippedRows = 0
            values.pendingWs = ''
            values.pendingAfterComma = ''
          }
        }
        lastKeyword = 'none'
        index += 1
        continue
      }
      if (values.state === 'in_first_row') {
        if (char === '(') {
          emitToken('(')
          values.depth += 1
          index += 1
          continue
        }
        if (char === ')') {
          emitToken(')')
          values.depth -= 1
          if (values.depth === 0) {
            values.state = 'after_row'
            values.skippedRows = 0
            values.pendingWs = ''
            values.pendingAfterComma = ''
          }
          index += 1
          continue
        }
      }
    }

    emitToken(char)
    index += 1
  }

  const didTruncate = truncated || isBounded
  flushLiteralList(didTruncate)
  finishValuesClause(!didTruncate)
  if (didTruncate) {
    const trimmed = output.trimEnd()
    return trimmed.length > 0 ? `${trimmed}${TRUNCATED_SQL_MARKER}` : TRUNCATED_SQL_MARKER.trimStart()
  }
  return output
}
