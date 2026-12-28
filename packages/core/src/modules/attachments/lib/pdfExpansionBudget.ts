import { createBrotliDecompress, createInflate, createInflateRaw } from 'node:zlib'

const DEFAULT_PDF_MAX_EXPANDED_BYTES = 10 * 1024 * 1024
const INFLATE_OUTPUT_CHUNK_BYTES = 16 * 1024
const INFLATE_INPUT_SLICE_BYTES = 2 * 1024
const SLAB_BUFFER_BYTES = 64 * 1024
const MAX_DICT_SCAN_BACK_BYTES = 256 * 1024
const MAX_DICT_NESTING_DEPTH = 16
const MAX_INDIRECT_RESOLUTION_DEPTH = 4
const MAX_INDIRECT_RESOLUTION_CANDIDATES = 64
const MAX_INDIRECT_RESOLUTION_WORK = 32_768
const MAX_PDF_VALUE_FINGERPRINT_NODES = 128
const MAX_INLINE_IMAGE_DEPTH = 2
const MAX_INLINE_EI_CANDIDATES = 8
const MAX_OBJSTM_OBJECTS = 16_384
const MAX_IMAGE_DIMENSION = 32_768
const DEFAULT_MONOCHROME_MAX_COMPRESSION_RATIO = 500
const CCITT_DEFAULT_COLUMNS = 1728
const MAX_DO_LEXER_TOKEN_BYTES = 64 * 1024
const MAX_DO_NAME_STACK = 4_096
const MAX_SMALL_STREAM_CAPTURE_BYTES = 2_048
const MAX_BOUNDARY_SLICE_BYTES = 256
const MAX_TOTAL_CAPTURED_STREAM_BYTES = 2 * 1024 * 1024
const MAX_FORM_NESTING_DEPTH = 64
const MAX_PAGE_TREE_VISITS = 50_000
const MAX_PARENT_RESOURCES_DEPTH = 32
const MAX_FORM_REF_CHAIN_DEPTH = 8
const MAX_FORM_WORK_STEPS = 65_536
const TRAILER_TOKEN = Buffer.from('trailer', 'ascii')
const FORM_STRUCTURAL_KEYS = new Set([
  'Type',
  'Subtype',
  'Root',
  'Pages',
  'Kids',
  'Parent',
  'Contents',
  'Resources',
  'XObject',
  'Annots',
  'AP',
  'N',
  'R',
  'D',
  'ExtGState',
  'SMask',
  'G',
  'Pattern',
  'PatternType',
  'Font',
  'CharProcs',
])
const STREAM_TOKEN = Buffer.from('stream', 'ascii')
const ENDSTREAM_TOKEN = Buffer.from('endstream', 'ascii')
const OBJ_TOKEN = Buffer.from('obj', 'ascii')

export const DEFAULT_PDF_MAX_STREAMS = 4_096
export const DEFAULT_PDF_MAX_FILTER_CHAIN_DEPTH = 4
export const DEFAULT_PDF_MAX_COMPRESSION_RATIO = 100
export const DEFAULT_PDF_COMPRESSION_RATIO_MIN_EXPANDED_BYTES = 256 * 1024
export const DEFAULT_PDF_MAX_IMAGE_PIXELS = 50_000_000
export const DEFAULT_PDF_MAX_FORM_INVOCATIONS = 1_000

export type PdfExpansionBudgetOptions = {
  maxStreams?: number
  maxFilterChainDepth?: number
  maxCompressionRatio?: number
  compressionRatioMinExpandedBytes?: number
  maxImagePixels?: number
  maxFormInvocations?: number
  signal?: AbortSignal
}

export type PdfExpansionBudgetFailureReason =
  | 'invalid_budget'
  | 'input_too_large'
  | 'too_many_streams'
  | 'too_many_indirect_references'
  | 'filter_chain_too_deep'
  | 'unresolved_filter'
  | 'unsupported_filter'
  | 'expanded_size_exceeded'
  | 'compression_ratio_exceeded'
  | 'too_many_form_invocations'
  | 'encrypted_pdf'
  | 'invalid_compressed_stream'
  | 'aborted'

export type PdfExpansionBudgetResult =
  | {
      ok: true
      streamCount: number
      compressedBytes: number
      expandedBytes: number
    }
  | {
      ok: false
      reason: PdfExpansionBudgetFailureReason
      streamCount: number
      compressedBytes: number
      expandedBytes: number
    }

export class PdfExpansionBudgetExceededError extends Error {
  readonly code = 'pdf_expansion_budget_exceeded'

  constructor(
    readonly reason: PdfExpansionBudgetFailureReason,
    readonly maxBytes: number,
    readonly expandedBytes: number,
  ) {
    super(`[internal] PDF exceeds expansion budget (${maxBytes} bytes): ${reason}`)
    this.name = 'PdfExpansionBudgetExceededError'
  }
}

export function resolveDefaultPdfMaxExpandedBytes(): number {
  const raw = process.env.OM_ATTACHMENT_TEXT_EXTRACTION_MAX_BYTES
  if (raw === undefined || raw.trim() === '') return DEFAULT_PDF_MAX_EXPANDED_BYTES
  const parsed = Number(raw)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : DEFAULT_PDF_MAX_EXPANDED_BYTES
}

export function resolveDefaultPdfMaxFormInvocations(): number {
  const raw = process.env.OM_ATTACHMENT_PDF_MAX_FORM_INVOCATIONS
  if (raw === undefined || raw.trim() === '') return DEFAULT_PDF_MAX_FORM_INVOCATIONS
  const parsed = Number(raw)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : DEFAULT_PDF_MAX_FORM_INVOCATIONS
}

function isPositiveFinite(value: number): boolean {
  return Number.isFinite(value) && value > 0
}

function isPdfWhitespace(byte: number): boolean {
  return (
    byte === 0x00
    || byte === 0x09
    || byte === 0x0a
    || byte === 0x0c
    || byte === 0x0d
    || byte === 0x20
  )
}

function isPdfDelimiter(byte: number): boolean {
  return (
    byte === 0x28
    || byte === 0x29
    || byte === 0x3c
    || byte === 0x3e
    || byte === 0x5b
    || byte === 0x5d
    || byte === 0x7b
    || byte === 0x7d
    || byte === 0x2f
    || byte === 0x25
  )
}

function isPdfBoundary(byte: number | undefined): boolean {
  return byte === undefined || isPdfWhitespace(byte) || isPdfDelimiter(byte)
}

function hexNibble(byte: number): number {
  if (byte >= 0x30 && byte <= 0x39) return byte - 0x30
  if (byte >= 0x41 && byte <= 0x46) return byte - 0x41 + 10
  if (byte >= 0x61 && byte <= 0x66) return byte - 0x61 + 10
  return -1
}

function decodePdfName(buf: Buffer, start: number, end: number): string {
  // Match pdfjs-dist `Lexer.getName()`: consume 1 or 2 bytes after `#` when invalid hex
  // digits appear so malformed sequences like `/#4#46` decode identically (`#4#46`).
  let decoded = ''
  for (let index = start; index < end; index += 1) {
    const byte = buf[index]
    if (byte === 0x23 && index + 1 < end) {
      const hiByte = buf[index + 1]
      const hi = hexNibble(hiByte)
      if (hi >= 0) {
        if (index + 2 < end) {
          const loByte = buf[index + 2]
          const lo = hexNibble(loByte)
          if (lo >= 0) {
            decoded += String.fromCharCode((hi << 4) | lo)
            index += 2
            continue
          }
          decoded += `#${String.fromCharCode(hiByte)}${String.fromCharCode(loByte)}`
          index += 2
          continue
        }
        decoded += `#${String.fromCharCode(hiByte)}`
        index += 1
        continue
      }
      decoded += `#${String.fromCharCode(hiByte)}`
      index += 1
      continue
    }
    decoded += String.fromCharCode(byte)
  }
  return decoded
}

type PdfValue =
  | { kind: 'name'; value: string }
  | { kind: 'number'; value: number }
  | { kind: 'ref'; objNum: number; genNum: number }
  | { kind: 'array'; items: PdfValue[] }
  | { kind: 'dict'; entries: Map<string, PdfValue> }
  | { kind: 'null' }
  | { kind: 'other' }

function skipWhitespaceAndComments(buf: Buffer, pos: number, end: number): number {
  let cursor = pos
  while (cursor < end) {
    const byte = buf[cursor]
    if (isPdfWhitespace(byte)) {
      cursor += 1
      continue
    }
    if (byte === 0x25) {
      cursor += 1
      while (cursor < end && buf[cursor] !== 0x0a && buf[cursor] !== 0x0d) cursor += 1
      continue
    }
    break
  }
  return cursor
}

function skipLiteralString(buf: Buffer, pos: number, end: number): number {
  let cursor = pos + 1
  let depth = 1
  while (cursor < end && depth > 0) {
    const byte = buf[cursor]
    if (byte === 0x5c) {
      cursor += 2
      continue
    }
    if (byte === 0x28) depth += 1
    else if (byte === 0x29) depth -= 1
    cursor += 1
  }
  return Math.min(cursor, end)
}

function skipHexString(buf: Buffer, pos: number, end: number): number {
  let cursor = pos + 1
  while (cursor < end && buf[cursor] !== 0x3e) cursor += 1
  return cursor < end ? cursor + 1 : end
}

function readTokenEnd(buf: Buffer, pos: number, end: number): number {
  let cursor = pos
  while (cursor < end && !isPdfWhitespace(buf[cursor]) && !isPdfDelimiter(buf[cursor])) cursor += 1
  return cursor
}

type ParsePdfValueStatus =
  | { status: 'ok'; value: PdfValue; next: number }
  | { status: 'depth_exceeded'; consumed: number }
  | { status: 'structural_depth_exceeded'; consumed: number }
  | { status: 'invalid'; consumed: number }

function skipBalancedValueIterative(
  buf: Buffer,
  start: number,
  end: number,
): { ok: boolean; next: number; consumed: number } {
  const pos = skipWhitespaceAndComments(buf, start, end)
  if (pos >= end) return { ok: false, next: end, consumed: Math.max(1, end - start) }
  const first = buf[pos]
  const stack: Array<'dict' | 'array'> = []
  let cursor: number
  if (first === 0x5b) {
    stack.push('array')
    cursor = pos + 1
  } else if (first === 0x3c && pos + 1 < end && buf[pos + 1] === 0x3c) {
    stack.push('dict')
    cursor = pos + 2
  } else {
    return { ok: false, next: pos, consumed: 1 }
  }
  while (cursor < end && stack.length > 0) {
    const byte = buf[cursor]
    if (byte === 0x25) {
      cursor += 1
      while (cursor < end && buf[cursor] !== 0x0a && buf[cursor] !== 0x0d) cursor += 1
      continue
    }
    if (byte === 0x28) {
      cursor = skipLiteralString(buf, cursor, end)
      continue
    }
    if (byte === 0x3c) {
      if (cursor + 1 < end && buf[cursor + 1] === 0x3c) {
        stack.push('dict')
        cursor += 2
      } else {
        cursor = skipHexString(buf, cursor, end)
      }
      continue
    }
    if (byte === 0x3e && cursor + 1 < end && buf[cursor + 1] === 0x3e) {
      if (stack[stack.length - 1] === 'dict') {
        stack.pop()
      }
      cursor += 2
      continue
    }
    if (byte === 0x5b) {
      stack.push('array')
      cursor += 1
      continue
    }
    if (byte === 0x5d) {
      if (stack[stack.length - 1] === 'array') {
        stack.pop()
      }
      cursor += 1
      continue
    }
    cursor += 1
  }
  return { ok: stack.length === 0, next: cursor, consumed: Math.max(1, cursor - start) }
}

function parsePdfValueWithStatus(
  buf: Buffer,
  start: number,
  end: number,
  depth: number,
  allowStrayClosingDelim = false,
  skipDeepNonStructural = false,
): ParsePdfValueStatus {
  if (depth > MAX_DICT_NESTING_DEPTH) return { status: 'depth_exceeded', consumed: 1 }
  const pos = skipWhitespaceAndComments(buf, start, end)
  if (pos >= end) return { status: 'invalid', consumed: Math.max(1, end - start) }
  const byte = buf[pos]

  if (byte === 0x2f) {
    const tokenEnd = readTokenEnd(buf, pos + 1, end)
    return { status: 'ok', value: { kind: 'name', value: decodePdfName(buf, pos + 1, tokenEnd) }, next: tokenEnd }
  }

  if (byte === 0x3c && pos + 1 < end && buf[pos + 1] === 0x3c) {
    if (depth + 1 > MAX_DICT_NESTING_DEPTH) {
      return { status: 'depth_exceeded', consumed: Math.max(1, pos + 2 - start) }
    }
    const entries = new Map<string, PdfValue>()
    let cursor = pos + 2
    while (cursor < end) {
      cursor = skipWhitespaceAndComments(buf, cursor, end)
      if (cursor >= end) break
      if (cursor + 1 < end && buf[cursor] === 0x3e && buf[cursor + 1] === 0x3e) {
        return { status: 'ok', value: { kind: 'dict', entries }, next: cursor + 2 }
      }
      if (buf[cursor] !== 0x2f) {
        // Match pdfjs-dist `Parser.getObj` (`case "<<"`): advance past ANY malformed
        // non-name token (`this.shift(); continue;`) without aborting or recursing.
        const badByte = buf[cursor]
        if (badByte === 0x28) {
          cursor = skipLiteralString(buf, cursor, end)
        } else if (badByte === 0x3c) {
          cursor = cursor + 1 < end && buf[cursor + 1] === 0x3c ? cursor + 2 : skipHexString(buf, cursor, end)
        } else if (isPdfDelimiter(badByte)) {
          cursor += 1
        } else {
          const skipEnd = readTokenEnd(buf, cursor, end)
          cursor = skipEnd > cursor ? skipEnd : cursor + 1
        }
        continue
      }
      const keyResult = parsePdfValueWithStatus(buf, cursor, end, depth + 1, false, skipDeepNonStructural)
      if (keyResult.status === 'depth_exceeded' || keyResult.status === 'structural_depth_exceeded') {
        return { status: keyResult.status, consumed: Math.max(1, cursor - start + keyResult.consumed) }
      }
      if (keyResult.status !== 'ok') {
        return { status: 'invalid', consumed: Math.max(1, cursor - start + keyResult.consumed) }
      }
      if (keyResult.value.kind !== 'name') {
        cursor = keyResult.next
        continue
      }
      const keyName = keyResult.value.value
      const valResult = parsePdfValueWithStatus(buf, keyResult.next, end, depth + 1, true, skipDeepNonStructural)
      if (valResult.status === 'structural_depth_exceeded') {
        return {
          status: 'structural_depth_exceeded',
          consumed: Math.max(1, keyResult.next - start + valResult.consumed),
        }
      }
      if (valResult.status === 'depth_exceeded') {
        if (FORM_STRUCTURAL_KEYS.has(keyName)) {
          return {
            status: 'structural_depth_exceeded',
            consumed: Math.max(1, keyResult.next - start + valResult.consumed),
          }
        }
        if (skipDeepNonStructural) {
          const skipped = skipBalancedValueIterative(buf, keyResult.next, end)
          if (skipped.ok) {
            entries.set(keyName, { kind: 'other' })
            cursor = skipped.next
            continue
          }
        }
        return { status: 'depth_exceeded', consumed: Math.max(1, keyResult.next - start + valResult.consumed) }
      }
      if (valResult.status !== 'ok') {
        return { status: 'invalid', consumed: Math.max(1, keyResult.next - start + valResult.consumed) }
      }
      entries.set(keyName, valResult.value)
      cursor = valResult.next
    }
    return { status: 'invalid', consumed: Math.max(1, end - start) }
  }

  if (byte === 0x3c) {
    return { status: 'ok', value: { kind: 'other' }, next: skipHexString(buf, pos, end) }
  }

  if (byte === 0x28) {
    return { status: 'ok', value: { kind: 'other' }, next: skipLiteralString(buf, pos, end) }
  }

  if (byte === 0x5b) {
    if (depth + 1 > MAX_DICT_NESTING_DEPTH) {
      return { status: 'depth_exceeded', consumed: Math.max(1, pos + 1 - start) }
    }
    const items: PdfValue[] = []
    let cursor = pos + 1
    while (cursor < end) {
      cursor = skipWhitespaceAndComments(buf, cursor, end)
      if (cursor >= end) return { status: 'invalid', consumed: Math.max(1, end - start) }
      if (buf[cursor] === 0x5d) return { status: 'ok', value: { kind: 'array', items }, next: cursor + 1 }
      const elem = parsePdfValueWithStatus(buf, cursor, end, depth + 1, false, skipDeepNonStructural)
      if (elem.status === 'depth_exceeded' || elem.status === 'structural_depth_exceeded') {
        return { status: elem.status, consumed: Math.max(1, cursor - start + elem.consumed) }
      }
      if (elem.status !== 'ok') {
        return { status: 'invalid', consumed: Math.max(1, cursor - start + elem.consumed) }
      }
      items.push(elem.value)
      cursor = elem.next
    }
    return { status: 'invalid', consumed: Math.max(1, end - start) }
  }

  if (byte === 0x3e || byte === 0x5d || byte === 0x29) {
    if (allowStrayClosingDelim) {
      // Match pdfjs-dist `Parser.getObj` (`default: return buf1;`) in dictionary value position.
      const advance = byte === 0x3e && pos + 1 < end && buf[pos + 1] === 0x3e ? 2 : 1
      return { status: 'ok', value: { kind: 'other' }, next: pos + advance }
    }
    return { status: 'invalid', consumed: Math.max(1, pos + 1 - start) }
  }

  const tokenEnd = readTokenEnd(buf, pos, end)
  if (tokenEnd === pos) return { status: 'invalid', consumed: Math.max(1, pos + 1 - start) }
  const text = buf.toString('latin1', pos, tokenEnd)
  if (text === 'null') return { status: 'ok', value: { kind: 'null' }, next: tokenEnd }

  if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(text)) {
    const num = Number(text)
    if (Number.isInteger(num) && num >= 0 && !text.includes('.') && !text.startsWith('-') && !text.startsWith('+')) {
      const afterFirst = skipWhitespaceAndComments(buf, tokenEnd, end)
      const secondEnd = readTokenEnd(buf, afterFirst, end)
      if (secondEnd > afterFirst) {
        const secondText = buf.toString('latin1', afterFirst, secondEnd)
        if (/^\d+$/.test(secondText)) {
          const afterSecond = skipWhitespaceAndComments(buf, secondEnd, end)
          const thirdEnd = readTokenEnd(buf, afterSecond, end)
          if (thirdEnd === afterSecond + 1 && buf[afterSecond] === 0x52) {
            return {
              status: 'ok',
              value: { kind: 'ref', objNum: num, genNum: Number(secondText) },
              next: thirdEnd,
            }
          }
        }
      }
    }
    return { status: 'ok', value: { kind: 'number', value: num }, next: tokenEnd }
  }

  return { status: 'ok', value: { kind: 'other' }, next: tokenEnd }
}

function skipBalancedDictIterative(
  buf: Buffer,
  dictStart: number,
  end: number,
): { closed: boolean; next: number; consumed: number; sawDictCloseFollowedByStream: boolean } {
  if (dictStart + 1 >= end || buf[dictStart] !== 0x3c || buf[dictStart + 1] !== 0x3c) {
    return { closed: false, next: dictStart, consumed: 1, sawDictCloseFollowedByStream: false }
  }
  let cursor = dictStart + 2
  let dictDepth = 1
  let sawDictCloseFollowedByStream = false
  while (cursor < end && dictDepth > 0) {
    const byte = buf[cursor]
    if (byte === 0x25) {
      cursor += 1
      while (cursor < end && buf[cursor] !== 0x0a && buf[cursor] !== 0x0d) cursor += 1
      continue
    }
    if (byte === 0x28) {
      cursor = skipLiteralString(buf, cursor, end)
      continue
    }
    if (byte === 0x3c) {
      if (cursor + 1 < end && buf[cursor + 1] === 0x3c) {
        dictDepth += 1
        cursor += 2
      } else {
        cursor = skipHexString(buf, cursor, end)
      }
      continue
    }
    if (byte === 0x3e && cursor + 1 < end && buf[cursor + 1] === 0x3e) {
      dictDepth -= 1
      cursor += 2
      const afterClose = skipWhitespaceAndComments(buf, cursor, buf.length)
      if (
        afterClose + STREAM_TOKEN.length <= buf.length
        && buf.subarray(afterClose, afterClose + STREAM_TOKEN.length).equals(STREAM_TOKEN)
        && isPdfBoundary(buf[afterClose + STREAM_TOKEN.length])
      ) {
        sawDictCloseFollowedByStream = true
        break
      }
      continue
    }
    cursor += 1
  }
  return {
    closed: dictDepth === 0,
    next: cursor,
    consumed: Math.max(1, cursor - dictStart),
    sawDictCloseFollowedByStream,
  }
}

function parsePdfValue(
  buf: Buffer,
  start: number,
  end: number,
  depth: number,
): { value: PdfValue; next: number } | null {
  const result = parsePdfValueWithStatus(buf, start, end, depth)
  return result.status === 'ok' ? { value: result.value, next: result.next } : null
}

function findMatchingDictStart(buf: Buffer, scanStart: number, dictEnd: number): number {
  const stack: number[] = []
  let cursor = scanStart
  while (cursor <= dictEnd) {
    const byte = buf[cursor]
    if (byte === 0x25) {
      cursor += 1
      while (cursor <= dictEnd && buf[cursor] !== 0x0a && buf[cursor] !== 0x0d) cursor += 1
      continue
    }
    if (byte === 0x28) {
      cursor = skipLiteralString(buf, cursor, dictEnd + 2)
      continue
    }
    if (byte === 0x3c && cursor + 1 <= dictEnd && buf[cursor + 1] === 0x3c) {
      stack.push(cursor)
      cursor += 2
      continue
    }
    if (byte === 0x3c) {
      cursor = skipHexString(buf, cursor, dictEnd + 2)
      continue
    }
    if (byte === 0x3e && cursor + 1 <= dictEnd + 1 && buf[cursor + 1] === 0x3e) {
      const openPos = stack.pop()
      if (cursor === dictEnd) return openPos ?? -1
      cursor += 2
      continue
    }
    cursor += 1
  }
  return -1
}

type LineCommentSpan = {
  lineStart: number
  lineEnd: number
  commentStart: number
}

class LineCommentScanner {
  private cached: LineCommentSpan | null = null
  private readonly prevCodeByteMemo = new Map<number, number>()

  constructor(private readonly buf: Buffer) {}

  getLineSpan(offset: number): LineCommentSpan {
    if (this.cached && offset >= this.cached.lineStart && offset <= this.cached.lineEnd) {
      return this.cached
    }
    const { buf } = this
    let lineStart = offset
    while (lineStart > 0 && buf[lineStart - 1] !== 0x0a && buf[lineStart - 1] !== 0x0d) {
      lineStart -= 1
    }
    let lineEnd = offset
    while (lineEnd < buf.length && buf[lineEnd] !== 0x0a && buf[lineEnd] !== 0x0d) {
      lineEnd += 1
    }
    // Scan the line once forward while respecting PDF literal strings `(...)` so `%`
    // inside `(100%)` is never mistaken for a line comment.
    let parenDepth = 0
    let commentStart = -1
    for (let scan = lineStart; scan < lineEnd; scan += 1) {
      const byte = buf[scan]
      if (parenDepth > 0) {
        if (byte === 0x5c) {
          scan += 1
          continue
        }
        if (byte === 0x28) parenDepth += 1
        else if (byte === 0x29) parenDepth -= 1
        continue
      }
      if (byte === 0x28) {
        parenDepth = 1
        continue
      }
      if (byte === 0x25) {
        commentStart = scan
        break
      }
    }
    this.cached = { lineStart, lineEnd, commentStart }
    return this.cached
  }

  isInsideComment(offset: number): boolean {
    const span = this.getLineSpan(offset)
    return span.commentStart >= 0 && span.commentStart < offset
  }

  /**
   * Walks backward from `offset` across PDF whitespace and `% ...` comments with
   * path-compressed line memoization so repeated comment-only lines stay O(N) total.
   */
  skipWhitespaceAndCommentsBackward(offset: number): number {
    const { buf } = this
    let cursor = offset
    const visitedLineStarts: number[] = []
    while (cursor >= 0) {
      while (cursor >= 0 && isPdfWhitespace(buf[cursor])) cursor -= 1
      if (cursor < 0) break

      const span = this.getLineSpan(cursor)
      if (span.commentStart >= 0 && span.commentStart <= cursor) {
        const memoTarget = this.prevCodeByteMemo.get(span.lineStart)
        if (memoTarget !== undefined) {
          cursor = memoTarget
          break
        }
        visitedLineStarts.push(span.lineStart)
        cursor = span.commentStart - 1
        continue
      }
      break
    }
    for (const ls of visitedLineStarts) {
      this.prevCodeByteMemo.set(ls, cursor)
    }
    return cursor
  }
  /**
   * Finds the end of a preceding integer token moving backward from `offset`, skipping
   * whitespace and raw `% ...` comments on preceding lines WITHOUT paren-tracking
   * (so `( 5 0 %c\nobj` and `% foo 5 0 %a %b\nobj` are both resolved identically to
   * `pdfjs-dist`'s `XRef.fetchUncompressed`, which starts lexing directly at `N`).
   */
  findPrecedingDigitEndRaw(offset: number, rawLineMemo: Map<number, number>): number {
    const { buf } = this
    let cursor = offset
    // On the current line (before crossing CR/LF), skip only horizontal whitespace
    // so `% 5 0 obj` on one line never strips `5 0`.
    let crossedNewline = false
    while (cursor >= 0 && isPdfWhitespace(buf[cursor])) {
      const byte = buf[cursor]
      cursor -= 1
      if (byte === 0x0a || byte === 0x0d) {
        crossedNewline = true
        break
      }
    }
    if (!crossedNewline) return cursor

    const visitedLineStarts: number[] = []
    while (cursor >= 0) {
      while (cursor >= 0 && isPdfWhitespace(buf[cursor])) cursor -= 1
      if (cursor < 0) break

      let lineStart = cursor
      while (lineStart > 0 && buf[lineStart - 1] !== 0x0a && buf[lineStart - 1] !== 0x0d) {
        lineStart -= 1
      }
      const memo = rawLineMemo.get(lineStart)
      if (memo !== undefined && cursor >= lineStart) {
        // Check if any `%` exists on this line at or before `cursor`
        let hasPercent = false
        for (let s = cursor; s >= lineStart; s -= 1) {
          if (buf[s] === 0x25) {
            hasPercent = true
            break
          }
        }
        if (hasPercent && memo < lineStart) {
          cursor = memo
          break
        }
      }

      // Walk backward through any `%` segments on this line: if the byte before a `%`
      // is a digit (ignoring whitespace), we found the token preceding a trailing comment.
      let probe = cursor
      let landedOnCode = false
      while (probe >= lineStart) {
        let lastPercent = -1
        for (let s = probe; s >= lineStart; s -= 1) {
          if (buf[s] === 0x25) {
            lastPercent = s
            break
          }
        }
        if (lastPercent < 0) {
          cursor = probe
          landedOnCode = true
          break
        }
        let beforePercent = lastPercent - 1
        while (beforePercent >= lineStart && isPdfWhitespace(buf[beforePercent])) {
          beforePercent -= 1
        }
        if (beforePercent < lineStart) {
          // Whole prefix of this line is comment/whitespace -> step to previous line.
          visitedLineStarts.push(lineStart)
          cursor = lineStart - 1
          break
        }
        if (buf[beforePercent] >= 0x30 && buf[beforePercent] <= 0x39) {
          cursor = beforePercent
          landedOnCode = true
          break
        }
        // Keep checking earlier `%` on the same line (e.g. `% 5 0 %a %b\nobj`).
        probe = beforePercent
      }
      if (landedOnCode) break
    }
    for (const ls of visitedLineStarts) {
      rawLineMemo.set(ls, cursor)
    }
    return cursor
  }
}

