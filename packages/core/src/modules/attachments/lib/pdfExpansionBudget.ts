import { createBrotliDecompress, createInflate, createInflateRaw } from 'node:zlib'

const DEFAULT_PDF_MAX_EXPANDED_BYTES = 10 * 1024 * 1024
const INFLATE_OUTPUT_CHUNK_BYTES = 16 * 1024
const INFLATE_INPUT_SLICE_BYTES = 2 * 1024
const SLAB_BUFFER_BYTES = 64 * 1024
const MAX_DICT_SCAN_BACK_BYTES = 256 * 1024
const MAX_DICT_NESTING_DEPTH = 16
const MAX_INDIRECT_RESOLUTION_DEPTH = 4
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

type PrecedingDictEndResult =
  | { kind: 'none' }
  | { kind: 'invalid' }
  | { kind: 'found'; dictEnd: number }

function findPrecedingDictEnd(buf: Buffer, streamKeywordPos: number): PrecedingDictEndResult {
  let back = streamKeywordPos - 1
  while (back >= 0 && isPdfWhitespace(buf[back])) back -= 1
  if (back >= 1 && buf[back] === 0x3e && buf[back - 1] === 0x3e) {
    return { kind: 'found', dictEnd: back - 1 }
  }

  // Comments may sit between `>>` and `stream`. Search backward within the bounded
  // window and confirm forward that only whitespace/comments lie between `>>` and `stream`.
  const searchFloor = Math.max(0, streamKeywordPos - MAX_DICT_SCAN_BACK_BYTES)
  let searchFrom = streamKeywordPos - 2
  while (searchFrom >= searchFloor) {
    const candidate = buf.lastIndexOf('>>', searchFrom, 'latin1')
    if (candidate < searchFloor) break
    if (skipWhitespaceAndComments(buf, candidate + 2, streamKeywordPos) === streamKeywordPos) {
      return { kind: 'found', dictEnd: candidate }
    }
    searchFrom = candidate - 1
  }

  // If the entire bounded lookback window is whitespace/comments, an oversized comment
  // (>256 KB) may be hiding a stream dictionary — fail closed rather than skipping.
  if (searchFloor > 0 && skipWhitespaceAndComments(buf, searchFloor, streamKeywordPos) === streamKeywordPos) {
    return { kind: 'invalid' }
  }
  return { kind: 'none' }
}

type LocatedStreamDict =
  | { kind: 'none' }
  | { kind: 'invalid' }
  | { kind: 'dict'; entries: Map<string, PdfValue> }

function locatePrecedingStreamDict(buf: Buffer, streamKeywordPos: number): LocatedStreamDict {
  const endResult = findPrecedingDictEnd(buf, streamKeywordPos)
  if (endResult.kind === 'none') return { kind: 'none' }
  if (endResult.kind === 'invalid') return { kind: 'invalid' }
  const { dictEnd } = endResult

  const minFloor = Math.max(0, dictEnd - MAX_DICT_SCAN_BACK_BYTES)

  // Fast single attempt from the nearest preceding `obj` boundary.
  let objSearch = dictEnd
  while (objSearch >= minFloor) {
    const objIdx = buf.lastIndexOf(OBJ_TOKEN, objSearch)
    if (objIdx < minFloor) break
    const beforeOk = objIdx === 0 || isPdfBoundary(buf[objIdx - 1])
    const afterOk = isPdfBoundary(buf[objIdx + 3])
    if (beforeOk && afterOk) {
      const dictStart = findMatchingDictStart(buf, objIdx + 3, dictEnd)
      if (dictStart >= 0) {
        const parsed = parsePdfValue(buf, dictStart, dictEnd + 2, 0)
        if (parsed && parsed.value.kind === 'dict' && parsed.next === dictEnd + 2) {
          return { kind: 'dict', entries: parsed.value.entries }
        }
      }
      break
    }
    objSearch = objIdx - 1
  }

  // Single bounded O(N) fallback from `minFloor` (prevents quadratic scans on repeated `obj`).
  const dictStart = findMatchingDictStart(buf, minFloor, dictEnd)
  if (dictStart < 0) return { kind: 'invalid' }
  const parsed = parsePdfValue(buf, dictStart, dictEnd + 2, 0)
  if (parsed && parsed.value.kind === 'dict' && parsed.next === dictEnd + 2) {
    return { kind: 'dict', entries: parsed.value.entries }
  }
  return { kind: 'invalid' }
}

