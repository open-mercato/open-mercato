import path from 'node:path'
import { promisify } from 'node:util'
import { inflateRaw } from 'node:zlib'

const inflate = promisify(inflateRaw)
const END_OF_DIRECTORY = Buffer.from('504b0506', 'hex')
const CENTRAL_FILE_HEADER = 0x02014b50
const LOCAL_FILE_HEADER = 0x04034b50

export const DEFAULT_DOCX_MAX_ENTRIES = 256
export const DEFAULT_DOCX_MAX_COMPRESSION_RATIO = 100
export const DEFAULT_DOCX_COMPRESSION_RATIO_MIN_EXPANDED_BYTES = 16 * 1024
export const DEFAULT_DOCX_MAX_XML_ELEMENTS = 50_000
export const DEFAULT_DOCX_MAX_XML_UNIQUE_TAG_NAMES = 300
export const DEFAULT_DOCX_MAX_XML_NAMESPACE_BYTES = 2_048

const KNOWN_BINARY_MEDIA_PATH =
  /^(?:word\/media\/.+\.(?:png|jpe?g|gif|bmp|webp|tiff?|ico|emf|wmf|mp3|mp4|wav|avif|heic|heif)|word\/fonts\/.+\.(?:ttf|otf|odttf|woff2?))$/i
const RELATIONSHIP_ATTR_PATTERN = /\b(Type|Target)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g
const XML_ENTITY_PATTERN = /&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|(amp|lt|gt|quot|apos));/g
const XML_NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
}

export type DocxExpansionBudgetOptions = {
  maxEntries?: number
  maxCompressionRatio?: number
  compressionRatioMinExpandedBytes?: number
  maxXmlElements?: number
  maxXmlUniqueTagNames?: number
  maxXmlNamespaceBytes?: number
}

function isPositiveFinite(value: number): boolean {
  return Number.isFinite(value) && value > 0
}

function isAsciiXmlNameStart(code: number): boolean {
  return (
    (code >= 0x41 && code <= 0x5a) // A-Z
    || (code >= 0x61 && code <= 0x7a) // a-z
    || code === 0x5f // _
    || code === 0x3a // :
  )
}

function isXmlNameStartCode(code: number, isUtf16: boolean): boolean {
  return isAsciiXmlNameStart(code) || (isUtf16 ? code >= 0x81 : code >= 0x80)
}

function isXmlNameCode(code: number, isUtf16: boolean): boolean {
  return (
    isXmlNameStartCode(code, isUtf16)
    || (code >= 0x30 && code <= 0x39) // 0-9
    || code === 0x2d // -
    || code === 0x2e // .
  )
}

function isXmlSpaceCode(code: number, isUtf16: boolean): boolean {
  return code <= 0x20 || (isUtf16 && code === 0x80)
}

function normalizeArchivePath(entryName: string): string {
  const unified = entryName.replace(/\\/g, '/').replace(/^\/+/, '')
  const normalized = path.posix.normalize(unified)
  return normalized.replace(/^\/+/, '')
}

function isRelsEntryPath(normalizedPath: string): boolean {
  return normalizedPath.toLowerCase().endsWith('.rels')
}

function isKnownBinaryMediaEntry(normalizedPath: string): boolean {
  return KNOWN_BINARY_MEDIA_PATH.test(normalizedPath)
}

function resolveRelationshipBaseDir(relsPath: string): string {
  const dir = path.posix.dirname(relsPath)
  if (dir === '_rels' || dir === '.') return ''
  if (dir.endsWith('/_rels')) return dir.slice(0, -'/_rels'.length)
  return dir
}

function decodeXmlBufferText(buffer: Buffer): string {
  if (buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    return buffer.subarray(2).toString('utf16le')
  }
  if (buffer.length >= 4 && buffer[0] === 0xfe && buffer[1] === 0xff) {
    const bodyLength = (buffer.length - 2) & ~1
    const copy = Buffer.from(buffer.subarray(2, 2 + bodyLength))
    copy.swap16()
    return copy.toString('utf16le')
  }
  if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
    return buffer.subarray(3).toString('utf8')
  }
  return buffer.toString('utf8')
}

