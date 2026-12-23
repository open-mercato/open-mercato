import { createInflate, createInflateRaw } from 'node:zlib'

const DEFAULT_PDF_MAX_EXPANDED_BYTES = 10 * 1024 * 1024
const INFLATE_OUTPUT_CHUNK_BYTES = 16 * 1024
const INFLATE_INPUT_SLICE_BYTES = 2 * 1024
const MAX_DICT_SCAN_BACK_BYTES = 256 * 1024
const MAX_DICT_NESTING_DEPTH = 16
const MAX_INDIRECT_RESOLUTION_DEPTH = 4
const STREAM_TOKEN = Buffer.from('stream', 'ascii')
const ENDSTREAM_TOKEN = Buffer.from('endstream', 'ascii')
const OBJ_TOKEN = Buffer.from('obj', 'ascii')

export const DEFAULT_PDF_MAX_STREAMS = 4_096
export const DEFAULT_PDF_MAX_FILTER_CHAIN_DEPTH = 4
export const DEFAULT_PDF_MAX_COMPRESSION_RATIO = 100
export const DEFAULT_PDF_COMPRESSION_RATIO_MIN_EXPANDED_BYTES = 64 * 1024

export type PdfExpansionBudgetOptions = {
  maxStreams?: number
  maxFilterChainDepth?: number
  maxCompressionRatio?: number
  compressionRatioMinExpandedBytes?: number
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
    byte === 0x00 // NUL
    || byte === 0x09 // TAB
    || byte === 0x0a // LF
    || byte === 0x0c // FF
    || byte === 0x0d // CR
    || byte === 0x20 // SPACE
  )
}