type PrecedingDictEndResult =
  | { kind: 'none' }
  | { kind: 'found'; dictEnd: number }

function findPrecedingDictEndFast(
  buf: Buffer,
  streamKeywordPos: number,
  lineScanner: LineCommentScanner,
): PrecedingDictEndResult {
  // A `stream` keyword inside a `%` comment can never start a PDF stream.
  if (lineScanner.isInsideComment(streamKeywordPos)) return { kind: 'none' }
  const cursor = lineScanner.skipWhitespaceAndCommentsBackward(streamKeywordPos - 1)
  if (cursor >= 1 && buf[cursor] === 0x3e && buf[cursor - 1] === 0x3e) {
    return { kind: 'found', dictEnd: cursor - 1 }
  }
  return { kind: 'none' }
}

type IndirectObjectHeader = {
  key: string
  headerStart: number
  bodyStart: number
}

type IndirectResolutionFailure = 'aborted' | 'too_many_indirect_references'

type IndirectMemoEntry =
  | { status: 'ok'; values: readonly PdfValue[] }
  | { status: 'unresolved' }

type IndirectResolveResult =
  | { status: 'ok'; values: readonly PdfValue[] }
  | { status: 'unresolved' }
  | { status: 'aborted' }
  | { status: 'budget_exceeded' }

type IndirectObjectIndex = {
  byKey: Map<string, number[]>
  objStmByKey: Map<string, PdfValue[]>
  headers: IndirectObjectHeader[]
  aborted: boolean
  signal?: AbortSignal
  parsedOffsetCache: Map<number, PdfValue | null>
  resolutionMemo: Map<string, IndirectMemoEntry>
  resolutionWorkUsed: number
  resolutionFailure: IndirectResolutionFailure | null
}

function buildIndirectObjectIndex(buf: Buffer, signal?: AbortSignal): IndirectObjectIndex {
  const byKey = new Map<string, number[]>()
  const objStmByKey = new Map<string, PdfValue[]>()
  const headers: IndirectObjectHeader[] = []
  const parsedOffsetCache = new Map<number, PdfValue | null>()
  const resolutionMemo = new Map<string, IndirectMemoEntry>()
  const lineScanner = new LineCommentScanner(buf)
  const rawLineMemo = new Map<number, number>()
  let pos = 0
  let iterations = 0
  while (pos < buf.length) {
    iterations += 1
    if ((iterations & 0x1ff) === 0 && signal?.aborted) {
      return {
        byKey,
        objStmByKey,
        headers,
        aborted: true,
        signal,
        parsedOffsetCache,
        resolutionMemo,
        resolutionWorkUsed: 0,
        resolutionFailure: 'aborted',
      }
    }
    const objIdx = buf.indexOf(OBJ_TOKEN, pos)
    if (objIdx < 0) break
    pos = objIdx + 3
    if (objIdx === 0 || !isPdfWhitespace(buf[objIdx - 1])) continue

    // Match pdfjs-dist `XRef.fetchUncompressed`: accept both `obj` followed by a PDF
    // boundary and `obj<digits>` (parsed via `parseInt(cmd.substring(3), 10)`).
    let inlineObjInt: number | null = null
    if (!isPdfBoundary(buf[objIdx + 3])) {
      const tokenEnd = readTokenEnd(buf, objIdx + 3, buf.length)
      const suffix = buf.toString('latin1', objIdx + 3, tokenEnd)
      const parsedInt = Number.parseInt(suffix, 10)
      if (Number.isNaN(parsedInt) || !Number.isSafeInteger(parsedInt)) continue
      inlineObjInt = parsedInt
    }

    // Match pdfjs-dist `XRef.fetchUncompressed`: allow comments between N, G, and obj
    // without paren suppression, and never exclude `numStart` based on preceding bytes.
    let cursor = lineScanner.findPrecedingDigitEndRaw(objIdx - 1, rawLineMemo)
    if (cursor < 0) continue
    const genEnd = cursor + 1
    while (cursor >= 0 && buf[cursor] >= 0x30 && buf[cursor] <= 0x39) cursor -= 1
    const genStart = cursor + 1
    if (genStart === genEnd || cursor < 0 || !isPdfWhitespace(buf[cursor])) continue

    cursor = lineScanner.findPrecedingDigitEndRaw(cursor, rawLineMemo)
    if (cursor < 0) continue
    const numEnd = cursor + 1
    while (cursor >= 0 && buf[cursor] >= 0x30 && buf[cursor] <= 0x39) cursor -= 1
    const numStart = cursor + 1
    if (numStart === numEnd) continue

    const objNum = Number(buf.toString('latin1', numStart, numEnd))
    const genNum = Number(buf.toString('latin1', genStart, genEnd))
    if (!Number.isSafeInteger(objNum) || !Number.isSafeInteger(genNum)) continue
    const key = `${objNum}:${genNum}`
    if (inlineObjInt !== null) {
      const existingValues = objStmByKey.get(key)
      const numVal: PdfValue = { kind: 'number', value: inlineObjInt }
      if (existingValues) existingValues.push(numVal)
      else objStmByKey.set(key, [numVal])
      continue
    }
    const bodyStart = objIdx + 3
    headers.push({ key, headerStart: numStart, bodyStart })
    const existing = byKey.get(key)
    if (existing) existing.push(bodyStart)
    else byKey.set(key, [bodyStart])
  }
  return {
    byKey,
    objStmByKey,
    headers,
    aborted: false,
    signal,
    parsedOffsetCache,
    resolutionMemo,
    resolutionWorkUsed: 0,
    resolutionFailure: null,
  }
}

function consumeResolutionWork(index: IndirectObjectIndex, units = 1): IndirectResolutionFailure | null {
  if (index.resolutionFailure) return index.resolutionFailure
  if (index.signal?.aborted) {
    index.resolutionFailure = 'aborted'
    return 'aborted'
  }
  index.resolutionWorkUsed += units
  if (index.resolutionWorkUsed > MAX_INDIRECT_RESOLUTION_WORK) {
    index.resolutionFailure = 'too_many_indirect_references'
    return 'too_many_indirect_references'
  }
  return null
}

function parseIndirectOffset(buf: Buffer, index: IndirectObjectIndex, offset: number): PdfValue | null {
  if (index.parsedOffsetCache.has(offset)) {
    return index.parsedOffsetCache.get(offset) ?? null
  }
  const parsed = parsePdfValue(buf, offset, Math.min(buf.length, offset + 4096), 0)
  const val = parsed ? parsed.value : null
  index.parsedOffsetCache.set(offset, val)
  return val
}

function fingerprintPdfValue(value: PdfValue, budget: { remaining: number }): string | null {
  if (budget.remaining <= 0) return null
  budget.remaining -= 1
  switch (value.kind) {
    case 'null':
      return 'null'
    case 'other':
      return 'other'
    case 'name':
      return `n:${value.value.length}:${value.value}`
    case 'number':
      return `#:${Object.is(value.value, -0) ? '0' : String(value.value)}`
    case 'ref':
      return `r:${value.objNum}:${value.genNum}`
    case 'array': {
      const parts: string[] = []
      for (let i = 0; i < value.items.length; i += 1) {
        const itemKey = fingerprintPdfValue(value.items[i], budget)
        if (itemKey === null) return null
        parts.push(itemKey)
      }
      return `[${parts.length}:${parts.join(',')}]`
    }
    case 'dict': {
      const keys = Array.from(value.entries.keys()).sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
      const parts: string[] = []
      for (let i = 0; i < keys.length; i += 1) {
        const key = keys[i]
        const entryVal = value.entries.get(key)
        if (!entryVal) continue
        const valKey = fingerprintPdfValue(entryVal, budget)
        if (valKey === null) return null
        parts.push(`${key.length}:${key}=${valKey}`)
      }
      return `{${parts.length}:${parts.join(',')}}`
    }
  }
}

function resolveIndirectRefKey(
  buf: Buffer,
  index: IndirectObjectIndex,
  key: string,
  depth: number,
  visiting: Set<string>,
): IndirectResolveResult {
  const workFailure = consumeResolutionWork(index)
  if (workFailure) {
    return workFailure === 'aborted' ? { status: 'aborted' } : { status: 'budget_exceeded' }
  }
  if (depth >= MAX_INDIRECT_RESOLUTION_DEPTH) return { status: 'unresolved' }
  if (visiting.has(key)) return { status: 'unresolved' }

  const remainingDepth = MAX_INDIRECT_RESOLUTION_DEPTH - depth
  const memoKey = `${key}@${remainingDepth}`
  const cached = index.resolutionMemo.get(memoKey)
  if (cached) {
    return cached
  }

  const offsets = index.byKey.get(key)
  const objStmValues = index.objStmByKey.get(key)
  const hasTopLevel = Boolean(offsets && offsets.length > 0)
  const hasObjStm = Boolean(objStmValues && objStmValues.length > 0)
  if (!hasTopLevel && !hasObjStm) {
    index.resolutionMemo.set(memoKey, { status: 'unresolved' })
    return { status: 'unresolved' }
  }

  visiting.add(key)
  try {
    const resolvedValues: PdfValue[] = []
    const seenValueKeys = new Set<string>()
    const seenObjectRefs = new Set<PdfValue>()
    const seenChildRefs = new Set<string>()

    const addLeafCandidate = (candidate: PdfValue): IndirectResolutionFailure | null => {
      if (seenObjectRefs.has(candidate)) return null
      const fp = fingerprintPdfValue(candidate, { remaining: MAX_PDF_VALUE_FINGERPRINT_NODES })
      if (fp !== null) {
        if (seenValueKeys.has(fp)) return null
        seenValueKeys.add(fp)
      }
      seenObjectRefs.add(candidate)
      if (resolvedValues.length >= MAX_INDIRECT_RESOLUTION_CANDIDATES) {
        index.resolutionFailure = 'too_many_indirect_references'
        return 'too_many_indirect_references'
      }
      resolvedValues.push(candidate)
      return null
    }

    const processCandidate = (candidate: PdfValue): 'ok' | 'unresolved' | IndirectResolutionFailure => {
      if (candidate.kind !== 'ref') {
        const leafFailure = addLeafCandidate(candidate)
        return leafFailure ?? 'ok'
      }

      const childKey = `${candidate.objNum}:${candidate.genNum}`
      if (seenChildRefs.has(childKey)) return 'ok'
      seenChildRefs.add(childKey)

      const nested = resolveIndirectRefKey(buf, index, childKey, depth + 1, visiting)
      if (nested.status === 'aborted') return 'aborted'
      if (nested.status === 'budget_exceeded') return 'too_many_indirect_references'
      if (nested.status === 'unresolved' || nested.values.length === 0) return 'unresolved'

      for (let i = 0; i < nested.values.length; i += 1) {
        const mergeWorkFailure = consumeResolutionWork(index)
        if (mergeWorkFailure) return mergeWorkFailure
        const leafFailure = addLeafCandidate(nested.values[i])
        if (leafFailure) return leafFailure
      }
      return 'ok'
    }

    if (offsets) {
      for (let i = 0; i < offsets.length; i += 1) {
        const offsetFailure = consumeResolutionWork(index)
        if (offsetFailure) {
          return offsetFailure === 'aborted' ? { status: 'aborted' } : { status: 'budget_exceeded' }
        }
        const parsedVal = parseIndirectOffset(buf, index, offsets[i])
        if (!parsedVal) {
          index.resolutionMemo.set(memoKey, { status: 'unresolved' })
          return { status: 'unresolved' }
        }
        const res = processCandidate(parsedVal)
        if (res === 'aborted') return { status: 'aborted' }
        if (res === 'too_many_indirect_references') return { status: 'budget_exceeded' }
        if (res === 'unresolved') {
          index.resolutionMemo.set(memoKey, { status: 'unresolved' })
          return { status: 'unresolved' }
        }
      }
    }

    if (objStmValues) {
      for (let i = 0; i < objStmValues.length; i += 1) {
        const entryFailure = consumeResolutionWork(index)
        if (entryFailure) {
          return entryFailure === 'aborted' ? { status: 'aborted' } : { status: 'budget_exceeded' }
        }
        const res = processCandidate(objStmValues[i])
        if (res === 'aborted') return { status: 'aborted' }
        if (res === 'too_many_indirect_references') return { status: 'budget_exceeded' }
        if (res === 'unresolved') {
          index.resolutionMemo.set(memoKey, { status: 'unresolved' })
          return { status: 'unresolved' }
        }
      }
    }

    const entry: IndirectMemoEntry =
      resolvedValues.length > 0 ? { status: 'ok', values: resolvedValues } : { status: 'unresolved' }
    index.resolutionMemo.set(memoKey, entry)
    return entry
  } finally {
    visiting.delete(key)
  }
}

function resolveAllIndirectValues(
  buf: Buffer,
  value: PdfValue | undefined,
  getIndex: () => IndirectObjectIndex,
): IndirectResolveResult {
  if (!value) return { status: 'ok', values: [] }
  if (value.kind !== 'ref') return { status: 'ok', values: [value] }
  return resolveIndirectRefKey(buf, getIndex(), `${value.objNum}:${value.genNum}`, 0, new Set())
}

function resolveUniqueNonNegativeInt(
  buf: Buffer,
  value: PdfValue | undefined,
  getIndex: () => IndirectObjectIndex,
): number | null {
  const resolved = resolveAllIndirectValues(buf, value, getIndex)
  if (resolved.status !== 'ok' || resolved.values.length === 0) return null
  let uniqueValue: number | null = null
  for (const candidate of resolved.values) {
    if (candidate.kind !== 'number' || !Number.isSafeInteger(candidate.value) || candidate.value < 0) {
      return null
    }
    if (uniqueValue === null) uniqueValue = candidate.value
    else if (uniqueValue !== candidate.value) return null
  }
  return uniqueValue
}

type OptionalIntResolution =
  | { kind: 'absent' }
  | { kind: 'invalid' }
  | { kind: 'value'; value: number }
  | { kind: 'failed'; reason: IndirectResolutionFailure }

function resolveStrictMaxNonNegativeInt(
  buf: Buffer,
  value: PdfValue | undefined,
  getIndex: () => IndirectObjectIndex,
): OptionalIntResolution {
  if (value === undefined || value.kind === 'null') return { kind: 'absent' }
  const resolved = resolveAllIndirectValues(buf, value, getIndex)
  if (resolved.status === 'aborted') return { kind: 'failed', reason: 'aborted' }
  if (resolved.status === 'budget_exceeded') return { kind: 'failed', reason: 'too_many_indirect_references' }
  if (resolved.status !== 'ok' || resolved.values.length === 0) return { kind: 'invalid' }
  let maxValue: number | null = null
  for (const candidate of resolved.values) {
    if (candidate.kind === 'null') continue
    if (candidate.kind !== 'number' || !Number.isSafeInteger(candidate.value) || candidate.value < 0) {
      return { kind: 'invalid' }
    }
    maxValue = maxValue === null ? candidate.value : Math.max(maxValue, candidate.value)
  }
  return maxValue === null ? { kind: 'absent' } : { kind: 'value', value: maxValue }
}

function extractFilterNamesFromValue(
  buf: Buffer,
  value: PdfValue,
  getIndex: () => IndirectObjectIndex,
): string[] | null {
  if (value.kind === 'null') return []
  if (value.kind === 'name') return [value.value]
  if (value.kind === 'array') {
    const index = getIndex()
    const names: string[] = []
    for (const item of value.items) {
      if (consumeResolutionWork(index)) return null
      const resolvedItems = resolveAllIndirectValues(buf, item, getIndex)
      if (resolvedItems.status !== 'ok' || resolvedItems.values.length === 0) return null
      let uniqueName: string | null = null
      for (const candidate of resolvedItems.values) {
        if (candidate.kind !== 'name') return null
        if (uniqueName === null) uniqueName = candidate.value
        else if (uniqueName !== candidate.value) return null
      }
      if (uniqueName === null) return null
      names.push(uniqueName)
    }
    return names
  }
  return null
}

function resolveFilterNamesFromEntry(
  buf: Buffer,
  rawFilter: PdfValue | undefined,
  getIndex: () => IndirectObjectIndex,
): string[] | null {
  if (rawFilter === undefined || rawFilter.kind === 'null') return []
  const resolved = resolveAllIndirectValues(buf, rawFilter, getIndex)
  if (resolved.status !== 'ok' || resolved.values.length === 0) return null
  let canonical: string[] | null = null
  for (const candidate of resolved.values) {
    const list = extractFilterNamesFromValue(buf, candidate, getIndex)
    if (list === null) return null
    if (canonical === null) {
      canonical = list
    } else if (
      canonical.length !== list.length
      || canonical.some((name, idx) => normalizeFilterName(name) !== normalizeFilterName(list[idx]))
    ) {
      return null
    }
  }
  return canonical
}

function resolveStreamFilterNames(
  buf: Buffer,
  dict: Map<string, PdfValue>,
  getIndex: () => IndirectObjectIndex,
): string[] | null {
  // Match pdfjs-dist `dict.get("F", "Filter")`: check abbreviated `/F` before `/Filter`.
  // In standard PDFs, `/F` can also be a file-specification string/dict; only treat
  // name/array/unresolved-ref `/F` values as filter specifications.
  const rawShortFilter = dict.get('F')
  if (rawShortFilter !== undefined && rawShortFilter.kind !== 'null') {
    const resolvedShort = resolveAllIndirectValues(buf, rawShortFilter, getIndex)
    if (resolvedShort.status !== 'ok' || resolvedShort.values.length === 0) return null
    const allFileSpecLike = resolvedShort.values.every(
      (candidate) => candidate.kind === 'dict' || candidate.kind === 'other' || candidate.kind === 'null',
    )
    if (!allFileSpecLike) {
      return resolveFilterNamesFromEntry(buf, rawShortFilter, getIndex)
    }
  }
  return resolveFilterNamesFromEntry(buf, dict.get('Filter'), getIndex)
}

function extractParmsDictStagesFromValue(
  buf: Buffer,
  value: PdfValue,
  getIndex: () => IndirectObjectIndex,
): Array<Array<Map<string, PdfValue>>> | null {
  if (value.kind === 'null') return []
  if (value.kind === 'dict') return [[value.entries]]
  if (value.kind === 'array') {
    const index = getIndex()
    const stages: Array<Array<Map<string, PdfValue>>> = []
    for (const item of value.items) {
      if (consumeResolutionWork(index)) return null
      if (item.kind === 'null') {
        stages.push([])
        continue
      }
      const resolvedItems = resolveAllIndirectValues(buf, item, getIndex)
      if (resolvedItems.status !== 'ok' || resolvedItems.values.length === 0) return null
      const stageDicts: Array<Map<string, PdfValue>> = []
      for (const entry of resolvedItems.values) {
        if (entry.kind === 'null') continue
        if (entry.kind === 'dict') stageDicts.push(entry.entries)
        else return null
      }
      stages.push(stageDicts)
    }
    return stages
  }
  return null
}

function resolveDecodeParmsCandidates(
  buf: Buffer,
  dict: Map<string, PdfValue>,
  getIndex: () => IndirectObjectIndex,
): Array<Array<Array<Map<string, PdfValue>>>> | null {
  // Match pdfjs-dist `dict.get("DP", "DecodeParms")` (`/DP` takes precedence over `/DecodeParms`),
  // and if both keys are present or an indirect ref has incremental/shadowed definitions, inspect
  // every candidate definition and fail closed on any unresolved indirect reference.
  const sources: PdfValue[] = []
  const rawDp = dict.get('DP')
  const rawDecodeParms = dict.get('DecodeParms')
  if (rawDp !== undefined && rawDp.kind !== 'null') sources.push(rawDp)
  if (rawDecodeParms !== undefined && rawDecodeParms.kind !== 'null') sources.push(rawDecodeParms)
  if (sources.length === 0) return []

  const index = getIndex()
  const allCandidates: Array<Array<Array<Map<string, PdfValue>>>> = []
  for (const source of sources) {
    const resolved = resolveAllIndirectValues(buf, source, getIndex)
    if (resolved.status !== 'ok' || resolved.values.length === 0) return null
    for (const candidate of resolved.values) {
      if (consumeResolutionWork(index)) return null
      const stages = extractParmsDictStagesFromValue(buf, candidate, getIndex)
      if (stages === null) return null
      allCandidates.push(stages)
    }
  }
  return allCandidates
}

function normalizeFilterName(name: string): string {
  switch (name) {
    case 'Fl':
    case 'FlateDecode':
      return 'FlateDecode'
    case 'AHx':
    case 'ASCIIHexDecode':
      return 'ASCIIHexDecode'
    case 'A85':
    case 'ASCII85Decode':
      return 'ASCII85Decode'
    case 'LZW':
    case 'LZWDecode':
      return 'LZWDecode'
    case 'RL':
    case 'RunLengthDecode':
      return 'RunLengthDecode'
    case 'CCF':
    case 'CCITTFaxDecode':
      return 'CCITTFaxDecode'
    case 'DCT':
    case 'DCTDecode':
      return 'DCTDecode'
    case 'JPX':
    case 'JPXDecode':
      return 'JPXDecode'
    case 'JBIG2Decode':
      return 'JBIG2Decode'
    case 'BrotliDecode':
      return 'BrotliDecode'
    case 'Crypt':
      return 'Crypt'
    default:
      return name
  }
}

function hasPdfEncryptEntry(buf: Buffer): boolean {
  const lineScanner = new LineCommentScanner(buf)
  let pos = 0
  while (pos < buf.length) {
    const idx = buf.indexOf('/Encrypt', pos, 'latin1')
    if (idx < 0) return false
    const afterIdx = idx + 8
    pos = afterIdx
    if (afterIdx >= buf.length || !isPdfBoundary(buf[afterIdx])) continue
    if (lineScanner.isInsideComment(idx)) continue
    const valStart = skipWhitespaceAndComments(buf, afterIdx, buf.length)
    if (valStart >= buf.length) continue
    const parsed = parsePdfValue(buf, valStart, Math.min(buf.length, valStart + 512), 0)
    if (parsed && (parsed.value.kind === 'ref' || parsed.value.kind === 'dict')) {
      return true
    }
  }
  return false
}

function skipStreamKeywordToNextLine(buf: Buffer, afterKeywordPos: number): number {
  let cursor = afterKeywordPos
  while (cursor < buf.length) {
    const byte = buf[cursor]
    if (byte === 0x0d) {
      return cursor + 1 < buf.length && buf[cursor + 1] === 0x0a ? cursor + 2 : cursor + 1
    }
    if (byte === 0x0a) {
      return cursor + 1
    }
    cursor += 1
  }
  return -1
}

function matchesEndstreamAt(buf: Buffer, offset: number): number {
  let cursor = offset
  while (
    cursor < buf.length
    && (buf[cursor] === 0x20 || buf[cursor] === 0x09 || buf[cursor] === 0x0d || buf[cursor] === 0x0a)
  ) {
    cursor += 1
  }
  if (
    cursor + ENDSTREAM_TOKEN.length <= buf.length
    && buf.subarray(cursor, cursor + ENDSTREAM_TOKEN.length).equals(ENDSTREAM_TOKEN)
    && isPdfBoundary(buf[cursor + ENDSTREAM_TOKEN.length])
  ) {
    return cursor
  }
  return -1
}

function locateStreamDataEnd(
  buf: Buffer,
  streamStart: number,
  declaredLength: number | null,
): number {
  if (declaredLength !== null && streamStart + declaredLength <= buf.length) {
    if (matchesEndstreamAt(buf, streamStart + declaredLength) >= 0) {
      return streamStart + declaredLength
    }
  }

  let searchPos = streamStart
  while (searchPos < buf.length) {
    const endIdx = buf.indexOf(ENDSTREAM_TOKEN, searchPos)
    if (endIdx < 0) break
    if (isPdfBoundary(buf[endIdx + ENDSTREAM_TOKEN.length])) {
      let dataEnd = endIdx
      if (dataEnd >= streamStart + 2 && buf[dataEnd - 2] === 0x0d && buf[dataEnd - 1] === 0x0a) {
        dataEnd -= 2
      } else if (dataEnd >= streamStart + 1 && (buf[dataEnd - 1] === 0x0a || buf[dataEnd - 1] === 0x0d)) {
        dataEnd -= 1
      }
      return dataEnd
    }
    searchPos = endIdx + ENDSTREAM_TOKEN.length
  }

  return buf.length
}

type SlabBufferWriter = {
  writeByte: (byte: number) => boolean
  writeBytes: (source: Uint8Array, start: number, count: number) => boolean
  toBuffer: () => Buffer
  size: () => number
}

