import crypto from 'node:crypto'
import { once } from 'node:events'
import fs from 'node:fs/promises'
import path from 'node:path'
import { Readable } from 'node:stream'
import { promisify } from 'node:util'
import zlib from 'node:zlib'

const LOCAL_FILE_HEADER = 0x04034b50
const DATA_DESCRIPTOR = 0x08074b50
const CENTRAL_DIRECTORY_HEADER = 0x02014b50
const ZIP64_END_OF_CENTRAL_DIRECTORY = 0x06064b50
const ZIP64_END_LOCATOR = 0x07064b50
const END_OF_CENTRAL_DIRECTORY = 0x06054b50
const VERSION_ZIP64 = 45
const VERSION_AES = 51
const FLAG_ENCRYPTED = 0x0001
const FLAG_DATA_DESCRIPTOR_UTF8 = 0x0008 | 0x0800
const METHOD_STORE = 0
const METHOD_DEFLATE = 8
const METHOD_AES = 99
const AES_EXTRA_HEADER_ID = 0x9901
const AES_EXTRA_DATA_SIZE = 7
const AES_EXTRA_BYTES = 4 + AES_EXTRA_DATA_SIZE
const AES_VERSION_AE2 = 2
const AES_STRENGTH_256 = 3
const AES_SALT_BYTES = 16
const AES_KEY_BYTES = 32
const AES_PW_VERIFY_BYTES = 2
const AES_MAC_BYTES = 10
const AES_PAYLOAD_OVERHEAD_BYTES = AES_SALT_BYTES + AES_PW_VERIFY_BYTES + AES_MAC_BYTES
const AES_PBKDF2_ITERATIONS = 1000
const MAX_UINT32 = 0xffffffff
const MAX_UINT16 = 0xffff
const LOCAL_HEADER_BYTES = 30 + 20
const DATA_DESCRIPTOR_BYTES = 24
const CENTRAL_HEADER_BYTES = 46 + 28
const ZIP_FOOTER_BYTES = 56 + 20 + 22
const DEFLATE_OPTIONS = { level: 6 }
const deflateRaw = promisify(zlib.deflateRaw)
const pbkdf2 = promisify(crypto.pbkdf2)

export const ZIP_ENTRY_OVERHEAD_BYTES = 256

export type ZipEntrySource = Buffer | string | (() => Promise<Readable>)

export type ZipArchiveWriterOptions = {
  password?: string | null
}

export type ZipEntryOptions = {
  compress?: boolean
  modifiedAt?: Date
}

type CentralEntry = {
  name: Buffer
  crc32: number
  compressedSize: bigint
  uncompressedSize: bigint
  offset: bigint
  method: number
  actualMethod: number
  encrypted: boolean
  dosTime: number
  dosDate: number
}

function buildAesExtraField(actualMethod: number): Buffer {
  const extra = Buffer.alloc(AES_EXTRA_BYTES)
  extra.writeUInt16LE(AES_EXTRA_HEADER_ID, 0)
  extra.writeUInt16LE(AES_EXTRA_DATA_SIZE, 2)
  extra.writeUInt16LE(AES_VERSION_AE2, 4)
  extra.write('AE', 6, 2, 'ascii')
  extra.writeUInt8(AES_STRENGTH_256, 8)
  extra.writeUInt16LE(actualMethod, 9)
  return extra
}

function incrementLittleEndianCounter(counter: Buffer): void {
  for (let index = 0; index < counter.length; index++) {
    counter[index] = (counter[index] + 1) & 0xff
    if (counter[index] !== 0) break
  }
}

type WinZipAesEncryptor = {
  header: Buffer
  update(chunk: Buffer): Buffer
  finalize(): Buffer
}