function decodeXmlAttributeEntities(value: string): string {
  return value.replace(
    XML_ENTITY_PATTERN,
    (entity, decimal: string | undefined, hex: string | undefined, named: string | undefined) => {
      if (named !== undefined) return XML_NAMED_ENTITIES[named] ?? entity
      const codePoint = decimal !== undefined ? Number.parseInt(decimal, 10) : Number.parseInt(hex ?? '', 16)
      if (!Number.isFinite(codePoint) || codePoint <= 0 || codePoint > 0x10ffff) return entity
      if (codePoint >= 0xd800 && codePoint <= 0xdfff) return entity
      return String.fromCodePoint(codePoint)
    },
  )
}

function collectNonImageRelationshipTargets(
  relsPath: string,
  content: Buffer,
  targets: Set<string>,
): boolean {
  const baseDir = resolveRelationshipBaseDir(relsPath)
  const text = decodeXmlBufferText(content)
  const length = text.length
  let ambiguous = false
  let i = 0

  while (i < length) {
    const lt = text.indexOf('<', i)
    if (lt < 0) break
    let nameStart = lt + 1
    if (nameStart >= length) break
    const firstCode = text.charCodeAt(nameStart)
    if (firstCode === 0x2f || firstCode === 0x3f || firstCode === 0x21) {
      i = nameStart + 1
      continue
    }
    let nameEnd = nameStart
    while (nameEnd < length && isXmlNameCode(text.charCodeAt(nameEnd), true)) {
      nameEnd += 1
    }
    const tagName = text.slice(nameStart, nameEnd)
    const colonIndex = tagName.lastIndexOf(':')
    const localName = colonIndex >= 0 ? tagName.slice(colonIndex + 1) : tagName
    if (localName !== 'Relationship') {
      i = Math.max(lt + 1, nameEnd)
      continue
    }

    // Linear scan to the tag's closing '>', skipping quoted attribute values.
    let pos = nameEnd
    let quote = 0
    while (pos < length) {
      const code = text.charCodeAt(pos)
      if (quote !== 0) {
        if (code === quote) quote = 0
      } else if (code === 0x22 || code === 0x27) {
        quote = code
      } else if (code === 0x3e) {
        break
      }
      pos += 1
    }
    if (pos >= length) {
      ambiguous = true
      break
    }

    const attrs = text.slice(nameEnd, pos)
    let typeValue: string | null = null
    let targetValue: string | null = null
    RELATIONSHIP_ATTR_PATTERN.lastIndex = 0
    let attrMatch: RegExpExecArray | null
    while ((attrMatch = RELATIONSHIP_ATTR_PATTERN.exec(attrs)) !== null) {
      const rawValue = attrMatch[2] ?? attrMatch[3] ?? attrMatch[4] ?? ''
      const value = decodeXmlAttributeEntities(rawValue)
      if (attrMatch[1] === 'Type') typeValue = value
      else if (attrMatch[1] === 'Target') targetValue = value
    }
    if (!targetValue) {
      ambiguous = true
      i = pos + 1
      continue
    }
    if (!typeValue || !/\/relationships\/image$/i.test(typeValue.trim())) {
      const trimmedTarget = targetValue.trim().replace(/\\/g, '/')
      if (trimmedTarget && !/^[a-z][a-z0-9+.-]*:/i.test(trimmedTarget)) {
        const resolved = trimmedTarget.startsWith('/')
          ? normalizeArchivePath(trimmedTarget)
          : normalizeArchivePath(baseDir ? `${baseDir}/${trimmedTarget}` : trimmedTarget)
        if (resolved && !resolved.startsWith('..')) {
          targets.add(resolved)
        } else {
          ambiguous = true
        }
      }
    }
    i = pos + 1
  }
  return ambiguous
}

type XmlBudgetScanState = {
  remainingXmlElements: number
  maxXmlUniqueTagNames: number
  maxXmlNamespaceBytes: number
  seenTagNames: Set<string>
}