function createSlabBufferWriter(maxOutputBytes: number, keepOutput: boolean): SlabBufferWriter {
  const slabs: Buffer[] = []
  let activeSlab: Buffer | null = null
  let activeOffset = 0
  let totalWritten = 0

  const ensureSlab = (needed: number) => {
    if (!keepOutput) return
    if (activeSlab && activeOffset + needed <= activeSlab.length) return
    if (activeSlab && activeOffset > 0) {
      slabs.push(activeSlab.subarray(0, activeOffset))
    }
    const remaining = Math.max(0, maxOutputBytes - totalWritten)
    const slabSize = Math.min(remaining, Math.max(SLAB_BUFFER_BYTES, needed))
    activeSlab = Buffer.allocUnsafe(slabSize)
    activeOffset = 0
  }

  return {
    writeByte(byte: number): boolean {
      if (totalWritten >= maxOutputBytes) return false
      if (keepOutput) {
        ensureSlab(1)
        activeSlab![activeOffset] = byte & 0xff
        activeOffset += 1
      }
      totalWritten += 1
      return true
    },
    writeBytes(source: Uint8Array, start: number, count: number): boolean {
      if (totalWritten + count > maxOutputBytes) return false
      if (keepOutput && count > 0) {
        ensureSlab(count)
        activeSlab!.set(source.subarray(start, start + count), activeOffset)
        activeOffset += count
      }
      totalWritten += count
      return true
    },
    toBuffer(): Buffer {
      if (!keepOutput) return Buffer.alloc(0)
      if (activeSlab && activeOffset > 0) {
        slabs.push(activeSlab.subarray(0, activeOffset))
        activeSlab = null
        activeOffset = 0
      }
      if (slabs.length === 0) return Buffer.alloc(0)
      if (slabs.length === 1) return slabs[0]
      return Buffer.concat(slabs, totalWritten)
    },
    size(): number {
      return totalWritten
    },
  }
}

type DoScanResult = {
  counts: Map<string, number>
  unattributedDoCount: number
  gsCounts: Map<string, number>
  unattributedGsCount: number
  patternCounts: Map<string, number>
  unattributedPatternCount: number
  smallBuf: Buffer | null
  headBytes: Buffer | null
  tailBytes: Buffer | null
  needsInlineFallback: boolean
}

type StageDecodeResult =
  | {
      ok: true
      expandedBytes: number
      output: Buffer | null
      inlineCandidate: Buffer | null
      doScan?: DoScanResult | null
    }
  | { ok: false; code: 'limit' | 'data' | 'aborted' }

type PdfContentOperand =
  | { kind: 'name'; value: string }
  | { kind: 'truncated_name' }
  | { kind: 'other' }

type PdfContentOpSpec = {
  numArgs: number
  variableArgs?: boolean
}

// Exact operator arities from pdfjs-dist `EvaluatorPreprocessor.opMap`.
const PDF_CONTENT_OP_SPECS: Readonly<Record<string, PdfContentOpSpec>> = Object.assign(Object.create(null), {
  w: { numArgs: 1 }, J: { numArgs: 1 }, j: { numArgs: 1 }, M: { numArgs: 1 },
  d: { numArgs: 2 }, ri: { numArgs: 1 }, i: { numArgs: 1 }, gs: { numArgs: 1 },
  q: { numArgs: 0 }, Q: { numArgs: 0 }, cm: { numArgs: 6 }, m: { numArgs: 2 },
  l: { numArgs: 2 }, c: { numArgs: 6 }, v: { numArgs: 4 }, y: { numArgs: 4 },
  h: { numArgs: 0 }, re: { numArgs: 4 }, S: { numArgs: 0 }, s: { numArgs: 0 },
  f: { numArgs: 0 }, F: { numArgs: 0 }, 'f*': { numArgs: 0 }, B: { numArgs: 0 },
  'B*': { numArgs: 0 }, b: { numArgs: 0 }, 'b*': { numArgs: 0 }, n: { numArgs: 0 },
  W: { numArgs: 0 }, 'W*': { numArgs: 0 }, BT: { numArgs: 0 }, ET: { numArgs: 0 },
  Tc: { numArgs: 1 }, Tw: { numArgs: 1 }, Tz: { numArgs: 1 }, TL: { numArgs: 1 },
  Tf: { numArgs: 2 }, Tr: { numArgs: 1 }, Ts: { numArgs: 1 }, Td: { numArgs: 2 },
  TD: { numArgs: 2 }, Tm: { numArgs: 6 }, 'T*': { numArgs: 0 }, Tj: { numArgs: 1 },
  TJ: { numArgs: 1 }, "'": { numArgs: 1 }, '"': { numArgs: 3 }, d0: { numArgs: 2 },
  d1: { numArgs: 6 }, CS: { numArgs: 1 }, cs: { numArgs: 1 },
  SC: { numArgs: 4, variableArgs: true }, SCN: { numArgs: 33, variableArgs: true },
  sc: { numArgs: 4, variableArgs: true }, scn: { numArgs: 33, variableArgs: true },
  G: { numArgs: 1 }, g: { numArgs: 1 }, RG: { numArgs: 3 }, rg: { numArgs: 3 },
  K: { numArgs: 4 }, k: { numArgs: 4 }, sh: { numArgs: 1 }, BI: { numArgs: 0 },
  ID: { numArgs: 0 }, EI: { numArgs: 1 }, Do: { numArgs: 1 }, MP: { numArgs: 1 },
  DP: { numArgs: 2 }, BMC: { numArgs: 1 }, BDC: { numArgs: 2 }, EMC: { numArgs: 0 },
  BX: { numArgs: 0 }, EX: { numArgs: 0 },
})

const MAX_POST_EI_CHECK_BYTES = 15
const MAX_INLINE_FALLBACK_EI_CANDIDATES = 16

function isPdfNumericOrBoolLiteral(token: string): boolean {
  return token === 'true' || token === 'false' || /^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(token)
}

function isSuspiciousPostEiByte(byte: number): boolean {
  if (byte > 0x7e) return true
  if (byte < 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0c && byte !== 0x0d && byte !== 0x00) {
    return true
  }
  return false
}

class DoOperatorScanner {
  private mode:
    | 'normal'
    | 'comment'
    | 'string'
    | 'string_escape'
    | 'hex_string'
    | 'name'
    | 'token'
    | 'lt_pending'
    | 'gt_pending' = 'normal'
  private inlineState: 'none' | 'dict' | 'id_ws' | 'id_cr' | 'data' | 'data_e' | 'data_ei' = 'none'
  private parenDepth = 0
  private containerStack: Array<'dict' | 'array'> = []
  private args: PdfContentOperand[] = []
  private nonProcessedArgs: PdfContentOperand[] = []
  private tokenBuf: number[] = []
  private tokenTruncated = false
  private sawInlineImage = false
  private postEiCheckRemaining = 0
  private hadPostEiSuspiciousBytes = false
  private totalFedBytes = 0
  private smallChunks: Buffer[] | null
  private headChunks: Buffer[] = []
  private headLen = 0
  private tailBuf: Buffer = Buffer.alloc(0)
  readonly counts = new Map<string, number>()
  readonly gsCounts = new Map<string, number>()
  readonly patternCounts = new Map<string, number>()
  unattributedDoCount = 0
  unattributedGsCount = 0
  unattributedPatternCount = 0

  constructor(private readonly captureBoundaryBytes = true) {
    this.smallChunks = captureBoundaryBytes ? [] : null
  }

  private pushArg(operand: PdfContentOperand): void {
    if (this.inlineState !== 'none' || this.containerStack.length > 0) return
    if (this.args.length >= MAX_DO_NAME_STACK) {
      this.pushNonProcessed(this.args.shift()!)
    }
    this.args.push(operand)
  }

  private pushNonProcessed(operand: PdfContentOperand): void {
    if (this.nonProcessedArgs.length >= MAX_DO_NAME_STACK) {
      this.nonProcessedArgs.shift()
    }
    this.nonProcessedArgs.push(operand)
  }

  private finishName(): void {
    if (this.inlineState === 'none' && this.containerStack.length === 0) {
      if (this.tokenTruncated) {
        this.pushArg({ kind: 'truncated_name' })
      } else {
        const raw = Buffer.from(this.tokenBuf)
        this.pushArg({ kind: 'name', value: decodePdfName(raw, 0, raw.length) })
      }
    }
    this.tokenBuf.length = 0
    this.tokenTruncated = false
  }

  private finishToken(): boolean {
    const token = !this.tokenTruncated && this.tokenBuf.length <= 32
      ? Buffer.from(this.tokenBuf).toString('latin1')
      : null
    this.tokenBuf.length = 0
    this.tokenTruncated = false

    if (this.inlineState === 'dict') {
      if (token === 'ID') {
        this.inlineState = 'id_ws'
        return true
      }
      return false
    }
    if (this.containerStack.length > 0 || token === null) return false

    if (token === 'null') {
      // Match pdfjs-dist `EvaluatorPreprocessor.read`: `if (obj !== null)` ignores `null`.
      return false
    }

    if (isPdfNumericOrBoolLiteral(token)) {
      this.pushArg({ kind: 'other' })
      return false
    }

    const opSpec = PDF_CONTENT_OP_SPECS[token]
    if (!opSpec) {
      // Unknown command: pdfjs-dist ignores it and leaves `args` untouched.
      return false
    }

    if (token === 'BI') {
      this.sawInlineImage = true
      this.inlineState = 'dict'
      this.args.length = 0
      return false
    }

    if (!opSpec.variableArgs) {
      while (this.args.length > opSpec.numArgs) {
        this.pushNonProcessed(this.args.shift()!)
      }
      while (this.args.length < opSpec.numArgs && this.nonProcessedArgs.length > 0) {
        this.args.unshift(this.nonProcessedArgs.pop()!)
      }
      if (this.args.length < opSpec.numArgs) {
        this.args.length = 0
        return false
      }
    }

    if (token === 'Do') {
      const target = this.args[0]
      if (target?.kind === 'name') {
        this.counts.set(target.value, (this.counts.get(target.value) ?? 0) + 1)
      } else if (target?.kind === 'truncated_name') {
        this.unattributedDoCount += 1
      }
    } else if (token === 'gs') {
      const target = this.args[0]
      if (target?.kind === 'name') {
        this.gsCounts.set(target.value, (this.gsCounts.get(target.value) ?? 0) + 1)
      } else if (target?.kind === 'truncated_name') {
        this.unattributedGsCount += 1
      }
    } else if (token === 'scn' || token === 'SCN') {
      const target = this.args[this.args.length - 1]
      if (target?.kind === 'name') {
        this.patternCounts.set(target.value, (this.patternCounts.get(target.value) ?? 0) + 1)
      } else if (target?.kind === 'truncated_name') {
        this.unattributedPatternCount += 1
      }
    }

    this.args.length = 0
    return false
  }

  private recordBoundaryChunk(chunk: Buffer): void {
    if (!this.captureBoundaryBytes || chunk.length === 0) return
    this.totalFedBytes += chunk.length
    if (this.smallChunks !== null) {
      if (this.totalFedBytes <= MAX_SMALL_STREAM_CAPTURE_BYTES) {
        this.smallChunks.push(Buffer.from(chunk))
      } else {
        const existing = Buffer.concat(this.smallChunks)
        this.smallChunks = null
        const headSlice = existing.subarray(0, Math.min(existing.length, MAX_BOUNDARY_SLICE_BYTES))
        if (headSlice.length > 0) {
          this.headChunks.push(Buffer.from(headSlice))
          this.headLen = headSlice.length
        }
        const combined = Buffer.concat([existing, chunk])
        const tailStart = Math.max(0, combined.length - MAX_BOUNDARY_SLICE_BYTES)
        this.tailBuf = Buffer.from(combined.subarray(tailStart))
      }
      return
    }
    if (this.headLen < MAX_BOUNDARY_SLICE_BYTES) {
      const take = Math.min(chunk.length, MAX_BOUNDARY_SLICE_BYTES - this.headLen)
      this.headChunks.push(Buffer.from(chunk.subarray(0, take)))
      this.headLen += take
    }
    if (chunk.length >= MAX_BOUNDARY_SLICE_BYTES) {
      this.tailBuf = Buffer.from(chunk.subarray(chunk.length - MAX_BOUNDARY_SLICE_BYTES))
    } else {
      const combined = Buffer.concat([this.tailBuf, chunk])
      const tailStart = Math.max(0, combined.length - MAX_BOUNDARY_SLICE_BYTES)
      this.tailBuf = Buffer.from(combined.subarray(tailStart))
    }
  }

  feed(chunk: Buffer): void {
    this.recordBoundaryChunk(chunk)
    for (let index = 0; index < chunk.length; index += 1) {
      const byte = chunk[index]

      if (this.inlineState === 'id_ws') {
        if (byte === 0x0d) {
          this.inlineState = 'id_cr'
          continue
        }
        if (isPdfWhitespace(byte)) {
          this.inlineState = 'data'
          continue
        }
        this.inlineState = 'data'
        // Fall through into data with this byte
      } else if (this.inlineState === 'id_cr') {
        this.inlineState = 'data'
        if (byte === 0x0a) continue
        // Fall through into data with this byte
      }

      // Match pdfjs-dist `Parser.findDefaultInlineStreamEnd`: `EI` followed by any PDF
      // boundary exits inline image data even without preceding whitespace.
      if (this.inlineState === 'data_ei') {
        if (isPdfBoundary(byte)) {
          this.inlineState = 'none'
          this.mode = 'normal'
          this.postEiCheckRemaining = MAX_POST_EI_CHECK_BYTES
          // Fall through to process this boundary byte in normal mode
        } else {
          this.inlineState = byte === 0x45 ? 'data_e' : 'data'
          continue
        }
      } else if (this.inlineState === 'data_e') {
        if (byte === 0x49) {
          this.inlineState = 'data_ei'
        } else {
          this.inlineState = byte === 0x45 ? 'data_e' : 'data'
        }
        continue
      } else if (this.inlineState === 'data') {
        if (byte === 0x45) {
          this.inlineState = 'data_e'
        }
        continue
      }

      if (this.postEiCheckRemaining > 0) {
        this.postEiCheckRemaining -= 1
        if (isSuspiciousPostEiByte(byte)) {
          this.hadPostEiSuspiciousBytes = true
        }
      }

      if (this.mode === 'comment') {
        if (byte === 0x0a || byte === 0x0d) this.mode = 'normal'
        continue
      }

      if (this.mode === 'string_escape') {
        this.mode = 'string'
        continue
      }

      if (this.mode === 'string') {
        if (byte === 0x5c) {
          this.mode = 'string_escape'
        } else if (byte === 0x28) {
          this.parenDepth += 1
        } else if (byte === 0x29) {
          this.parenDepth -= 1
          if (this.parenDepth === 0) {
            this.mode = 'normal'
            this.pushArg({ kind: 'other' })
          }
        }
        continue
      }

      if (this.mode === 'hex_string') {
        if (byte === 0x3e) {
          this.mode = 'normal'
          this.pushArg({ kind: 'other' })
        }
        continue
      }

      if (this.mode === 'lt_pending') {
        if (byte === 0x3c) {
          this.containerStack.push('dict')
          this.mode = 'normal'
          continue
        }
        if (byte === 0x3e) {
          this.mode = 'normal'
          this.pushArg({ kind: 'other' })
          continue
        }
        this.mode = 'hex_string'
        continue
      }

      if (this.mode === 'gt_pending') {
        this.mode = 'normal'
        if (byte === 0x3e) {
          if (this.containerStack[this.containerStack.length - 1] === 'dict') {
            this.containerStack.pop()
            if (this.containerStack.length === 0) this.pushArg({ kind: 'other' })
          }
          continue
        }
        // Fall through to process this byte in normal mode
      }

      if (this.mode === 'name') {
        if (isPdfWhitespace(byte) || isPdfDelimiter(byte)) {
          this.finishName()
          this.mode = 'normal'
        } else {
          if (this.tokenBuf.length < MAX_DO_LEXER_TOKEN_BYTES) {
            this.tokenBuf.push(byte)
          } else {
            this.tokenTruncated = true
          }
          continue
        }
      } else if (this.mode === 'token') {
        if (isPdfWhitespace(byte) || isPdfDelimiter(byte)) {
          const enteredInlineData = this.finishToken()
          this.mode = 'normal'
          if (enteredInlineData) {
            if (byte === 0x0d) {
              this.inlineState = 'id_cr'
              continue
            }
            if (isPdfWhitespace(byte)) {
              this.inlineState = 'data'
              continue
            }
            this.inlineState = byte === 0x45 ? 'data_e' : 'data'
            continue
          }
        } else {
          if (this.tokenBuf.length < MAX_DO_LEXER_TOKEN_BYTES) {
            this.tokenBuf.push(byte)
          } else {
            this.tokenTruncated = true
          }
          continue
        }
      }

      if (isPdfWhitespace(byte)) continue
      if (byte === 0x25) {
        this.mode = 'comment'
        continue
      }
      if (byte === 0x28) {
        this.parenDepth = 1
        this.mode = 'string'
        continue
      }
      if (byte === 0x3c) {
        this.mode = 'lt_pending'
        continue
      }
      if (byte === 0x3e) {
        if (this.containerStack.length > 0) this.mode = 'gt_pending'
        continue
      }
      if (byte === 0x5b) {
        this.containerStack.push('array')
        continue
      }
      if (byte === 0x5d) {
        if (this.containerStack[this.containerStack.length - 1] === 'array') {
          this.containerStack.pop()
          if (this.containerStack.length === 0) this.pushArg({ kind: 'other' })
        }
        continue
      }
      if (byte === 0x2f) {
        this.tokenBuf.length = 0
        this.tokenTruncated = false
        this.mode = 'name'
        continue
      }
      if (isPdfDelimiter(byte)) {
        continue
      }
      this.tokenBuf.length = 0
      this.tokenTruncated = false
      this.tokenBuf.push(byte)
      this.mode = 'token'
    }
  }

  finish(): DoScanResult {
    if (this.inlineState === 'data_ei') {
      this.inlineState = 'none'
    }
    if (this.mode === 'token') {
      this.finishToken()
      this.mode = 'normal'
    } else if (this.mode === 'name') {
      this.finishName()
      this.mode = 'normal'
    }
    const endedUnclosed =
      this.inlineState !== 'none'
      || this.mode === 'string'
      || this.mode === 'string_escape'
      || this.mode === 'hex_string'
      || this.containerStack.length > 0
    const smallBuf = this.smallChunks !== null ? Buffer.concat(this.smallChunks) : null
    const headBytes = smallBuf === null && this.headChunks.length > 0 ? Buffer.concat(this.headChunks) : null
    const tailBytes = smallBuf === null && this.tailBuf.length > 0 ? this.tailBuf : null
    return {
      counts: this.counts,
      unattributedDoCount: this.unattributedDoCount,
      gsCounts: this.gsCounts,
      unattributedGsCount: this.unattributedGsCount,
      patternCounts: this.patternCounts,
      unattributedPatternCount: this.unattributedPatternCount,
      smallBuf,
      headBytes,
      tailBytes,
      needsInlineFallback: this.sawInlineImage && (endedUnclosed || this.hadPostEiSuspiciousBytes),
    }
  }
}

function mergeCountMapMax(target: Map<string, number>, candidate: Map<string, number>): void {
  for (const [key, value] of candidate) {
    const existing = target.get(key) ?? 0
    if (value > existing) target.set(key, value)
  }
}

function applyInlineFallbackRescan(primary: DoScanResult, inlineBuf: Buffer | null): DoScanResult {
  if (!primary.needsInlineFallback || !inlineBuf || inlineBuf.length === 0) return primary
  const counts = new Map(primary.counts)
  const gsCounts = new Map(primary.gsCounts)
  const patternCounts = new Map(primary.patternCounts)
  let unattributedDoCount = primary.unattributedDoCount
  let unattributedGsCount = primary.unattributedGsCount
  let unattributedPatternCount = primary.unattributedPatternCount

  let searchPos = 0
  let scannedCandidates = 0
  while (searchPos + 2 <= inlineBuf.length && scannedCandidates < MAX_INLINE_FALLBACK_EI_CANDIDATES) {
    const eiIdx = inlineBuf.indexOf('EI', searchPos, 'latin1')
    if (eiIdx < 0) break
    const afterEi = eiIdx + 2
    searchPos = afterEi
    if (afterEi < inlineBuf.length && !isPdfBoundary(inlineBuf[afterEi])) continue
    scannedCandidates += 1
    const scanner = new DoOperatorScanner(false)
    scanner.feed(inlineBuf.subarray(afterEi))
    const candidate = scanner.finish()
    mergeCountMapMax(counts, candidate.counts)
    mergeCountMapMax(gsCounts, candidate.gsCounts)
    mergeCountMapMax(patternCounts, candidate.patternCounts)
    if (candidate.unattributedDoCount > unattributedDoCount) unattributedDoCount = candidate.unattributedDoCount
    if (candidate.unattributedGsCount > unattributedGsCount) unattributedGsCount = candidate.unattributedGsCount
    if (candidate.unattributedPatternCount > unattributedPatternCount) {
      unattributedPatternCount = candidate.unattributedPatternCount
    }
  }

  return {
    ...primary,
    counts,
    unattributedDoCount,
    gsCounts,
    unattributedGsCount,
    patternCounts,
    unattributedPatternCount,
  }
}

function scanDoOperatorsInBuffer(buf: Buffer, captureBoundaryBytes = true): DoScanResult {
  const scanner = new DoOperatorScanner(captureBoundaryBytes)
  if (buf.length > 0) scanner.feed(buf)
  return applyInlineFallbackRescan(scanner.finish(), buf)
}

function decodeAsciiHexBounded(input: Buffer, maxOutputBytes: number, keepOutput: boolean): StageDecodeResult {
  const writer = createSlabBufferWriter(maxOutputBytes, keepOutput)
  let highNibble = -1

  for (let index = 0; index < input.length; index += 1) {
    const byte = input[index]
    if (byte === 0x3e) break
    if (isPdfWhitespace(byte)) continue
    const nibble = hexNibble(byte)
    if (nibble < 0) return { ok: false, code: 'data' }
    if (highNibble < 0) {
      highNibble = nibble
    } else {
      if (!writer.writeByte((highNibble << 4) | nibble)) return { ok: false, code: 'limit' }
      highNibble = -1
    }
  }
  if (highNibble >= 0) {
    if (!writer.writeByte(highNibble << 4)) return { ok: false, code: 'limit' }
  }
  const output = keepOutput ? writer.toBuffer() : null
  return { ok: true, expandedBytes: writer.size(), output, inlineCandidate: output }
}

function decodeAscii85Bounded(input: Buffer, maxOutputBytes: number, keepOutput: boolean): StageDecodeResult {
  const writer = createSlabBufferWriter(maxOutputBytes, keepOutput)
  const group = [0, 0, 0, 0, 0]
  let groupLen = 0

  for (let index = 0; index < input.length; index += 1) {
    const byte = input[index]
    if (isPdfWhitespace(byte)) continue
    if (byte === 0x7e && index + 1 < input.length && input[index + 1] === 0x3e) break
    if (byte === 0x7a) {
      if (groupLen !== 0) return { ok: false, code: 'data' }
      for (let zeroIndex = 0; zeroIndex < 4; zeroIndex += 1) {
        if (!writer.writeByte(0)) return { ok: false, code: 'limit' }
      }
      continue
    }
    if (byte < 0x21 || byte > 0x75) return { ok: false, code: 'data' }
    group[groupLen] = byte - 0x21
    groupLen += 1
    if (groupLen === 5) {
      let value = 0
      for (let digitIdx = 0; digitIdx < 5; digitIdx += 1) value = value * 85 + group[digitIdx]
      if (value > 0xffffffff) return { ok: false, code: 'data' }
      if (
        !writer.writeByte((value >>> 24) & 0xff)
        || !writer.writeByte((value >>> 16) & 0xff)
        || !writer.writeByte((value >>> 8) & 0xff)
        || !writer.writeByte(value & 0xff)
      ) {
        return { ok: false, code: 'limit' }
      }
      groupLen = 0
    }
  }

  if (groupLen === 1) return { ok: false, code: 'data' }
  if (groupLen > 1) {
    for (let padIdx = groupLen; padIdx < 5; padIdx += 1) group[padIdx] = 84
    let value = 0
    for (let digitIdx = 0; digitIdx < 5; digitIdx += 1) value = value * 85 + group[digitIdx]
    if (value > 0xffffffff) return { ok: false, code: 'data' }
    const outCount = groupLen - 1
    for (let byteIdx = 0; byteIdx < outCount; byteIdx += 1) {
      if (!writer.writeByte((value >>> (24 - byteIdx * 8)) & 0xff)) return { ok: false, code: 'limit' }
    }
  }

  const output = keepOutput ? writer.toBuffer() : null
  return { ok: true, expandedBytes: writer.size(), output, inlineCandidate: output }
}

function decodeRunLengthBounded(input: Buffer, maxOutputBytes: number, keepOutput: boolean): StageDecodeResult {
  const writer = createSlabBufferWriter(maxOutputBytes, keepOutput)
  let index = 0

  while (index < input.length) {
    const lengthByte = input[index]
    index += 1
    if (lengthByte === 128) break
    if (lengthByte < 128) {
      const count = lengthByte + 1
      if (index + count > input.length) return { ok: false, code: 'data' }
      if (!writer.writeBytes(input, index, count)) return { ok: false, code: 'limit' }
      index += count
    } else {
      const count = 257 - lengthByte
      if (index >= input.length) return { ok: false, code: 'data' }
      const repeatedByte = input[index]
      index += 1
      for (let repeatIdx = 0; repeatIdx < count; repeatIdx += 1) {
        if (!writer.writeByte(repeatedByte)) return { ok: false, code: 'limit' }
      }
    }
  }

  const output = keepOutput ? writer.toBuffer() : null
  return { ok: true, expandedBytes: writer.size(), output, inlineCandidate: output }
}