async function createWinZipAesEncryptor(password: string): Promise<WinZipAesEncryptor> {
  const salt = crypto.randomBytes(AES_SALT_BYTES)
  const derived = await pbkdf2(
    Buffer.from(password, 'utf8'),
    salt,
    AES_PBKDF2_ITERATIONS,
    AES_KEY_BYTES * 2 + AES_PW_VERIFY_BYTES,
    'sha1',
  )
  const encKey = derived.subarray(0, AES_KEY_BYTES)
  const authKey = derived.subarray(AES_KEY_BYTES, AES_KEY_BYTES * 2)
  const pwVerify = derived.subarray(AES_KEY_BYTES * 2, AES_KEY_BYTES * 2 + AES_PW_VERIFY_BYTES)

  const cipher = crypto.createCipheriv('aes-256-ecb', encKey, null)
  cipher.setAutoPadding(false)
  const hmac = crypto.createHmac('sha1', authKey)
  const counter = Buffer.alloc(16)
  counter[0] = 1
  let keystreamBlock: Buffer = Buffer.alloc(0)
  let keystreamOffset = 0

  return {
    header: Buffer.concat([salt, pwVerify]),
    update(chunk: Buffer): Buffer {
      if (chunk.length === 0) return Buffer.alloc(0)
      const out = Buffer.allocUnsafe(chunk.length)
      let pos = 0

      if (keystreamOffset < keystreamBlock.length) {
        const take = Math.min(chunk.length, keystreamBlock.length - keystreamOffset)
        for (let i = 0; i < take; i++) {
          out[i] = chunk[i] ^ keystreamBlock[keystreamOffset + i]
        }
        keystreamOffset += take
        pos += take
      }

      if (pos < chunk.length) {
        const remaining = chunk.length - pos
        const blocks = Math.ceil(remaining / 16)
        const counterBatch = Buffer.allocUnsafe(blocks * 16)
        for (let block = 0; block < blocks; block++) {
          counter.copy(counterBatch, block * 16)
          incrementLittleEndianCounter(counter)
        }
        const stream = cipher.update(counterBatch)
        for (let i = 0; i < remaining; i++) {
          out[pos + i] = chunk[pos + i] ^ stream[i]
        }
        const usedInLastBlock = remaining % 16
        if (usedInLastBlock === 0) {
          keystreamBlock = Buffer.alloc(0)
          keystreamOffset = 0
        } else {
          keystreamBlock = stream.subarray((blocks - 1) * 16)
          keystreamOffset = usedInLastBlock
        }
      }

      hmac.update(out)
      return out
    },
    finalize(): Buffer {
      cipher.final()
      return hmac.digest().subarray(0, AES_MAC_BYTES)
    },
  }
}

function toDosDateTime(date: Date): { dosTime: number; dosDate: number } {
  const year = Math.max(1980, date.getUTCFullYear())
  return {
    dosTime: (date.getUTCHours() << 11) | (date.getUTCMinutes() << 5) | Math.floor(date.getUTCSeconds() / 2),
    dosDate: ((year - 1980) << 9) | ((date.getUTCMonth() + 1) << 5) | date.getUTCDate(),
  }
}

export function assertSafeEntryName(name: string): void {
  if (!name || name.startsWith('/') || name.includes('\\') || name.split('/').some((segment) => segment === '..' || segment === '')) {
    throw new Error(`[internal] Unsafe ZIP entry name "${name}"`)
  }
}

export class ZipArchiveWriter {
  private handle: fs.FileHandle | null = null
  private offset = 0n
  private readonly hash = crypto.createHash('sha256')
  private readonly entries: CentralEntry[] = []
  private centralDirectoryBytes = 0
  private finalized = false
  private readonly password: string | null

  constructor(readonly filePath: string, options: ZipArchiveWriterOptions = {}) {
    this.password = options.password && options.password.length > 0 ? options.password : null
  }

  get bytesWritten(): number {
    return Number(this.offset)
  }

  get entryCount(): number {
    return this.entries.length
  }

  get finalizedSizeBytes(): number {
    return this.bytesWritten + this.centralDirectoryBytes + ZIP_FOOTER_BYTES
  }

