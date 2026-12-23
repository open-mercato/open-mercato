import { createBrotliDecompress, createInflate, createInflateRaw } from 'node:zlib'

const DEFAULT_PDF_MAX_EXPANDED_BYTES = 10 * 1024 * 1024
const INFLATE_OUTPUT_CHUNK_BYTES = 16 * 1024
const INFLATE_INPUT_SLICE_BYTES = 2 * 1024
const SLAB_BUFFER_BYTES = 64 * 1024
const MAX_DICT_SCAN_BACK_BYTES = 256 * 1024
const MAX_DICT_NESTING_DEPTH = 16
const MAX_INDIRECT_RESOLUTION_DEPTH = 4
const MAX_INLINE_IMAGE_DEPTH = 2
const MAX_INLINE_EI_CANDIDATES = 8
const MAX_IMAGE_DIMENSION = 32_768
const DEFAULT_MONOCHROME_MAX_COMPRESSION_RATIO = 500
const CCITT_DEFAULT_COLUMNS = 1728
const STREAM_TOKEN = Buffer.from('stream', 'ascii')
const ENDSTREAM_TOKEN = Buffer.from('endstream', 'ascii')
const OBJ_TOKEN = Buffer.from('obj', 'ascii')

export const DEFAULT_PDF_MAX_STREAMS = 4_096
export const DEFAULT_PDF_MAX_FILTER_CHAIN_DEPTH = 4
export const DEFAULT_PDF_MAX_COMPRESSION_RATIO = 100
export const DEFAULT_PDF_COMPRESSION_RATIO_MIN_EXPANDED_BYTES = 256 * 1024
export const DEFAULT_PDF_MAX_IMAGE_PIXELS = 50_000_000

export type PdfExpansionBudgetOptions = {
  maxStreams?: number
  maxFilterChainDepth?: number
  maxCompressionRatio?: number
  compressionRatioMinExpandedBytes?: number
  maxImagePixels?: number
  signal?: AbortSignal
}

export type PdfExpansionBudgetFailureReason =
  | 'invalid_budget'
  | 'input_too_large'
  | 'too_many_streams'
  | 'filter_chain_too_deep'
  | 'unresolved_filter'
  | 'unsupported_filter'
  | 'expanded_size_exceeded'
  | 'compression_ratio_exceeded'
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
  let decoded = ''
  for (let index = start; index < end; index += 1) {
    const byte = buf[index]
    if (byte === 0x23 && index + 2 < end) {
      const hi = hexNibble(buf[index + 1])
      const lo = hexNibble(buf[index + 2])
      if (hi >= 0 && lo >= 0) {
        decoded += String.fromCharCode((hi << 4) | lo)
        index += 2
        continue
      }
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

function parsePdfValue(
  buf: Buffer,
  start: number,
  end: number,
  depth: number,
): { value: PdfValue; next: number } | null {
  if (depth > MAX_DICT_NESTING_DEPTH) return null
  const pos = skipWhitespaceAndComments(buf, start, end)
  if (pos >= end) return null
  const byte = buf[pos]

  if (byte === 0x2f) {
    const tokenEnd = readTokenEnd(buf, pos + 1, end)
    return { value: { kind: 'name', value: decodePdfName(buf, pos + 1, tokenEnd) }, next: tokenEnd }
  }

  if (byte === 0x3c && pos + 1 < end && buf[pos + 1] === 0x3c) {
    const entries = new Map<string, PdfValue>()
    let cursor = pos + 2
    while (cursor < end) {
      cursor = skipWhitespaceAndComments(buf, cursor, end)
      if (cursor + 1 < end && buf[cursor] === 0x3e && buf[cursor + 1] === 0x3e) {
        return { value: { kind: 'dict', entries }, next: cursor + 2 }
      }
      const keyResult = parsePdfValue(buf, cursor, end, depth + 1)
      if (!keyResult || keyResult.value.kind !== 'name') return null
      const valResult = parsePdfValue(buf, keyResult.next, end, depth + 1)
      if (!valResult) return null
      entries.set(keyResult.value.value, valResult.value)
      cursor = valResult.next
    }
    return null
  }

  if (byte === 0x3c) {
    return { value: { kind: 'other' }, next: skipHexString(buf, pos, end) }
  }

  if (byte === 0x28) {
    return { value: { kind: 'other' }, next: skipLiteralString(buf, pos, end) }
  }

  if (byte === 0x5b) {
    const items: PdfValue[] = []
    let cursor = pos + 1
    while (cursor < end) {
      cursor = skipWhitespaceAndComments(buf, cursor, end)
      if (cursor >= end) return null
      if (buf[cursor] === 0x5d) return { value: { kind: 'array', items }, next: cursor + 1 }
      const elem = parsePdfValue(buf, cursor, end, depth + 1)
      if (!elem) return null
      items.push(elem.value)
      cursor = elem.next
    }
    return null
  }

  if (byte === 0x3e || byte === 0x5d || byte === 0x29) {
    return null
  }

  const tokenEnd = readTokenEnd(buf, pos, end)
  if (tokenEnd === pos) return null
  const text = buf.toString('latin1', pos, tokenEnd)
  if (text === 'null') return { value: { kind: 'null' }, next: tokenEnd }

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
              value: { kind: 'ref', objNum: num, genNum: Number(secondText) },
              next: thirdEnd,
            }
          }
        }
      }
    }
    return { value: { kind: 'number', value: num }, next: tokenEnd }
  }

  return { value: { kind: 'other' }, next: tokenEnd }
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