function isPrecededByCommentOnLine(buf: Buffer, offset: number): boolean {
  let cursor = offset - 1
  while (cursor >= 0 && buf[cursor] !== 0x0a && buf[cursor] !== 0x0d) {
    if (buf[cursor] === 0x25) return true
    cursor -= 1
  }
  return false
}

function buildIndirectObjectIndex(buf: Buffer): Map<string, number[]> {
  const index = new Map<string, number[]>()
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
    const key = `${objNum}:${genNum}`
    const existing = index.get(key)
    if (existing) existing.push(objIdx + 3)
    else index.set(key, [objIdx + 3])
  }
  return index
}

function resolveAllIndirectValues(
  buf: Buffer,
  value: PdfValue | undefined,
  getIndex: () => Map<string, number[]>,
  depth = 0,
): PdfValue[] | null {
  if (!value) return []
  if (value.kind !== 'ref') return [value]
  if (depth >= MAX_INDIRECT_RESOLUTION_DEPTH) return null
  const offsets = getIndex().get(`${value.objNum}:${value.genNum}`)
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
  getIndex: () => Map<string, number[]>,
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

function resolveMaxNonNegativeInt(
  buf: Buffer,
  value: PdfValue | undefined,
  getIndex: () => Map<string, number[]>,
): number | null {
  const resolved = resolveAllIndirectValues(buf, value, getIndex)
  if (!resolved || resolved.length === 0) return null
  let maxValue: number | null = null
  for (const candidate of resolved) {
    if (candidate.kind !== 'number' || !Number.isSafeInteger(candidate.value) || candidate.value < 0) {
      continue
    }
    maxValue = maxValue === null ? candidate.value : Math.max(maxValue, candidate.value)
  }
  return maxValue
}

function extractFilterNamesFromValue(
  buf: Buffer,
  value: PdfValue,
  getIndex: () => Map<string, number[]>,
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
  getIndex: () => Map<string, number[]>,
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
      // Conflicting shadowed indirect definitions — fail closed.
      return null
    }
  }
  return canonical
}