  async open(): Promise<void> {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true })
    this.handle = await fs.open(this.filePath, 'wx', 0o600)
  }

  private async write(chunk: Buffer): Promise<void> {
    if (!this.handle) throw new Error('[internal] ZIP archive is not open')
    if (chunk.length === 0) return
    let written = 0
    while (written < chunk.length) {
      const result = await this.handle.write(chunk, written, chunk.length - written)
      written += result.bytesWritten
    }
    this.hash.update(chunk)
    this.offset += BigInt(chunk.length)
  }

  async addEntry(entryName: string, source: ZipEntrySource, options: ZipEntryOptions = {}): Promise<void> {
    if (this.finalized) throw new Error('[internal] ZIP archive already finalized')
    assertSafeEntryName(entryName)
    const name = Buffer.from(entryName, 'utf8')
    const actualMethod = options.compress === false ? METHOD_STORE : METHOD_DEFLATE
    const encrypted = this.password !== null
    const headerMethod = encrypted ? METHOD_AES : actualMethod
    const versionNeeded = encrypted ? VERSION_AES : VERSION_ZIP64
    const flags = encrypted ? FLAG_DATA_DESCRIPTOR_UTF8 | FLAG_ENCRYPTED : FLAG_DATA_DESCRIPTOR_UTF8
    const { dosTime, dosDate } = toDosDateTime(options.modifiedAt ?? new Date())
    const offset = this.offset

    const zip64Extra = Buffer.alloc(20)
    zip64Extra.writeUInt16LE(0x0001, 0)
    zip64Extra.writeUInt16LE(16, 2)
    const extra = encrypted ? Buffer.concat([zip64Extra, buildAesExtraField(actualMethod)]) : zip64Extra
    const header = Buffer.alloc(30)
    header.writeUInt32LE(LOCAL_FILE_HEADER, 0)
    header.writeUInt16LE(versionNeeded, 4)
    header.writeUInt16LE(flags, 6)
    header.writeUInt16LE(headerMethod, 8)
    header.writeUInt16LE(dosTime, 10)
    header.writeUInt16LE(dosDate, 12)
    header.writeUInt32LE(0, 14)
    header.writeUInt32LE(MAX_UINT32, 18)
    header.writeUInt32LE(MAX_UINT32, 22)
    header.writeUInt16LE(name.length, 26)
    header.writeUInt16LE(extra.length, 28)
    await this.write(Buffer.concat([header, name, extra]))

    let crc = 0
    let uncompressed = 0n
    const dataStart = this.offset
    const encryptor = this.password !== null ? await createWinZipAesEncryptor(this.password) : null
    const writePayload = async (chunk: Buffer): Promise<void> => {
      if (encryptor) {
        await this.write(encryptor.update(chunk))
      } else {
        await this.write(chunk)
      }
    }
    if (encryptor) {
      await this.write(encryptor.header)
    }

    const input: Readable =
      typeof source === 'function' ? await source() : Readable.from([typeof source === 'string' ? Buffer.from(source, 'utf8') : source])

    if (actualMethod === METHOD_STORE) {
      for await (const chunk of input) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
        if (!encrypted) crc = zlib.crc32(buffer, crc)
        uncompressed += BigInt(buffer.length)
        await writePayload(buffer)
      }
    } else {
      const deflate = zlib.createDeflateRaw(DEFLATE_OPTIONS)
      const drain = (async () => {
        for await (const out of deflate) await writePayload(out as Buffer)
      })()
      try {
        for await (const chunk of input) {
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
          if (!encrypted) crc = zlib.crc32(buffer, crc)
          uncompressed += BigInt(buffer.length)
          if (!deflate.write(buffer)) await once(deflate, 'drain')
        }
        deflate.end()
      } catch (error) {
        deflate.destroy()
        await drain.catch(() => undefined)
        throw error
      }
      await drain
    }
    if (encryptor) {
      await this.write(encryptor.finalize())
    }
    const compressed = this.offset - dataStart
    const storedCrc = encrypted ? 0 : crc >>> 0

    const descriptor = Buffer.alloc(DATA_DESCRIPTOR_BYTES)
    descriptor.writeUInt32LE(DATA_DESCRIPTOR, 0)
    descriptor.writeUInt32LE(storedCrc, 4)
    descriptor.writeBigUInt64LE(compressed, 8)
    descriptor.writeBigUInt64LE(uncompressed, 16)
    await this.write(descriptor)

    this.entries.push({
      name,
      crc32: storedCrc,
      compressedSize: compressed,
      uncompressedSize: uncompressed,
      offset,
      method: headerMethod,
      actualMethod,
      encrypted,
      dosTime,
      dosDate,
    })
    this.centralDirectoryBytes += CENTRAL_HEADER_BYTES + (encrypted ? AES_EXTRA_BYTES : 0) + name.length
  }

  async finalize(): Promise<{ sizeBytes: number; sha256: string; entries: number }> {
    if (this.finalized) throw new Error('[internal] ZIP archive already finalized')
    this.finalized = true
    const centralStart = this.offset
    for (const entry of this.entries) {
      const version = entry.encrypted ? VERSION_AES : VERSION_ZIP64
      const flags = entry.encrypted ? FLAG_DATA_DESCRIPTOR_UTF8 | FLAG_ENCRYPTED : FLAG_DATA_DESCRIPTOR_UTF8
      const zip64Extra = Buffer.alloc(28)
      zip64Extra.writeUInt16LE(0x0001, 0)
      zip64Extra.writeUInt16LE(24, 2)
      zip64Extra.writeBigUInt64LE(entry.uncompressedSize, 4)
      zip64Extra.writeBigUInt64LE(entry.compressedSize, 12)
      zip64Extra.writeBigUInt64LE(entry.offset, 20)
      const extra = entry.encrypted ? Buffer.concat([zip64Extra, buildAesExtraField(entry.actualMethod)]) : zip64Extra
      const header = Buffer.alloc(46)
      header.writeUInt32LE(CENTRAL_DIRECTORY_HEADER, 0)
      header.writeUInt16LE((3 << 8) | version, 4)
      header.writeUInt16LE(version, 6)
      header.writeUInt16LE(flags, 8)
      header.writeUInt16LE(entry.method, 10)
      header.writeUInt16LE(entry.dosTime, 12)
      header.writeUInt16LE(entry.dosDate, 14)
      header.writeUInt32LE(entry.crc32, 16)
      header.writeUInt32LE(MAX_UINT32, 20)
      header.writeUInt32LE(MAX_UINT32, 24)
      header.writeUInt16LE(entry.name.length, 28)
      header.writeUInt16LE(extra.length, 30)
      header.writeUInt16LE(0, 32)
      header.writeUInt16LE(0, 34)
      header.writeUInt16LE(0, 36)
      header.writeUInt32LE((0o100600 << 16) >>> 0, 38)
      header.writeUInt32LE(MAX_UINT32, 42)
      await this.write(Buffer.concat([header, entry.name, extra]))
    }
    const centralEnd = this.offset
    const centralSize = centralEnd - centralStart
    const count = BigInt(this.entries.length)

    const zip64End = Buffer.alloc(56)
    zip64End.writeUInt32LE(ZIP64_END_OF_CENTRAL_DIRECTORY, 0)
    zip64End.writeBigUInt64LE(44n, 4)
    zip64End.writeUInt16LE((3 << 8) | VERSION_ZIP64, 12)
    zip64End.writeUInt16LE(VERSION_ZIP64, 14)
    zip64End.writeUInt32LE(0, 16)
    zip64End.writeUInt32LE(0, 20)
    zip64End.writeBigUInt64LE(count, 24)
    zip64End.writeBigUInt64LE(count, 32)
    zip64End.writeBigUInt64LE(centralSize, 40)
    zip64End.writeBigUInt64LE(centralStart, 48)

    const locator = Buffer.alloc(20)
    locator.writeUInt32LE(ZIP64_END_LOCATOR, 0)
    locator.writeUInt32LE(0, 4)
    locator.writeBigUInt64LE(centralEnd, 8)
    locator.writeUInt32LE(1, 16)

    const end = Buffer.alloc(22)
    end.writeUInt32LE(END_OF_CENTRAL_DIRECTORY, 0)
    end.writeUInt16LE(MAX_UINT16, 8)
    end.writeUInt16LE(MAX_UINT16, 10)
    end.writeUInt32LE(MAX_UINT32, 12)
    end.writeUInt32LE(MAX_UINT32, 16)
    await this.write(Buffer.concat([zip64End, locator, end]))

    await this.handle?.close()
    this.handle = null
    return { sizeBytes: Number(this.offset), sha256: this.hash.digest('hex'), entries: this.entries.length }
  }

  async abort(): Promise<void> {
    this.finalized = true
    await this.handle?.close().catch(() => undefined)
    this.handle = null
    await fs.rm(this.filePath, { force: true })
  }
}