function isPrecededByCommentOnLine(buf: Buffer, offset: number): boolean {
  let cursor = offset - 1
  while (cursor >= 0 && buf[cursor] !== 0x0a && buf[cursor] !== 0x0d) {
    if (buf[cursor] === 0x25) return true
    cursor -= 1
  }
  return false
}

type PrecedingDictEndResult =
  | { kind: 'none' }
  | { kind: 'found'; dictEnd: number }

function findPrecedingDictEnd(buf: Buffer, streamKeywordPos: number): PrecedingDictEndResult {
  // Walk backward across arbitrary-length PDF whitespace and `% ...` comments
  // line by line (no bounded window that an oversized comment could bypass).
  let cursor = streamKeywordPos - 1
  while (cursor >= 0) {
    while (cursor >= 0 && isPdfWhitespace(buf[cursor])) cursor -= 1
    if (cursor < 0) return { kind: 'none' }

    // Find start of current line and check if cursor lies inside a `%` comment.
    let lineStart = cursor
    while (lineStart > 0 && buf[lineStart - 1] !== 0x0a && buf[lineStart - 1] !== 0x0d) {
      lineStart -= 1
    }
    let commentIdx = -1
    for (let scan = lineStart; scan <= cursor; scan += 1) {
      if (buf[scan] === 0x25) {
        commentIdx = scan
        break
      }
    }
    if (commentIdx >= 0) {
      cursor = commentIdx - 1
      continue
    }

    if (cursor >= 1 && buf[cursor] === 0x3e && buf[cursor - 1] === 0x3e) {
      return { kind: 'found', dictEnd: cursor - 1 }
    }
    return { kind: 'none' }
  }
  return { kind: 'none' }
}

type IndirectObjectHeader = {
  headerStart: number
  bodyStart: number
}

type IndirectObjectIndex = {
  byKey: Map<string, number[]>
  headers: IndirectObjectHeader[]
}

function buildIndirectObjectIndex(buf: Buffer): IndirectObjectIndex {
  const byKey = new Map<string, number[]>()
  const headers: IndirectObjectHeader[] = []
  let pos = 0
  while (pos < buf.length) {
    const objIdx = buf.indexOf(OBJ_TOKEN, pos)
    if (objIdx < 0) break
    pos = objIdx + 3
    if (!isPdfBoundary(buf[objIdx + 3])) continue
    if (objIdx === 0 || !isPdfWhitespace(buf[objIdx - 1])) continue

    let cursor = objIdx - 1
    while (cursor >= 0 && isPdfWhitespace(buf[cursor])) cursor -= 1
    const genEnd = cursor + 1
    while (cursor >= 0 && buf[cursor] >= 0x30 && buf[cursor] <= 0x39) cursor -= 1
    const genStart = cursor + 1
    if (genStart === genEnd || cursor < 0 || !isPdfWhitespace(buf[cursor])) continue
    while (cursor >= 0 && isPdfWhitespace(buf[cursor])) cursor -= 1
    const numEnd = cursor + 1
    while (cursor >= 0 && buf[cursor] >= 0x30 && buf[cursor] <= 0x39) cursor -= 1
    const numStart = cursor + 1
    if (numStart === numEnd) continue
    if (cursor >= 0 && !isPdfBoundary(buf[cursor])) continue
    if (isPrecededByCommentOnLine(buf, numStart)) continue

    const objNum = Number(buf.toString('latin1', numStart, numEnd))
    const genNum = Number(buf.toString('latin1', genStart, genEnd))
    if (!Number.isSafeInteger(objNum) || !Number.isSafeInteger(genNum)) continue
    const bodyStart = objIdx + 3
    headers.push({ headerStart: numStart, bodyStart })
    const key = `${objNum}:${genNum}`
    const existing = byKey.get(key)
    if (existing) existing.push(bodyStart)
    else byKey.set(key, [bodyStart])
  }
  return { byKey, headers }
}