function resolveStreamFilterNames(
  buf: Buffer,
  dict: Map<string, PdfValue>,
  getIndex: () => Map<string, number[]>,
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

function resolveDecodeParmsList(
  buf: Buffer,
  rawParms: PdfValue | undefined,
  getIndex: () => Map<string, number[]>,
): Array<Map<string, PdfValue> | null> {
  const resolved = resolveAllIndirectValues(buf, rawParms, getIndex)
  if (!resolved || resolved.length === 0) return []
  const first = resolved[0]
  if (first.kind === 'null') return []
  if (first.kind === 'dict') return [first.entries]
  if (first.kind === 'array') {
    return first.items.map((item) => {
      const resolvedItem = resolveAllIndirectValues(buf, item, getIndex)
      const entry = resolvedItem?.[0]
      return entry && entry.kind === 'dict' ? entry.entries : null
    })
  }
  return []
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
  // Match pdfjs-dist `Lexer.skipToNextLine()`: advance past any bytes up to and
  // including the next CRLF, LF, or CR.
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
  | { ok: true; expandedBytes: number; output: Buffer | null }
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
  return { ok: true, expandedBytes: writer.size(), output: keepOutput ? writer.toBuffer() : null }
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

  return { ok: true, expandedBytes: writer.size(), output: keepOutput ? writer.toBuffer() : null }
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

  return { ok: true, expandedBytes: writer.size(), output: keepOutput ? writer.toBuffer() : null }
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

  return { ok: true, expandedBytes: writer.size(), output: keepOutput ? writer.toBuffer() : null }
}

function decompressStreamBounded(
  input: Buffer,
  maxOutputBytes: number,
  keepOutput: boolean,
  mode: 'flate' | 'flate-raw' | 'brotli',
  signal?: AbortSignal,
): Promise<StageDecodeResult> {
  if (signal?.aborted) {
    return Promise.resolve({ ok: false, code: 'aborted' })
  }
  if (input.length === 0) {
    return Promise.resolve({ ok: true, expandedBytes: 0, output: keepOutput ? Buffer.alloc(0) : null })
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
      if (keepOutput) chunks.push(chunk)
    })

    decompressor.on('end', () => {
      finish({
        ok: true,
        expandedBytes,
        output: keepOutput ? Buffer.concat(chunks, expandedBytes) : null,
      })
    })

    decompressor.on('error', (error: NodeJS.ErrnoException) => {
      if (settled) return
      if (error.code === 'ERR_BUFFER_TOO_LARGE') {
        finish({ ok: false, code: 'limit' })
        return
      }
      if (mode !== 'brotli' && error.code === 'Z_BUF_ERROR' && expandedBytes > 0) {
        finish({
          ok: true,
          expandedBytes,
          output: keepOutput ? Buffer.concat(chunks, expandedBytes) : null,
        })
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
  signal?: AbortSignal,
): Promise<StageDecodeResult> {
  const zlibResult = await decompressStreamBounded(input, maxOutputBytes, keepOutput, 'flate', signal)
  if (zlibResult.ok || zlibResult.code === 'limit' || zlibResult.code === 'aborted') return zlibResult
  return decompressStreamBounded(input, maxOutputBytes, keepOutput, 'flate-raw', signal)
}

function parseJpegDimensions(input: Buffer): { width: number; height: number } | null {
  if (input.length < 4 || input[0] !== 0xff || input[1] !== 0xd8) return null
  let cursor = 2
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

function checkImagePixelBounds(
  buf: Buffer,
  dict: Map<string, PdfValue>,
  filter: 'DCTDecode' | 'JPXDecode',
  rawImageBytes: Buffer,
  maxImagePixels: number,
  getIndex: () => Map<string, number[]>,
): boolean {
  const dictWidth = Math.max(
    resolveMaxNonNegativeInt(buf, dict.get('Width'), getIndex) ?? 0,
    resolveMaxNonNegativeInt(buf, dict.get('W'), getIndex) ?? 0,
  )
  const dictHeight = Math.max(
    resolveMaxNonNegativeInt(buf, dict.get('Height'), getIndex) ?? 0,
    resolveMaxNonNegativeInt(buf, dict.get('H'), getIndex) ?? 0,
  )
  const jpegDims = filter === 'DCTDecode' ? parseJpegDimensions(rawImageBytes) : null
  const width = Math.max(dictWidth, jpegDims?.width ?? 0)
  const height = Math.max(dictHeight, jpegDims?.height ?? 0)
  if (width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION) return false
  if (width > 0 && height > 0 && width * height > maxImagePixels) return false
  return true
}

function checkPredictorRowBudget(
  buf: Buffer,
  stageParms: Map<string, PdfValue> | null,
  remainingBudget: number,
  getIndex: () => Map<string, number[]>,
): boolean {
  if (!stageParms) return true
  const predictor = resolveMaxNonNegativeInt(buf, stageParms.get('Predictor'), getIndex) ?? 1
  if (predictor <= 1) return true
  const columns = resolveMaxNonNegativeInt(buf, stageParms.get('Columns'), getIndex) ?? 1
  const colors = resolveMaxNonNegativeInt(buf, stageParms.get('Colors'), getIndex) ?? 1
  const bitsPerComponent = resolveMaxNonNegativeInt(buf, stageParms.get('BitsPerComponent'), getIndex) ?? 8
  if (columns <= 0 || colors <= 0 || bitsPerComponent <= 0) return true
  const rowBits = columns * colors * bitsPerComponent
  if (!Number.isSafeInteger(rowBits) || rowBits <= 0) return false
  const rowBytes = Math.ceil(rowBits / 8)
  // pdfjs-dist PredictorStream allocates 2 * rowBytes upfront in ensureBuffer / readBlockPng.
  return Number.isSafeInteger(rowBytes * 2) && rowBytes * 2 <= remainingBudget
}

function estimateMonochromeImageBytes(
  buf: Buffer,
  dict: Map<string, PdfValue>,
  parms: Map<string, PdfValue> | null,
  filter: 'CCITTFaxDecode' | 'JBIG2Decode',
  getIndex: () => Map<string, number[]>,
): number | null {
  const parmsColumns = resolveMaxNonNegativeInt(buf, parms?.get('Columns'), getIndex) ?? 0
  const dictWidth = Math.max(
    resolveMaxNonNegativeInt(buf, dict.get('Width'), getIndex) ?? 0,
    resolveMaxNonNegativeInt(buf, dict.get('W'), getIndex) ?? 0,
  )
  const parmsRows = resolveMaxNonNegativeInt(buf, parms?.get('Rows'), getIndex) ?? 0
  const dictHeight = Math.max(
    resolveMaxNonNegativeInt(buf, dict.get('Height'), getIndex) ?? 0,
    resolveMaxNonNegativeInt(buf, dict.get('H'), getIndex) ?? 0,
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

type StreamBudgetContext = {
  buf: Buffer
  maxBytes: number
  maxStreams: number
  maxFilterChainDepth: number
  maxCompressionRatio: number
  ratioMinExpandedBytes: number
  maxImagePixels: number
  signal?: AbortSignal
  getIndex: () => Map<string, number[]>
  isEncryptedPdf: () => boolean
  streamCount: number
  totalCompressedStreamBytes: number
  totalExpandedBytes: number
  totalExpandedCompressedBytes: number
}

async function evaluateStreamPayload(
  ctx: StreamBudgetContext,
  dict: Map<string, PdfValue>,
  rawSlice: Buffer,
  filters: string[],
): Promise<PdfExpansionBudgetFailureReason | null> {
  if (filters.length > ctx.maxFilterChainDepth) return 'filter_chain_too_deep'

  if (filters.length === 0) {
    ctx.totalExpandedBytes += rawSlice.length
    if (ctx.totalExpandedBytes > ctx.maxBytes) return 'expanded_size_exceeded'
    return null
  }

  const normalizedFilters = filters.map(normalizeFilterName)
  const decodeParms = resolveDecodeParmsList(ctx.buf, dict.get('DecodeParms') ?? dict.get('DP'), ctx.getIndex)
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

  let currentBuf: Buffer = rawSlice
  let streamExpandedBytes = rawSlice.length
  let isCompressedStream = false

  for (let stage = 0; stage < normalizedFilters.length; stage += 1) {
    if (ctx.signal?.aborted) return 'aborted'
    const filter = normalizedFilters[stage]
    const isLastStage = stage === normalizedFilters.length - 1
    const stageParms = decodeParms[stage] ?? (decodeParms.length === 1 ? decodeParms[0] : null)

    if (filter === 'Crypt') return 'encrypted_pdf'

    if (filter === 'DCTDecode' || filter === 'JPXDecode') {
      if (!isLastStage) return 'unsupported_filter'
      if (!checkImagePixelBounds(ctx.buf, dict, filter, currentBuf, ctx.maxImagePixels, ctx.getIndex)) {
        return 'expanded_size_exceeded'
      }
      streamExpandedBytes = currentBuf.length
      continue
    }

    if (filter === 'CCITTFaxDecode' || filter === 'JBIG2Decode') {
      if (!isLastStage) return 'unsupported_filter'
      const estimated = estimateMonochromeImageBytes(ctx.buf, dict, stageParms, filter, ctx.getIndex)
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
      if (!checkPredictorRowBudget(ctx.buf, stageParms, remainingBudget, ctx.getIndex)) {
        return 'expanded_size_exceeded'
      }
    }

    let stageResult: StageDecodeResult
    const stageLimit = Math.min(remainingBudget, effectiveStreamCap)

    if (filter === 'FlateDecode') {
      isCompressedStream = true
      stageResult = await decodeFlateWithRawFallback(currentBuf, stageLimit, !isLastStage, ctx.signal)
    } else if (filter === 'BrotliDecode') {
      isCompressedStream = true
      stageResult = await decompressStreamBounded(currentBuf, stageLimit, !isLastStage, 'brotli', ctx.signal)
    } else if (filter === 'ASCIIHexDecode') {
      stageResult = decodeAsciiHexBounded(currentBuf, stageLimit, !isLastStage)
    } else if (filter === 'ASCII85Decode') {
      isCompressedStream = true
      stageResult = decodeAscii85Bounded(currentBuf, stageLimit, !isLastStage)
    } else if (filter === 'RunLengthDecode') {
      isCompressedStream = true
      stageResult = decodeRunLengthBounded(currentBuf, stageLimit, !isLastStage)
    } else if (filter === 'LZWDecode') {
      isCompressedStream = true
      const earlyChange = resolveMaxNonNegativeInt(ctx.buf, stageParms?.get('EarlyChange'), ctx.getIndex) ?? 1
      stageResult = decodeLzwBounded(currentBuf, stageLimit, !isLastStage, earlyChange)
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
  return null
}

function findInlineImageEnd(slice: Buffer, dataStart: number): number {
  let cursor = dataStart
  while (cursor + 2 <= slice.length) {
    const eiIdx = slice.indexOf('EI', cursor, 'latin1')
    if (eiIdx < 0) return slice.length
    const beforeOk = eiIdx === dataStart || isPdfWhitespace(slice[eiIdx - 1])
    const afterOk = eiIdx + 2 >= slice.length || isPdfBoundary(slice[eiIdx + 2])
    if (beforeOk && afterOk) return eiIdx
    cursor = eiIdx + 2
  }
  return slice.length
}

async function scanInlineImagesInUncompressedStream(
  ctx: StreamBudgetContext,
  slice: Buffer,
): Promise<PdfExpansionBudgetFailureReason | null> {
  let pos = 0
  while (pos + 4 < slice.length) {
    if (ctx.signal?.aborted) return 'aborted'
    const biIdx = slice.indexOf('BI', pos, 'latin1')
    if (biIdx < 0) break
    pos = biIdx + 2
    if (biIdx > 0 && !isPdfBoundary(slice[biIdx - 1])) continue
    if (biIdx + 2 >= slice.length || !isPdfWhitespace(slice[biIdx + 2])) continue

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
        slice[cursor] === 0x49 // 'I'
        && cursor + 1 < slice.length
        && slice[cursor + 1] === 0x44 // 'D'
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

    const dataEnd = findInlineImageEnd(slice, dataStart)
    pos = Math.min(slice.length, dataEnd + 2)
    const filters = resolveStreamFilterNames(ctx.buf, entries, ctx.getIndex)
    if (filters === null) return 'unresolved_filter'
    if (filters.length === 0) continue

    ctx.streamCount += 1
    if (ctx.streamCount > ctx.maxStreams) return 'too_many_streams'

    const inlineSlice = slice.subarray(dataStart, dataEnd)
    const failure = await evaluateStreamPayload(ctx, entries, inlineSlice, filters)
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
  let indirectIndex: Map<string, number[]> | null = null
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

    const locatedDict = locatePrecedingStreamDict(buf, streamIdx)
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

    const failure = await evaluateStreamPayload(ctx, dict, rawSlice, filters)
    if (failure) return fail(failure)

    if (filters.length === 0) {
      const inlineFailure = await scanInlineImagesInUncompressedStream(ctx, rawSlice)
      if (inlineFailure) return fail(inlineFailure)
    }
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