function scanXmlBufferBudget(buffer: Buffer, state: XmlBudgetScanState): boolean {
  const byteLength = buffer.length
  let mode: 0 | 1 | 2 = 0 // 0 = utf-8, 1 = utf-16le, 2 = utf-16be
  let startByte = 0

  if (byteLength >= 4 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    mode = 1
    startByte = 2
  } else if (byteLength >= 4 && buffer[0] === 0xfe && buffer[1] === 0xff) {
    mode = 2
    startByte = 2
  } else if (byteLength >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
    startByte = 3
  }

  const isUtf16 = mode !== 0
  const length = isUtf16 ? (byteLength - startByte) >> 1 : byteLength - startByte
  if (length < 2) return true

  const read = mode === 0
    ? (index: number) => buffer[startByte + index]
    : mode === 1
      ? (index: number) => buffer[startByte + (index << 1)] | (buffer[startByte + (index << 1) + 1] << 8)
      : (index: number) => (buffer[startByte + (index << 1)] << 8) | buffer[startByte + (index << 1) + 1]

  const sliceName = (start: number, end: number): string => {
    if (mode === 0) {
      return buffer.subarray(startByte + start, startByte + end).toString('utf8')
    }
    const byteStart = startByte + (start << 1)
    const byteEnd = startByte + (end << 1)
    if (mode === 1) {
      return buffer.subarray(byteStart, byteEnd).toString('utf16le')
    }
    const copy = Buffer.from(buffer.subarray(byteStart, byteEnd))
    copy.swap16()
    return copy.toString('utf16le')
  }

  const isXmlnsAttribute = (start: number, end: number): boolean => {
    const nameLength = end - start
    if (nameLength < 5) return false
    if (
      read(start) !== 0x78 // x
      || read(start + 1) !== 0x6d // m
      || read(start + 2) !== 0x6c // l
      || read(start + 3) !== 0x6e // n
      || read(start + 4) !== 0x73 // s
    ) {
      return false
    }
    return nameLength === 5 || read(start + 5) === 0x3a // ':'
  }

  const measureUtf8Bytes = (start: number, end: number): number => {
    if (!isUtf16) return end - start
    let bytes = 0
    for (let index = start; index < end; index += 1) {
      const unit = read(index)
      if (unit < 0x80) {
        bytes += 1
      } else if (unit < 0x800) {
        bytes += 2
      } else if (unit >= 0xd800 && unit <= 0xdbff && index + 1 < end) {
        const low = read(index + 1)
        if (low >= 0xdc00 && low <= 0xdfff) {
          bytes += 4
          index += 1
          continue
        }
        bytes += 3
      } else {
        bytes += 3
      }
    }
    return bytes
  }

  const matchLiteral = (pos: number, literal: string): boolean => {
    if (pos + literal.length > length) return false
    for (let offset = 0; offset < literal.length; offset += 1) {
      if (read(pos + offset) !== literal.charCodeAt(offset)) return false
    }
    return true
  }

  const findPair = (from: number, first: number, second: number): number => {
    for (let pos = from; pos + 1 < length; pos += 1) {
      if (read(pos) === first && read(pos + 1) === second) return pos
    }
    return -1
  }

  const findTriple = (from: number, first: number, second: number, third: number): number => {
    for (let pos = from; pos + 2 < length; pos += 1) {
      if (read(pos) === first && read(pos + 1) === second && read(pos + 2) === third) return pos
    }
    return -1
  }

  let rewindBudget = Math.max(64 * 1024, length)
  let noDoubleQuote = false
  let noSingleQuote = false
  let noPiClose = false
  let noCommentClose = false
  let noCdataClose = false

  let i = 0
  while (i < length) {
    if (read(i) !== 0x3c) { // '<'
      i += 1
      continue
    }
    if (i + 1 >= length) break

    const next = read(i + 1)
    if (next === 0x2f) { // '</'
      i += 2
      continue
    }
    if (next === 0x3f) { // '<?'
      if (noPiClose) {
        i += 2
      } else {
        const piEnd = findPair(i + 2, 0x3f, 0x3e)
        if (piEnd >= 0) {
          i = piEnd + 2
        } else {
          noPiClose = true
          i += 2
        }
      }
      continue
    }
    if (next === 0x21) { // '<!'
      if (matchLiteral(i + 2, '--')) {
        if (noCommentClose) {
          i += 2
        } else {
          const commentEnd = findTriple(i + 4, 0x2d, 0x2d, 0x3e)
          if (commentEnd >= 0) {
            i = commentEnd + 3
          } else {
            noCommentClose = true
            i += 2
          }
        }
      } else if (matchLiteral(i + 2, '[CDATA[')) {
        if (noCdataClose) {
          i += 2
        } else {
          const cdataEnd = findTriple(i + 9, 0x5d, 0x5d, 0x3e)
          if (cdataEnd >= 0) {
            i = cdataEnd + 3
          } else {
            noCdataClose = true
            i += 2
          }
        }
      } else {
        i += 2
      }
      continue
    }
    if (!isXmlNameStartCode(next, isUtf16)) {
      i += 1
      continue
    }

    const nameStart = i + 1
    let p = nameStart + 1
    while (p < length && isXmlNameCode(read(p), isUtf16)) {
      p += 1
    }
    const nameEnd = p

    let tagValid = false
    let tagEnd = p
    let firstNestedLt = -1

    if (p < length) {
      const delimiter = read(p)
      if (delimiter === 0x3e) { // '>'
        tagValid = true
        tagEnd = p + 1
      } else if (delimiter === 0x2f) { // '/'
        if (p + 1 < length && read(p + 1) === 0x3e) {
          tagValid = true
          tagEnd = p + 2
        }
      } else if (isXmlSpaceCode(delimiter, isUtf16)) {
        let pos = p + 1
        while (pos < length) {
          while (pos < length && isXmlSpaceCode(read(pos), isUtf16)) pos += 1
          if (pos >= length) break

          const ch = read(pos)
          if (ch === 0x3e) { // '>'
            tagValid = true
            tagEnd = pos + 1
            break
          }
          if (ch === 0x2f) { // '/'
            if (pos + 1 < length && read(pos + 1) === 0x3e) {
              tagValid = true
              tagEnd = pos + 2
            }
            break
          }
          if (!isXmlNameStartCode(ch, isUtf16)) break

          const attrStart = pos
          pos += 1
          while (pos < length && isXmlNameCode(read(pos), isUtf16)) pos += 1
          const attrEnd = pos
          const isXmlns = isXmlnsAttribute(attrStart, attrEnd)

          while (pos < length && isXmlSpaceCode(read(pos), isUtf16)) pos += 1
          if (pos >= length) break

          let valueChar = read(pos)
          if (valueChar === 0x3d) { // '='
            pos += 1
            while (pos < length && isXmlSpaceCode(read(pos), isUtf16)) pos += 1
            if (pos >= length) break
            valueChar = read(pos)
            if (valueChar === 0x22 || valueChar === 0x27) { // '"' or "'"
              const quote = valueChar
              if ((quote === 0x22 && noDoubleQuote) || (quote === 0x27 && noSingleQuote)) break
              const valStart = pos + 1
              let q = valStart
              while (q < length && read(q) !== quote) {
                if (firstNestedLt < 0 && read(q) === 0x3c) firstNestedLt = q
                q += 1
              }
              if (q >= length) {
                if (quote === 0x22) noDoubleQuote = true
                else noSingleQuote = true
                break
              }
              if (isXmlns && measureUtf8Bytes(valStart, q) > state.maxXmlNamespaceBytes) {
                return false
              }
              pos = q + 1
            } else {
              // Unquoted attribute value (accepted with a warning by @xmldom/xmldom).
              // '/' is part of the value (e.g. http://...) unless it immediately precedes '>'.
              const valStart = pos
              while (pos < length) {
                const vc = read(pos)
                if (isXmlSpaceCode(vc, isUtf16) || vc === 0x3e || vc === 0x22 || vc === 0x27) {
                  break
                }
                if (firstNestedLt < 0 && vc === 0x3c) firstNestedLt = pos
                pos += 1
              }
              const valEnd =
                pos > valStart && pos < length && read(pos) === 0x3e && read(pos - 1) === 0x2f
                  ? pos - 1
                  : pos
              if (isXmlns && measureUtf8Bytes(valStart, valEnd) > state.maxXmlNamespaceBytes) {
                return false
              }
              if (pos < length && (read(pos) === 0x22 || read(pos) === 0x27)) {
                pos += 1
              }
            }
          } else if (valueChar === 0x22 || valueChar === 0x27) {
            // Missing '=' before quote (accepted with a warning by @xmldom/xmldom).
            const quote = valueChar
            if ((quote === 0x22 && noDoubleQuote) || (quote === 0x27 && noSingleQuote)) break
            const valStart = pos + 1
            let q = valStart
            while (q < length && read(q) !== quote) {
              if (firstNestedLt < 0 && read(q) === 0x3c) firstNestedLt = q
              q += 1
            }
            if (q >= length) {
              if (quote === 0x22) noDoubleQuote = true
              else noSingleQuote = true
              break
            }
            if (isXmlns && measureUtf8Bytes(valStart, q) > state.maxXmlNamespaceBytes) {
              return false
            }
            pos = q + 1
          }
          // Valueless/boolean attribute: continue scanning subsequent attributes.
        }
        if (!tagValid) tagEnd = pos
      }
    }

    if (tagValid) {
      if (state.remainingXmlElements <= 0) return false
      state.remainingXmlElements -= 1

      const tagName = sliceName(nameStart, nameEnd)
      if (!state.seenTagNames.has(tagName)) {
        state.seenTagNames.add(tagName)
        if (state.seenTagNames.size > state.maxXmlUniqueTagNames) return false
      }
      i = tagEnd
    } else if (firstNestedLt >= 0) {
      const rewound = Math.max(1, tagEnd - firstNestedLt)
      rewindBudget -= rewound
      if (rewindBudget < 0) return false
      i = firstNestedLt
    } else {
      i = Math.max(i + 1, tagEnd)
    }
  }

  return true
}