function findHeaderIndexBefore(headers: readonly IndirectObjectHeader[], offset: number): number {
  let low = 0
  let high = headers.length - 1
  let best = -1
  while (low <= high) {
    const mid = (low + high) >> 1
    if (headers[mid].bodyStart <= offset) {
      best = mid
      low = mid + 1
    } else {
      high = mid - 1
    }
  }
  return best
}

type LocatedStreamDict =
  | { kind: 'none' }
  | { kind: 'invalid' }
  | { kind: 'dict'; entries: Map<string, PdfValue> }

function parseDictAtBodyStart(
  buf: Buffer,
  bodyStart: number,
  dictEnd: number,
): Map<string, PdfValue> | null {
  const dictStart = skipWhitespaceAndComments(buf, bodyStart, dictEnd + 2)
  if (dictStart + 1 >= dictEnd + 2 || buf[dictStart] !== 0x3c || buf[dictStart + 1] !== 0x3c) {
    return null
  }
  const parsed = parsePdfValue(buf, dictStart, dictEnd + 2, 0)
  if (parsed && parsed.value.kind === 'dict' && parsed.next === dictEnd + 2) {
    return parsed.value.entries
  }
  return null
}

function locatePrecedingStreamDict(
  buf: Buffer,
  streamKeywordPos: number,
  getIndex: () => IndirectObjectIndex,
): LocatedStreamDict {
  const endResult = findPrecedingDictEnd(buf, streamKeywordPos)
  if (endResult.kind === 'none') return { kind: 'none' }
  const { dictEnd } = endResult

  const { headers } = getIndex()
  const nearestIdx = findHeaderIndexBefore(headers, dictEnd)

  // Inspect indirect object headers (`N G obj`) preceding `dictEnd`, preferring the
  // outermost valid stream dictionary so a fake `N G obj << ... %` embedded inside
  // a literal string cannot mask the real enclosing stream dictionary.
  let outermostDict: Map<string, PdfValue> | null = null
  let checkedOversizedObject = false

  if (nearestIdx >= 0) {
    // Walk backward across candidate `N G obj` headers while within MAX_DICT_SCAN_BACK_BYTES
    // (or stopping cleanly once we pass a top-level `endobj` / `endstream` that has no
    // literal-string opening before it). Cap at 32 headers to keep worst-case linear.
    const floorIdx = Math.max(0, nearestIdx - 31)
    for (let idx = nearestIdx; idx >= floorIdx; idx -= 1) {
      const candidate = headers[idx]
      if (dictEnd - candidate.bodyStart > MAX_DICT_SCAN_BACK_BYTES) {
        checkedOversizedObject = true
        break
      }
      const parsed = parseDictAtBodyStart(buf, candidate.bodyStart, dictEnd)
      if (parsed) {
        outermostDict = parsed
      }
      // If no earlier header can wrap `candidate` (e.g. an earlier `endstream` precedes
      // `candidate` without any `(` between it and `candidate`), we still allow one step
      // back when `outermostDict` was found only inside a string; stopping after finding
      // an enclosing header preceded by top-level `endobj` with no `(` avoids extra work.
      if (outermostDict && idx > floorIdx) {
        const prevHeader = headers[idx - 1]
        const span = buf.subarray(prevHeader.bodyStart, candidate.headerStart)
        if (!span.includes(0x28)) break
      }
    }
  }

  if (outermostDict) {
    return { kind: 'dict', entries: outermostDict }
  }

  // Fallback for synthetic/bare stream objects without an `N G obj` header only when
  // starting at offset 0 (never slicing mid-file / mid-string at an arbitrary floor).
  if (!checkedOversizedObject && dictEnd <= MAX_DICT_SCAN_BACK_BYTES) {
    const dictStart = findMatchingDictStart(buf, 0, dictEnd)
    if (dictStart >= 0) {
      const parsed = parsePdfValue(buf, dictStart, dictEnd + 2, 0)
      if (parsed && parsed.value.kind === 'dict' && parsed.next === dictEnd + 2) {
        return { kind: 'dict', entries: parsed.value.entries }
      }
    }
  }

  return { kind: 'invalid' }
}

function resolveAllIndirectValues(
  buf: Buffer,
  value: PdfValue | undefined,
  getIndex: () => IndirectObjectIndex,
  depth = 0,
): PdfValue[] | null {
  if (!value) return []
  if (value.kind !== 'ref') return [value]
  if (depth >= MAX_INDIRECT_RESOLUTION_DEPTH) return null
  const offsets = getIndex().byKey.get(`${value.objNum}:${value.genNum}`)
  if (!offsets || offsets.length === 0) return null
  const resolvedValues: PdfValue[] = []
  for (const offset of offsets) {
    const parsed = parsePdfValue(buf, offset, Math.min(buf.length, offset + 4096), 0)
    if (!parsed) return null
    const nested = resolveAllIndirectValues(buf, parsed.value, getIndex, depth + 1)
    if (!nested || nested.length === 0) return null
    resolvedValues.push(...nested)
  }
  return resolvedValues
}

