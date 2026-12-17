import crypto from 'node:crypto'
import fs from 'node:fs'
import zlib from 'node:zlib'

export type ReadZipEntry = { name: string; data: Buffer; encrypted: boolean }

function decryptWinZipAes256(raw: Buffer, password: string): Buffer {
  if (raw.length < 28) throw new Error('Encrypted entry payload too short')
  const salt = raw.subarray(0, 16)
  const pwVerify = raw.subarray(16, 18)
  const ciphertext = raw.subarray(18, raw.length - 10)
  const mac = raw.subarray(raw.length - 10)
  const derived = crypto.pbkdf2Sync(Buffer.from(password, 'utf8'), salt, 1000, 66, 'sha1')
  const encKey = derived.subarray(0, 32)
  const authKey = derived.subarray(32, 64)
  const expectedVerify = derived.subarray(64, 66)
  if (!crypto.timingSafeEqual(pwVerify, expectedVerify)) {
    throw new Error('Wrong password (verification bytes mismatch)')
  }
  const expectedMac = crypto.createHmac('sha1', authKey).update(ciphertext).digest().subarray(0, 10)
  if (!crypto.timingSafeEqual(mac, expectedMac)) {
    throw new Error('Encrypted entry MAC verification failed')
  }
  const cipher = crypto.createCipheriv('aes-256-ecb', encKey, null)
  cipher.setAutoPadding(false)
  const blocks = Math.ceil(ciphertext.length / 16)
  const counter = Buffer.alloc(16)
  counter[0] = 1
  const counterBatch = Buffer.allocUnsafe(blocks * 16)
  for (let block = 0; block < blocks; block++) {
    counter.copy(counterBatch, block * 16)
    for (let i = 0; i < 16; i++) {
      counter[i] = (counter[i] + 1) & 0xff
      if (counter[i] !== 0) break
    }
  }
  const keystream = blocks > 0 ? cipher.update(counterBatch) : Buffer.alloc(0)
  cipher.final()
  const plaintext = Buffer.allocUnsafe(ciphertext.length)
  for (let i = 0; i < ciphertext.length; i++) {
    plaintext[i] = ciphertext[i] ^ keystream[i]
  }
  return plaintext
}

function findExtraField(extraBuf: Buffer, headerId: number): Buffer | null {
  let pos = 0
  while (pos + 4 <= extraBuf.length) {
    const id = extraBuf.readUInt16LE(pos)
    const size = extraBuf.readUInt16LE(pos + 2)
    if (id === headerId) return extraBuf.subarray(pos + 4, pos + 4 + size)
    pos += 4 + size
  }
  return null
}

export function readZip(filePath: string, options: { password?: string } = {}): ReadZipEntry[] {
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
    const flags = buffer.readUInt16LE(cursor + 8)
    const method = buffer.readUInt16LE(cursor + 10)
    const crc = buffer.readUInt32LE(cursor + 16)
    const nameLength = buffer.readUInt16LE(cursor + 28)
    const extraLength = buffer.readUInt16LE(cursor + 30)
    const commentLength = buffer.readUInt16LE(cursor + 32)
    const name = buffer.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8')
    const extraStart = cursor + 46 + nameLength
    const extraBuf = buffer.subarray(extraStart, extraStart + extraLength)
    const zip64Field = findExtraField(extraBuf, 0x0001)
    if (!zip64Field || zip64Field.length < 24) throw new Error(`ZIP64 extra field missing for ${name}`)
    const uncompressedSize = Number(zip64Field.readBigUInt64LE(0))
    const compressedSize = Number(zip64Field.readBigUInt64LE(8))
    const offset = Number(zip64Field.readBigUInt64LE(16))
    const localNameLength = buffer.readUInt16LE(offset + 26)
    const localExtraLength = buffer.readUInt16LE(offset + 28)
    const dataStart = offset + 30 + localNameLength + localExtraLength
    const raw = buffer.subarray(dataStart, dataStart + compressedSize)
    const encrypted = (flags & 0x0001) !== 0
    let data: Buffer
    if (encrypted) {
      if (method !== 99) throw new Error(`Unsupported encryption method ${method} for ${name}`)
      if (crc !== 0) throw new Error(`Expected CRC-32 = 0 for AE-2 entry ${name}`)
      const aesField = findExtraField(extraBuf, 0x9901)
      if (!aesField || aesField.length !== 7) throw new Error(`AES extra field missing for ${name}`)
      const actualMethod = aesField.readUInt16LE(5)
      if (!options.password) throw new Error(`Password required to read encrypted entry ${name}`)
      const decrypted = decryptWinZipAes256(raw, options.password)
      data = actualMethod === 8 ? zlib.inflateRawSync(decrypted) : decrypted
    } else {
      data = method === 8 ? zlib.inflateRawSync(raw) : Buffer.from(raw)
      if ((zlib.crc32(data) >>> 0) !== crc) throw new Error(`crc mismatch for ${name}`)
    }
    if (data.length !== uncompressedSize) throw new Error(`size mismatch for ${name}`)
    entries.push({ name, data, encrypted })
    cursor = extraStart + extraLength + commentLength
  }
  return entries
}