export async function fitsDocxExpansionBudget(
  archive: Buffer,
  maxBytes: number,
  options: DocxExpansionBudgetOptions = {},
): Promise<boolean> {
  const maxEntries = options.maxEntries ?? DEFAULT_DOCX_MAX_ENTRIES
  const maxCompressionRatio = options.maxCompressionRatio ?? DEFAULT_DOCX_MAX_COMPRESSION_RATIO
  const compressionRatioMinExpandedBytes =
    options.compressionRatioMinExpandedBytes ?? DEFAULT_DOCX_COMPRESSION_RATIO_MIN_EXPANDED_BYTES
  const maxXmlElements = options.maxXmlElements ?? DEFAULT_DOCX_MAX_XML_ELEMENTS
  const maxXmlUniqueTagNames = options.maxXmlUniqueTagNames ?? DEFAULT_DOCX_MAX_XML_UNIQUE_TAG_NAMES
  const maxXmlNamespaceBytes = options.maxXmlNamespaceBytes ?? DEFAULT_DOCX_MAX_XML_NAMESPACE_BYTES

  if (
    !isPositiveFinite(maxBytes)
    || !isPositiveFinite(maxEntries)
    || !isPositiveFinite(maxCompressionRatio)
    || !Number.isFinite(compressionRatioMinExpandedBytes)
    || compressionRatioMinExpandedBytes < 0
    || !isPositiveFinite(maxXmlElements)
    || !isPositiveFinite(maxXmlUniqueTagNames)
    || !isPositiveFinite(maxXmlNamespaceBytes)
  ) {
    return false
  }

  const directoryEnd = archive.lastIndexOf(END_OF_DIRECTORY)
  if (directoryEnd < 0 || directoryEnd + 22 > archive.length) return false

  const entryCount = archive.readUInt16LE(directoryEnd + 10)
  const directorySize = archive.readUInt32LE(directoryEnd + 12)
  const directoryStart = archive.readUInt32LE(directoryEnd + 16)
  const commentLength = archive.readUInt16LE(directoryEnd + 20)
  if (archive.readUInt32LE(directoryEnd + 4) !== 0
    || archive.readUInt16LE(directoryEnd + 8) !== entryCount
    || entryCount === 0xffff
    || entryCount > maxEntries
    || directoryEnd + 22 + commentLength !== archive.length
    || directoryStart + directorySize !== directoryEnd) return false

  const scanState: XmlBudgetScanState = {
    remainingXmlElements: maxXmlElements,
    maxXmlUniqueTagNames,
    maxXmlNamespaceBytes,
    seenTagNames: new Set<string>(),
  }
  const nonImageRelTargets = new Set<string>()
  const deferredMedia: Array<{ normalizedPath: string; content: Buffer }> = []
  let scanAllDeferredMedia = false

  let offset = directoryStart
  let remaining = maxBytes
  let remainingCompressed = directoryStart
  for (let entry = 0; entry < entryCount; entry += 1) {
    if (offset + 46 > directoryEnd || archive.readUInt32LE(offset) !== CENTRAL_FILE_HEADER) return false

    const flags = archive.readUInt16LE(offset + 8)
    const method = archive.readUInt16LE(offset + 10)
    const compressedSize = archive.readUInt32LE(offset + 20)
    const expandedSize = archive.readUInt32LE(offset + 24)
    const nameLength = archive.readUInt16LE(offset + 28)
    const extraLength = archive.readUInt16LE(offset + 30)
    const entryCommentLength = archive.readUInt16LE(offset + 32)
    const localOffset = archive.readUInt32LE(offset + 42)
    if (offset + 46 + nameLength + extraLength + entryCommentLength > directoryEnd) return false
    if ((flags & 1) !== 0 || archive.readUInt16LE(offset + 34) !== 0
      || expandedSize > remaining || expandedSize === 0xffffffff
      || localOffset + 30 > directoryStart
      || archive.readUInt32LE(localOffset) !== LOCAL_FILE_HEADER) return false

    const dataStart = localOffset + 30
      + archive.readUInt16LE(localOffset + 26) + archive.readUInt16LE(localOffset + 28)
    if (compressedSize > remainingCompressed || dataStart + compressedSize > directoryStart) return false

    let content: Buffer
    if (method === 0) {
      if (compressedSize !== expandedSize) return false
      content = archive.subarray(dataStart, dataStart + expandedSize)
    } else if (method === 8) {
      if (
        expandedSize >= compressionRatioMinExpandedBytes
        && (compressedSize === 0 || expandedSize > compressedSize * maxCompressionRatio)
      ) {
        return false
      }
      const compressed = archive.subarray(dataStart, dataStart + compressedSize)
      let expanded: Buffer
      try {
        expanded = await inflate(compressed, { maxOutputLength: Math.max(1, expandedSize) })
      } catch {
        return false
      }
      if (expanded.length !== expandedSize) return false
      content = expanded
    } else {
      return false
    }

    const entryName = archive.subarray(offset + 46, offset + 46 + nameLength).toString('utf8')
    const normalizedPath = normalizeArchivePath(entryName)

    if (isKnownBinaryMediaEntry(normalizedPath)) {
      deferredMedia.push({ normalizedPath, content })
    } else {
      if (!scanXmlBufferBudget(content, scanState)) return false
      if (isRelsEntryPath(normalizedPath)) {
        if (collectNonImageRelationshipTargets(normalizedPath, content, nonImageRelTargets)) {
          scanAllDeferredMedia = true
        }
      }
    }

    remaining -= expandedSize
    remainingCompressed -= compressedSize
    offset += 46 + nameLength + extraLength + entryCommentLength
  }

  if (offset !== directoryEnd) return false

  for (const media of deferredMedia) {
    if (scanAllDeferredMedia || nonImageRelTargets.has(media.normalizedPath)) {
      if (!scanXmlBufferBudget(media.content, scanState)) return false
    }
  }

  return true
}
