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

export type DocxExpansionBudgetOptions = {
  maxEntries?: number
  maxCompressionRatio?: number
  compressionRatioMinExpandedBytes?: number
  maxXmlElements?: number
}

function isPositiveFinite(value: number): boolean {
  return Number.isFinite(value) && value > 0
}

function isXmlNameStartByte(byte: number): boolean {
  return (
    (byte >= 0x41 && byte <= 0x5a) // A-Z
    || (byte >= 0x61 && byte <= 0x7a) // a-z
    || byte === 0x5f // _
    || byte === 0x3a // :
    || byte >= 0x80 // non-ASCII UTF-8 lead byte
  )
}

function countXmlOpenTags(buffer: Buffer, remainingBudget: number): number {
  const length = buffer.length
  let count = 0
  if (length >= 4 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    for (let i = 2; i + 3 < length; i += 2) {
      if (buffer[i] !== 0x3c || buffer[i + 1] !== 0x00) continue
      const nextLo = buffer[i + 2]
      const nextHi = buffer[i + 3]
      if (nextHi === 0x00 && !isXmlNameStartByte(nextLo)) continue
      count += 1
      if (count > remainingBudget) return count
    }
    return count
  }
  if (length >= 4 && buffer[0] === 0xfe && buffer[1] === 0xff) {
    for (let i = 2; i + 3 < length; i += 2) {
      if (buffer[i] !== 0x00 || buffer[i + 1] !== 0x3c) continue
      const nextHi = buffer[i + 2]
      const nextLo = buffer[i + 3]
      if (nextHi === 0x00 && !isXmlNameStartByte(nextLo)) continue
      count += 1
      if (count > remainingBudget) return count
    }
    return count
  }
  for (let i = 0; i + 1 < length; i += 1) {
    if (buffer[i] !== 0x3c) continue // '<'
    if (!isXmlNameStartByte(buffer[i + 1])) continue
    count += 1
    if (count > remainingBudget) return count
  }
  return count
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

  if (
    !isPositiveFinite(maxBytes)
    || !isPositiveFinite(maxEntries)
    || !isPositiveFinite(maxCompressionRatio)
    || !Number.isFinite(compressionRatioMinExpandedBytes)
    || compressionRatioMinExpandedBytes < 0
    || !isPositiveFinite(maxXmlElements)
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

  let offset = directoryStart
  let remaining = maxBytes
  let remainingCompressed = directoryStart
  let remainingXmlElements = maxXmlElements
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

    const elementCount = countXmlOpenTags(content, remainingXmlElements)
    if (elementCount > remainingXmlElements) return false
    remainingXmlElements -= elementCount

    remaining -= expandedSize
    remainingCompressed -= compressedSize
    offset += 46 + nameLength + extraLength + entryCommentLength
  }

  return offset === directoryEnd
}