function isPdfDelimiter(byte: number): boolean {
  return (
    byte === 0x28 // (
    || byte === 0x29 // )
    || byte === 0x3c // <
    || byte === 0x3e // >
    || byte === 0x5b // [
    || byte === 0x5d // ]
    || byte === 0x7b // {
    || byte === 0x7d // }
    || byte === 0x2f // /
    || byte === 0x25 // %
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
  let i = pos
  while (i < end) {
    const b = buf[i]
    if (isPdfWhitespace(b)) {
      i += 1
      continue
    }
    if (b === 0x25) {
      // % comment until CR or LF
      i += 1
      while (i < end && buf[i] !== 0x0a && buf[i] !== 0x0d) i += 1
      continue
    }
    break
  }
  return i
}

function skipLiteralString(buf: Buffer, pos: number, end: number): number {
  let i = pos + 1
  let depth = 1
  while (i < end && depth > 0) {
    const b = buf[i]
    if (b === 0x5c) {
      // backslash escape
      i += 2
      continue
    }
    if (b === 0x28) depth += 1
    else if (b === 0x29) depth -= 1
    i += 1
  }
  return Math.min(i, end)
}

function skipHexString(buf: Buffer, pos: number, end: number): number {
  let i = pos + 1
  while (i < end && buf[i] !== 0x3e) i += 1
  return i < end ? i + 1 : end
}

function readTokenEnd(buf: Buffer, pos: number, end: number): number {
  let i = pos
  while (i < end && !isPdfWhitespace(buf[i]) && !isPdfDelimiter(buf[i])) i += 1
  return i
}

function parsePdfValue(buf: Buffer, start: number, end: number, depth: number): { value: PdfValue; next: number } | null {
  if (depth > MAX_DICT_NESTING_DEPTH) return null
  const pos = skipWhitespaceAndComments(buf, start, end)
  if (pos >= end) return null
  const b = buf[pos]

  if (b === 0x2f) {
    // /Name
    const tokenEnd = readTokenEnd(buf, pos + 1, end)
    return { value: { kind: 'name', value: decodePdfName(buf, pos + 1, tokenEnd) }, next: tokenEnd }
  }

  if (b === 0x3c && pos + 1 < end && buf[pos + 1] === 0x3c) {
    // << dict >>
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

  if (b === 0x3c) {
    // <hex string>
    return { value: { kind: 'other' }, next: skipHexString(buf, pos, end) }
  }

  if (b === 0x28) {
    // (literal string)
    return { value: { kind: 'other' }, next: skipLiteralString(buf, pos, end) }
  }

  if (b === 0x5b) {
    // [ array ]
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

  if (b === 0x3e || b === 0x5d || b === 0x29) {
    return null
  }

  // Number, indirect reference (N G R), or keyword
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
  let i = scanStart
  while (i <= dictEnd) {
    const b = buf[i]
    if (b === 0x25) {
      i += 1
      while (i <= dictEnd && buf[i] !== 0x0a && buf[i] !== 0x0d) i += 1
      continue
    }
    if (b === 0x28) {
      i = skipLiteralString(buf, i, dictEnd + 2)
      continue
    }
    if (b === 0x3c && i + 1 <= dictEnd && buf[i + 1] === 0x3c) {
      stack.push(i)
      i += 2
      continue
    }
    if (b === 0x3c) {
      i = skipHexString(buf, i, dictEnd + 2)
      continue
    }
    if (b === 0x3e && i + 1 <= dictEnd + 1 && buf[i + 1] === 0x3e) {
      const openPos = stack.pop()
      if (i === dictEnd) return openPos ?? -1
      i += 2
      continue
    }
    i += 1
  }
  return -1
}

function findPrecedingDictEnd(buf: Buffer, streamKeywordPos: number): number {
  // Fast path: skip whitespace backwards directly to >>
  let back = streamKeywordPos - 1
  while (back >= 0 && isPdfWhitespace(buf[back])) back -= 1
  if (back >= 1 && buf[back] === 0x3e && buf[back - 1] === 0x3e) {
    return back - 1
  }

  // Fallback: comments may sit between >> and stream. Search backward in a small window
  // for >> and confirm forward that only whitespace/comments lie between >> and stream.
  const searchFloor = Math.max(0, streamKeywordPos - 4096)
  let searchFrom = streamKeywordPos - 2
  while (searchFrom >= searchFloor) {
    const candidate = buf.lastIndexOf('>>', searchFrom, 'latin1')
    if (candidate < searchFloor) return -1
    if (skipWhitespaceAndComments(buf, candidate + 2, streamKeywordPos) === streamKeywordPos) {
      return candidate
    }
    searchFrom = candidate - 1
  }
  return -1
}

type LocatedStreamDict =
  | { kind: 'none' }
  | { kind: 'invalid' }
  | { kind: 'dict'; entries: Map<string, PdfValue> }

function locatePrecedingStreamDict(buf: Buffer, streamKeywordPos: number): LocatedStreamDict {
  const dictEnd = findPrecedingDictEnd(buf, streamKeywordPos)
  if (dictEnd < 0) return { kind: 'none' }

  const minFloor = Math.max(0, dictEnd - MAX_DICT_SCAN_BACK_BYTES)
  // Prefer starting right after the nearest preceding `obj` keyword boundary.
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
    }
    objSearch = objIdx - 1
  }

  // Fallback: scan forward from the bounded window start.
  const dictStart = findMatchingDictStart(buf, minFloor, dictEnd)
  if (dictStart < 0) return { kind: 'invalid' }
  const parsed = parsePdfValue(buf, dictStart, dictEnd + 2, 0)
  if (parsed && parsed.value.kind === 'dict' && parsed.next === dictEnd + 2) {
    return { kind: 'dict', entries: parsed.value.entries }
  }
  return { kind: 'invalid' }
}

function buildIndirectObjectIndex(buf: Buffer): Map<string, number> {
  const index = new Map<string, number>()
  let pos = 0
  while (pos < buf.length) {
    const objIdx = buf.indexOf(OBJ_TOKEN, pos)
    if (objIdx < 0) break
    pos = objIdx + 3
    if (!isPdfBoundary(buf[objIdx + 3])) continue
    if (objIdx === 0 || !isPdfWhitespace(buf[objIdx - 1])) continue

    // Walk backward: <objNum> <ws> <genNum> <ws> obj
    let i = objIdx - 1
    while (i >= 0 && isPdfWhitespace(buf[i])) i -= 1
    const genEnd = i + 1
    while (i >= 0 && buf[i] >= 0x30 && buf[i] <= 0x39) i -= 1
    const genStart = i + 1
    if (genStart === genEnd || i < 0 || !isPdfWhitespace(buf[i])) continue
    while (i >= 0 && isPdfWhitespace(buf[i])) i -= 1
    const numEnd = i + 1
    while (i >= 0 && buf[i] >= 0x30 && buf[i] <= 0x39) i -= 1
    const numStart = i + 1
    if (numStart === numEnd) continue
    if (i >= 0 && !isPdfBoundary(buf[i])) continue

    const objNum = buf.toString('latin1', numStart, numEnd)
    const genNum = buf.toString('latin1', genStart, genEnd)
    // Later definitions win (PDF incremental updates).
    index.set(`${objNum}:${genNum}`, objIdx + 3)
  }
  return index
}

function resolveIndirectValue(
  buf: Buffer,
  value: PdfValue | undefined,
  getIndex: () => Map<string, number>,
  depth = 0,
): PdfValue | undefined {
  if (!value) return undefined
  if (value.kind !== 'ref') return value
  if (depth >= MAX_INDIRECT_RESOLUTION_DEPTH) return undefined
  const offset = getIndex().get(`${value.objNum}:${value.genNum}`)
  if (offset === undefined) return undefined
  const parsed = parsePdfValue(buf, offset, Math.min(buf.length, offset + 4096), 0)
  if (!parsed) return undefined
  return resolveIndirectValue(buf, parsed.value, getIndex, depth + 1)
}

function resolveNonNegativeInt(
  buf: Buffer,
  value: PdfValue | undefined,
  getIndex: () => Map<string, number>,
): number | null {
  const resolved = resolveIndirectValue(buf, value, getIndex)
  if (!resolved || resolved.kind !== 'number') return null
  if (!Number.isSafeInteger(resolved.value) || resolved.value < 0) return null
  return resolved.value
}

function resolveFilterNames(
  buf: Buffer,
  rawFilter: PdfValue | undefined,
  getIndex: () => Map<string, number>,
): string[] | null {
  if (rawFilter === undefined || rawFilter.kind === 'null') return []
  const resolved = resolveIndirectValue(buf, rawFilter, getIndex)
  if (!resolved) return null
  if (resolved.kind === 'null') return []
  if (resolved.kind === 'name') return [resolved.value]
  if (resolved.kind === 'array') {
    const names: string[] = []
    for (const item of resolved.items) {
      const resolvedItem = resolveIndirectValue(buf, item, getIndex)
      if (!resolvedItem || resolvedItem.kind !== 'name') return null
      names.push(resolvedItem.value)
    }
    return names
  }
  return null
}

function resolveDecodeParmsList(
  buf: Buffer,
  rawParms: PdfValue | undefined,
  getIndex: () => Map<string, number>,
): Array<Map<string, PdfValue> | null> {
  const resolved = resolveIndirectValue(buf, rawParms, getIndex)
  if (!resolved || resolved.kind === 'null') return []
  if (resolved.kind === 'dict') return [resolved.entries]
  if (resolved.kind === 'array') {
    return resolved.items.map((item) => {
      const resolvedItem = resolveIndirectValue(buf, item, getIndex)
      return resolvedItem && resolvedItem.kind === 'dict' ? resolvedItem.entries : null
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
    case 'JPXDecode':
      return 'JPXDecode'
    case 'JBIG2Decode':
      return 'JBIG2Decode'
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
    const valStart = skipWhitespaceAndComments(buf, afterIdx, buf.length)
    if (valStart >= buf.length) continue
    // Match `/Encrypt << ... >>` or `/Encrypt <num> <gen> R` (not `/Encrypt null`)
    const parsed = parsePdfValue(buf, valStart, Math.min(buf.length, valStart + 512), 0)
    if (parsed && (parsed.value.kind === 'ref' || parsed.value.kind === 'dict')) {
      return true
    }
  }
  return false
}

function matchesEndstreamAt(buf: Buffer, offset: number): number {
  let cursor = offset
  while (cursor < buf.length && (buf[cursor] === 0x20 || buf[cursor] === 0x09 || buf[cursor] === 0x0d || buf[cursor] === 0x0a)) {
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

function locateStreamBounds(
  buf: Buffer,
  streamStart: number,
  declaredLength: number | null,
): { dataEnd: number; nextPos: number } {
  if (declaredLength !== null && streamStart + declaredLength <= buf.length) {
    const endstreamPos = matchesEndstreamAt(buf, streamStart + declaredLength)
    if (endstreamPos >= 0) {
      return {
        dataEnd: streamStart + declaredLength,
        nextPos: endstreamPos + ENDSTREAM_TOKEN.length,
      }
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
      return {
        dataEnd,
        nextPos: endIdx + ENDSTREAM_TOKEN.length,
      }
    }
    searchPos = endIdx + ENDSTREAM_TOKEN.length
  }

  return { dataEnd: buf.length, nextPos: buf.length }
}

type StageDecodeResult =
  | { ok: true; expandedBytes: number; output: Buffer | null }
  | { ok: false; code: 'limit' | 'data' }

function decodeAsciiHexBounded(input: Buffer, maxOutputBytes: number, keepOutput: boolean): StageDecodeResult {
  const out = keepOutput ? Buffer.allocUnsafe(Math.min(maxOutputBytes, Math.ceil(input.length / 2))) : null
  let expandedBytes = 0
  let highNibble = -1

  for (let i = 0; i < input.length; i += 1) {
    const b = input[i]
    if (b === 0x3e) break // '>' EOD
    if (isPdfWhitespace(b)) continue
    const nibble = hexNibble(b)
    if (nibble < 0) return { ok: false, code: 'data' }
    if (highNibble < 0) {
      highNibble = nibble
    } else {
      if (expandedBytes >= maxOutputBytes) return { ok: false, code: 'limit' }
      if (out) out[expandedBytes] = (highNibble << 4) | nibble
      expandedBytes += 1
      highNibble = -1
    }
  }
  if (highNibble >= 0) {
    if (expandedBytes >= maxOutputBytes) return { ok: false, code: 'limit' }
    if (out) out[expandedBytes] = highNibble << 4
    expandedBytes += 1
  }
  return { ok: true, expandedBytes, output: out ? out.subarray(0, expandedBytes) : null }
}

function decodeAscii85Bounded(input: Buffer, maxOutputBytes: number, keepOutput: boolean): StageDecodeResult {
  const chunks: number[] = []
  let expandedBytes = 0
  const group = [0, 0, 0, 0, 0]
  let groupLen = 0

  const emitByte = (byte: number): boolean => {
    if (expandedBytes >= maxOutputBytes) return false
    if (keepOutput) chunks.push(byte & 0xff)
    expandedBytes += 1
    return true
  }

  for (let i = 0; i < input.length; i += 1) {
    const b = input[i]
    if (isPdfWhitespace(b)) continue
    if (b === 0x7e && i + 1 < input.length && input[i + 1] === 0x3e) break // '~>' EOD
    if (b === 0x7a) {
      // 'z' shorthand for 4 zero bytes
      if (groupLen !== 0) return { ok: false, code: 'data' }
      for (let k = 0; k < 4; k += 1) {
        if (!emitByte(0)) return { ok: false, code: 'limit' }
      }
      continue
    }
    if (b < 0x21 || b > 0x75) return { ok: false, code: 'data' }
    group[groupLen] = b - 0x21
    groupLen += 1
    if (groupLen === 5) {
      let value = 0
      for (let k = 0; k < 5; k += 1) value = value * 85 + group[k]
      if (value > 0xffffffff) return { ok: false, code: 'data' }
      if (
        !emitByte((value >>> 24) & 0xff)
        || !emitByte((value >>> 16) & 0xff)
        || !emitByte((value >>> 8) & 0xff)
        || !emitByte(value & 0xff)
      ) {
        return { ok: false, code: 'limit' }
      }
      groupLen = 0
    }
  }

  if (groupLen === 1) return { ok: false, code: 'data' }
  if (groupLen > 1) {
    for (let k = groupLen; k < 5; k += 1) group[k] = 84
    let value = 0
    for (let k = 0; k < 5; k += 1) value = value * 85 + group[k]
    if (value > 0xffffffff) return { ok: false, code: 'data' }
    const outCount = groupLen - 1
    for (let k = 0; k < outCount; k += 1) {
      if (!emitByte((value >>> (24 - k * 8)) & 0xff)) return { ok: false, code: 'limit' }
    }
  }

  return { ok: true, expandedBytes, output: keepOutput ? Buffer.from(chunks) : null }
}

function decodeRunLengthBounded(input: Buffer, maxOutputBytes: number, keepOutput: boolean): StageDecodeResult {
  const chunks: Buffer[] = []
  let expandedBytes = 0
  let i = 0

  while (i < input.length) {
    const lengthByte = input[i]
    i += 1
    if (lengthByte === 128) break // EOD
    if (lengthByte < 128) {
      const count = lengthByte + 1
      if (i + count > input.length) return { ok: false, code: 'data' }
      if (expandedBytes + count > maxOutputBytes) return { ok: false, code: 'limit' }
      if (keepOutput) chunks.push(input.subarray(i, i + count))
      expandedBytes += count
      i += count
    } else {
      const count = 257 - lengthByte
      if (i >= input.length) return { ok: false, code: 'data' }
      if (expandedBytes + count > maxOutputBytes) return { ok: false, code: 'limit' }
      if (keepOutput) chunks.push(Buffer.alloc(count, input[i]))
      expandedBytes += count
      i += 1
    }
  }

  return { ok: true, expandedBytes, output: keepOutput ? Buffer.concat(chunks, expandedBytes) : null }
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
  for (let i = 0; i < 256; i += 1) {
    prefix[i] = -1
    suffix[i] = i
    length[i] = 1
  }

  let nextCode = 258
  let codeSize = 9
  let prevCode = -1
  let bitPos = 0
  const totalBits = input.length * 8
  let expandedBytes = 0
  const outChunks: Buffer[] = []

  const readCode = (): number => {
    if (bitPos + codeSize > totalBits) return EOD_CODE
    let code = 0
    for (let k = 0; k < codeSize; k += 1) {
      const byteIdx = bitPos >> 3
      const bitIdx = 7 - (bitPos & 7)
      code = (code << 1) | ((input[byteIdx] >> bitIdx) & 1)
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
      if (expandedBytes + entryLen > maxOutputBytes) return { ok: false, code: 'limit' }
      let cur = code
      let writeIdx = entryLen - 1
      while (cur >= 0) {
        decodeBuf[writeIdx] = suffix[cur]
        firstByte = suffix[cur]
        cur = prefix[cur]
        writeIdx -= 1
      }
      firstByte = decodeBuf[0]
      if (keepOutput) outChunks.push(Buffer.from(decodeBuf.subarray(0, entryLen)))
      expandedBytes += entryLen
    } else if (code === nextCode && prevCode >= 0) {
      const prevLen = length[prevCode]
      entryLen = prevLen + 1
      if (entryLen > MAX_DICT) return { ok: false, code: 'data' }
      if (expandedBytes + entryLen > maxOutputBytes) return { ok: false, code: 'limit' }
      let cur = prevCode
      let writeIdx = prevLen - 1
      while (cur >= 0) {
        decodeBuf[writeIdx] = suffix[cur]
        cur = prefix[cur]
        writeIdx -= 1
      }
      firstByte = decodeBuf[0]
      decodeBuf[prevLen] = firstByte
      if (keepOutput) outChunks.push(Buffer.from(decodeBuf.subarray(0, entryLen)))
      expandedBytes += entryLen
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

  return { ok: true, expandedBytes, output: keepOutput ? Buffer.concat(outChunks, expandedBytes) : null }
}

function inflateFlateBounded(
  input: Buffer,
  maxOutputBytes: number,
  keepOutput: boolean,
  raw: boolean,
): Promise<StageDecodeResult> {
  if (input.length === 0) {
    return Promise.resolve({ ok: true, expandedBytes: 0, output: keepOutput ? Buffer.alloc(0) : null })
  }
  if (maxOutputBytes <= 0) {
    return Promise.resolve({ ok: false, code: 'limit' })
  }

  return new Promise((resolve) => {
    const inflater = raw
      ? createInflateRaw({ chunkSize: INFLATE_OUTPUT_CHUNK_BYTES, maxOutputLength: maxOutputBytes })
      : createInflate({ chunkSize: INFLATE_OUTPUT_CHUNK_BYTES, maxOutputLength: maxOutputBytes })

    const chunks: Buffer[] = []
    let expandedBytes = 0
    let settled = false
    let offset = 0

    const finish = (result: StageDecodeResult) => {
      if (settled) return
      settled = true
      inflater.destroy()
      resolve(result)
    }

    inflater.on('data', (chunk: Buffer) => {
      if (settled) return
      expandedBytes += chunk.length
      if (expandedBytes > maxOutputBytes) {
        finish({ ok: false, code: 'limit' })
        return
      }
      if (keepOutput) chunks.push(chunk)
    })

    inflater.on('end', () => {
      if (settled) return
      settled = true
      resolve({
        ok: true,
        expandedBytes,
        output: keepOutput ? Buffer.concat(chunks, expandedBytes) : null,
      })
    })

    inflater.on('error', (error: NodeJS.ErrnoException) => {
      if (settled) return
      if (error.code === 'ERR_BUFFER_TOO_LARGE') {
        finish({ ok: false, code: 'limit' })
        return
      }
      // Some legacy PDF generators omit the 4-byte Adler-32 trailer; if all bytes decoded
      // within budget before EOF, treat the truncated trailer as valid within budget.
      if (error.code === 'Z_BUF_ERROR' && expandedBytes > 0) {
        settled = true
        resolve({
          ok: true,
          expandedBytes,
          output: keepOutput ? Buffer.concat(chunks, expandedBytes) : null,
        })
        return
      }
      finish({ ok: false, code: 'data' })
    })

    // Feed small slices so peak memory stays bounded even for maximum-ratio DEFLATE bombs
    // and the event loop remains responsive to concurrent requests.
    const pump = () => {
      if (settled) return
      if (offset >= input.length) {
        inflater.end()
        return
      }
      const nextEnd = Math.min(offset + INFLATE_INPUT_SLICE_BYTES, input.length)
      const slice = input.subarray(offset, nextEnd)
      offset = nextEnd
      inflater.write(slice, () => {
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
): Promise<StageDecodeResult> {
  const zlibResult = await inflateFlateBounded(input, maxOutputBytes, keepOutput, false)
  if (zlibResult.ok || zlibResult.code === 'limit') return zlibResult
  return inflateFlateBounded(input, maxOutputBytes, keepOutput, true)
}

function estimateMonochromeImageBytes(
  buf: Buffer,
  dict: Map<string, PdfValue>,
  parms: Map<string, PdfValue> | null,
  getIndex: () => Map<string, number>,
): number | null {
  const width =
    resolveNonNegativeInt(buf, parms?.get('Columns'), getIndex)
    ?? resolveNonNegativeInt(buf, dict.get('Width'), getIndex)
  const height =
    resolveNonNegativeInt(buf, parms?.get('Rows'), getIndex)
    ?? resolveNonNegativeInt(buf, dict.get('Height'), getIndex)
  if (width === null || height === null) return null
  if (width === 0 || height === 0) return 0
  return Math.ceil(width / 8) * height
}

function exceedsRatioCap(
  expandedBytes: number,
  compressedBytes: number,
  maxCompressionRatio: number,
  ratioMinExpandedBytes: number,
): boolean {
  if (expandedBytes < ratioMinExpandedBytes) return false
  if (compressedBytes <= 0) return true
  return expandedBytes > compressedBytes * maxCompressionRatio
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

  if (
    !isPositiveFinite(maxBytes)
    || !isPositiveFinite(maxStreams)
    || !isPositiveFinite(maxFilterChainDepth)
    || !isPositiveFinite(maxCompressionRatio)
    || !Number.isFinite(ratioMinExpandedBytes)
    || ratioMinExpandedBytes < 0
  ) {
    return { ok: false, reason: 'invalid_budget', streamCount: 0, compressedBytes: 0, expandedBytes: 0 }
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
  let indirectIndex: Map<string, number> | null = null
  const getIndex = () => {
    if (!indirectIndex) indirectIndex = buildIndirectObjectIndex(buf)
    return indirectIndex
  }
  let encryptedCache: boolean | null = null
  const isEncryptedPdf = () => {
    if (encryptedCache === null) encryptedCache = hasPdfEncryptEntry(buf)
    return encryptedCache
  }

  let pos = 0
  let streamCount = 0
  let totalCompressedStreamBytes = 0
  let totalExpandedBytes = 0
  let totalExpandedCompressedBytes = 0

  while (pos < buf.length) {
    const streamIdx = buf.indexOf(STREAM_TOKEN, pos)
    if (streamIdx < 0) break

    const beforeByte = streamIdx > 0 ? buf[streamIdx - 1] : undefined
    const beforeValid =
      beforeByte === undefined
      || isPdfWhitespace(beforeByte)
      || beforeByte === 0x3e // > (e.g. `>>stream`)
      || beforeByte === 0x5d // ]
      || beforeByte === 0x29 // )
    if (!beforeValid) {
      pos = streamIdx + STREAM_TOKEN.length
      continue
    }

    let eolPos = streamIdx + STREAM_TOKEN.length
    while (eolPos < buf.length && (buf[eolPos] === 0x20 || buf[eolPos] === 0x09)) eolPos += 1
    let streamStart = -1
    if (eolPos + 1 < buf.length && buf[eolPos] === 0x0d && buf[eolPos + 1] === 0x0a) {
      streamStart = eolPos + 2
    } else if (eolPos < buf.length && (buf[eolPos] === 0x0a || buf[eolPos] === 0x0d)) {
      streamStart = eolPos + 1
    }
    if (streamStart < 0) {
      pos = streamIdx + STREAM_TOKEN.length
      continue
    }

    const locatedDict = locatePrecedingStreamDict(buf, streamIdx)
    if (locatedDict.kind === 'none') {
      pos = streamIdx + STREAM_TOKEN.length
      continue
    }
    if (locatedDict.kind === 'invalid') {
      return {
        ok: false,
        reason: 'unresolved_filter',
        streamCount: streamCount + 1,
        compressedBytes: totalCompressedStreamBytes,
        expandedBytes: totalExpandedBytes,
      }
    }
    const dict = locatedDict.entries

    streamCount += 1
    if (streamCount > maxStreams) {
      return {
        ok: false,
        reason: 'too_many_streams',
        streamCount,
        compressedBytes: totalCompressedStreamBytes,
        expandedBytes: totalExpandedBytes,
      }
    }

    const declaredLength = resolveNonNegativeInt(buf, dict.get('Length'), getIndex)
    const { dataEnd, nextPos } = locateStreamBounds(buf, streamStart, declaredLength)
    const rawSlice = buf.subarray(streamStart, dataEnd)
    pos = nextPos

    const filters = resolveFilterNames(buf, dict.get('Filter'), getIndex)
    if (filters === null) {
      return {
        ok: false,
        reason: 'unresolved_filter',
        streamCount,
        compressedBytes: totalCompressedStreamBytes,
        expandedBytes: totalExpandedBytes,
      }
    }

    if (filters.length > maxFilterChainDepth) {
      return {
        ok: false,
        reason: 'filter_chain_too_deep',
        streamCount,
        compressedBytes: totalCompressedStreamBytes,
        expandedBytes: totalExpandedBytes,
      }
    }

    if (filters.length === 0) {
      totalExpandedBytes += rawSlice.length
      if (totalExpandedBytes > maxBytes) {
        return {
          ok: false,
          reason: 'expanded_size_exceeded',
          streamCount,
          compressedBytes: totalCompressedStreamBytes,
          expandedBytes: totalExpandedBytes,
        }
      }
      continue
    }

    const normalizedFilters = filters.map(normalizeFilterName)
    const decodeParms = resolveDecodeParmsList(buf, dict.get('DecodeParms') ?? dict.get('DP'), getIndex)
    const remainingBudget = maxBytes - totalExpandedBytes
    const ratioAllowedForStream = Math.max(
      Math.max(0, ratioMinExpandedBytes - 1),
      Math.floor(rawSlice.length * maxCompressionRatio),
    )
    const aggregateRatioAllowed = Math.max(
      Math.max(0, ratioMinExpandedBytes - 1) - totalExpandedCompressedBytes,
      Math.floor((totalCompressedStreamBytes + rawSlice.length) * maxCompressionRatio) - totalExpandedCompressedBytes,
    )
    const effectiveStreamCap = Math.max(
      0,
      Math.min(remainingBudget, ratioAllowedForStream, aggregateRatioAllowed),
    )

    let currentBuf: Buffer = rawSlice
    let streamExpandedBytes = rawSlice.length
    let isCompressedStream = false

    for (let stage = 0; stage < normalizedFilters.length; stage += 1) {
      const filter = normalizedFilters[stage]
      const isLastStage = stage === normalizedFilters.length - 1
      const stageParms = decodeParms[stage] ?? (decodeParms.length === 1 ? decodeParms[0] : null)

      if (filter === 'Crypt') {
        return {
          ok: false,
          reason: 'encrypted_pdf',
          streamCount,
          compressedBytes: totalCompressedStreamBytes,
          expandedBytes: totalExpandedBytes,
        }
      }

      if (filter === 'DCTDecode' || filter === 'JPXDecode') {
        if (!isLastStage) {
          return {
            ok: false,
            reason: 'unsupported_filter',
            streamCount,
            compressedBytes: totalCompressedStreamBytes,
            expandedBytes: totalExpandedBytes,
          }
        }
        streamExpandedBytes = currentBuf.length
        continue
      }

      if (filter === 'CCITTFaxDecode' || filter === 'JBIG2Decode') {
        isCompressedStream = true
        if (!isLastStage) {
          return {
            ok: false,
            reason: 'unsupported_filter',
            streamCount,
            compressedBytes: totalCompressedStreamBytes,
            expandedBytes: totalExpandedBytes,
          }
        }
        const estimated = estimateMonochromeImageBytes(buf, dict, stageParms, getIndex)
        if (estimated === null) {
          return {
            ok: false,
            reason: isEncryptedPdf() ? 'encrypted_pdf' : 'invalid_compressed_stream',
            streamCount,
            compressedBytes: totalCompressedStreamBytes,
            expandedBytes: totalExpandedBytes,
          }
        }
        if (estimated > remainingBudget) {
          return {
            ok: false,
            reason: 'expanded_size_exceeded',
            streamCount,
            compressedBytes: totalCompressedStreamBytes + rawSlice.length,
            expandedBytes: totalExpandedBytes + estimated,
          }
        }
        if (
          exceedsRatioCap(estimated, rawSlice.length, maxCompressionRatio, ratioMinExpandedBytes)
          || exceedsRatioCap(
            totalExpandedCompressedBytes + estimated,
            totalCompressedStreamBytes + rawSlice.length,
            maxCompressionRatio,
            ratioMinExpandedBytes,
          )
        ) {
          return {
            ok: false,
            reason: 'compression_ratio_exceeded',
            streamCount,
            compressedBytes: totalCompressedStreamBytes + rawSlice.length,
            expandedBytes: totalExpandedBytes + estimated,
          }
        }
        streamExpandedBytes = estimated
        continue
      }

      let stageResult: StageDecodeResult
      const stageLimit = Math.min(remainingBudget, effectiveStreamCap)

      if (filter === 'FlateDecode') {
        isCompressedStream = true
        stageResult = await decodeFlateWithRawFallback(currentBuf, stageLimit, !isLastStage)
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
        const earlyChange = resolveNonNegativeInt(buf, stageParms?.get('EarlyChange'), getIndex) ?? 1
        stageResult = decodeLzwBounded(currentBuf, stageLimit, !isLastStage, earlyChange)
      } else {
        return {
          ok: false,
          reason: 'unsupported_filter',
          streamCount,
          compressedBytes: totalCompressedStreamBytes,
          expandedBytes: totalExpandedBytes,
        }
      }

      if (!stageResult.ok) {
        if (stageResult.code === 'limit') {
          const reason: PdfExpansionBudgetFailureReason =
            effectiveStreamCap < remainingBudget ? 'compression_ratio_exceeded' : 'expanded_size_exceeded'
          return {
            ok: false,
            reason,
            streamCount,
            compressedBytes: totalCompressedStreamBytes + rawSlice.length,
            expandedBytes: totalExpandedBytes + stageLimit + 1,
          }
        }
        return {
          ok: false,
          reason: isEncryptedPdf() ? 'encrypted_pdf' : 'invalid_compressed_stream',
          streamCount,
          compressedBytes: totalCompressedStreamBytes + rawSlice.length,
          expandedBytes: totalExpandedBytes,
        }
      }

      streamExpandedBytes = stageResult.expandedBytes
      if (!isLastStage) {
        currentBuf = stageResult.output ?? Buffer.alloc(0)
      }
    }

    totalExpandedBytes += streamExpandedBytes
    if (totalExpandedBytes > maxBytes) {
      return {
        ok: false,
        reason: 'expanded_size_exceeded',
        streamCount,
        compressedBytes: totalCompressedStreamBytes + rawSlice.length,
        expandedBytes: totalExpandedBytes,
      }
    }

    if (isCompressedStream) {
      totalCompressedStreamBytes += rawSlice.length
      totalExpandedCompressedBytes += streamExpandedBytes
      if (
        exceedsRatioCap(streamExpandedBytes, rawSlice.length, maxCompressionRatio, ratioMinExpandedBytes)
        || exceedsRatioCap(
          totalExpandedCompressedBytes,
          totalCompressedStreamBytes,
          maxCompressionRatio,
          ratioMinExpandedBytes,
        )
      ) {
        return {
          ok: false,
          reason: 'compression_ratio_exceeded',
          streamCount,
          compressedBytes: totalCompressedStreamBytes,
          expandedBytes: totalExpandedBytes,
        }
      }
    }
  }

  return {
    ok: true,
    streamCount,
    compressedBytes: totalCompressedStreamBytes,
    expandedBytes: totalExpandedBytes,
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