function decodeLzwBounded(
  input: Buffer,
  maxOutputBytes: number,
  keepOutput: boolean,
  earlyChange: number,
): StageDecodeResult {
  const MAX_DICT = 4096
  const CLEAR_CODE = 256
  const EOD_CODE = 257
  const early = earlyChange === 0 ? 0 : 1

  const prefix = new Int32Array(MAX_DICT)
  const suffix = new Uint8Array(MAX_DICT)
  const length = new Int32Array(MAX_DICT)
  const decodeBuf = new Uint8Array(MAX_DICT)
  for (let codeIdx = 0; codeIdx < 256; codeIdx += 1) {
    prefix[codeIdx] = -1
    suffix[codeIdx] = codeIdx
    length[codeIdx] = 1
  }

  const writer = createSlabBufferWriter(maxOutputBytes, keepOutput)
  let nextCode = 258
  let codeSize = 9
  let prevCode = -1
  let bitPos = 0
  const totalBits = input.length * 8

  const readCode = (): number => {
    if (bitPos + codeSize > totalBits) return EOD_CODE
    let code = 0
    for (let bitIdx = 0; bitIdx < codeSize; bitIdx += 1) {
      const byteIdx = bitPos >> 3
      const shift = 7 - (bitPos & 7)
      code = (code << 1) | ((input[byteIdx] >> shift) & 1)
      bitPos += 1
    }
    return code
  }

  const resetTable = () => {
    nextCode = 258
    codeSize = 9
    prevCode = -1
  }

  while (true) {
    const code = readCode()
    if (code === EOD_CODE) break
    if (code === CLEAR_CODE) {
      resetTable()
      continue
    }

    let entryLen: number
    let firstByte: number

    if (code < nextCode) {
      entryLen = length[code]
      let currentCode = code
      let writeIdx = entryLen - 1
      while (currentCode >= 0) {
        decodeBuf[writeIdx] = suffix[currentCode]
        currentCode = prefix[currentCode]
        writeIdx -= 1
      }
      firstByte = decodeBuf[0]
      if (!writer.writeBytes(decodeBuf, 0, entryLen)) return { ok: false, code: 'limit' }
    } else if (code === nextCode && prevCode >= 0) {
      const prevLen = length[prevCode]
      entryLen = prevLen + 1
      if (entryLen > MAX_DICT) return { ok: false, code: 'data' }
      let currentCode = prevCode
      let writeIdx = prevLen - 1
      while (currentCode >= 0) {
        decodeBuf[writeIdx] = suffix[currentCode]
        currentCode = prefix[currentCode]
        writeIdx -= 1
      }
      firstByte = decodeBuf[0]
      decodeBuf[prevLen] = firstByte
      if (!writer.writeBytes(decodeBuf, 0, entryLen)) return { ok: false, code: 'limit' }
    } else {
      return { ok: false, code: 'data' }
    }

    if (prevCode >= 0 && nextCode < MAX_DICT) {
      prefix[nextCode] = prevCode
      suffix[nextCode] = firstByte
      length[nextCode] = length[prevCode] + 1
      nextCode += 1
      if (nextCode + early === 512 && codeSize < 10) codeSize = 10
      else if (nextCode + early === 1024 && codeSize < 11) codeSize = 11
      else if (nextCode + early === 2048 && codeSize < 12) codeSize = 12
    }

    prevCode = code
  }

  const output = keepOutput ? writer.toBuffer() : null
  return { ok: true, expandedBytes: writer.size(), output, inlineCandidate: output }
}

function findInlineImageTokenOffset(chunk: Buffer, tail: Buffer): number {
  const combined = tail.length > 0 ? Buffer.concat([tail, chunk]) : chunk
  let searchPos = 0
  while (searchPos + 2 <= combined.length) {
    const biIdx = combined.indexOf('BI', searchPos, 'latin1')
    if (biIdx < 0) return -1
    const beforeOk = biIdx === 0 || isPdfBoundary(combined[biIdx - 1])
    const afterByte = combined[biIdx + 2]
    const afterOk = afterByte !== undefined && isPdfBoundary(afterByte)
    if (beforeOk && afterOk) return biIdx
    searchPos = biIdx + 2
  }
  return -1
}

function decompressStreamBounded(
  input: Buffer,
  maxOutputBytes: number,
  keepOutput: boolean,
  mode: 'flate' | 'flate-raw' | 'brotli',
  captureInlineImages: boolean,
  signal?: AbortSignal,
  scanDoOperators = false,
): Promise<StageDecodeResult> {
  if (signal?.aborted) {
    return Promise.resolve({ ok: false, code: 'aborted' })
  }
  if (input.length === 0) {
    return Promise.resolve({
      ok: true,
      expandedBytes: 0,
      output: keepOutput ? Buffer.alloc(0) : null,
      inlineCandidate: null,
      doScan: scanDoOperators
        ? {
            counts: new Map(),
            unattributedDoCount: 0,
            gsCounts: new Map(),
            unattributedGsCount: 0,
            patternCounts: new Map(),
            unattributedPatternCount: 0,
            smallBuf: Buffer.alloc(0),
            headBytes: null,
            tailBytes: null,
            needsInlineFallback: false,
          }
        : null,
    })
  }
  if (maxOutputBytes <= 0) {
    return Promise.resolve({ ok: false, code: 'limit' })
  }

  return new Promise((resolve) => {
    const decompressor =
      mode === 'brotli'
        ? createBrotliDecompress({ chunkSize: INFLATE_OUTPUT_CHUNK_BYTES, maxOutputLength: maxOutputBytes })
        : mode === 'flate-raw'
          ? createInflateRaw({ chunkSize: INFLATE_OUTPUT_CHUNK_BYTES, maxOutputLength: maxOutputBytes })
          : createInflate({ chunkSize: INFLATE_OUTPUT_CHUNK_BYTES, maxOutputLength: maxOutputBytes })

    const chunks: Buffer[] = []
    const inlineChunks: Buffer[] = []
    const doScanner = scanDoOperators ? new DoOperatorScanner() : null
    let inlineCaptureActive = false
    let inlineTail: Buffer = Buffer.alloc(0)
    let expandedBytes = 0
    let settled = false
    let offset = 0

    const onAbort = () => {
      finish({ ok: false, code: 'aborted' })
    }

    const finish = (result: StageDecodeResult) => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      decompressor.destroy()
      resolve(result)
    }

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true })
    }

    decompressor.on('data', (chunk: Buffer) => {
      if (settled) return
      expandedBytes += chunk.length
      if (expandedBytes > maxOutputBytes) {
        finish({ ok: false, code: 'limit' })
        return
      }
      if (doScanner) {
        doScanner.feed(chunk)
      }
      if (keepOutput) {
        chunks.push(chunk)
      } else if (captureInlineImages) {
        if (inlineCaptureActive) {
          inlineChunks.push(chunk)
        } else {
          const combined = inlineTail.length > 0 ? Buffer.concat([inlineTail, chunk]) : chunk
          const biOffset = findInlineImageTokenOffset(combined, Buffer.alloc(0))
          if (biOffset >= 0) {
            inlineCaptureActive = true
            inlineChunks.push(combined.subarray(biOffset))
          } else {
            const tailStart = Math.max(0, combined.length - 3)
            inlineTail = Buffer.from(combined.subarray(tailStart))
          }
        }
      }
    })

    decompressor.on('end', () => {
      const output = keepOutput ? Buffer.concat(chunks, expandedBytes) : null
      const inlineCandidate = keepOutput
        ? output
        : inlineCaptureActive
          ? Buffer.concat(inlineChunks)
          : null
      const doScan = doScanner ? doScanner.finish() : null
      finish({
        ok: true,
        expandedBytes,
        output,
        inlineCandidate,
        doScan,
      })
    })

    decompressor.on('error', (error: NodeJS.ErrnoException) => {
      if (settled) return
      if (error.code === 'ERR_BUFFER_TOO_LARGE') {
        finish({ ok: false, code: 'limit' })
        return
      }
      finish({ ok: false, code: 'data' })
    })

    const pump = () => {
      if (settled) return
      if (signal?.aborted) {
        finish({ ok: false, code: 'aborted' })
        return
      }
      if (offset >= input.length) {
        decompressor.end()
        return
      }
      const nextEnd = Math.min(offset + INFLATE_INPUT_SLICE_BYTES, input.length)
      const slice = input.subarray(offset, nextEnd)
      offset = nextEnd
      decompressor.write(slice, () => {
        if (!settled) setImmediate(pump)
      })
    }

    pump()
  })
}

async function decodeFlateWithRawFallback(
  input: Buffer,
  maxOutputBytes: number,
  keepOutput: boolean,
  captureInlineImages: boolean,
  signal?: AbortSignal,
  scanDoOperators = false,
): Promise<StageDecodeResult> {
  const zlibResult = await decompressStreamBounded(
    input,
    maxOutputBytes,
    keepOutput,
    'flate',
    captureInlineImages,
    signal,
    scanDoOperators,
  )
  if (zlibResult.ok || zlibResult.code === 'limit' || zlibResult.code === 'aborted') return zlibResult
  // Fallback for raw deflate streams or legacy zlib streams missing only the 4-byte
  // Adler-32 trailer (requires genuine Z_STREAM_END; truncated streams still fail closed).
  if (input.length > 2) {
    const strippedHeaderResult = await decompressStreamBounded(
      input.subarray(2),
      maxOutputBytes,
      keepOutput,
      'flate-raw',
      captureInlineImages,
      signal,
      scanDoOperators,
    )
    if (
      strippedHeaderResult.ok
      || strippedHeaderResult.code === 'limit'
      || strippedHeaderResult.code === 'aborted'
    ) {
      return strippedHeaderResult
    }
  }
  return decompressStreamBounded(
    input,
    maxOutputBytes,
    keepOutput,
    'flate-raw',
    captureInlineImages,
    signal,
    scanDoOperators,
  )
}

function parseJpegDimensions(input: Buffer): { width: number; height: number } | null {
  // Match pdfjs-dist `JpegStream.#skipUselessBytes`: scan forward for SOI (`FF D8`).
  let soiIdx = -1
  for (let index = 0; index + 1 < input.length; index += 1) {
    if (input[index] === 0xff && input[index + 1] === 0xd8) {
      soiIdx = index
      break
    }
  }
  if (soiIdx < 0) return null

  let width = 0
  let height = 0
  let foundSof = false
  let cursor = soiIdx + 2

  while (cursor + 3 < input.length) {
    if (input[cursor] !== 0xff) break
    while (cursor < input.length && input[cursor] === 0xff) cursor += 1
    if (cursor >= input.length) break
    const marker = input[cursor]
    cursor += 1
    if (marker === 0xd9) break
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue
    if (cursor + 1 >= input.length) break
    const segmentLength = input.readUInt16BE(cursor)
    if (segmentLength < 2 || cursor + segmentLength > input.length) break
    if (marker === 0xdc && segmentLength >= 4) {
      height = Math.max(height, input.readUInt16BE(cursor + 2))
    } else if (marker === 0xda) {
      // Enter entropy-coded scan data after SOS: scan for DNL (`FF DC 00 04 <height>`)
      // markers that pdfjs-dist re-parses on `DNLMarkerError`.
      cursor += segmentLength
      break
    } else {
      const isSof =
        marker >= 0xc0
        && marker <= 0xcf
        && marker !== 0xc4
        && marker !== 0xc8
        && marker !== 0xcc
      if (isSof && segmentLength >= 7) {
        const sofHeight = input.readUInt16BE(cursor + 3)
        const sofWidth = input.readUInt16BE(cursor + 5)
        width = Math.max(width, sofWidth)
        height = Math.max(height, sofHeight)
        foundSof = true
      }
    }
    cursor += segmentLength
  }

  if (!foundSof) return null

  // Scan the remainder of the JPEG bitstream (including scan data) for DNL (`FF DC`)
  // markers so a SOF0 `width x 1` + DNL `height = 65535` pixel bomb cannot bypass bounds.
  while (cursor + 5 < input.length) {
    if (input[cursor] !== 0xff) {
      cursor += 1
      continue
    }
    while (cursor < input.length && input[cursor] === 0xff) cursor += 1
    if (cursor >= input.length) break
    const marker = input[cursor]
    cursor += 1
    if (marker === 0xd9) break
    if (marker === 0xdc && cursor + 3 < input.length && input.readUInt16BE(cursor) === 4) {
      height = Math.max(height, input.readUInt16BE(cursor + 2))
      cursor += 4
    }
  }

  return width > 0 && height > 0 ? { width, height } : null
}

function readJpxSizAt(input: Buffer, offset: number): { width: number; height: number } | null {
  if (offset < 0 || offset + 22 > input.length) return null
  if (input[offset] !== 0xff || input[offset + 1] !== 0x51) return null
  const lsiz = input.readUInt16BE(offset + 2)
  if (lsiz < 38 || offset + 2 + lsiz > input.length) return null
  const xSiz = input.readUInt32BE(offset + 6)
  const ySiz = input.readUInt32BE(offset + 10)
  const xOsiz = input.readUInt32BE(offset + 14)
  const yOsiz = input.readUInt32BE(offset + 18)
  if (xSiz > xOsiz && ySiz > yOsiz) {
    return { width: xSiz - xOsiz, height: ySiz - yOsiz }
  }
  return null
}

function parseJpxDimensions(input: Buffer): { width: number; height: number } | null {
  let maxWidth = 0
  let maxHeight = 0
  const record = (dims: { width: number; height: number } | null) => {
    if (!dims) return
    if (dims.width > maxWidth) maxWidth = dims.width
    if (dims.height > maxHeight) maxHeight = dims.height
  }

  // If this is a JP2 file box container (`00 00 00 0C 6A 50 20 20`), walk boxes so a fake
  // SIZ inside a metadata (`uuid`/`xml `) box cannot shadow the real `jp2c` codestream or `ihdr`.
  const isJp2Container =
    input.length >= 12
    && input.readUInt32BE(0) === 12
    && input[4] === 0x6a
    && input[5] === 0x50
    && input[6] === 0x20
    && input[7] === 0x20

  const inspectJp2Boxes = (start: number, end: number, depth: number) => {
    if (depth > 4) return
    let cursor = start
    while (cursor + 8 <= end) {
      const boxLen32 = input.readUInt32BE(cursor)
      const boxType = input.toString('latin1', cursor + 4, cursor + 8)
      let headerSize = 8
      let boxEnd: number
      if (boxLen32 === 0) {
        boxEnd = end
      } else if (boxLen32 === 1) {
        if (cursor + 16 > end) break
        const hi = input.readUInt32BE(cursor + 8)
        const lo = input.readUInt32BE(cursor + 12)
        const extendedLen = hi * 0x100000000 + lo
        if (!Number.isSafeInteger(extendedLen) || extendedLen < 16) break
        headerSize = 16
        boxEnd = Math.min(end, cursor + extendedLen)
      } else {
        if (boxLen32 < 8) break
        boxEnd = Math.min(end, cursor + boxLen32)
      }
      const payloadStart = cursor + headerSize
      if (boxType === 'jp2h') {
        inspectJp2Boxes(payloadStart, boxEnd, depth + 1)
      } else if (boxType === 'ihdr' && payloadStart + 8 <= boxEnd) {
        const height = input.readUInt32BE(payloadStart)
        const width = input.readUInt32BE(payloadStart + 4)
        if (width > 0 && height > 0) record({ width, height })
      } else if (boxType === 'jp2c' && payloadStart < boxEnd) {
        if (
          payloadStart + 4 <= boxEnd
          && input[payloadStart] === 0xff
          && input[payloadStart + 1] === 0x4f
        ) {
          record(readJpxSizAt(input, payloadStart + 2))
        }
        record(readJpxSizAt(input, payloadStart))
      }
      if (boxEnd <= cursor) break
      cursor = boxEnd
    }
  }

  if (isJp2Container) {
    inspectJp2Boxes(0, input.length, 0)
  } else {
    record(readJpxSizAt(input, 0))
  }

  // Also scan every JPEG2000 SOC+SIZ (`FF 4F FF 51`) codestream header across the payload
  // and take the maximum dimensions across all candidates.
  for (let index = 0; index + 24 <= input.length; index += 1) {
    if (
      input[index] === 0xff
      && input[index + 1] === 0x4f
      && input[index + 2] === 0xff
      && input[index + 3] === 0x51
    ) {
      record(readJpxSizAt(input, index + 2))
    }
  }

  return maxWidth > 0 && maxHeight > 0 ? { width: maxWidth, height: maxHeight } : null
}

function checkDeclaredImagePixelBounds(
  ctx: StreamBudgetContext,
  dict: Map<string, PdfValue>,
): PdfExpansionBudgetFailureReason | null {
  const widthRes = resolveStrictMaxNonNegativeInt(ctx.buf, dict.get('Width'), ctx.getIndex)
  if (widthRes.kind === 'failed') return widthRes.reason
  const shortWidthRes = resolveStrictMaxNonNegativeInt(ctx.buf, dict.get('W'), ctx.getIndex)
  if (shortWidthRes.kind === 'failed') return shortWidthRes.reason
  const heightRes = resolveStrictMaxNonNegativeInt(ctx.buf, dict.get('Height'), ctx.getIndex)
  if (heightRes.kind === 'failed') return heightRes.reason
  const shortHeightRes = resolveStrictMaxNonNegativeInt(ctx.buf, dict.get('H'), ctx.getIndex)
  if (shortHeightRes.kind === 'failed') return shortHeightRes.reason
  if (
    widthRes.kind === 'invalid'
    || shortWidthRes.kind === 'invalid'
    || heightRes.kind === 'invalid'
    || shortHeightRes.kind === 'invalid'
  ) {
    return ctx.isEncryptedPdf() ? 'encrypted_pdf' : 'invalid_compressed_stream'
  }
  const width = Math.max(
    widthRes.kind === 'value' ? widthRes.value : 0,
    shortWidthRes.kind === 'value' ? shortWidthRes.value : 0,
  )
  const height = Math.max(
    heightRes.kind === 'value' ? heightRes.value : 0,
    shortHeightRes.kind === 'value' ? shortHeightRes.value : 0,
  )
  if (width === 0 && height === 0) return null
  if (width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION) {
    return 'expanded_size_exceeded'
  }
  const pixels = width * height
  if (!Number.isSafeInteger(pixels) || pixels < 0) return 'expanded_size_exceeded'
  ctx.totalImagePixels += pixels
  if (ctx.totalImagePixels > ctx.maxImagePixels) return 'expanded_size_exceeded'
  return null
}

function checkImagePixelBounds(
  ctx: StreamBudgetContext,
  dict: Map<string, PdfValue>,
  filter: 'DCTDecode' | 'JPXDecode',
  rawImageBytes: Buffer,
): PdfExpansionBudgetFailureReason | null {
  const widthRes = resolveStrictMaxNonNegativeInt(ctx.buf, dict.get('Width'), ctx.getIndex)
  if (widthRes.kind === 'failed') return widthRes.reason
  const shortWidthRes = resolveStrictMaxNonNegativeInt(ctx.buf, dict.get('W'), ctx.getIndex)
  if (shortWidthRes.kind === 'failed') return shortWidthRes.reason
  const heightRes = resolveStrictMaxNonNegativeInt(ctx.buf, dict.get('Height'), ctx.getIndex)
  if (heightRes.kind === 'failed') return heightRes.reason
  const shortHeightRes = resolveStrictMaxNonNegativeInt(ctx.buf, dict.get('H'), ctx.getIndex)
  if (shortHeightRes.kind === 'failed') return shortHeightRes.reason
  if (
    widthRes.kind === 'invalid'
    || shortWidthRes.kind === 'invalid'
    || heightRes.kind === 'invalid'
    || shortHeightRes.kind === 'invalid'
  ) {
    return ctx.isEncryptedPdf() ? 'encrypted_pdf' : 'invalid_compressed_stream'
  }

  const dictWidth = Math.max(
    widthRes.kind === 'value' ? widthRes.value : 0,
    shortWidthRes.kind === 'value' ? shortWidthRes.value : 0,
  )
  const dictHeight = Math.max(
    heightRes.kind === 'value' ? heightRes.value : 0,
    shortHeightRes.kind === 'value' ? shortHeightRes.value : 0,
  )
  const embeddedDims = filter === 'DCTDecode' ? parseJpegDimensions(rawImageBytes) : parseJpxDimensions(rawImageBytes)
  if (!embeddedDims) {
    return ctx.isEncryptedPdf() ? 'encrypted_pdf' : 'invalid_compressed_stream'
  }

  const width = Math.max(dictWidth, embeddedDims.width)
  const height = Math.max(dictHeight, embeddedDims.height)
  if (width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION) {
    return 'expanded_size_exceeded'
  }
  const pixels = width * height
  if (!Number.isSafeInteger(pixels) || pixels < 0) return 'expanded_size_exceeded'
  ctx.totalImagePixels += pixels
  if (ctx.totalImagePixels > ctx.maxImagePixels) return 'expanded_size_exceeded'
  return null
}

type PredictorRowBudgetResult =
  | { ok: true; rowBytes: number }
  | { ok: false; reason: PdfExpansionBudgetFailureReason }

function checkPredictorRowBudget(
  buf: Buffer,
  stageParms: Map<string, PdfValue> | null,
  remainingBudget: number,
  getIndex: () => IndirectObjectIndex,
): PredictorRowBudgetResult {
  if (!stageParms) return { ok: true, rowBytes: 0 }
  const predictorRes = resolveStrictMaxNonNegativeInt(buf, stageParms.get('Predictor'), getIndex)
  if (predictorRes.kind === 'failed') return { ok: false, reason: predictorRes.reason }
  if (predictorRes.kind === 'invalid') return { ok: false, reason: 'unresolved_filter' }
  const predictor = predictorRes.kind === 'value' ? predictorRes.value : 1
  if (predictor <= 1) return { ok: true, rowBytes: 0 }

  const columnsRes = resolveStrictMaxNonNegativeInt(buf, stageParms.get('Columns'), getIndex)
  if (columnsRes.kind === 'failed') return { ok: false, reason: columnsRes.reason }
  const colorsRes = resolveStrictMaxNonNegativeInt(buf, stageParms.get('Colors'), getIndex)
  if (colorsRes.kind === 'failed') return { ok: false, reason: colorsRes.reason }
  const bpcRes = resolveStrictMaxNonNegativeInt(buf, stageParms.get('BitsPerComponent'), getIndex)
  if (bpcRes.kind === 'failed') return { ok: false, reason: bpcRes.reason }
  const shortBpcRes = resolveStrictMaxNonNegativeInt(buf, stageParms.get('BPC'), getIndex)
  if (shortBpcRes.kind === 'failed') return { ok: false, reason: shortBpcRes.reason }
  if (
    columnsRes.kind === 'invalid'
    || colorsRes.kind === 'invalid'
    || bpcRes.kind === 'invalid'
    || shortBpcRes.kind === 'invalid'
  ) {
    return { ok: false, reason: 'unresolved_filter' }
  }

  const columns = columnsRes.kind === 'value' ? columnsRes.value : 1
  const colors = colorsRes.kind === 'value' ? colorsRes.value : 1
  // Match pdfjs-dist `PredictorStream`: reads `params.get("BPC", "BitsPerComponent") || 8`.
  const bitsPerComponent = Math.max(
    shortBpcRes.kind === 'value' ? shortBpcRes.value : 0,
    bpcRes.kind === 'value' ? bpcRes.value : 0,
  ) || 8

  if (columns <= 0 || colors <= 0 || bitsPerComponent <= 0) return { ok: true, rowBytes: 0 }
  const rowBits = columns * colors * bitsPerComponent
  if (!Number.isSafeInteger(rowBits) || rowBits <= 0) return { ok: false, reason: 'expanded_size_exceeded' }
  const rowBytes = Math.ceil(rowBits / 8)
  if (!Number.isSafeInteger(rowBytes * 2) || rowBytes * 2 > remainingBudget) {
    return { ok: false, reason: 'expanded_size_exceeded' }
  }
  return { ok: true, rowBytes }
}

type MonochromeEstimateResult =
  | { ok: true; bytes: number }
  | { ok: false; reason?: IndirectResolutionFailure }

function estimateMonochromeImageBytes(
  buf: Buffer,
  dict: Map<string, PdfValue>,
  parmsList: ReadonlyArray<Map<string, PdfValue> | null>,
  filter: 'CCITTFaxDecode' | 'JBIG2Decode',
  getIndex: () => IndirectObjectIndex,
): MonochromeEstimateResult {
  const dictWidthRes = resolveStrictMaxNonNegativeInt(buf, dict.get('Width'), getIndex)
  if (dictWidthRes.kind === 'failed') return { ok: false, reason: dictWidthRes.reason }
  const dictShortWidthRes = resolveStrictMaxNonNegativeInt(buf, dict.get('W'), getIndex)
  if (dictShortWidthRes.kind === 'failed') return { ok: false, reason: dictShortWidthRes.reason }
  const dictHeightRes = resolveStrictMaxNonNegativeInt(buf, dict.get('Height'), getIndex)
  if (dictHeightRes.kind === 'failed') return { ok: false, reason: dictHeightRes.reason }
  const dictShortHeightRes = resolveStrictMaxNonNegativeInt(buf, dict.get('H'), getIndex)
  if (dictShortHeightRes.kind === 'failed') return { ok: false, reason: dictShortHeightRes.reason }
  if (
    dictWidthRes.kind === 'invalid'
    || dictShortWidthRes.kind === 'invalid'
    || dictHeightRes.kind === 'invalid'
    || dictShortHeightRes.kind === 'invalid'
  ) {
    return { ok: false }
  }

  let parmsColumns = 0
  let parmsRows = 0
  for (const parms of parmsList) {
    if (!parms) continue
    const colRes = resolveStrictMaxNonNegativeInt(buf, parms.get('Columns'), getIndex)
    if (colRes.kind === 'failed') return { ok: false, reason: colRes.reason }
    const rowRes = resolveStrictMaxNonNegativeInt(buf, parms.get('Rows'), getIndex)
    if (rowRes.kind === 'failed') return { ok: false, reason: rowRes.reason }
    if (colRes.kind === 'invalid' || rowRes.kind === 'invalid') return { ok: false }
    if (colRes.kind === 'value') parmsColumns = Math.max(parmsColumns, colRes.value)
    if (rowRes.kind === 'value') parmsRows = Math.max(parmsRows, rowRes.value)
  }

  const dictWidth = Math.max(
    dictWidthRes.kind === 'value' ? dictWidthRes.value : 0,
    dictShortWidthRes.kind === 'value' ? dictShortWidthRes.value : 0,
  )
  const dictHeight = Math.max(
    dictHeightRes.kind === 'value' ? dictHeightRes.value : 0,
    dictShortHeightRes.kind === 'value' ? dictShortHeightRes.value : 0,
  )

  const height = Math.max(parmsRows, dictHeight)
  let width = Math.max(parmsColumns, dictWidth)
  if (width === 0 && height > 0 && filter === 'CCITTFaxDecode') {
    width = CCITT_DEFAULT_COLUMNS
  }
  if (width <= 0 || height <= 0) return { ok: false }
  const estimated = Math.ceil(width / 8) * height
  return Number.isSafeInteger(estimated) ? { ok: true, bytes: estimated } : { ok: false }
}

