import { inflateRawSync } from 'node:zlib'
import { crc32 } from '../../lib/xlsx'

/**
 * Read a zip archive (STORED or DEFLATE members) into name → utf8 content,
 * verifying each member's CRC-32 and size and that the central directory
 * follows the last local entry — the structural checks a spreadsheet
 * application performs when opening the file.
 */
export function readZip(buffer: Buffer): Record<string, string> {
  const out: Record<string, string> = {}
  let offset = 0
  while (buffer.readUInt32LE(offset) === 0x04034b50) {
    const method = buffer.readUInt16LE(offset + 8)
    const crc = buffer.readUInt32LE(offset + 14)
    const compressedSize = buffer.readUInt32LE(offset + 18)
    const size = buffer.readUInt32LE(offset + 22)
    const nameLength = buffer.readUInt16LE(offset + 26)
    const extraLength = buffer.readUInt16LE(offset + 28)
    const name = buffer.subarray(offset + 30, offset + 30 + nameLength).toString('utf8')
    const start = offset + 30 + nameLength + extraLength
    const payload = buffer.subarray(start, start + compressedSize)
    if (method !== 0 && method !== 8) throw new Error(`unsupported zip method ${method}`)
    const data = method === 8 ? inflateRawSync(payload) : payload
    if (data.length !== size) throw new Error(`size mismatch for ${name}`)
    if (crc32(data) !== crc) throw new Error(`crc mismatch for ${name}`)
    out[name] = data.toString('utf8')
    offset = start + compressedSize
  }
  if (buffer.readUInt32LE(offset) !== 0x02014b50) throw new Error('central directory missing')
  return out
}

export function zipMethods(buffer: Buffer): number[] {
  const methods: number[] = []
  let offset = 0
  while (buffer.readUInt32LE(offset) === 0x04034b50) {
    methods.push(buffer.readUInt16LE(offset + 8))
    const compressedSize = buffer.readUInt32LE(offset + 18)
    const nameLength = buffer.readUInt16LE(offset + 26)
    const extraLength = buffer.readUInt16LE(offset + 28)
    offset += 30 + nameLength + extraLength + compressedSize
  }
  return methods
}