function resolveUniqueNonNegativeInt(
  buf: Buffer,
  value: PdfValue | undefined,
  getIndex: () => IndirectObjectIndex,
): number | null {
  const resolved = resolveAllIndirectValues(buf, value, getIndex)
  if (!resolved || resolved.length === 0) return null
  let uniqueValue: number | null = null
  for (const candidate of resolved) {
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

function resolveStrictMaxNonNegativeInt(
  buf: Buffer,
  value: PdfValue | undefined,
  getIndex: () => IndirectObjectIndex,
): OptionalIntResolution {
  if (value === undefined || value.kind === 'null') return { kind: 'absent' }
  const resolved = resolveAllIndirectValues(buf, value, getIndex)
  if (!resolved || resolved.length === 0) return { kind: 'invalid' }
  let maxValue: number | null = null
  for (const candidate of resolved) {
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
    const names: string[] = []
    for (const item of value.items) {
      const resolvedItems = resolveAllIndirectValues(buf, item, getIndex)
      if (!resolvedItems || resolvedItems.length === 0) return null
      let uniqueName: string | null = null
      for (const candidate of resolvedItems) {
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
  if (!resolved || resolved.length === 0) return null
  let canonical: string[] | null = null
  for (const candidate of resolved) {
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
    if (!resolvedShort || resolvedShort.length === 0) return null
    const allFileSpecLike = resolvedShort.every(
      (candidate) => candidate.kind === 'dict' || candidate.kind === 'other' || candidate.kind === 'null',
    )
    if (!allFileSpecLike) {
      return resolveFilterNamesFromEntry(buf, rawShortFilter, getIndex)
    }
  }
  return resolveFilterNamesFromEntry(buf, dict.get('Filter'), getIndex)
}

function extractParmsDictListFromValue(
  buf: Buffer,
  value: PdfValue,
  getIndex: () => IndirectObjectIndex,
): Array<Map<string, PdfValue> | null> | null {
  if (value.kind === 'null') return []
  if (value.kind === 'dict') return [value.entries]
  if (value.kind === 'array') {
    const result: Array<Map<string, PdfValue> | null> = []
    for (const item of value.items) {
      if (item.kind === 'null') {
        result.push(null)
        continue
      }
      const resolvedItems = resolveAllIndirectValues(buf, item, getIndex)
      if (!resolvedItems || resolvedItems.length === 0) return null
      if (resolvedItems.length > 1) return null
      const entry = resolvedItems[0]
      if (entry.kind === 'null') result.push(null)
      else if (entry.kind === 'dict') result.push(entry.entries)
      else return null
    }
    return result
  }
  return null
}

function resolveDecodeParmsCandidates(
  buf: Buffer,
  dict: Map<string, PdfValue>,
  getIndex: () => IndirectObjectIndex,
): Array<Array<Map<string, PdfValue> | null>> | null {
  // Match pdfjs-dist `dict.get("DP", "DecodeParms")` (`/DP` takes precedence over `/DecodeParms`),
  // and if both keys are present or an indirect ref has shadowed definitions, inspect every
  // candidate definition and fail closed on any unresolved indirect reference.
  const sources: PdfValue[] = []
  const rawDp = dict.get('DP')
  const rawDecodeParms = dict.get('DecodeParms')
  if (rawDp !== undefined && rawDp.kind !== 'null') sources.push(rawDp)
  if (rawDecodeParms !== undefined && rawDecodeParms.kind !== 'null') sources.push(rawDecodeParms)
  if (sources.length === 0) return []

  const allCandidates: Array<Array<Map<string, PdfValue> | null>> = []
  for (const source of sources) {
    const resolved = resolveAllIndirectValues(buf, source, getIndex)
    if (!resolved || resolved.length === 0) return null
    for (const candidate of resolved) {
      const list = extractParmsDictListFromValue(buf, candidate, getIndex)
      if (list === null) return null
      allCandidates.push(list)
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
  let pos = 0
  while (pos < buf.length) {
    const idx = buf.indexOf('/Encrypt', pos, 'latin1')
    if (idx < 0) return false
    const afterIdx = idx + 8
    pos = afterIdx
    if (afterIdx >= buf.length || !isPdfBoundary(buf[afterIdx])) continue
    if (isPrecededByCommentOnLine(buf, idx)) continue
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

type StageDecodeResult =
  | { ok: true; expandedBytes: number; output: Buffer | null; inlineCandidate: Buffer | null }
  | { ok: false; code: 'limit' | 'data' | 'aborted' }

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
      if (keepOutput) {
        chunks.push(chunk)
      } else if (captureInlineImages) {
        if (inlineCaptureActive) {
          inlineChunks.push(chunk)
        } else {
          const biOffset = findInlineImageTokenOffset(chunk, inlineTail)
          if (biOffset >= 0) {
            inlineCaptureActive = true
            const combined = inlineTail.length > 0 ? Buffer.concat([inlineTail, chunk]) : chunk
            inlineChunks.push(combined.subarray(biOffset))
          } else {
            const tailStart = Math.max(0, chunk.length - 3)
            inlineTail = Buffer.from(chunk.subarray(tailStart))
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
      finish({ ok: true, expandedBytes, output, inlineCandidate })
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
): Promise<StageDecodeResult> {
  const zlibResult = await decompressStreamBounded(
    input,
    maxOutputBytes,
    keepOutput,
    'flate',
    captureInlineImages,
    signal,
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
    )
    if (
      strippedHeaderResult.ok
      || strippedHeaderResult.code === 'limit'
      || strippedHeaderResult.code === 'aborted'
    ) {
      return strippedHeaderResult
    }
  }
  return decompressStreamBounded(input, maxOutputBytes, keepOutput, 'flate-raw', captureInlineImages, signal)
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

  let cursor = soiIdx + 2
  while (cursor + 3 < input.length) {
    if (input[cursor] !== 0xff) return null
    while (cursor < input.length && input[cursor] === 0xff) cursor += 1
    if (cursor >= input.length) return null
    const marker = input[cursor]
    cursor += 1
    if (marker === 0xd9 || marker === 0xda) break
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue
    if (cursor + 1 >= input.length) return null
    const segmentLength = input.readUInt16BE(cursor)
    if (segmentLength < 2 || cursor + segmentLength > input.length) return null
    const isSof =
      marker >= 0xc0
      && marker <= 0xcf
      && marker !== 0xc4
      && marker !== 0xc8
      && marker !== 0xcc
    if (isSof && segmentLength >= 7) {
      const height = input.readUInt16BE(cursor + 3)
      const width = input.readUInt16BE(cursor + 5)
      return { width, height }
    }
    cursor += segmentLength
  }
  return null
}

function parseJpxDimensions(input: Buffer): { width: number; height: number } | null {
  // JPEG2000 codestream SIZ marker (`FF 51`): Lsiz(2), Rsiz(2), Xsiz(4), Ysiz(4), XOsiz(4), YOsiz(4).
  for (let index = 0; index + 22 <= input.length; index += 1) {
    if (input[index] !== 0xff || input[index + 1] !== 0x51) continue
    const lsiz = input.readUInt16BE(index + 2)
    if (lsiz < 38 || index + 2 + lsiz > input.length) continue
    const xSiz = input.readUInt32BE(index + 6)
    const ySiz = input.readUInt32BE(index + 10)
    const xOsiz = input.readUInt32BE(index + 14)
    const yOsiz = input.readUInt32BE(index + 18)
    if (xSiz > xOsiz && ySiz > yOsiz) {
      return { width: xSiz - xOsiz, height: ySiz - yOsiz }
    }
  }
  return null
}

function checkImagePixelBounds(
  ctx: StreamBudgetContext,
  dict: Map<string, PdfValue>,
  filter: 'DCTDecode' | 'JPXDecode',
  rawImageBytes: Buffer,
): PdfExpansionBudgetFailureReason | null {
  const widthRes = resolveStrictMaxNonNegativeInt(ctx.buf, dict.get('Width'), ctx.getIndex)
  const shortWidthRes = resolveStrictMaxNonNegativeInt(ctx.buf, dict.get('W'), ctx.getIndex)
  const heightRes = resolveStrictMaxNonNegativeInt(ctx.buf, dict.get('Height'), ctx.getIndex)
  const shortHeightRes = resolveStrictMaxNonNegativeInt(ctx.buf, dict.get('H'), ctx.getIndex)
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
  if (filter === 'JPXDecode' && !embeddedDims && (dictWidth === 0 || dictHeight === 0)) {
    return ctx.isEncryptedPdf() ? 'encrypted_pdf' : 'invalid_compressed_stream'
  }

  const width = Math.max(dictWidth, embeddedDims?.width ?? 0)
  const height = Math.max(dictHeight, embeddedDims?.height ?? 0)
  if (width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION) {
    return 'expanded_size_exceeded'
  }
  const pixels = width * height
  if (!Number.isSafeInteger(pixels) || pixels < 0) return 'expanded_size_exceeded'
  ctx.totalImagePixels += pixels
  if (ctx.totalImagePixels > ctx.maxImagePixels) return 'expanded_size_exceeded'
  return null
}

function checkPredictorRowBudget(
  buf: Buffer,
  stageParms: Map<string, PdfValue> | null,
  remainingBudget: number,
  getIndex: () => IndirectObjectIndex,
): PdfExpansionBudgetFailureReason | null {
  if (!stageParms) return null
  const predictorRes = resolveStrictMaxNonNegativeInt(buf, stageParms.get('Predictor'), getIndex)
  if (predictorRes.kind === 'invalid') return 'unresolved_filter'
  const predictor = predictorRes.kind === 'value' ? predictorRes.value : 1
  if (predictor <= 1) return null

  const columnsRes = resolveStrictMaxNonNegativeInt(buf, stageParms.get('Columns'), getIndex)
  const colorsRes = resolveStrictMaxNonNegativeInt(buf, stageParms.get('Colors'), getIndex)
  const bpcRes = resolveStrictMaxNonNegativeInt(buf, stageParms.get('BitsPerComponent'), getIndex)
  const shortBpcRes = resolveStrictMaxNonNegativeInt(buf, stageParms.get('BPC'), getIndex)
  if (
    columnsRes.kind === 'invalid'
    || colorsRes.kind === 'invalid'
    || bpcRes.kind === 'invalid'
    || shortBpcRes.kind === 'invalid'
  ) {
    return 'unresolved_filter'
  }

  const columns = columnsRes.kind === 'value' ? columnsRes.value : 1
  const colors = colorsRes.kind === 'value' ? colorsRes.value : 1
  // Match pdfjs-dist `PredictorStream`: reads `params.get("BPC", "BitsPerComponent") || 8`.
  const bitsPerComponent = Math.max(
    shortBpcRes.kind === 'value' ? shortBpcRes.value : 0,
    bpcRes.kind === 'value' ? bpcRes.value : 0,
  ) || 8

  if (columns <= 0 || colors <= 0 || bitsPerComponent <= 0) return null
  const rowBits = columns * colors * bitsPerComponent
  if (!Number.isSafeInteger(rowBits) || rowBits <= 0) return 'expanded_size_exceeded'
  const rowBytes = Math.ceil(rowBits / 8)
  if (!Number.isSafeInteger(rowBytes * 2) || rowBytes * 2 > remainingBudget) {
    return 'expanded_size_exceeded'
  }
  return null
}

function estimateMonochromeImageBytes(
  buf: Buffer,
  dict: Map<string, PdfValue>,
  parmsList: ReadonlyArray<Map<string, PdfValue> | null>,
  filter: 'CCITTFaxDecode' | 'JBIG2Decode',
  getIndex: () => IndirectObjectIndex,
): number | null {
  const dictWidthRes = resolveStrictMaxNonNegativeInt(buf, dict.get('Width'), getIndex)
  const dictShortWidthRes = resolveStrictMaxNonNegativeInt(buf, dict.get('W'), getIndex)
  const dictHeightRes = resolveStrictMaxNonNegativeInt(buf, dict.get('Height'), getIndex)
  const dictShortHeightRes = resolveStrictMaxNonNegativeInt(buf, dict.get('H'), getIndex)
  if (
    dictWidthRes.kind === 'invalid'
    || dictShortWidthRes.kind === 'invalid'
    || dictHeightRes.kind === 'invalid'
    || dictShortHeightRes.kind === 'invalid'
  ) {
    return null
  }

  let parmsColumns = 0
  let parmsRows = 0
  for (const parms of parmsList) {
    if (!parms) continue
    const colRes = resolveStrictMaxNonNegativeInt(buf, parms.get('Columns'), getIndex)
    const rowRes = resolveStrictMaxNonNegativeInt(buf, parms.get('Rows'), getIndex)
    if (colRes.kind === 'invalid' || rowRes.kind === 'invalid') return null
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
  if (width <= 0 || height <= 0) return null
  const estimated = Math.ceil(width / 8) * height
  return Number.isSafeInteger(estimated) ? estimated : null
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

function isImageXObjectDict(
  buf: Buffer,
  dict: Map<string, PdfValue>,
  getIndex: () => IndirectObjectIndex,
): boolean {
  const subtype = dict.get('Subtype')
  if (!subtype) return false
  const resolved = resolveAllIndirectValues(buf, subtype, getIndex)
  return Boolean(resolved && resolved.length === 1 && resolved[0].kind === 'name' && resolved[0].value === 'Image')
}

type StreamBudgetContext = {
  buf: Buffer
  maxBytes: number
  maxStreams: number
  maxFilterChainDepth: number
  maxCompressionRatio: number
  ratioMinExpandedBytes: number
  maxImagePixels: number
  signal?: AbortSignal
  getIndex: () => IndirectObjectIndex
  isEncryptedPdf: () => boolean
  streamCount: number
  totalCompressedStreamBytes: number
  totalExpandedBytes: number
  totalExpandedCompressedBytes: number
  totalImagePixels: number
}

async function evaluateStreamPayload(
  ctx: StreamBudgetContext,
  dict: Map<string, PdfValue>,
  rawSlice: Buffer,
  filters: string[],
  inlineDepth: number,
): Promise<PdfExpansionBudgetFailureReason | null> {
  if (filters.length > ctx.maxFilterChainDepth) return 'filter_chain_too_deep'

  if (filters.length === 0) {
    ctx.totalExpandedBytes += rawSlice.length
    if (ctx.totalExpandedBytes > ctx.maxBytes) return 'expanded_size_exceeded'
    if (inlineDepth < MAX_INLINE_IMAGE_DEPTH && !isImageXObjectDict(ctx.buf, dict, ctx.getIndex)) {
      return scanInlineImagesInStream(ctx, rawSlice, inlineDepth + 1)
    }
    return null
  }

  const normalizedFilters = filters.map(normalizeFilterName)
  const decodeParmsCandidates = resolveDecodeParmsCandidates(ctx.buf, dict, ctx.getIndex)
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

  const shouldScanInlineImages =
    inlineDepth < MAX_INLINE_IMAGE_DEPTH && !isImageXObjectDict(ctx.buf, dict, ctx.getIndex)

  let currentBuf: Buffer = rawSlice
  let streamExpandedBytes = rawSlice.length
  let isCompressedStream = false
  let inlineCandidate: Buffer | null = null

  for (let stage = 0; stage < normalizedFilters.length; stage += 1) {
    if (ctx.signal?.aborted) return 'aborted'
    const filter = normalizedFilters[stage]
    const isLastStage = stage === normalizedFilters.length - 1
    const stageParmsList = decodeParmsCandidates
      .map((candidate) => candidate[stage] ?? (candidate.length === 1 ? candidate[0] : null))
      .filter((entry): entry is Map<string, PdfValue> => entry !== null)

    if (filter === 'Crypt') return 'encrypted_pdf'

    if (filter === 'DCTDecode' || filter === 'JPXDecode') {
      if (!isLastStage) return 'unsupported_filter'
      const pixelFailure = checkImagePixelBounds(ctx, dict, filter, currentBuf)
      if (pixelFailure) return pixelFailure
      streamExpandedBytes = currentBuf.length
      continue
    }

    if (filter === 'CCITTFaxDecode' || filter === 'JBIG2Decode') {
      if (!isLastStage) return 'unsupported_filter'
      const estimated = estimateMonochromeImageBytes(ctx.buf, dict, stageParmsList, filter, ctx.getIndex)
      if (estimated === null) {
        return ctx.isEncryptedPdf() ? 'encrypted_pdf' : 'invalid_compressed_stream'
      }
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
        const predictorFailure = checkPredictorRowBudget(ctx.buf, stageParms, remainingBudget, ctx.getIndex)
        if (predictorFailure) return predictorFailure
      }
    }

    let stageResult: StageDecodeResult
    const stageLimit = Math.min(remainingBudget, effectiveStreamCap)
    const captureInlineOnFinal = isLastStage && shouldScanInlineImages

    if (filter === 'FlateDecode') {
      isCompressedStream = true
      stageResult = await decodeFlateWithRawFallback(
        currentBuf,
        stageLimit,
        !isLastStage,
        captureInlineOnFinal,
        ctx.signal,
      )
    } else if (filter === 'BrotliDecode') {
      isCompressedStream = true
      stageResult = await decompressStreamBounded(
        currentBuf,
        stageLimit,
        !isLastStage,
        'brotli',
        captureInlineOnFinal,
        ctx.signal,
      )
    } else if (filter === 'ASCIIHexDecode') {
      stageResult = decodeAsciiHexBounded(currentBuf, stageLimit, !isLastStage || captureInlineOnFinal)
    } else if (filter === 'ASCII85Decode') {
      isCompressedStream = true
      stageResult = decodeAscii85Bounded(currentBuf, stageLimit, !isLastStage || captureInlineOnFinal)
    } else if (filter === 'RunLengthDecode') {
      isCompressedStream = true
      stageResult = decodeRunLengthBounded(currentBuf, stageLimit, !isLastStage || captureInlineOnFinal)
    } else if (filter === 'LZWDecode') {
      isCompressedStream = true
      let earlyChange = 1
      for (const stageParms of stageParmsList) {
        const ecRes = resolveStrictMaxNonNegativeInt(ctx.buf, stageParms.get('EarlyChange'), ctx.getIndex)
        if (ecRes.kind === 'invalid') return 'unresolved_filter'
        if (ecRes.kind === 'value') earlyChange = ecRes.value
      }
      stageResult = decodeLzwBounded(currentBuf, stageLimit, !isLastStage || captureInlineOnFinal, earlyChange)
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
    }
  }

  ctx.totalExpandedBytes += streamExpandedBytes
  if (ctx.totalExpandedBytes > ctx.maxBytes) return 'expanded_size_exceeded'

  if (isCompressedStream) {
    ctx.totalCompressedStreamBytes += rawSlice.length
    ctx.totalExpandedCompressedBytes += streamExpandedBytes
    if (
      exceedsRatioCap(streamExpandedBytes, rawSlice.length, ctx.maxCompressionRatio, ctx.ratioMinExpandedBytes)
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
    for (let index = dataStart; index + 1 < slice.length; index += 1) {
      if (slice[index] === 0xff && slice[index + 1] === 0xd9) return index + 2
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
      const keyResult = parsePdfValue(slice, cursor, slice.length, 0)
      if (!keyResult || keyResult.value.kind !== 'name') {
        parseOk = false
        break
      }
      const valResult = parsePdfValue(slice, keyResult.next, slice.length, 0)
      if (!valResult) {
        parseOk = false
        break
      }
      entries.set(keyResult.value.value, valResult.value)
      cursor = valResult.next
    }

    if (!parseOk || dataStart < 0) continue

    const filters = resolveStreamFilterNames(ctx.buf, entries, ctx.getIndex)
    if (filters === null) return 'unresolved_filter'
    if (filters.length === 0) continue

    ctx.streamCount += 1
    if (ctx.streamCount > ctx.maxStreams) return 'too_many_streams'

    const firstFilter = normalizeFilterName(filters[0])
    if (firstFilter === 'DCTDecode' || firstFilter === 'ASCII85Decode' || firstFilter === 'ASCIIHexDecode') {
      const dataEnd = findFilterAwareInlineEnd(slice, dataStart, firstFilter)
      pos = Math.min(slice.length, dataEnd)
      const failure = await evaluateStreamPayload(ctx, entries, slice.subarray(dataStart, dataEnd), filters, inlineDepth)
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
  const { signal } = options

  if (
    !isPositiveFinite(maxBytes)
    || !isPositiveFinite(maxStreams)
    || !isPositiveFinite(maxFilterChainDepth)
    || !isPositiveFinite(maxCompressionRatio)
    || !isPositiveFinite(maxImagePixels)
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
  let indirectIndex: IndirectObjectIndex | null = null
  const getIndex = () => {
    if (!indirectIndex) indirectIndex = buildIndirectObjectIndex(buf)
    return indirectIndex
  }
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
    signal,
    getIndex,
    isEncryptedPdf,
    streamCount: 0,
    totalCompressedStreamBytes: 0,
    totalExpandedBytes: 0,
    totalExpandedCompressedBytes: 0,
    totalImagePixels: 0,
  }

  const fail = (reason: PdfExpansionBudgetFailureReason): PdfExpansionBudgetResult => ({
    ok: false,
    reason,
    streamCount: ctx.streamCount,
    compressedBytes: ctx.totalCompressedStreamBytes,
    expandedBytes: ctx.totalExpandedBytes,
  })

  let pos = 0
  while (pos < buf.length) {
    if (signal?.aborted) return fail('aborted')
    const streamIdx = buf.indexOf(STREAM_TOKEN, pos)
    if (streamIdx < 0) break

    // Always advance strictly past the `stream` keyword so a wrapper/shadow
    // stream can never skip over an xref-indexed inner stream object.
    pos = streamIdx + STREAM_TOKEN.length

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

    const locatedDict = locatePrecedingStreamDict(buf, streamIdx, getIndex)
    if (locatedDict.kind === 'none') continue
    if (locatedDict.kind === 'invalid') {
      ctx.streamCount += 1
      return fail('unresolved_filter')
    }
    const dict = locatedDict.entries

    ctx.streamCount += 1
    if (ctx.streamCount > maxStreams) return fail('too_many_streams')

    const filters = resolveStreamFilterNames(buf, dict, getIndex)
    if (filters === null) return fail('unresolved_filter')

    const streamStart = skipStreamKeywordToNextLine(buf, afterKeywordPos)
    if (streamStart < 0) {
      if (filters.length > 0) return fail(isEncryptedPdf() ? 'encrypted_pdf' : 'invalid_compressed_stream')
      continue
    }

    const declaredLength = resolveUniqueNonNegativeInt(buf, dict.get('Length'), getIndex)
    const dataEnd = locateStreamDataEnd(buf, streamStart, declaredLength)
    const rawSlice = buf.subarray(streamStart, dataEnd)

    const failure = await evaluateStreamPayload(ctx, dict, rawSlice, filters, 0)
    if (failure) return fail(failure)
  }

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