function exceedsRatioCap(
  expandedBytes: number,
  compressedBytes: number,
  maxCompressionRatio: number,
  ratioMinExpandedBytes: number,
): boolean {
  if (expandedBytes <= 0 || expandedBytes < ratioMinExpandedBytes) return false
  if (compressedBytes <= 0) return true
  return expandedBytes > compressedBytes * maxCompressionRatio
}

type IndirectBooleanCheckResult =
  | { ok: true; value: boolean }
  | { ok: false; reason: IndirectResolutionFailure }

function isImageXObjectDict(
  buf: Buffer,
  dict: Map<string, PdfValue>,
  getIndex: () => IndirectObjectIndex,
): IndirectBooleanCheckResult {
  const subtype = dict.get('Subtype')
  if (!subtype) return { ok: true, value: false }
  const resolved = resolveAllIndirectValues(buf, subtype, getIndex)
  if (resolved.status === 'aborted') return { ok: false, reason: 'aborted' }
  if (resolved.status === 'budget_exceeded') return { ok: false, reason: 'too_many_indirect_references' }
  if (resolved.status !== 'ok') return { ok: true, value: false }
  return {
    ok: true,
    value: resolved.values.some((entry) => entry.kind === 'name' && entry.value === 'Image'),
  }
}

function isObjStmDict(
  buf: Buffer,
  dict: Map<string, PdfValue>,
  getIndex: () => IndirectObjectIndex,
): IndirectBooleanCheckResult {
  const typeVal = dict.get('Type')
  if (typeVal) {
    const resolved = resolveAllIndirectValues(buf, typeVal, getIndex)
    if (resolved.status === 'aborted') return { ok: false, reason: 'aborted' }
    if (resolved.status === 'budget_exceeded') return { ok: false, reason: 'too_many_indirect_references' }
    if (resolved.status === 'ok' && resolved.values.some((entry) => entry.kind === 'name' && entry.value === 'ObjStm')) {
      return { ok: true, value: true }
    }
  }
  return { ok: true, value: dict.has('N') && dict.has('First') }
}

function objStmContainsNestedStreamToken(payload: Buffer): boolean {
  // Forward PDF lexical scan of decompressed ObjStm bytes: properly skips comments,
  // literal strings `(...)`, and hex strings `<...>` so text like `(>> stream)` does not
  // false-positive while any real `<< ... >> stream` embedded in an ObjStm is rejected.
  let cursor = 0
  let prevWasDictClose = false
  while (cursor < payload.length) {
    cursor = skipWhitespaceAndComments(payload, cursor, payload.length)
    if (cursor >= payload.length) break
    const byte = payload[cursor]
    if (byte === 0x28) {
      cursor = skipLiteralString(payload, cursor, payload.length)
      prevWasDictClose = false
      continue
    }
    if (byte === 0x3c) {
      if (cursor + 1 < payload.length && payload[cursor + 1] === 0x3c) {
        cursor += 2
      } else {
        cursor = skipHexString(payload, cursor, payload.length)
      }
      prevWasDictClose = false
      continue
    }
    if (byte === 0x3e && cursor + 1 < payload.length && payload[cursor + 1] === 0x3e) {
      cursor += 2
      prevWasDictClose = true
      continue
    }
    if (isPdfDelimiter(byte)) {
      if (byte === 0x2f) {
        cursor = readTokenEnd(payload, cursor + 1, payload.length)
      } else {
        cursor += 1
      }
      prevWasDictClose = false
      continue
    }
    const tokenEnd = readTokenEnd(payload, cursor, payload.length)
    if (
      prevWasDictClose
      && tokenEnd - cursor === STREAM_TOKEN.length
      && payload.subarray(cursor, tokenEnd).equals(STREAM_TOKEN)
    ) {
      return true
    }
    prevWasDictClose = false
    cursor = tokenEnd
  }
  return false
}

function inspectAndIndexObjStm(
  ctx: StreamBudgetContext,
  dict: Map<string, PdfValue>,
  payload: Buffer,
): PdfExpansionBudgetFailureReason | null {
  // ISO 32000-1 §7.5.7 forbids stream objects inside object streams; reject any nested
  // `>> stream` inside `/Type /ObjStm` because pdfjs-dist's `XRef.fetchCompressed`
  // instantiates `Parser({ allowStreams: true })` and would otherwise inflate it.
  if (objStmContainsNestedStreamToken(payload)) {
    return 'invalid_compressed_stream'
  }

  const nRes = resolveStrictMaxNonNegativeInt(ctx.buf, dict.get('N'), ctx.getIndex)
  if (nRes.kind === 'failed') return nRes.reason
  const firstRes = resolveStrictMaxNonNegativeInt(ctx.buf, dict.get('First'), ctx.getIndex)
  if (firstRes.kind === 'failed') return firstRes.reason
  if (nRes.kind !== 'value' || firstRes.kind !== 'value') return 'unresolved_filter'

  const objectCount = nRes.value
  const firstOffset = firstRes.value
  if (objectCount > MAX_OBJSTM_OBJECTS) return 'too_many_streams'
  if (firstOffset > payload.length) return 'invalid_compressed_stream'

  const index = ctx.getIndex()
  let headerCursor = 0
  const entries: Array<{ objNum: number; relOffset: number }> = []
  for (let i = 0; i < objectCount; i += 1) {
    if (ctx.signal?.aborted) return 'aborted'
    const numParsed = parsePdfValueWithStatus(payload, headerCursor, firstOffset, 0)
    if (numParsed.status !== 'ok' || numParsed.value.kind !== 'number') return 'invalid_compressed_stream'
    const offParsed = parsePdfValueWithStatus(payload, numParsed.next, firstOffset, 0)
    if (offParsed.status !== 'ok' || offParsed.value.kind !== 'number') return 'invalid_compressed_stream'
    if (
      !Number.isSafeInteger(numParsed.value.value)
      || numParsed.value.value < 0
      || !Number.isSafeInteger(offParsed.value.value)
      || offParsed.value.value < 0
    ) {
      return 'invalid_compressed_stream'
    }
    entries.push({ objNum: numParsed.value.value, relOffset: offParsed.value.value })
    headerCursor = offParsed.next
  }

  // Compute per-entry slice boundaries matching `pdfjs-dist`'s `XRef.fetchCompressed`
  // so an unclosed string or comment in entry `i` cannot mask a stream in entry `i + 1`.
  const sortedOffsets = [...new Set(entries.map((entry) => entry.relOffset))].sort((left, right) => left - right)
  const nextOffsetByStart = new Map<number, number>()
  for (let i = 0; i < sortedOffsets.length; i += 1) {
    nextOffsetByStart.set(
      sortedOffsets[i],
      i + 1 < sortedOffsets.length ? firstOffset + sortedOffsets[i + 1] : payload.length,
    )
  }

  let addedObjStmEntries = false
  let entryScanBudget = Math.max(4 * payload.length, 256 * 1024)
  // Deduplicate scanning by `relOffset` so `N` entries pointing to the same offset
  // never rescan `entrySlice` quadratically (`O(payload.length + N)` total).
  const parsedByRelOffset = new Map<number, PdfValue | null>()
  for (const entry of entries) {
    if (ctx.signal?.aborted) return 'aborted'
    const objOffset = firstOffset + entry.relOffset
    if (objOffset < firstOffset || objOffset >= payload.length) return 'invalid_compressed_stream'

    if (parsedByRelOffset.has(entry.relOffset)) {
      const cachedVal = parsedByRelOffset.get(entry.relOffset)
      if (cachedVal) {
        const key = `${entry.objNum}:0`
        const existing = index.objStmByKey.get(key)
        if (existing) existing.push(cachedVal)
        else index.objStmByKey.set(key, [cachedVal])
        addedObjStmEntries = true
      }
      continue
    }

    const entryEnd = Math.min(payload.length, nextOffsetByStart.get(entry.relOffset) ?? payload.length)
    if (entryEnd <= objOffset) {
      parsedByRelOffset.set(entry.relOffset, null)
      continue
    }

    const entrySlice = payload.subarray(objOffset, entryEnd)
    if (objStmContainsNestedStreamToken(entrySlice)) {
      return 'invalid_compressed_stream'
    }

    const scanLimit = Math.min(entryEnd, objOffset + entryScanBudget)
    const parsed = parsePdfValueWithStatus(payload, objOffset, scanLimit, 0)
    if (parsed.status === 'depth_exceeded') {
      if (entrySlice.includes(STREAM_TOKEN)) return 'invalid_compressed_stream'
      const skipped = skipBalancedDictIterative(payload, skipWhitespaceAndComments(payload, objOffset, scanLimit), scanLimit)
      if (skipped.sawDictCloseFollowedByStream) return 'invalid_compressed_stream'
      entryScanBudget -= skipped.consumed
      if (entryScanBudget <= 0) return 'invalid_compressed_stream'
      parsedByRelOffset.set(entry.relOffset, null)
      continue
    }
    if (parsed.status !== 'ok') {
      entryScanBudget -= parsed.consumed
      if (entryScanBudget <= 0 || entrySlice.includes(STREAM_TOKEN)) return 'invalid_compressed_stream'
      parsedByRelOffset.set(entry.relOffset, null)
      continue
    }
    entryScanBudget -= Math.max(1, parsed.next - objOffset)
    if (entryScanBudget <= 0) return 'invalid_compressed_stream'

    if (parsed.value.kind === 'dict') {
      const afterDict = skipWhitespaceAndComments(payload, parsed.next, entryEnd)
      if (
        afterDict + STREAM_TOKEN.length <= entryEnd
        && payload.subarray(afterDict, afterDict + STREAM_TOKEN.length).equals(STREAM_TOKEN)
        && isPdfBoundary(payload[afterDict + STREAM_TOKEN.length])
      ) {
        return 'invalid_compressed_stream'
      }
    }
    parsedByRelOffset.set(entry.relOffset, parsed.value)
    const key = `${entry.objNum}:0`
    const existing = index.objStmByKey.get(key)
    if (existing) existing.push(parsed.value)
    else index.objStmByKey.set(key, [parsed.value])
    addedObjStmEntries = true
  }

  if (addedObjStmEntries) {
    index.resolutionMemo.clear()
  }

  return null
}

type EvaluatedStreamRecord = {
  id: number
  objKey: string | null
  dict: Map<string, PdfValue>
  doCounts: Map<string, number> | null
  unattributedDoCount: number
  gsCounts: Map<string, number> | null
  unattributedGsCount: number
  patternCounts: Map<string, number> | null
  unattributedPatternCount: number
  smallBuf: Buffer | null
  headBytes: Buffer | null
  tailBytes: Buffer | null
  hasOpaqueContentCodec: boolean
}

type StreamBudgetContext = {
  buf: Buffer
  maxBytes: number
  maxStreams: number
  maxFilterChainDepth: number
  maxCompressionRatio: number
  ratioMinExpandedBytes: number
  maxImagePixels: number
  maxFormInvocations: number
  signal?: AbortSignal
  getIndex: () => IndirectObjectIndex
  isEncryptedPdf: () => boolean
  streamCount: number
  totalCompressedStreamBytes: number
  totalExpandedBytes: number
  totalExpandedCompressedBytes: number
  totalImagePixels: number
  evaluatedStreams: EvaluatedStreamRecord[]
  streamsByKey: Map<string, EvaluatedStreamRecord[]>
  capturedStreamBytesRemaining: number
}

function recordEvaluatedStream(
  ctx: StreamBudgetContext,
  objKey: string | null,
  dict: Map<string, PdfValue>,
  doScan: DoScanResult | null,
  hasOpaqueContentCodec: boolean,
): void {
  let smallBuf: Buffer | null = null
  let headBytes: Buffer | null = null
  let tailBytes: Buffer | null = null
  if (doScan && !hasOpaqueContentCodec) {
    if (doScan.smallBuf !== null && doScan.smallBuf.length <= ctx.capturedStreamBytesRemaining) {
      smallBuf = doScan.smallBuf
      ctx.capturedStreamBytesRemaining -= smallBuf.length
    } else if (doScan.smallBuf !== null) {
      // Always retain bounded head/tail boundary slices (<= 512 bytes/stream) so multi-stream
      // `/Contents` junction scanning stays active even after the full `smallBuf` budget is spent.
      headBytes = doScan.smallBuf.subarray(0, Math.min(doScan.smallBuf.length, MAX_BOUNDARY_SLICE_BYTES))
      tailBytes = doScan.smallBuf.subarray(Math.max(0, doScan.smallBuf.length - MAX_BOUNDARY_SLICE_BYTES))
    } else {
      headBytes = doScan.headBytes
      tailBytes = doScan.tailBytes
    }
  }
  const record: EvaluatedStreamRecord = {
    id: ctx.evaluatedStreams.length,
    objKey,
    dict,
    doCounts: doScan && doScan.counts.size > 0 ? doScan.counts : null,
    unattributedDoCount: doScan?.unattributedDoCount ?? 0,
    gsCounts: doScan && doScan.gsCounts.size > 0 ? doScan.gsCounts : null,
    unattributedGsCount: doScan?.unattributedGsCount ?? 0,
    patternCounts: doScan && doScan.patternCounts.size > 0 ? doScan.patternCounts : null,
    unattributedPatternCount: doScan?.unattributedPatternCount ?? 0,
    smallBuf,
    headBytes,
    tailBytes,
    hasOpaqueContentCodec,
  }
  ctx.evaluatedStreams.push(record)
  if (objKey !== null) {
    const existing = ctx.streamsByKey.get(objKey)
    if (existing) existing.push(record)
    else ctx.streamsByKey.set(objKey, [record])
  }
}

async function evaluateStreamPayload(
  ctx: StreamBudgetContext,
  dict: Map<string, PdfValue>,
  rawSlice: Buffer,
  filters: string[],
  inlineDepth: number,
  options: { isObjStm?: boolean; isInlineImage?: boolean; objKey?: string | null } = {},
): Promise<PdfExpansionBudgetFailureReason | null> {
  if (filters.length > ctx.maxFilterChainDepth) return 'filter_chain_too_deep'
  const isObjStm = options.isObjStm === true
  const isInlineImage = options.isInlineImage === true
  const trackFormStream = inlineDepth === 0 && !isObjStm && !isInlineImage
  const objKey = options.objKey ?? null

  if (filters.length === 0) {
    ctx.totalExpandedBytes += rawSlice.length
    if (ctx.totalExpandedBytes > ctx.maxBytes) return 'expanded_size_exceeded'
    if (isInlineImage) {
      const pixelFailure = checkDeclaredImagePixelBounds(ctx, dict)
      if (pixelFailure) return pixelFailure
    } else {
      const imageCheck = isImageXObjectDict(ctx.buf, dict, ctx.getIndex)
      if (!imageCheck.ok) return imageCheck.reason
      if (imageCheck.value) {
        const pixelFailure = checkDeclaredImagePixelBounds(ctx, dict)
        if (pixelFailure) return pixelFailure
      }
    }
    if (isObjStm) {
      const objStmFailure = inspectAndIndexObjStm(ctx, dict, rawSlice)
      if (objStmFailure) return objStmFailure
    }
    if (trackFormStream) {
      recordEvaluatedStream(ctx, objKey, dict, scanDoOperatorsInBuffer(rawSlice), false)
    }
    if (inlineDepth < MAX_INLINE_IMAGE_DEPTH) {
      return scanInlineImagesInStream(ctx, rawSlice, inlineDepth + 1)
    }
    return null
  }

  const normalizedFilters = filters.map(normalizeFilterName)
  const decodeParmsCandidates = resolveDecodeParmsCandidates(ctx.buf, dict, ctx.getIndex)
  const dpFailure = ctx.getIndex().resolutionFailure
  if (dpFailure) return dpFailure
  if (decodeParmsCandidates === null) return 'unresolved_filter'

  const remainingBudget = ctx.maxBytes - ctx.totalExpandedBytes
  const hasAmplifyingFilter = normalizedFilters.some(
    (name) =>
      name === 'FlateDecode'
      || name === 'LZWDecode'
      || name === 'RunLengthDecode'
      || name === 'BrotliDecode'
      || name === 'ASCII85Decode'
      || name === 'CCITTFaxDecode'
      || name === 'JBIG2Decode',
  )
  const ratioAllowedForStream = Math.max(
    Math.max(0, ctx.ratioMinExpandedBytes - 1),
    Math.floor(rawSlice.length * ctx.maxCompressionRatio),
  )
  const aggregateRatioAllowed = Math.max(
    Math.max(0, ctx.ratioMinExpandedBytes - 1) - ctx.totalExpandedCompressedBytes,
    Math.floor((ctx.totalCompressedStreamBytes + rawSlice.length) * ctx.maxCompressionRatio)
      - ctx.totalExpandedCompressedBytes,
  )
  const effectiveStreamCap = hasAmplifyingFilter
    ? Math.max(0, Math.min(remainingBudget, ratioAllowedForStream, aggregateRatioAllowed))
    : Math.max(0, remainingBudget)

  // Always scan decoded general streams for inline images regardless of `/Subtype /Image`,
  // because pdfjs-dist ignores `/Subtype /Image` on page `/Contents` streams.
  const shouldScanInlineImages = inlineDepth < MAX_INLINE_IMAGE_DEPTH

  let currentBuf: Buffer = rawSlice
  let streamExpandedBytes = rawSlice.length
  let maxPredictorRowBytes = 0
  let isCompressedStream = false
  let hasImageCodecFilter = false
  let inlineCandidate: Buffer | null = null
  let objStmPayload: Buffer | null = null
  let finalDoScan: DoScanResult | null = null

  for (let stage = 0; stage < normalizedFilters.length; stage += 1) {
    if (ctx.signal?.aborted) return 'aborted'
    const filter = normalizedFilters[stage]
    const isLastStage = stage === normalizedFilters.length - 1
    const stageParmsList: Array<Map<string, PdfValue>> = []
    const seenStageParms = new Set<Map<string, PdfValue>>()
    for (const candidate of decodeParmsCandidates) {
      const stageDicts = candidate[stage] ?? (candidate.length === 1 ? candidate[0] : undefined)
      if (stageDicts) {
        for (let i = 0; i < stageDicts.length; i += 1) {
          const stageDict = stageDicts[i]
          if (!seenStageParms.has(stageDict)) {
            seenStageParms.add(stageDict)
            stageParmsList.push(stageDict)
          }
        }
      }
    }

    if (filter === 'Crypt') return 'encrypted_pdf'

    if (filter === 'DCTDecode' || filter === 'JPXDecode') {
      if (!isLastStage) return 'unsupported_filter'
      hasImageCodecFilter = true
      const pixelFailure = checkImagePixelBounds(ctx, dict, filter, currentBuf)
      if (pixelFailure) return pixelFailure
      streamExpandedBytes = currentBuf.length
      continue
    }

    if (filter === 'CCITTFaxDecode' || filter === 'JBIG2Decode') {
      if (!isLastStage) return 'unsupported_filter'
      hasImageCodecFilter = true
      const estimatedRes = estimateMonochromeImageBytes(ctx.buf, dict, stageParmsList, filter, ctx.getIndex)
      if (!estimatedRes.ok) {
        if (estimatedRes.reason) return estimatedRes.reason
        return ctx.isEncryptedPdf() ? 'encrypted_pdf' : 'invalid_compressed_stream'
      }
      const estimated = estimatedRes.bytes
      if (estimated > remainingBudget) {
        ctx.totalExpandedBytes += estimated
        return 'expanded_size_exceeded'
      }
      const monochromeMaxRatio = Math.max(ctx.maxCompressionRatio, DEFAULT_MONOCHROME_MAX_COMPRESSION_RATIO)
      if (exceedsRatioCap(estimated, rawSlice.length, monochromeMaxRatio, ctx.ratioMinExpandedBytes)) {
        ctx.totalExpandedBytes += estimated
        return 'compression_ratio_exceeded'
      }
      streamExpandedBytes = estimated
      continue
    }

    if (filter === 'FlateDecode' || filter === 'LZWDecode') {
      for (const stageParms of stageParmsList) {
        const predictorCheck = checkPredictorRowBudget(ctx.buf, stageParms, remainingBudget, ctx.getIndex)
        if (!predictorCheck.ok) return predictorCheck.reason
        if (predictorCheck.rowBytes > maxPredictorRowBytes) {
          maxPredictorRowBytes = predictorCheck.rowBytes
        }
      }
    }

    let stageResult: StageDecodeResult
    const stageLimit = Math.min(remainingBudget, effectiveStreamCap)
    const needFullOutput = !isLastStage || isObjStm
    const captureInlineOnFinal = isLastStage && shouldScanInlineImages
    const captureDoOnFinal = isLastStage && trackFormStream

    if (filter === 'FlateDecode') {
      isCompressedStream = true
      stageResult = await decodeFlateWithRawFallback(
        currentBuf,
        stageLimit,
        needFullOutput,
        captureInlineOnFinal,
        ctx.signal,
        captureDoOnFinal,
      )
    } else if (filter === 'BrotliDecode') {
      isCompressedStream = true
      stageResult = await decompressStreamBounded(
        currentBuf,
        stageLimit,
        needFullOutput,
        'brotli',
        captureInlineOnFinal,
        ctx.signal,
        captureDoOnFinal,
      )
    } else if (filter === 'ASCIIHexDecode') {
      stageResult = decodeAsciiHexBounded(currentBuf, stageLimit, needFullOutput || captureInlineOnFinal || captureDoOnFinal)
    } else if (filter === 'ASCII85Decode') {
      isCompressedStream = true
      stageResult = decodeAscii85Bounded(currentBuf, stageLimit, needFullOutput || captureInlineOnFinal || captureDoOnFinal)
    } else if (filter === 'RunLengthDecode') {
      isCompressedStream = true
      stageResult = decodeRunLengthBounded(currentBuf, stageLimit, needFullOutput || captureInlineOnFinal || captureDoOnFinal)
    } else if (filter === 'LZWDecode') {
      isCompressedStream = true
      let earlyChange: number | null = null
      for (const stageParms of stageParmsList) {
        const ecRes = resolveStrictMaxNonNegativeInt(ctx.buf, stageParms.get('EarlyChange'), ctx.getIndex)
        if (ecRes.kind === 'failed') return ecRes.reason
        if (ecRes.kind === 'invalid') return 'unresolved_filter'
        if (ecRes.kind === 'value') {
          const normalizedEc = ecRes.value === 0 ? 0 : 1
          if (earlyChange !== null && earlyChange !== normalizedEc) return 'unresolved_filter'
          earlyChange = normalizedEc
        }
      }
      stageResult = decodeLzwBounded(
        currentBuf,
        stageLimit,
        needFullOutput || captureInlineOnFinal || captureDoOnFinal,
        earlyChange ?? 1,
      )
    } else {
      return 'unsupported_filter'
    }

    if (!stageResult.ok) {
      if (stageResult.code === 'aborted') return 'aborted'
      if (stageResult.code === 'limit') {
        ctx.totalExpandedBytes += stageLimit + 1
        return effectiveStreamCap < remainingBudget ? 'compression_ratio_exceeded' : 'expanded_size_exceeded'
      }
      return ctx.isEncryptedPdf() ? 'encrypted_pdf' : 'invalid_compressed_stream'
    }

    streamExpandedBytes = stageResult.expandedBytes
    if (!isLastStage) {
      currentBuf = stageResult.output ?? Buffer.alloc(0)
    } else {
      inlineCandidate = stageResult.inlineCandidate
      if (isObjStm) objStmPayload = stageResult.output
      if (captureDoOnFinal) {
        const rawScan = stageResult.doScan ?? (stageResult.output ? scanDoOperatorsInBuffer(stageResult.output) : null)
        finalDoScan = rawScan ? applyInlineFallbackRescan(rawScan, stageResult.inlineCandidate ?? stageResult.output) : null
      }
    }
  }

  // Charge PredictorStream's per-stream working-buffer amplification (`prevRow` + output
  // row buffer >= 2 * rowBytes) to both cumulative expanded bytes and compression-ratio caps.
  const effectiveExpandedBytes = Math.max(streamExpandedBytes, maxPredictorRowBytes * 2)
  ctx.totalExpandedBytes += effectiveExpandedBytes
  if (ctx.totalExpandedBytes > ctx.maxBytes) return 'expanded_size_exceeded'

  if (!hasImageCodecFilter) {
    if (isInlineImage) {
      const pixelFailure = checkDeclaredImagePixelBounds(ctx, dict)
      if (pixelFailure) return pixelFailure
    } else {
      const imageCheck = isImageXObjectDict(ctx.buf, dict, ctx.getIndex)
      if (!imageCheck.ok) return imageCheck.reason
      if (imageCheck.value) {
        const pixelFailure = checkDeclaredImagePixelBounds(ctx, dict)
        if (pixelFailure) return pixelFailure
      }
    }
  }

  if (isCompressedStream) {
    ctx.totalCompressedStreamBytes += rawSlice.length
    ctx.totalExpandedCompressedBytes += effectiveExpandedBytes
    if (
      exceedsRatioCap(effectiveExpandedBytes, rawSlice.length, ctx.maxCompressionRatio, ctx.ratioMinExpandedBytes)
      || exceedsRatioCap(
        ctx.totalExpandedCompressedBytes,
        ctx.totalCompressedStreamBytes,
        ctx.maxCompressionRatio,
        ctx.ratioMinExpandedBytes,
      )
    ) {
      return 'compression_ratio_exceeded'
    }
  }

  if (isObjStm && objStmPayload) {
    const objStmFailure = inspectAndIndexObjStm(ctx, dict, objStmPayload)
    if (objStmFailure) return objStmFailure
  }

  if (trackFormStream) {
    const hasOpaqueContentCodec = hasImageCodecFilter || maxPredictorRowBytes > 0
    recordEvaluatedStream(ctx, objKey, dict, finalDoScan, hasOpaqueContentCodec)
  }

  if (shouldScanInlineImages && inlineCandidate && inlineCandidate.length > 0) {
    const inlineFailure = await scanInlineImagesInStream(ctx, inlineCandidate, inlineDepth + 1)
    if (inlineFailure) return inlineFailure
  }

  return null
}