export type SealedPart = {
  seq: number
  filePath: string
  fileName: string
  sizeBytes: number
  sha256: string
  entries: number
  oversize: boolean
  attachmentIds: string[]
}

export type PartEntry = {
  name: string
  source: ZipEntrySource
  estimatedBytes: number
  compress?: boolean
  attachmentId?: string
}

const AES_ENTRY_OVERHEAD_BYTES = AES_EXTRA_BYTES * 2 + AES_PAYLOAD_OVERHEAD_BYTES

function entryLayoutBytes(entry: PartEntry, encrypted: boolean): number {
  return (
    LOCAL_HEADER_BYTES +
    DATA_DESCRIPTOR_BYTES +
    CENTRAL_HEADER_BYTES +
    (encrypted ? AES_ENTRY_OVERHEAD_BYTES : 0) +
    2 * Buffer.byteLength(entry.name)
  )
}

function entryPayloadBytes(entry: PartEntry): number {
  return typeof entry.source === 'function' ? entry.estimatedBytes : Buffer.byteLength(entry.source)
}

function entrySizeUpperBound(entry: PartEntry, encrypted: boolean): number {
  const bytes = entryPayloadBytes(entry)
  if (entry.compress === false) return entryLayoutBytes(entry, encrypted) + bytes
  const deflateOverhead = Math.ceil(bytes / 4096) + Math.ceil(bytes / 16384) + Math.ceil(bytes / 33554432) + 13
  return entryLayoutBytes(entry, encrypted) + bytes + deflateOverhead
}

