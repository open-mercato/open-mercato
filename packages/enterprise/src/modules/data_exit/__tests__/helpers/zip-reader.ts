import fs from 'node:fs'
import zlib from 'node:zlib'

export type ReadZipEntry = { name: string; data: Buffer }

export function readZip(filePath: string): ReadZipEntry[] {
  const buffer = fs.readFileSync(filePath)
  const eocd = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
  if (eocd < 0) throw new Error('EOCD not found')
  const locator = eocd - 20
  if (buffer.readUInt32LE(locator) !== 0x07064b50) throw new Error('ZIP64 locator not found')
  const zip64End = Number(buffer.readBigUInt64LE(locator + 8))
  if (buffer.readUInt32LE(zip64End) !== 0x06064b50) throw new Error('ZIP64 end record not found')
  const count = Number(buffer.readBigUInt64LE(zip64End + 32))
  let cursor = Number(buffer.readBigUInt64LE(zip64End + 48))
  const entries: ReadZipEntry[] = []
  for (let index = 0; index < count; index++) {
    if (buffer.readUInt32LE(cursor) !== 0x02014b50) throw new Error('central header not found')
    const method = buffer.readUInt16LE(cursor + 10)
    const crc = buffer.readUInt32LE(cursor + 16)
    const nameLength = buffer.readUInt16LE(cursor + 28)
    const extraLength = buffer.readUInt16LE(cursor + 30)
    const commentLength = buffer.readUInt16LE(cursor + 32)
    const name = buffer.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8')
    const extra = cursor + 46 + nameLength
    const uncompressedSize = Number(buffer.readBigUInt64LE(extra + 4))
    const compressedSize = Number(buffer.readBigUInt64LE(extra + 12))
    const offset = Number(buffer.readBigUInt64LE(extra + 20))
    const localNameLength = buffer.readUInt16LE(offset + 26)
    const localExtraLength = buffer.readUInt16LE(offset + 28)
    const dataStart = offset + 30 + localNameLength + localExtraLength
    const raw = buffer.subarray(dataStart, dataStart + compressedSize)
    const data = method === 8 ? zlib.inflateRawSync(raw) : Buffer.from(raw)
    if (data.length !== uncompressedSize) throw new Error(`size mismatch for ${name}`)
    if ((zlib.crc32(data) >>> 0) !== crc) throw new Error(`crc mismatch for ${name}`)
    entries.push({ name, data })
    cursor = extra + extraLength + commentLength
  }
  return entries
}