function findNextInlineEiCandidate(slice: Buffer, searchFrom: number, dataStart: number): number {
  let cursor = searchFrom
  while (cursor + 2 <= slice.length) {
    const eiIdx = slice.indexOf('EI', cursor, 'latin1')
    if (eiIdx < 0) return -1
    const beforeOk = eiIdx === dataStart || isPdfWhitespace(slice[eiIdx - 1])
    const afterOk = eiIdx + 2 >= slice.length || isPdfBoundary(slice[eiIdx + 2])
    if (beforeOk && afterOk) return eiIdx
    cursor = eiIdx + 2
  }
  return -1
}

function findFilterAwareInlineEnd(slice: Buffer, dataStart: number, firstFilter: string): number {
  if (firstFilter === 'DCTDecode') {
    // Match pdfjs-dist `Parser.findDCTDecodeInlineStreamEnd`: skip JPEG marker segment
    // payloads so an `FF D9` inside a COM/APP segment cannot truncate before SOF.
    let cursor = dataStart
    while (cursor < slice.length) {
      if (slice[cursor] !== 0xff) {
        cursor += 1
        continue
      }
      cursor += 1
      if (cursor >= slice.length) break
      const marker = slice[cursor]
      cursor += 1
      if (marker === 0x00) continue
      if (marker === 0xff) {
        cursor -= 1
        continue
      }
      if (marker === 0xd9) return cursor
      if (
        (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc8)
        || (marker >= 0xda && marker <= 0xef)
        || marker === 0xfe
      ) {
        if (cursor + 1 >= slice.length) return slice.length
        const markerLength = slice.readUInt16BE(cursor)
        if (markerLength > 2) {
          cursor = Math.min(slice.length, cursor + markerLength)
        }
      }
    }
    return slice.length
  }
  if (firstFilter === 'ASCII85Decode') {
    const eodIdx = slice.indexOf('~>', dataStart, 'latin1')
    if (eodIdx >= 0) return eodIdx + 2
    return slice.length
  }
  if (firstFilter === 'ASCIIHexDecode') {
    const eodIdx = slice.indexOf(0x3e, dataStart)
    if (eodIdx >= 0) return eodIdx + 1
    return slice.length
  }
  const eiIdx = findNextInlineEiCandidate(slice, dataStart, dataStart)
  return eiIdx >= 0 ? eiIdx : slice.length
}

async function scanInlineImagesInStream(
  ctx: StreamBudgetContext,
  slice: Buffer,
  inlineDepth: number,
): Promise<PdfExpansionBudgetFailureReason | null> {
  let pos = 0
  let inlineScanBudget = Math.max(4 * slice.length, 256 * 1024)
  while (pos + 4 < slice.length) {
    if (ctx.signal?.aborted) return 'aborted'
    const biIdx = slice.indexOf('BI', pos, 'latin1')
    if (biIdx < 0) break
    pos = biIdx + 2
    if (biIdx > 0 && !isPdfBoundary(slice[biIdx - 1])) continue
    // Match pdfjs-dist Lexer: `/` or any delimiter/whitespace terminates `BI`.
    if (biIdx + 2 >= slice.length || !isPdfBoundary(slice[biIdx + 2])) continue

    const entries = new Map<string, PdfValue>()
    let cursor = biIdx + 2
    let dataStart = -1
    let parseOk = true

    while (cursor < slice.length) {
      if (ctx.signal?.aborted) return 'aborted'
      cursor = skipWhitespaceAndComments(slice, cursor, slice.length)
      if (cursor >= slice.length) {
        parseOk = false
        break
      }
      if (
        slice[cursor] === 0x49
        && cursor + 1 < slice.length
        && slice[cursor + 1] === 0x44
        && isPdfBoundary(slice[cursor + 2])
      ) {
        let afterId = cursor + 2
        if (afterId < slice.length && isPdfWhitespace(slice[afterId])) {
          if (slice[afterId] === 0x0d && afterId + 1 < slice.length && slice[afterId + 1] === 0x0a) {
            afterId += 2
          } else {
            afterId += 1
          }
        }
        dataStart = afterId
        break
      }
      const keyLimit = Math.min(slice.length, cursor + inlineScanBudget)
      const keyResult = parsePdfValueWithStatus(slice, cursor, keyLimit, 0)
      if (keyResult.status === 'depth_exceeded') return 'unresolved_filter'
      if (keyResult.status !== 'ok') {
        inlineScanBudget -= Math.min(inlineScanBudget, keyResult.consumed)
        if (inlineScanBudget <= 0) return 'invalid_compressed_stream'
        parseOk = false
        break
      }
      inlineScanBudget -= Math.min(inlineScanBudget, Math.max(1, keyResult.next - cursor))
      if (inlineScanBudget <= 0) return 'invalid_compressed_stream'
      if (keyResult.value.kind !== 'name') {
        parseOk = false
        break
      }
      const valLimit = Math.min(slice.length, keyResult.next + inlineScanBudget)
      const valResult = parsePdfValueWithStatus(slice, keyResult.next, valLimit, 0)
      if (valResult.status === 'depth_exceeded') return 'unresolved_filter'
      if (valResult.status !== 'ok') {
        inlineScanBudget -= Math.min(inlineScanBudget, valResult.consumed)
        if (inlineScanBudget <= 0) return 'invalid_compressed_stream'
        parseOk = false
        break
      }
      inlineScanBudget -= Math.min(inlineScanBudget, Math.max(1, valResult.next - keyResult.next))
      if (inlineScanBudget <= 0) return 'invalid_compressed_stream'
      entries.set(keyResult.value.value, valResult.value)
      cursor = valResult.next
    }

    if (!parseOk || dataStart < 0) continue

    const filters = resolveStreamFilterNames(ctx.buf, entries, ctx.getIndex)
    const inlineResFailure = ctx.getIndex().resolutionFailure
    if (inlineResFailure) return inlineResFailure
    if (filters === null) return 'unresolved_filter'
    if (filters.length === 0) {
      const pixelFailure = checkDeclaredImagePixelBounds(ctx, entries)
      if (pixelFailure) return pixelFailure
      continue
    }

    ctx.streamCount += 1
    if (ctx.streamCount > ctx.maxStreams) return 'too_many_streams'

    const firstFilter = normalizeFilterName(filters[0])
    if (firstFilter === 'DCTDecode' || firstFilter === 'ASCII85Decode' || firstFilter === 'ASCIIHexDecode') {
      const dataEnd = findFilterAwareInlineEnd(slice, dataStart, firstFilter)
      pos = Math.min(slice.length, dataEnd)
      const failure = await evaluateStreamPayload(
        ctx,
        entries,
        slice.subarray(dataStart, dataEnd),
        filters,
        inlineDepth,
        { isInlineImage: true },
      )
      if (failure) return failure
      continue
    }

    // For binary inline streams, a literal `EI` may appear inside the compressed payload.
    // Retry subsequent `EI` candidates on data errors so legitimate binary streams succeed
    // while truncated bombs still fail closed.
    let candidateEnd = findNextInlineEiCandidate(slice, dataStart, dataStart)
    let attempts = 0
    let lastFailure: PdfExpansionBudgetFailureReason | null = null
    let resolvedEnd = slice.length

    while (attempts < MAX_INLINE_EI_CANDIDATES) {
      attempts += 1
      const currentEnd = candidateEnd >= 0 ? candidateEnd : slice.length
      resolvedEnd = currentEnd
      const failure = await evaluateStreamPayload(
        ctx,
        entries,
        slice.subarray(dataStart, currentEnd),
        filters,
        inlineDepth,
        { isInlineImage: true },
      )
      if (!failure) {
        lastFailure = null
        break
      }
      lastFailure = failure
      if (failure !== 'invalid_compressed_stream' || candidateEnd < 0) break
      candidateEnd = findNextInlineEiCandidate(slice, candidateEnd + 2, dataStart)
    }

    if (lastFailure) return lastFailure
    pos = Math.min(slice.length, resolvedEnd + 2)
  }
  return null
}

type ByteRange = { start: number; end: number }

function mergeSortedRanges(ranges: ByteRange[]): ByteRange[] {
  if (ranges.length <= 1) return ranges
  ranges.sort((left, right) => left.start - right.start || left.end - right.end)
  const merged: ByteRange[] = [ranges[0]]
  for (let i = 1; i < ranges.length; i += 1) {
    const prev = merged[merged.length - 1]
    const curr = ranges[i]
    if (curr.start <= prev.end) {
      if (curr.end > prev.end) prev.end = curr.end
    } else {
      merged.push(curr)
    }
  }
  return merged
}

function isOffsetInsideRanges(offset: number, ranges: readonly ByteRange[]): boolean {
  let low = 0
  let high = ranges.length - 1
  while (low <= high) {
    const mid = (low + high) >> 1
    const range = ranges[mid]
    if (offset < range.start) {
      high = mid - 1
    } else if (offset >= range.end) {
      low = mid + 1
    } else {
      return true
    }
  }
  return false
}

type DiscoveredStream = {
  objKey: string | null
  streamKeywordPos: number
  dict: Map<string, PdfValue>
}

type Type3CharProcEntry = {
  stream: EvaluatedStreamRecord
  fontResourcesVal: PdfValue | undefined
}

type ResourceScope = {
  id: number
  xobjects: Map<string, EvaluatedStreamRecord[]>
  smasks: Map<string, EvaluatedStreamRecord[]>
  patterns: Map<string, EvaluatedStreamRecord[]>
  type3CharProcs: Type3CharProcEntry[]
}

function collectTrailerRootRefs(
  buf: Buffer,
  discoveredStreams: readonly DiscoveredStream[],
): Array<{ objNum: number; genNum: number }> {
  const roots: Array<{ objNum: number; genNum: number }> = []
  const seen = new Set<string>()
  const addRef = (val: PdfValue | undefined) => {
    if (!val || val.kind !== 'ref') return
    const key = `${val.objNum}:${val.genNum}`
    if (!seen.has(key)) {
      seen.add(key)
      roots.push({ objNum: val.objNum, genNum: val.genNum })
    }
  }

  // 1. Check `/Root` in every discovered stream dict (covers PDF 1.5+ `/Type /XRef` streams,
  // whose keys were already decoded with `decodePdfName`, including hex-escaped `/R#6fot`).
  for (const stream of discoveredStreams) {
    addRef(stream.dict.get('Root'))
  }

  // 2. Parse every `trailer << ... >>` dictionary using `parsePdfValueWithStatus` so
  // hex-escaped keys such as `/R#6fot` are decoded identically to pdfjs-dist.
  const lineScanner = new LineCommentScanner(buf)
  let trailerPos = 0
  let trailerScanBudget = Math.max(4 * buf.length, 1024 * 1024)
  while (trailerPos < buf.length && trailerScanBudget > 0) {
    const idx = buf.indexOf(TRAILER_TOKEN, trailerPos)
    if (idx < 0) break
    trailerPos = idx + TRAILER_TOKEN.length
    if (idx > 0 && !isPdfBoundary(buf[idx - 1])) continue
    if (!isPdfBoundary(buf[trailerPos])) continue
    if (lineScanner.isInsideComment(idx)) continue
    const dictStart = skipWhitespaceAndComments(buf, trailerPos, buf.length)
    if (dictStart + 1 >= buf.length || buf[dictStart] !== 0x3c || buf[dictStart + 1] !== 0x3c) continue
    const limit = Math.min(buf.length, dictStart + trailerScanBudget)
    const parsed = parsePdfValueWithStatus(buf, dictStart, limit, 0, false, true)
    if (parsed.status === 'ok') {
      trailerScanBudget -= Math.min(trailerScanBudget, Math.max(1, parsed.next - dictStart))
      if (parsed.value.kind === 'dict') addRef(parsed.value.entries.get('Root'))
    } else {
      trailerScanBudget -= Math.min(trailerScanBudget, Math.max(1, parsed.consumed))
    }
  }

  // 3. Fallback scan for literal `/Root` outside parsed trailers (e.g. malformed trailers).
  let pos = 0
  while (pos < buf.length) {
    const idx = buf.indexOf('/Root', pos, 'latin1')
    if (idx < 0) break
    const afterIdx = idx + 5
    pos = afterIdx
    if (afterIdx >= buf.length || !isPdfBoundary(buf[afterIdx])) continue
    if (lineScanner.isInsideComment(idx)) continue
    const valStart = skipWhitespaceAndComments(buf, afterIdx, buf.length)
    if (valStart >= buf.length) continue
    const parsed = parsePdfValue(buf, valStart, Math.min(buf.length, valStart + 128), 0)
    if (parsed) addRef(parsed.value)
  }
  return roots
}