async function trailerEntrySize(entry: PartEntry, encrypted: boolean): Promise<number> {
  if (entry.compress === false || typeof entry.source === 'function') return entrySizeUpperBound(entry, encrypted)
  const compressed = await deflateRaw(entry.source, DEFLATE_OPTIONS)
  return entryLayoutBytes(entry, encrypted) + compressed.length
}

export type ZipPartSetOptions = {
  workspaceDir: string
  partSizeBytes: number
  startSeq: number
  filePrefix: string
  readme: (seq: number) => string
  onSeal: (part: SealedPart) => Promise<void>
  reserveBytes?: number
  archivePassword?: string | null
}

export function partFileName(seq: number): string {
  return `part-${String(seq).padStart(4, '0')}.zip`
}

export class ZipPartSet {
  private current: ZipArchiveWriter | null = null
  private currentSeq: number
  private currentOversize = false
  private currentAttachmentIds: string[] = []
  private sealPending = false
  private readonly sealed: SealedPart[] = []
  private readonly encrypted: boolean

  constructor(private readonly options: ZipPartSetOptions) {
    this.currentSeq = options.startSeq
    this.encrypted = Boolean(options.archivePassword && options.archivePassword.length > 0)
  }

  get sealedParts(): readonly SealedPart[] {
    return this.sealed
  }

  get nextSeq(): number {
    return this.currentSeq
  }