function checkPdfFormInvocationBudget(
  ctx: StreamBudgetContext,
  discoveredStreams: readonly DiscoveredStream[],
  streamHeaderBodyStarts: ReadonlySet<number>,
): PdfExpansionBudgetFailureReason | null {
  const { buf, maxFormInvocations, signal, evaluatedStreams, streamsByKey } = ctx
  const indirectIndex = ctx.getIndex()

  let formParseBudget = Math.max(8 * buf.length, 4 * 1024 * 1024)
  let formWorkUsed = 0
  type OffsetParseOutcome =
    | { kind: 'ok'; value: PdfValue }
    | { kind: 'depth_exceeded' }
    | { kind: 'none' }
  const parsedOffsetCache = new Map<number, OffsetParseOutcome>()
  const resolvedKeyMemo = new Map<string, PdfValue[]>()
  const streamSubtypeFormCache = new Map<number, boolean>()

  const consumeFormWork = (): PdfExpansionBudgetFailureReason | null => {
    if (signal?.aborted) return 'aborted'
    formWorkUsed += 1
    if (formWorkUsed > MAX_FORM_WORK_STEPS) return 'too_many_indirect_references'
    return null
  }

  const parseOffsetFull = (offset: number): OffsetParseOutcome => {
    const cached = parsedOffsetCache.get(offset)
    if (cached !== undefined) return cached
    if (formParseBudget <= 0) {
      const outcome: OffsetParseOutcome = { kind: 'depth_exceeded' }
      parsedOffsetCache.set(offset, outcome)
      return outcome
    }
    const limit = Math.min(buf.length, offset + formParseBudget)
    const parsed = parsePdfValueWithStatus(buf, offset, limit, 0, false, true)
    if (parsed.status === 'ok') {
      formParseBudget -= Math.min(formParseBudget, Math.max(1, parsed.next - offset))
      const outcome: OffsetParseOutcome = { kind: 'ok', value: parsed.value }
      parsedOffsetCache.set(offset, outcome)
      return outcome
    }
    if (parsed.status === 'depth_exceeded' || parsed.status === 'structural_depth_exceeded') {
      const skipped = skipBalancedValueIterative(buf, offset, limit)
      formParseBudget -= Math.min(formParseBudget, Math.max(1, skipped.consumed))
      const outcome: OffsetParseOutcome = { kind: 'depth_exceeded' }
      parsedOffsetCache.set(offset, outcome)
      return outcome
    }
    formParseBudget -= Math.min(formParseBudget, Math.max(1, parsed.consumed))
    const outcome: OffsetParseOutcome = { kind: 'none' }
    parsedOffsetCache.set(offset, outcome)
    return outcome
  }

  const resolveKeyValues = (
    key: string,
    depth: number,
    visiting: Set<string>,
  ): { ok: true; values: PdfValue[]; hitCycle: boolean } | { ok: false; reason: PdfExpansionBudgetFailureReason } => {
    const workFailure = consumeFormWork()
    if (workFailure) return { ok: false, reason: workFailure }
    if (depth >= MAX_FORM_REF_CHAIN_DEPTH) {
      return { ok: false, reason: 'too_many_indirect_references' }
    }
    if (visiting.has(key)) return { ok: true, values: [], hitCycle: true }

    const remainingDepth = MAX_FORM_REF_CHAIN_DEPTH - depth
    const memoKey = `${key}@${remainingDepth}`
    const memoized = resolvedKeyMemo.get(memoKey)
    if (memoized !== undefined) return { ok: true, values: memoized, hitCycle: false }

    const offsets = indirectIndex.byKey.get(key)
    const objStmVals = indirectIndex.objStmByKey.get(key)
    if ((!offsets || offsets.length === 0) && (!objStmVals || objStmVals.length === 0)) {
      resolvedKeyMemo.set(memoKey, [])
      return { ok: true, values: [], hitCycle: false }
    }

    visiting.add(key)
    try {
      const results: PdfValue[] = []
      const seenValues = new Set<PdfValue>()
      let hitCycle = false
      const addCandidate = (candidate: PdfValue): PdfExpansionBudgetFailureReason | null => {
        if (candidate.kind === 'ref') {
          const nestedKey = `${candidate.objNum}:${candidate.genNum}`
          const nested = resolveKeyValues(nestedKey, depth + 1, visiting)
          if (!nested.ok) return nested.reason
          if (nested.hitCycle) hitCycle = true
          for (const item of nested.values) {
            if (!seenValues.has(item)) {
              seenValues.add(item)
              if (results.length >= MAX_INDIRECT_RESOLUTION_CANDIDATES) return 'too_many_indirect_references'
              results.push(item)
            }
          }
          return null
        }
        if (!seenValues.has(candidate)) {
          seenValues.add(candidate)
          if (results.length >= MAX_INDIRECT_RESOLUTION_CANDIDATES) return 'too_many_indirect_references'
          results.push(candidate)
        }
        return null
      }

      if (offsets) {
        for (const offset of offsets) {
          const parsedOutcome = parseOffsetFull(offset)
          if (parsedOutcome.kind === 'depth_exceeded') {
            return { ok: false, reason: 'too_many_indirect_references' }
          }
          if (parsedOutcome.kind !== 'ok') continue
          const failure = addCandidate(parsedOutcome.value)
          if (failure) return { ok: false, reason: failure }
        }
      }
      if (objStmVals) {
        for (const entry of objStmVals) {
          const failure = addCandidate(entry)
          if (failure) return { ok: false, reason: failure }
        }
      }

      if (!hitCycle) {
        resolvedKeyMemo.set(memoKey, results)
      }
      return { ok: true, values: results, hitCycle }
    } finally {
      visiting.delete(key)
    }
  }

  const resolveValues = (
    value: PdfValue | undefined,
  ): { ok: true; values: PdfValue[] } | { ok: false; reason: PdfExpansionBudgetFailureReason } => {
    if (!value) return { ok: true, values: [] }
    if (value.kind !== 'ref') return { ok: true, values: [value] }
    const res = resolveKeyValues(`${value.objNum}:${value.genNum}`, 0, new Set())
    return res.ok ? { ok: true, values: res.values } : res
  }

  const isFormStream = (
    stream: EvaluatedStreamRecord,
  ): { ok: true; isForm: boolean } | { ok: false; reason: PdfExpansionBudgetFailureReason } => {
    const cached = streamSubtypeFormCache.get(stream.id)
    if (cached !== undefined) return { ok: true, isForm: cached }
    const subtypeVal = stream.dict.get('Subtype')
    if (!subtypeVal) {
      streamSubtypeFormCache.set(stream.id, false)
      return { ok: true, isForm: false }
    }
    const resolved = resolveValues(subtypeVal)
    if (!resolved.ok) return resolved
    const isForm = resolved.values.some((entry) => entry.kind === 'name' && entry.value === 'Form')
    streamSubtypeFormCache.set(stream.id, isForm)
    return { ok: true, isForm }
  }

  const isTilingPatternStream = (
    stream: EvaluatedStreamRecord,
  ): { ok: true; isTiling: boolean } | { ok: false; reason: PdfExpansionBudgetFailureReason } => {
    const patternTypeVal = stream.dict.get('PatternType')
    if (!patternTypeVal) return { ok: true, isTiling: false }
    const resolved = resolveValues(patternTypeVal)
    if (!resolved.ok) return resolved
    return {
      ok: true,
      isTiling: resolved.values.some((entry) => entry.kind === 'number' && entry.value === 1),
    }
  }

  let hasAnyPotentiallyExecutable = buf.includes('/AP')
  for (const stream of evaluatedStreams) {
    if (hasAnyPotentiallyExecutable) break
    if (
      (stream.doCounts !== null && stream.doCounts.size > 0)
      || stream.unattributedDoCount > 0
      || (stream.gsCounts !== null && stream.gsCounts.size > 0)
      || stream.unattributedGsCount > 0
      || (stream.patternCounts !== null && stream.patternCounts.size > 0)
      || stream.unattributedPatternCount > 0
      || stream.hasOpaqueContentCodec
    ) {
      hasAnyPotentiallyExecutable = true
      break
    }
    const formCheck = isFormStream(stream)
    if (!formCheck.ok) return formCheck.reason
    if (formCheck.isForm) {
      hasAnyPotentiallyExecutable = true
      break
    }
    const patCheck = isTilingPatternStream(stream)
    if (!patCheck.ok) return patCheck.reason
    if (patCheck.isTiling) {
      hasAnyPotentiallyExecutable = true
      break
    }
  }
  if (!hasAnyPotentiallyExecutable) return null

  const resolveStreamTargets = (
    value: PdfValue | undefined,
    depth = 0,
    visiting = new Set<string>(),
  ): { ok: true; streams: EvaluatedStreamRecord[] } | { ok: false; reason: PdfExpansionBudgetFailureReason } => {
    if (!value || value.kind !== 'ref') return { ok: true, streams: [] }
    const workFailure = consumeFormWork()
    if (workFailure) return { ok: false, reason: workFailure }
    const key = `${value.objNum}:${value.genNum}`
    if (depth >= MAX_FORM_REF_CHAIN_DEPTH) {
      return { ok: false, reason: 'too_many_indirect_references' }
    }
    if (visiting.has(key)) return { ok: true, streams: [] }

    const directStreams = streamsByKey.get(key)
    const collected: EvaluatedStreamRecord[] = []
    const seenIds = new Set<number>()
    if (directStreams) {
      for (const stream of directStreams) {
        if (!seenIds.has(stream.id)) {
          seenIds.add(stream.id)
          collected.push(stream)
        }
      }
    }

    // Follow chained indirect refs (`5 0 obj 6 0 R endobj`) when `key` also/only holds a ref.
    visiting.add(key)
    try {
      const offsets = indirectIndex.byKey.get(key)
      if (offsets) {
        for (const offset of offsets) {
          if (streamHeaderBodyStarts.has(offset)) continue
          const parsedOutcome = parseOffsetFull(offset)
          if (parsedOutcome.kind === 'depth_exceeded') {
            return { ok: false, reason: 'too_many_indirect_references' }
          }
          if (parsedOutcome.kind === 'ok' && parsedOutcome.value.kind === 'ref') {
            const nested = resolveStreamTargets(parsedOutcome.value, depth + 1, visiting)
            if (!nested.ok) return nested
            for (const stream of nested.streams) {
              if (!seenIds.has(stream.id)) {
                seenIds.add(stream.id)
                collected.push(stream)
              }
            }
          }
        }
      }
      const objStmVals = indirectIndex.objStmByKey.get(key)
      if (objStmVals) {
        for (const entry of objStmVals) {
          if (entry.kind === 'ref') {
            const nested = resolveStreamTargets(entry, depth + 1, visiting)
            if (!nested.ok) return nested
            for (const stream of nested.streams) {
              if (!seenIds.has(stream.id)) {
                seenIds.add(stream.id)
                collected.push(stream)
              }
            }
          }
        }
      }
    } finally {
      visiting.delete(key)
    }

    return { ok: true, streams: collected }
  }

  let nextResourceScopeId = 1
  const EMPTY_RESOURCE_SCOPE: ResourceScope = {
    id: 0,
    xobjects: new Map(),
    smasks: new Map(),
    patterns: new Map(),
    type3CharProcs: [],
  }

  type ResolvedOwnResources = {
    scope: ResourceScope | null
    canFallBackToCaller: boolean
  }

  const ownResourcesByRefKey = new Map<string, ResolvedOwnResources>()
  const ownResourcesByDictObj = new WeakMap<Map<string, PdfValue>, ResourceScope>()
  const mergedScopeCache = new Map<string, ResourceScope>()

  const pushUniqueStream = (
    map: Map<string, EvaluatedStreamRecord[]>,
    name: string,
    stream: EvaluatedStreamRecord,
  ) => {
    let list = map.get(name)
    if (!list) {
      list = []
      map.set(name, list)
    }
    if (!list.includes(stream)) {
      list.push(stream)
    }
  }

  const mergeResourceScopes = (primary: ResourceScope, fallback: ResourceScope): ResourceScope => {
    if (fallback.id === 0) return primary
    if (primary.id === 0) return fallback
    if (primary.id === fallback.id) return primary
    const cacheKey = `${primary.id}+${fallback.id}`
    const cached = mergedScopeCache.get(cacheKey)
    if (cached) return cached

    const xobjects = new Map<string, EvaluatedStreamRecord[]>()
    for (const [name, streams] of primary.xobjects) xobjects.set(name, [...streams])
    for (const [name, streams] of fallback.xobjects) {
      for (const stream of streams) pushUniqueStream(xobjects, name, stream)
    }

    const smasks = new Map<string, EvaluatedStreamRecord[]>()
    for (const [name, streams] of primary.smasks) smasks.set(name, [...streams])
    for (const [name, streams] of fallback.smasks) {
      for (const stream of streams) pushUniqueStream(smasks, name, stream)
    }

    const patterns = new Map<string, EvaluatedStreamRecord[]>()
    for (const [name, streams] of primary.patterns) patterns.set(name, [...streams])
    for (const [name, streams] of fallback.patterns) {
      for (const stream of streams) pushUniqueStream(patterns, name, stream)
    }

    const type3CharProcs: Type3CharProcEntry[] = [...primary.type3CharProcs]
    const seenType3 = new Set<string>(
      primary.type3CharProcs.map((entry) => `${entry.stream.id}:${entry.fontResourcesVal ? 'own' : 'inherit'}`),
    )
    for (const entry of fallback.type3CharProcs) {
      const dedupKey = `${entry.stream.id}:${entry.fontResourcesVal ? 'own' : 'inherit'}`
      if (!seenType3.has(dedupKey)) {
        seenType3.add(dedupKey)
        type3CharProcs.push(entry)
      }
    }

    const merged: ResourceScope = {
      id: nextResourceScopeId,
      xobjects,
      smasks,
      patterns,
      type3CharProcs,
    }
    nextResourceScopeId += 1
    mergedScopeCache.set(cacheKey, merged)
    return merged
  }

  const buildResourceScopeFromDicts = (
    resDicts: readonly Map<string, PdfValue>[],
  ): { ok: true; scope: ResourceScope } | { ok: false; reason: PdfExpansionBudgetFailureReason } => {
    const xobjects = new Map<string, EvaluatedStreamRecord[]>()
    const smasks = new Map<string, EvaluatedStreamRecord[]>()
    const patterns = new Map<string, EvaluatedStreamRecord[]>()
    const type3CharProcs: Type3CharProcEntry[] = []
    const seenType3Keys = new Set<string>()

    for (const resDict of resDicts) {
      const xobjRaw = resDict.get('XObject')
      if (xobjRaw && xobjRaw.kind !== 'null') {
        const resolvedXobjs = resolveValues(xobjRaw)
        if (!resolvedXobjs.ok) return resolvedXobjs
        for (const xobjCandidate of resolvedXobjs.values) {
          if (xobjCandidate.kind !== 'dict') continue
          for (const [name, targetVal] of xobjCandidate.entries) {
            const targetRes = resolveStreamTargets(targetVal)
            if (!targetRes.ok) return targetRes
            for (const candidateStream of targetRes.streams) {
              const formCheck = isFormStream(candidateStream)
              if (!formCheck.ok) return formCheck
              if (!formCheck.isForm) continue
              pushUniqueStream(xobjects, name, candidateStream)
            }
          }
        }
      }

      // ExtGState `/SMask /G` streams (pdfjs-dist `handleSMask` executes `/G` via `buildFormXObject`
      // without requiring `/Subtype /Form`).
      const extGStateRaw = resDict.get('ExtGState')
      if (extGStateRaw && extGStateRaw.kind !== 'null') {
        const resolvedExt = resolveValues(extGStateRaw)
        if (!resolvedExt.ok) return resolvedExt
        for (const extCandidate of resolvedExt.values) {
          if (extCandidate.kind !== 'dict') continue
          for (const [gsName, gsVal] of extCandidate.entries) {
            const gsResolved = resolveValues(gsVal)
            if (!gsResolved.ok) return gsResolved
            for (const gsDict of gsResolved.values) {
              if (gsDict.kind !== 'dict') continue
              const smaskRaw = gsDict.entries.get('SMask')
              if (!smaskRaw || smaskRaw.kind === 'null' || smaskRaw.kind === 'name') continue
              const smaskResolved = resolveValues(smaskRaw)
              if (!smaskResolved.ok) return smaskResolved
              for (const smaskVal of smaskResolved.values) {
                if (smaskVal.kind !== 'dict') continue
                const groupRef = smaskVal.entries.get('G')
                if (!groupRef) continue
                const targetRes = resolveStreamTargets(groupRef)
                if (!targetRes.ok) return targetRes
                for (const smaskStream of targetRes.streams) {
                  pushUniqueStream(smasks, gsName, smaskStream)
                }
              }
            }
          }
        }
      }

      // Tiling patterns (`/PatternType 1`) execute arbitrary content streams in `getOperatorList`.
      const patternRaw = resDict.get('Pattern')
      if (patternRaw && patternRaw.kind !== 'null') {
        const resolvedPat = resolveValues(patternRaw)
        if (!resolvedPat.ok) return resolvedPat
        for (const patDict of resolvedPat.values) {
          if (patDict.kind !== 'dict') continue
          for (const [patName, patVal] of patDict.entries) {
            const targetRes = resolveStreamTargets(patVal)
            if (!targetRes.ok) return targetRes
            for (const patStream of targetRes.streams) {
              const tilingCheck = isTilingPatternStream(patStream)
              if (!tilingCheck.ok) return tilingCheck
              if (!tilingCheck.isTiling) continue
              pushUniqueStream(patterns, patName, patStream)
            }
          }
        }
      }

      // Type 3 font `/CharProcs` glyph streams execute arbitrary content streams in `getOperatorList`.
      const fontRaw = resDict.get('Font')
      if (fontRaw && fontRaw.kind !== 'null') {
        const resolvedFonts = resolveValues(fontRaw)
        if (!resolvedFonts.ok) return resolvedFonts
        for (const fontMapCandidate of resolvedFonts.values) {
          if (fontMapCandidate.kind !== 'dict') continue
          for (const fontRef of fontMapCandidate.entries.values()) {
            const fontResolved = resolveValues(fontRef)
            if (!fontResolved.ok) return fontResolved
            for (const fontVal of fontResolved.values) {
              if (fontVal.kind !== 'dict') continue
              const subtypeResolved = resolveValues(fontVal.entries.get('Subtype'))
              if (!subtypeResolved.ok) return subtypeResolved
              const isType3 = subtypeResolved.values.some(
                (entry) => entry.kind === 'name' && entry.value === 'Type3',
              )
              if (!isType3) continue
              const fontResourcesVal = fontVal.entries.get('Resources')
              const charProcsResolved = resolveValues(fontVal.entries.get('CharProcs'))
              if (!charProcsResolved.ok) return charProcsResolved
              for (const charProcsVal of charProcsResolved.values) {
                if (charProcsVal.kind !== 'dict') continue
                for (const glyphRef of charProcsVal.entries.values()) {
                  const targetRes = resolveStreamTargets(glyphRef)
                  if (!targetRes.ok) return targetRes
                  for (const glyphStream of targetRes.streams) {
                    const dedupKey = `${glyphStream.id}:${fontResourcesVal ? 'own' : 'inherit'}`
                    if (!seenType3Keys.has(dedupKey)) {
                      seenType3Keys.add(dedupKey)
                      type3CharProcs.push({ stream: glyphStream, fontResourcesVal })
                    }
                  }
                }
              }
            }
          }
        }
      }
    }

    const id = nextResourceScopeId
    nextResourceScopeId += 1
    return {
      ok: true,
      scope: { id, xobjects, smasks, patterns, type3CharProcs },
    }
  }

  // Matches pdfjs-dist `localResources instanceof Dict ? localResources : resources`:
  // returns `canFallBackToCaller: true` whenever `/Resources` is absent, `null`, or has any
  // non-dict candidate (e.g. shadowed incremental `8 0 obj << >>` + active `8 0 obj null`).
  const resolveOwnResources = (
    resourcesVal: PdfValue | undefined,
  ): { ok: true; resolved: ResolvedOwnResources } | { ok: false; reason: PdfExpansionBudgetFailureReason } => {
    if (!resourcesVal || resourcesVal.kind === 'null') {
      return { ok: true, resolved: { scope: null, canFallBackToCaller: true } }
    }
    if (resourcesVal.kind === 'dict') {
      const cached = ownResourcesByDictObj.get(resourcesVal.entries)
      if (cached) return { ok: true, resolved: { scope: cached, canFallBackToCaller: false } }
      const built = buildResourceScopeFromDicts([resourcesVal.entries])
      if (!built.ok) return built
      ownResourcesByDictObj.set(resourcesVal.entries, built.scope)
      return { ok: true, resolved: { scope: built.scope, canFallBackToCaller: false } }
    }
    if (resourcesVal.kind === 'ref') {
      const refKey = `${resourcesVal.objNum}:${resourcesVal.genNum}`
      const cached = ownResourcesByRefKey.get(refKey)
      if (cached) return { ok: true, resolved: cached }
      const resolved = resolveValues(resourcesVal)
      if (!resolved.ok) return resolved
      const dicts: Array<Map<string, PdfValue>> = []
      let hasNonDict = resolved.values.length === 0
      for (const candidate of resolved.values) {
        if (candidate.kind === 'dict') dicts.push(candidate.entries)
        else hasNonDict = true
      }
      if (dicts.length === 0) {
        const entry: ResolvedOwnResources = { scope: null, canFallBackToCaller: true }
        ownResourcesByRefKey.set(refKey, entry)
        return { ok: true, resolved: entry }
      }
      const built = buildResourceScopeFromDicts(dicts)
      if (!built.ok) return built
      const entry: ResolvedOwnResources = { scope: built.scope, canFallBackToCaller: hasNonDict }
      ownResourcesByRefKey.set(refKey, entry)
      return { ok: true, resolved: entry }
    }
    return { ok: true, resolved: { scope: null, canFallBackToCaller: true } }
  }

  const resolveEffectiveScope = (
    resourcesVal: PdfValue | undefined,
    callerScope: ResourceScope,
    alwaysMergeWithCaller = false,
  ): { ok: true; scope: ResourceScope } | { ok: false; reason: PdfExpansionBudgetFailureReason } => {
    const own = resolveOwnResources(resourcesVal)
    if (!own.ok) return own
    if (own.resolved.scope === null) return { ok: true, scope: callerScope }
    if (alwaysMergeWithCaller || own.resolved.canFallBackToCaller) {
      return { ok: true, scope: mergeResourceScopes(own.resolved.scope, callerScope) }
    }
    return { ok: true, scope: own.resolved.scope }
  }

  const resolveParentInheritedResources = (
    dict: Map<string, PdfValue>,
  ): { ok: true; scope: ResourceScope | null } | { ok: false; reason: PdfExpansionBudgetFailureReason } => {
    let currentParent = dict.get('Parent')
    const visitedParents = new Set<string>()
    let accumulated: ResourceScope | null = null
    for (let depth = 0; depth < MAX_PARENT_RESOURCES_DEPTH && currentParent; depth += 1) {
      if (currentParent.kind === 'ref') {
        const key = `${currentParent.objNum}:${currentParent.genNum}`
        if (visitedParents.has(key)) break
        visitedParents.add(key)
      }
      const resolved = resolveValues(currentParent)
      if (!resolved.ok) return resolved
      let nextParent: PdfValue | undefined
      let mustContinueUp = false
      for (const candidate of resolved.values) {
        if (candidate.kind !== 'dict') continue
        const own = resolveOwnResources(candidate.entries.get('Resources'))
        if (!own.ok) return own
        if (own.resolved.scope !== null) {
          accumulated = accumulated ? mergeResourceScopes(accumulated, own.resolved.scope) : own.resolved.scope
        }
        if (own.resolved.scope === null || own.resolved.canFallBackToCaller) {
          mustContinueUp = true
          if (!nextParent) nextParent = candidate.entries.get('Parent')
        }
      }
      if (!mustContinueUp) break
      currentParent = nextParent
    }
    return { ok: true, scope: accumulated }
  }

  const formNestedCostMemo = new Map<string, number>()
  const visitingForms = new Set<string>()

  const countOperatorInvocations = (
    doCounts: Map<string, number> | null,
    unattributedDoCount: number,
    gsCounts: Map<string, number> | null,
    unattributedGsCount: number,
    patternCounts: Map<string, number> | null,
    unattributedPatternCount: number,
    effectiveScope: ResourceScope,
    maxAllowed: number,
    depth: number,
    type3EntriesToEvaluate: readonly Type3CharProcEntry[],
  ): { ok: true; count: number } | { ok: false; reason: PdfExpansionBudgetFailureReason } => {
    let total = 0

    const chargeTargetCandidates = (
      candidates: readonly EvaluatedStreamRecord[],
      repeatCount: number,
      mergeCallerForChild: boolean,
    ): PdfExpansionBudgetFailureReason | null => {
      let maxCandidateCost = 0
      for (const targetStream of candidates) {
        if (total + repeatCount > maxAllowed) {
          return 'too_many_form_invocations'
        }
        const childMaxNested = Math.floor((maxAllowed - total - repeatCount) / repeatCount)
        const childRes = computeFormNestedCost(
          targetStream,
          effectiveScope,
          childMaxNested,
          depth + 1,
          mergeCallerForChild,
        )
        if (!childRes.ok) return childRes.reason
        const candidateCost = repeatCount * (1 + childRes.nestedCost)
        if (candidateCost > maxCandidateCost) maxCandidateCost = candidateCost
      }
      total += maxCandidateCost
      return total > maxAllowed ? 'too_many_form_invocations' : null
    }

    if (doCounts) {
      for (const [xobjName, repeatCount] of doCounts) {
        if (signal?.aborted) return { ok: false, reason: 'aborted' }
        const candidates = effectiveScope.xobjects.get(xobjName)
        if (!candidates || candidates.length === 0) continue
        const failure = chargeTargetCandidates(candidates, repeatCount, false)
        if (failure) return { ok: false, reason: failure }
      }
    }

    if (unattributedDoCount > 0 && effectiveScope.xobjects.size > 0) {
      const allForms: EvaluatedStreamRecord[] = []
      const seen = new Set<number>()
      for (const list of effectiveScope.xobjects.values()) {
        for (const stream of list) {
          if (!seen.has(stream.id)) {
            seen.add(stream.id)
            allForms.push(stream)
          }
        }
      }
      const failure = chargeTargetCandidates(allForms, unattributedDoCount, false)
      if (failure) return { ok: false, reason: failure }
    }

    if (gsCounts) {
      for (const [gsName, repeatCount] of gsCounts) {
        if (signal?.aborted) return { ok: false, reason: 'aborted' }
        const candidates = effectiveScope.smasks.get(gsName)
        if (!candidates || candidates.length === 0) continue
        const failure = chargeTargetCandidates(candidates, repeatCount, false)
        if (failure) return { ok: false, reason: failure }
      }
    }

    if (unattributedGsCount > 0 && effectiveScope.smasks.size > 0) {
      const allSmasks: EvaluatedStreamRecord[] = []
      const seen = new Set<number>()
      for (const list of effectiveScope.smasks.values()) {
        for (const stream of list) {
          if (!seen.has(stream.id)) {
            seen.add(stream.id)
            allSmasks.push(stream)
          }
        }
      }
      const failure = chargeTargetCandidates(allSmasks, unattributedGsCount, false)
      if (failure) return { ok: false, reason: failure }
    }

    if (patternCounts && effectiveScope.patterns.size > 0) {
      for (const [patName, repeatCount] of patternCounts) {
        if (signal?.aborted) return { ok: false, reason: 'aborted' }
        const candidates = effectiveScope.patterns.get(patName)
        if (!candidates || candidates.length === 0) continue
        const failure = chargeTargetCandidates(candidates, repeatCount, true)
        if (failure) return { ok: false, reason: failure }
      }
    }

    if (unattributedPatternCount > 0 && effectiveScope.patterns.size > 0) {
      const allPatterns: EvaluatedStreamRecord[] = []
      const seen = new Set<number>()
      for (const list of effectiveScope.patterns.values()) {
        for (const stream of list) {
          if (!seen.has(stream.id)) {
            seen.add(stream.id)
            allPatterns.push(stream)
          }
        }
      }
      const failure = chargeTargetCandidates(allPatterns, unattributedPatternCount, true)
      if (failure) return { ok: false, reason: failure }
    }

    if (type3EntriesToEvaluate.length > 0) {
      for (const glyphEntry of type3EntriesToEvaluate) {
        if (signal?.aborted) return { ok: false, reason: 'aborted' }
        const glyphScopeRes = resolveEffectiveScope(glyphEntry.fontResourcesVal, effectiveScope, false)
        if (!glyphScopeRes.ok) return glyphScopeRes
        const childRes = computeFormNestedCost(
          glyphEntry.stream,
          glyphScopeRes.scope,
          maxAllowed - total,
          depth + 1,
          false,
          false,
        )
        if (!childRes.ok) return childRes
        total += childRes.nestedCost
        if (total > maxAllowed) return { ok: false, reason: 'too_many_form_invocations' }
      }
    }

    return { ok: true, count: total }
  }

  const computeFormNestedCost = (
    form: EvaluatedStreamRecord,
    callerScope: ResourceScope,
    maxAllowedNested: number,
    depth: number,
    mergeCallerResources = false,
    evaluateOwnType3 = true,
  ): { ok: true; nestedCost: number } | { ok: false; reason: PdfExpansionBudgetFailureReason } => {
    if (signal?.aborted) return { ok: false, reason: 'aborted' }
    if (form.hasOpaqueContentCodec) {
      return { ok: false, reason: 'too_many_form_invocations' }
    }
    if (depth > MAX_FORM_NESTING_DEPTH) {
      return { ok: false, reason: 'too_many_form_invocations' }
    }

    const ownRes = resolveOwnResources(form.dict.get('Resources'))
    if (!ownRes.ok) return ownRes
    let effectiveScope: ResourceScope
    if (ownRes.resolved.scope === null) {
      effectiveScope = callerScope
    } else if (mergeCallerResources || ownRes.resolved.canFallBackToCaller) {
      effectiveScope = mergeResourceScopes(ownRes.resolved.scope, callerScope)
    } else {
      effectiveScope = ownRes.resolved.scope
    }
    const ownType3 = evaluateOwnType3 && ownRes.resolved.scope ? ownRes.resolved.scope.type3CharProcs : []
    const stateKey = `${form.id}@${effectiveScope.id}:${ownType3.length > 0 ? 1 : 0}`

    if (visitingForms.has(stateKey)) {
      return { ok: false, reason: 'too_many_form_invocations' }
    }

    const cached = formNestedCostMemo.get(stateKey)
    if (cached !== undefined) {
      if (cached > maxAllowedNested) {
        return { ok: false, reason: 'too_many_form_invocations' }
      }
      return { ok: true, nestedCost: cached }
    }

    const hasNoOps =
      (!form.doCounts || form.doCounts.size === 0)
      && form.unattributedDoCount === 0
      && (!form.gsCounts || form.gsCounts.size === 0)
      && form.unattributedGsCount === 0
      && (!form.patternCounts || form.patternCounts.size === 0)
      && form.unattributedPatternCount === 0
      && ownType3.length === 0
    if (hasNoOps) {
      formNestedCostMemo.set(stateKey, 0)
      return { ok: true, nestedCost: 0 }
    }

    visitingForms.add(stateKey)
    try {
      const res = countOperatorInvocations(
        form.doCounts,
        form.unattributedDoCount,
        form.gsCounts,
        form.unattributedGsCount,
        form.patternCounts,
        form.unattributedPatternCount,
        effectiveScope,
        maxAllowedNested,
        depth,
        ownType3,
      )
      if (!res.ok) return res
      formNestedCostMemo.set(stateKey, res.count)
      return { ok: true, nestedCost: res.count }
    } finally {
      visitingForms.delete(stateKey)
    }
  }

  let totalFormInvocations = 0

  const collectContentsStreamGroups = (
    contentsVal: PdfValue | undefined,
    depth = 0,
    visiting = new Set<string>(),
  ): { ok: true; groups: EvaluatedStreamRecord[][] } | { ok: false; reason: PdfExpansionBudgetFailureReason } => {
    if (!contentsVal || contentsVal.kind === 'null') return { ok: true, groups: [] }
    if (depth >= MAX_FORM_REF_CHAIN_DEPTH) return { ok: false, reason: 'too_many_indirect_references' }
    if (contentsVal.kind === 'array') {
      const groups: EvaluatedStreamRecord[][] = []
      for (const item of contentsVal.items) {
        const nested = collectContentsStreamGroups(item, depth + 1, visiting)
        if (!nested.ok) return nested
        groups.push(...nested.groups)
      }
      return { ok: true, groups }
    }
    if (contentsVal.kind === 'ref') {
      const key = `${contentsVal.objNum}:${contentsVal.genNum}`
      if (visiting.has(key)) return { ok: true, groups: [] }
      const targetRes = resolveStreamTargets(contentsVal)
      if (!targetRes.ok) return targetRes
      const groups: EvaluatedStreamRecord[][] = []
      if (targetRes.streams.length > 0) {
        groups.push(targetRes.streams)
      }
      // Also inspect non-stream definitions at `key` (covers arrays of stream refs and shadowed keys).
      visiting.add(key)
      try {
        const offsets = indirectIndex.byKey.get(key)
        if (offsets) {
          for (const offset of offsets) {
            if (streamHeaderBodyStarts.has(offset)) continue
            const parsedOutcome = parseOffsetFull(offset)
            if (parsedOutcome.kind === 'depth_exceeded') {
              return { ok: false, reason: 'too_many_indirect_references' }
            }
            if (parsedOutcome.kind === 'ok' && (parsedOutcome.value.kind === 'array' || parsedOutcome.value.kind === 'ref')) {
              const nested = collectContentsStreamGroups(parsedOutcome.value, depth + 1, visiting)
              if (!nested.ok) return nested
              groups.push(...nested.groups)
            }
          }
        }
        const objStmVals = indirectIndex.objStmByKey.get(key)
        if (objStmVals) {
          for (const entry of objStmVals) {
            if (entry.kind === 'array' || entry.kind === 'ref') {
              const nested = collectContentsStreamGroups(entry, depth + 1, visiting)
              if (!nested.ok) return nested
              groups.push(...nested.groups)
            }
          }
        }
      } finally {
        visiting.delete(key)
      }
      return { ok: true, groups }
    }
    return { ok: true, groups: [] }
  }

  const countAppearanceEntry = (
    apEntryVal: PdfValue | undefined,
    pageScope: ResourceScope,
  ): PdfExpansionBudgetFailureReason | null => {
    if (!apEntryVal || apEntryVal.kind === 'null') return null
    const streamCandidates: EvaluatedStreamRecord[] = []
    const seenIds = new Set<number>()
    const addStreams = (streams: readonly EvaluatedStreamRecord[]) => {
      for (const stream of streams) {
        if (!seenIds.has(stream.id)) {
          seenIds.add(stream.id)
          streamCandidates.push(stream)
        }
      }
    }

    if (apEntryVal.kind === 'ref') {
      const targetRes = resolveStreamTargets(apEntryVal)
      if (!targetRes.ok) return targetRes.reason
      addStreams(targetRes.streams)
      const resolved = resolveValues(apEntryVal)
      if (!resolved.ok) return resolved.reason
      for (const candidate of resolved.values) {
        if (candidate.kind === 'dict') {
          for (const subVal of candidate.entries.values()) {
            if (subVal.kind === 'ref') {
              const subTargetRes = resolveStreamTargets(subVal)
              if (!subTargetRes.ok) return subTargetRes.reason
              addStreams(subTargetRes.streams)
            }
          }
        }
      }
    } else if (apEntryVal.kind === 'dict') {
      for (const subVal of apEntryVal.entries.values()) {
        if (subVal.kind === 'ref') {
          const subTargetRes = resolveStreamTargets(subVal)
          if (!subTargetRes.ok) return subTargetRes.reason
          addStreams(subTargetRes.streams)
        }
      }
    }

    // pdfjs-dist executes annotation `/AP` streams even when `/Subtype /Form` is omitted.
    for (const candidateStream of streamCandidates) {
      if (totalFormInvocations + 1 > maxFormInvocations) return 'too_many_form_invocations'
      const nestedRes = computeFormNestedCost(
        candidateStream,
        pageScope,
        maxFormInvocations - totalFormInvocations - 1,
        1,
      )
      if (!nestedRes.ok) return nestedRes.reason
      totalFormInvocations += 1 + nestedRes.nestedCost
      if (totalFormInvocations > maxFormInvocations) return 'too_many_form_invocations'
    }
    return null
  }

  const evaluatePageDict = (
    pageDict: Map<string, PdfValue>,
    inheritedScope: ResourceScope | null,
  ): PdfExpansionBudgetFailureReason | null => {
    if (signal?.aborted) return 'aborted'
    let baseScope = inheritedScope
    if (baseScope === null) {
      const parentRes = resolveParentInheritedResources(pageDict)
      if (!parentRes.ok) return parentRes.reason
      baseScope = parentRes.scope
    }
    const effRes = resolveEffectiveScope(pageDict.get('Resources'), baseScope ?? EMPTY_RESOURCE_SCOPE)
    if (!effRes.ok) return effRes.reason
    const effectiveScope = effRes.scope

    const contentsRes = collectContentsStreamGroups(pageDict.get('Contents'))
    if (!contentsRes.ok) return contentsRes.reason

    const streamGroups = contentsRes.groups
    if (streamGroups.length === 1) {
      let maxStreamCost = 0
      for (const contentStream of streamGroups[0]) {
        if (contentStream.hasOpaqueContentCodec) return 'too_many_form_invocations'
        const countRes = countOperatorInvocations(
          contentStream.doCounts,
          contentStream.unattributedDoCount,
          contentStream.gsCounts,
          contentStream.unattributedGsCount,
          contentStream.patternCounts,
          contentStream.unattributedPatternCount,
          effectiveScope,
          maxFormInvocations - totalFormInvocations,
          0,
          [],
        )
        if (!countRes.ok) return countRes.reason
        if (countRes.count > maxStreamCost) maxStreamCost = countRes.count
      }
      totalFormInvocations += maxStreamCost
      if (totalFormInvocations > maxFormInvocations) return 'too_many_form_invocations'
    } else if (streamGroups.length > 1) {
      // Multiple `/Contents` streams are concatenated byte-for-byte by pdfjs-dist
      // (`StreamsSequenceStream`). Stream small chunks through one combined scanner so tokens
      // split across stream boundaries (e.g. `/F1 D` + `o` or `/F` + `1 Do`) are counted accurately.
      const allSingleSmall = streamGroups.every(
        (group) => group.length === 1 && !group[0].hasOpaqueContentCodec && group[0].smallBuf !== null,
      )
      if (allSingleSmall) {
        const combinedScanner = new DoOperatorScanner(false)
        for (const group of streamGroups) {
          combinedScanner.feed(group[0].smallBuf!)
        }
        const combined = combinedScanner.finish()
        const countRes = countOperatorInvocations(
          combined.counts.size > 0 ? combined.counts : null,
          combined.unattributedDoCount,
          combined.gsCounts.size > 0 ? combined.gsCounts : null,
          combined.unattributedGsCount,
          combined.patternCounts.size > 0 ? combined.patternCounts : null,
          combined.unattributedPatternCount,
          effectiveScope,
          maxFormInvocations - totalFormInvocations,
          0,
          [],
        )
        if (!countRes.ok) return countRes.reason
        totalFormInvocations += countRes.count
        if (totalFormInvocations > maxFormInvocations) return 'too_many_form_invocations'
      } else {
        let prevBoundaryChunks: Buffer[] = []
        for (const group of streamGroups) {
          let maxStreamCost = 0
          const nextBoundaryChunks: Buffer[] = []
          for (const contentStream of group) {
            if (contentStream.hasOpaqueContentCodec) return 'too_many_form_invocations'
            let candidateCost = 0
            // Check boundary junction with previous stream(s) when a split token may span them.
            const headChunk = contentStream.smallBuf ?? contentStream.headBytes
            if (prevBoundaryChunks.length > 0 && headChunk && headChunk.length > 0) {
              let maxJunctionCost = 0
              for (const prevTail of prevBoundaryChunks) {
                const junctionScanner = new DoOperatorScanner(false)
                junctionScanner.feed(prevTail)
                junctionScanner.feed(headChunk)
                const junction = junctionScanner.finish()
                const junctionRes = countOperatorInvocations(
                  junction.counts.size > 0 ? junction.counts : null,
                  junction.unattributedDoCount,
                  junction.gsCounts.size > 0 ? junction.gsCounts : null,
                  junction.unattributedGsCount,
                  junction.patternCounts.size > 0 ? junction.patternCounts : null,
                  junction.unattributedPatternCount,
                  effectiveScope,
                  maxFormInvocations - totalFormInvocations,
                  0,
                  [],
                )
                if (!junctionRes.ok) return junctionRes.reason
                if (junctionRes.count > maxJunctionCost) maxJunctionCost = junctionRes.count
              }
              candidateCost += maxJunctionCost
            }
            const countRes = countOperatorInvocations(
              contentStream.doCounts,
              contentStream.unattributedDoCount,
              contentStream.gsCounts,
              contentStream.unattributedGsCount,
              contentStream.patternCounts,
              contentStream.unattributedPatternCount,
              effectiveScope,
              maxFormInvocations - totalFormInvocations - candidateCost,
              0,
              [],
            )
            if (!countRes.ok) return countRes.reason
            candidateCost += countRes.count
            if (candidateCost > maxStreamCost) maxStreamCost = candidateCost
            const tailChunk = contentStream.smallBuf ?? contentStream.tailBytes
            if (tailChunk && tailChunk.length > 0) {
              nextBoundaryChunks.push(tailChunk)
            }
          }
          totalFormInvocations += maxStreamCost
          if (totalFormInvocations > maxFormInvocations) return 'too_many_form_invocations'
          if (nextBoundaryChunks.length > 0) {
            prevBoundaryChunks = nextBoundaryChunks
          }
        }
      }
    }

    // Evaluate Type 3 font `/CharProcs` declared in the page's effective resources once per page
    // (using each Type 3 font's own `/Resources` with fallback to the page's resources).
    if (effectiveScope.type3CharProcs.length > 0) {
      const type3Res = countOperatorInvocations(
        null,
        0,
        null,
        0,
        null,
        0,
        effectiveScope,
        maxFormInvocations - totalFormInvocations,
        0,
        effectiveScope.type3CharProcs,
      )
      if (!type3Res.ok) return type3Res.reason
      totalFormInvocations += type3Res.count
      if (totalFormInvocations > maxFormInvocations) return 'too_many_form_invocations'
    }

    const annotsRaw = pageDict.get('Annots')
    if (annotsRaw && annotsRaw.kind !== 'null') {
      const resolvedAnnots = resolveValues(annotsRaw)
      if (!resolvedAnnots.ok) return resolvedAnnots.reason
      for (const candidate of resolvedAnnots.values) {
        if (candidate.kind !== 'array') continue
        for (const annotItem of candidate.items) {
          const annotResolved = resolveValues(annotItem)
          if (!annotResolved.ok) return annotResolved.reason
          for (const annotVal of annotResolved.values) {
            if (annotVal.kind !== 'dict') continue
            const apRaw = annotVal.entries.get('AP')
            if (!apRaw || apRaw.kind === 'null') continue
            const apResolved = resolveValues(apRaw)
            if (!apResolved.ok) return apResolved.reason
            for (const apVal of apResolved.values) {
              if (apVal.kind !== 'dict') continue
              for (const apKey of ['N', 'R', 'D'] as const) {
                const apFailure = countAppearanceEntry(apVal.entries.get(apKey), effectiveScope)
                if (apFailure) return apFailure
              }
            }
          }
        }
      }
    }

    return null
  }

  const reachedPageObjKeys = new Set<string>()
  const walkedTreeObjKeys = new Set<string>()
  let pageTreeVisits = 0

  const walkPageTreeNode = (
    nodeRef: PdfValue | undefined,
    inheritedScope: ResourceScope | null,
    activePath: Set<string>,
  ): PdfExpansionBudgetFailureReason | null => {
    if (!nodeRef || nodeRef.kind === 'null') return null
    if (signal?.aborted) return 'aborted'
    pageTreeVisits += 1
    if (pageTreeVisits > MAX_PAGE_TREE_VISITS) return 'too_many_indirect_references'

    const refKey = nodeRef.kind === 'ref' ? `${nodeRef.objNum}:${nodeRef.genNum}` : null
    if (refKey && activePath.has(refKey)) return null

    const resolved = resolveValues(nodeRef)
    if (!resolved.ok) return resolved.reason

    if (refKey) activePath.add(refKey)
    try {
      for (const candidate of resolved.values) {
        if (candidate.kind !== 'dict') continue
        const dict = candidate.entries
        const ownRes = resolveOwnResources(dict.get('Resources'))
        if (!ownRes.ok) return ownRes.reason
        let currentScope: ResourceScope | null
        if (ownRes.resolved.scope === null) {
          currentScope = inheritedScope
        } else if (ownRes.resolved.canFallBackToCaller && inheritedScope !== null) {
          currentScope = mergeResourceScopes(ownRes.resolved.scope, inheritedScope)
        } else {
          currentScope = ownRes.resolved.scope
        }

        const typeResolved = resolveValues(dict.get('Type'))
        if (!typeResolved.ok) return typeResolved.reason
        const isPagesNode =
          typeResolved.values.some((entry) => entry.kind === 'name' && entry.value === 'Pages')
          || (dict.has('Kids') && !dict.has('Contents'))

        if (isPagesNode) {
          if (refKey) walkedTreeObjKeys.add(refKey)
          const kidsResolved = resolveValues(dict.get('Kids'))
          if (!kidsResolved.ok) return kidsResolved.reason
          for (const kidsVal of kidsResolved.values) {
            if (kidsVal.kind !== 'array') continue
            for (const kid of kidsVal.items) {
              const kidFailure = walkPageTreeNode(kid, currentScope, activePath)
              if (kidFailure) return kidFailure
            }
          }
        } else {
          if (refKey) reachedPageObjKeys.add(refKey)
          const pageFailure = evaluatePageDict(dict, currentScope)
          if (pageFailure) return pageFailure
        }
      }
      return null
    } finally {
      if (refKey) activePath.delete(refKey)
    }
  }

  // Pass 1: Walk from trailer / XRef-stream `/Root` -> `/Pages` -> `/Kids` so inherited
  // `/Resources` and repeated `/Kids` references are counted identically to pdfjs-dist.
  const rootRefs = collectTrailerRootRefs(buf, discoveredStreams)
  for (const rootRef of rootRefs) {
    const catalogRes = resolveValues({ kind: 'ref', objNum: rootRef.objNum, genNum: rootRef.genNum })
    if (!catalogRes.ok) return catalogRes.reason
    for (const candidate of catalogRes.values) {
      if (candidate.kind !== 'dict') continue
      const pagesVal = candidate.entries.get('Pages')
      if (!pagesVal) continue
      const treeFailure = walkPageTreeNode(pagesVal, null, new Set())
      if (treeFailure) return treeFailure
    }
  }

  // Pass 2a: Walk any unvisited `/Type /Catalog` or root `/Type /Pages` nodes found in objects
  // or ObjStm (handles missing/corrupt trailers while preserving repeated `/Kids` counting).
  const collectCandidateDicts = (): Array<{ objKey: string; dict: Map<string, PdfValue> }> => {
    const found: Array<{ objKey: string; dict: Map<string, PdfValue> }> = []
    for (let i = 0; i < indirectIndex.headers.length; i += 1) {
      if ((i & 0x7f) === 0 && signal?.aborted) return found
      const header = indirectIndex.headers[i]
      if (streamHeaderBodyStarts.has(header.bodyStart)) continue
      const dictStart = skipWhitespaceAndComments(buf, header.bodyStart, buf.length)
      if (dictStart + 1 >= buf.length || buf[dictStart] !== 0x3c || buf[dictStart + 1] !== 0x3c) continue
      const parsedOutcome = parseOffsetFull(header.bodyStart)
      if (parsedOutcome.kind === 'ok' && parsedOutcome.value.kind === 'dict') {
        found.push({ objKey: header.key, dict: parsedOutcome.value.entries })
      }
    }
    for (const [objKey, values] of indirectIndex.objStmByKey) {
      for (const val of values) {
        if (val.kind === 'dict') found.push({ objKey, dict: val.entries })
      }
    }
    return found
  }

  const candidateDicts = collectCandidateDicts()
  if (signal?.aborted) return 'aborted'

  for (const { dict } of candidateDicts) {
    const typeResolved = resolveValues(dict.get('Type'))
    if (!typeResolved.ok) return typeResolved.reason
    const isCatalog = typeResolved.values.some((entry) => entry.kind === 'name' && entry.value === 'Catalog')
    if (isCatalog) {
      const pagesVal = dict.get('Pages')
      if (pagesVal && pagesVal.kind === 'ref' && !walkedTreeObjKeys.has(`${pagesVal.objNum}:${pagesVal.genNum}`)) {
        const treeFailure = walkPageTreeNode(pagesVal, null, new Set())
        if (treeFailure) return treeFailure
      }
    }
  }

  for (const { objKey, dict } of candidateDicts) {
    if (walkedTreeObjKeys.has(objKey)) continue
    const typeResolved = resolveValues(dict.get('Type'))
    if (!typeResolved.ok) return typeResolved.reason
    const isRootPages =
      typeResolved.values.some((entry) => entry.kind === 'name' && entry.value === 'Pages')
      && !dict.has('Parent')
    if (isRootPages) {
      const [objNumStr, genNumStr] = objKey.split(':')
      const treeFailure = walkPageTreeNode(
        { kind: 'ref', objNum: Number(objNumStr), genNum: Number(genNumStr) },
        null,
        new Set(),
      )
      if (treeFailure) return treeFailure
    }
  }

  // Pass 2b: Fallback scan for any orphan `/Type /Page` (or dict with `/Contents`) not reached
  // via any `/Catalog` or `/Pages` tree.
  for (const { objKey, dict } of candidateDicts) {
    if (signal?.aborted) return 'aborted'
    if (reachedPageObjKeys.has(objKey)) continue
    const typeResolved = resolveValues(dict.get('Type'))
    if (!typeResolved.ok) return typeResolved.reason
    const isPage = typeResolved.values.some((entry) => entry.kind === 'name' && entry.value === 'Page')
    const isCatalogOrPages = typeResolved.values.some(
      (entry) => entry.kind === 'name' && (entry.value === 'Catalog' || entry.value === 'Pages'),
    )
    if (!isPage && (!dict.has('Contents') || isCatalogOrPages)) continue
    reachedPageObjKeys.add(objKey)
    const failure = evaluatePageDict(dict, null)
    if (failure) return failure
  }

  return null
}

export async function checkPdfExpansionBudget(
  data: Uint8Array,
  maxBytes: number,
  options: PdfExpansionBudgetOptions = {},
): Promise<PdfExpansionBudgetResult> {
  const maxStreams = options.maxStreams ?? DEFAULT_PDF_MAX_STREAMS
  const maxFilterChainDepth = options.maxFilterChainDepth ?? DEFAULT_PDF_MAX_FILTER_CHAIN_DEPTH
  const maxCompressionRatio = options.maxCompressionRatio ?? DEFAULT_PDF_MAX_COMPRESSION_RATIO
  const ratioMinExpandedBytes =
    options.compressionRatioMinExpandedBytes ?? DEFAULT_PDF_COMPRESSION_RATIO_MIN_EXPANDED_BYTES
  const maxImagePixels = options.maxImagePixels ?? DEFAULT_PDF_MAX_IMAGE_PIXELS
  const maxFormInvocations = options.maxFormInvocations ?? resolveDefaultPdfMaxFormInvocations()
  const { signal } = options

  if (
    !isPositiveFinite(maxBytes)
    || !isPositiveFinite(maxStreams)
    || !isPositiveFinite(maxFilterChainDepth)
    || !isPositiveFinite(maxCompressionRatio)
    || !isPositiveFinite(maxImagePixels)
    || !isPositiveFinite(maxFormInvocations)
    || !Number.isFinite(ratioMinExpandedBytes)
    || ratioMinExpandedBytes < 0
  ) {
    return { ok: false, reason: 'invalid_budget', streamCount: 0, compressedBytes: 0, expandedBytes: 0 }
  }

  if (signal?.aborted) {
    return { ok: false, reason: 'aborted', streamCount: 0, compressedBytes: 0, expandedBytes: 0 }
  }

  if (data.byteLength > maxBytes) {
    return {
      ok: false,
      reason: 'input_too_large',
      streamCount: 0,
      compressedBytes: data.byteLength,
      expandedBytes: data.byteLength,
    }
  }

  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength)
  const indirectIndex = buildIndirectObjectIndex(buf, signal)
  if (indirectIndex.aborted) {
    return { ok: false, reason: 'aborted', streamCount: 0, compressedBytes: 0, expandedBytes: 0 }
  }
  const getIndex = () => indirectIndex
  let encryptedCache: boolean | null = null
  const isEncryptedPdf = () => {
    if (encryptedCache === null) encryptedCache = hasPdfEncryptEntry(buf)
    return encryptedCache
  }

  const ctx: StreamBudgetContext = {
    buf,
    maxBytes,
    maxStreams,
    maxFilterChainDepth,
    maxCompressionRatio,
    ratioMinExpandedBytes,
    maxImagePixels,
    maxFormInvocations,
    signal,
    getIndex,
    isEncryptedPdf,
    streamCount: 0,
    totalCompressedStreamBytes: 0,
    totalExpandedBytes: 0,
    totalExpandedCompressedBytes: 0,
    totalImagePixels: 0,
    evaluatedStreams: [],
    streamsByKey: new Map(),
    capturedStreamBytesRemaining: MAX_TOTAL_CAPTURED_STREAM_BYTES,
  }

  const fail = (reason: PdfExpansionBudgetFailureReason): PdfExpansionBudgetResult => ({
    ok: false,
    reason,
    streamCount: ctx.streamCount,
    compressedBytes: ctx.totalCompressedStreamBytes,
    expandedBytes: ctx.totalExpandedBytes,
  })

  // Phase 0a: Forward-parse stream dictionaries starting at every `N G obj` header
  // in ascending offset order. Because outer headers always precede fake `N G obj`
  // tokens embedded inside their literal strings, the real enclosing dictionary claims
  // `streamKeywordPos` first, while genuine wrapper-embedded `N G obj` streams at
  // distinct `streamKeywordPos` positions are also discovered.
  const matchedStreamPositions = new Set<number>()
  const claimedStreamObjKeys = new Set<string>()
  const streamHeaderBodyStarts = new Set<number>()
  const discoveredStreams: DiscoveredStream[] = []
  let lastStreamKeywordPos = -1
  for (let scan = buf.length; scan > 0; ) {
    const idx = buf.lastIndexOf(STREAM_TOKEN, scan - 1)
    if (idx < 0) break
    const beforeByte = idx > 0 ? buf[idx - 1] : undefined
    const beforeValid =
      beforeByte === undefined
      || isPdfWhitespace(beforeByte)
      || beforeByte === 0x3e
      || beforeByte === 0x5d
      || beforeByte === 0x29
    if (beforeValid && isPdfBoundary(buf[idx + STREAM_TOKEN.length])) {
      lastStreamKeywordPos = idx
      break
    }
    scan = idx
  }
  let dictScanBudget = Math.max(8 * buf.length, 4 * 1024 * 1024)
  let failedNoDictCloseUntil = -1

  for (let i = 0; i < indirectIndex.headers.length; i += 1) {
    if ((i & 0x7f) === 0 && signal?.aborted) return fail('aborted')
    const header = indirectIndex.headers[i]
    if (lastStreamKeywordPos < 0 || header.bodyStart >= lastStreamKeywordPos) break
    const dictStart = skipWhitespaceAndComments(buf, header.bodyStart, buf.length)
    if (dictStart < failedNoDictCloseUntil) continue
    if (dictStart + 1 >= buf.length || buf[dictStart] !== 0x3c || buf[dictStart + 1] !== 0x3c) {
      continue
    }
    const scanLimit = Math.min(buf.length, dictStart + dictScanBudget)
    const parsed = parsePdfValueWithStatus(buf, dictStart, scanLimit, 0)
    if (parsed.status === 'depth_exceeded') {
      // Legitimate non-stream objects (e.g. tagged PDF `/StructTreeRoot`) may nest deeply;
      // use a stack-free balanced `<< ... >>` skip and fail closed if `stream` follows any
      // `>>` inside the span or if an unbalanced bare `<<` leaves a trailing stream open.
      const skipped = skipBalancedDictIterative(buf, dictStart, scanLimit)
      dictScanBudget -= Math.min(dictScanBudget, skipped.consumed)
      if (dictScanBudget <= 0) return fail('invalid_compressed_stream')
      if (skipped.sawDictCloseFollowedByStream || (!skipped.closed && lastStreamKeywordPos > dictStart)) {
        ctx.streamCount += 1
        return fail('unresolved_filter')
      }
      continue
    }
    if (parsed.status !== 'ok') {
      const failEnd = Math.min(scanLimit, dictStart + Math.max(1, parsed.consumed))
      if (failEnd === buf.length && !buf.subarray(dictStart).includes('>>', 0, 'latin1')) {
        failedNoDictCloseUntil = buf.length
      }
      dictScanBudget -= Math.min(dictScanBudget, Math.max(1, parsed.consumed))
      if (dictScanBudget <= 0) return fail('invalid_compressed_stream')
      continue
    }
    dictScanBudget -= Math.min(dictScanBudget, Math.max(1, parsed.next - dictStart))
    if (dictScanBudget <= 0) return fail('invalid_compressed_stream')
    if (parsed.value.kind !== 'dict') continue

    const afterDict = skipWhitespaceAndComments(buf, parsed.next, buf.length)
    if (
      afterDict + STREAM_TOKEN.length <= buf.length
      && buf.subarray(afterDict, afterDict + STREAM_TOKEN.length).equals(STREAM_TOKEN)
      && isPdfBoundary(buf[afterDict + STREAM_TOKEN.length])
    ) {
      const claimKey = `${afterDict}@${header.key}`
      if (!claimedStreamObjKeys.has(claimKey)) {
        claimedStreamObjKeys.add(claimKey)
        matchedStreamPositions.add(afterDict)
        streamHeaderBodyStarts.add(header.bodyStart)
        discoveredStreams.push({ objKey: header.key, streamKeywordPos: afterDict, dict: parsed.value.entries })
        if (discoveredStreams.length > maxStreams) {
          ctx.streamCount = discoveredStreams.length
          return fail('too_many_streams')
        }
      }
    }
  }

  // Record byte spans of discovered stream payloads so legitimate text/XMP/binary
  // data containing `>> stream` inside a verified stream does not false-positive
  // during the secondary unclaimed-stream scan (any wrapper-hidden `N G obj` stream
  // inside those spans was already captured in Phase 0a above).
  const rawRanges: ByteRange[] = []
  for (const item of discoveredStreams) {
    const streamStart = skipStreamKeywordToNextLine(buf, item.streamKeywordPos + STREAM_TOKEN.length)
    if (streamStart < 0) continue
    const declaredLength = resolveUniqueNonNegativeInt(buf, item.dict.get('Length'), getIndex)
    if (indirectIndex.resolutionFailure) return fail(indirectIndex.resolutionFailure)
    const dataEnd = locateStreamDataEnd(buf, streamStart, declaredLength)
    if (dataEnd > streamStart) {
      rawRanges.push({ start: streamStart, end: dataEnd })
    }
  }
  const verifiedStreamRanges = mergeSortedRanges(rawRanges)

  // Phase 0b: Secondary scan for any unclaimed `stream` keyword outside verified
  // stream payloads (covers synthetic bare `<< ... >> stream` objects without an
  // `N G obj` header and fails closed on unparseable top-level stream dicts).
  const lineScanner = new LineCommentScanner(buf)
  let pos = 0
  let lastBareScanFloor = 0
  let streamScanIterations = 0
  while (pos < buf.length) {
    streamScanIterations += 1
    if ((streamScanIterations & 0x1ff) === 0 && signal?.aborted) return fail('aborted')
    const streamIdx = buf.indexOf(STREAM_TOKEN, pos)
    if (streamIdx < 0) break
    pos = streamIdx + STREAM_TOKEN.length

    if (matchedStreamPositions.has(streamIdx)) continue

    const beforeByte = streamIdx > 0 ? buf[streamIdx - 1] : undefined
    const beforeValid =
      beforeByte === undefined
      || isPdfWhitespace(beforeByte)
      || beforeByte === 0x3e
      || beforeByte === 0x5d
      || beforeByte === 0x29
    if (!beforeValid) continue

    const afterKeywordPos = streamIdx + STREAM_TOKEN.length
    if (!isPdfBoundary(buf[afterKeywordPos])) continue

    if (isOffsetInsideRanges(streamIdx, verifiedStreamRanges)) continue

    const endResult = findPrecedingDictEndFast(buf, streamIdx, lineScanner)
    if (endResult.kind === 'none') continue

    // Allow bare synthetic stream dicts without rescanning past previous matches;
    // fail closed on unparseable dicts.
    let bareDict: Map<string, PdfValue> | null = null
    if (endResult.dictEnd - lastBareScanFloor <= MAX_DICT_SCAN_BACK_BYTES) {
      const dictStart = findMatchingDictStart(buf, lastBareScanFloor, endResult.dictEnd)
      if (dictStart >= 0) {
        const parsed = parsePdfValueWithStatus(buf, dictStart, endResult.dictEnd + 2, 0)
        if (parsed.status === 'ok' && parsed.value.kind === 'dict' && parsed.next === endResult.dictEnd + 2) {
          bareDict = parsed.value.entries
        }
      }
    }
    if (!bareDict) {
      ctx.streamCount += 1
      return fail('unresolved_filter')
    }
    matchedStreamPositions.add(streamIdx)
    discoveredStreams.push({ objKey: null, streamKeywordPos: streamIdx, dict: bareDict })
    lastBareScanFloor = streamIdx + STREAM_TOKEN.length
    if (discoveredStreams.length > maxStreams) {
      ctx.streamCount = discoveredStreams.length
      return fail('too_many_streams')
    }
  }

  // Phase 1: Evaluate `/Type /ObjStm` object streams first (in a bounded fixpoint loop so
  // chained indirect `/N`, `/First`, or `/Filter` references across ObjStms resolve cleanly)
  // so nested streams inside object streams are rejected and compressed indirect objects
  // are indexed before Phase 2.
  const objStmStreams: DiscoveredStream[] = []
  const regularStreams: DiscoveredStream[] = []
  for (const item of discoveredStreams) {
    const objStmCheck = isObjStmDict(buf, item.dict, getIndex)
    if (!objStmCheck.ok) return fail(objStmCheck.reason)
    if (objStmCheck.value) objStmStreams.push(item)
    else regularStreams.push(item)
  }

  const evaluateDiscovered = async (
    item: DiscoveredStream,
    isObjStm: boolean,
  ): Promise<PdfExpansionBudgetFailureReason | null> => {
    if (signal?.aborted) return 'aborted'
    ctx.streamCount += 1
    if (ctx.streamCount > maxStreams) return 'too_many_streams'

    const filters = resolveStreamFilterNames(buf, item.dict, getIndex)
    if (indirectIndex.resolutionFailure) return indirectIndex.resolutionFailure
    if (filters === null) return 'unresolved_filter'

    const streamStart = skipStreamKeywordToNextLine(buf, item.streamKeywordPos + STREAM_TOKEN.length)
    if (streamStart < 0) {
      if (isObjStm || filters.length > 0) return isEncryptedPdf() ? 'encrypted_pdf' : 'invalid_compressed_stream'
      return null
    }

    const declaredLength = resolveUniqueNonNegativeInt(buf, item.dict.get('Length'), getIndex)
    if (indirectIndex.resolutionFailure) return indirectIndex.resolutionFailure
    const dataEnd = locateStreamDataEnd(buf, streamStart, declaredLength)
    const rawSlice = buf.subarray(streamStart, dataEnd)

    return evaluateStreamPayload(ctx, item.dict, rawSlice, filters, 0, { isObjStm, objKey: item.objKey })
  }

  let pendingObjStms = objStmStreams
  for (let pass = 0; pass < 4 && pendingObjStms.length > 0; pass += 1) {
    const nextPending: DiscoveredStream[] = []
    let progressed = false
    for (const item of pendingObjStms) {
      const filtersReady = resolveStreamFilterNames(buf, item.dict, getIndex) !== null
      if (indirectIndex.resolutionFailure) return fail(indirectIndex.resolutionFailure)
      const nRes = resolveStrictMaxNonNegativeInt(buf, item.dict.get('N'), getIndex)
      if (nRes.kind === 'failed') return fail(nRes.reason)
      const firstRes = resolveStrictMaxNonNegativeInt(buf, item.dict.get('First'), getIndex)
      if (firstRes.kind === 'failed') return fail(firstRes.reason)
      const nReady = nRes.kind === 'value'
      const firstReady = firstRes.kind === 'value'
      if ((!filtersReady || !nReady || !firstReady) && pendingObjStms.length > 1) {
        nextPending.push(item)
        continue
      }
      const failure = await evaluateDiscovered(item, true)
      if (failure) return fail(failure)
      progressed = true
    }
    pendingObjStms = nextPending
    if (!progressed) break
  }
  for (const item of pendingObjStms) {
    const failure = await evaluateDiscovered(item, true)
    if (failure) return fail(failure)
  }

  for (const item of regularStreams) {
    const failure = await evaluateDiscovered(item, false)
    if (failure) return fail(failure)
  }

  const formInvocationFailure = checkPdfFormInvocationBudget(ctx, discoveredStreams, streamHeaderBodyStarts)
  if (formInvocationFailure) return fail(formInvocationFailure)

  return {
    ok: true,
    streamCount: ctx.streamCount,
    compressedBytes: ctx.totalCompressedStreamBytes,
    expandedBytes: ctx.totalExpandedBytes,
  }
}

export async function fitsPdfExpansionBudget(
  data: Uint8Array,
  maxBytes: number,
  options: PdfExpansionBudgetOptions = {},
): Promise<boolean> {
  const result = await checkPdfExpansionBudget(data, maxBytes, options)
  return result.ok
}