  private async openPart(): Promise<ZipArchiveWriter> {
    const fileName = partFileName(this.currentSeq)
    const writer = new ZipArchiveWriter(path.join(this.options.workspaceDir, `${this.options.filePrefix}-${fileName}`), {
      password: this.options.archivePassword,
    })
    await fs.rm(writer.filePath, { force: true })
    await writer.open()
    this.current = writer
    this.currentOversize = false
    this.currentAttachmentIds = []
    await writer.addEntry('README.txt', this.options.readme(this.currentSeq))
    return writer
  }

  async sealCurrent(): Promise<SealedPart | null> {
    this.sealPending = false
    const writer = this.current
    if (!writer) return null
    const result = await writer.finalize()
    if (!this.currentOversize && result.sizeBytes > this.options.partSizeBytes) {
      throw new Error('[internal] ZIP part exceeded its size budget')
    }
    const part: SealedPart = {
      seq: this.currentSeq,
      filePath: writer.filePath,
      fileName: partFileName(this.currentSeq),
      sizeBytes: result.sizeBytes,
      sha256: result.sha256,
      entries: result.entries,
      oversize: this.currentOversize,
      attachmentIds: this.currentAttachmentIds,
    }
    this.current = null
    this.currentSeq += 1
    this.sealed.push(part)
    await this.options.onSeal(part)
    return part
  }

  async add(entry: PartEntry): Promise<void> {
    await this.addGroup([entry])
  }

  async addGroup(entries: readonly PartEntry[]): Promise<void> {
    if (entries.length === 0) return
    if (this.sealPending) await this.sealCurrent()
    const estimatedBytes = entries.reduce((sum, entry) => sum + entrySizeUpperBound(entry, this.encrypted), 0)
    let writer = this.current ?? (await this.openPart())
    const preferredLimit = this.options.partSizeBytes - (this.options.reserveBytes ?? 0)
    if (writer.finalizedSizeBytes + estimatedBytes > preferredLimit && writer.entryCount > 1) {
      await this.sealCurrent()
      writer = await this.openPart()
    }
    const dedicatedPart = writer.finalizedSizeBytes + estimatedBytes > this.options.partSizeBytes
    for (const entry of entries) await this.write(writer, entry)
    this.currentOversize = dedicatedPart && writer.finalizedSizeBytes > this.options.partSizeBytes
    this.sealPending = this.currentOversize
  }

  private async write(writer: ZipArchiveWriter, entry: PartEntry): Promise<void> {
    await writer.addEntry(entry.name, entry.source, { compress: entry.compress })
    if (entry.attachmentId) this.currentAttachmentIds.push(entry.attachmentId)
  }

  private async trailerFits(writer: ZipArchiveWriter, entries: readonly PartEntry[]): Promise<boolean> {
    const available = this.options.partSizeBytes - writer.finalizedSizeBytes
    if (entries.reduce((sum, entry) => sum + entrySizeUpperBound(entry, this.encrypted), 0) <= available) return true
    let remaining = available
    for (const entry of entries) {
      remaining -= await trailerEntrySize(entry, this.encrypted)
      if (remaining < 0) return false
    }
    return remaining >= 0
  }

  async finish(
    trailer: (parts: readonly SealedPart[], finalSeq: number, oversize: boolean) => PartEntry[],
  ): Promise<SealedPart | null> {
    if (this.sealPending) await this.sealCurrent()
    let writer = this.current ?? (await this.openPart())
    let entries = trailer(this.sealed, this.currentSeq, false)
    let fits = await this.trailerFits(writer, entries)
    if (!fits && writer.entryCount > 1) {
      await this.sealCurrent()
      writer = await this.openPart()
      entries = trailer(this.sealed, this.currentSeq, false)
      fits = await this.trailerFits(writer, entries)
    }
    if (!fits) {
      this.currentOversize = true
      entries = trailer(this.sealed, this.currentSeq, true)
    }
    for (const entry of entries) await this.write(writer, entry)
    return this.sealCurrent()
  }

  async abort(): Promise<void> {
    this.sealPending = false
    await this.current?.abort()
    this.current = null
  }
}
