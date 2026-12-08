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
const FLAG_DATA_DESCRIPTOR_UTF8 = 0x0008 | 0x0800
const METHOD_STORE = 0
const METHOD_DEFLATE = 8
const MAX_UINT32 = 0xffffffff
const MAX_UINT16 = 0xffff
const LOCAL_HEADER_BYTES = 30 + 20
const DATA_DESCRIPTOR_BYTES = 24
const CENTRAL_HEADER_BYTES = 46 + 28
const ZIP_FOOTER_BYTES = 56 + 20 + 22
const DEFLATE_OPTIONS = { level: 6 }
const deflateRaw = promisify(zlib.deflateRaw)

export const ZIP_ENTRY_OVERHEAD_BYTES = 256

export type ZipEntrySource = Buffer | string | (() => Promise<Readable>)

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
  dosTime: number
  dosDate: number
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

  constructor(readonly filePath: string) {}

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
    const method = options.compress === false ? METHOD_STORE : METHOD_DEFLATE
    const { dosTime, dosDate } = toDosDateTime(options.modifiedAt ?? new Date())
    const offset = this.offset

    const extra = Buffer.alloc(20)
    extra.writeUInt16LE(0x0001, 0)
    extra.writeUInt16LE(16, 2)
    const header = Buffer.alloc(30)
    header.writeUInt32LE(LOCAL_FILE_HEADER, 0)
    header.writeUInt16LE(VERSION_ZIP64, 4)
    header.writeUInt16LE(FLAG_DATA_DESCRIPTOR_UTF8, 6)
    header.writeUInt16LE(method, 8)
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
    const input: Readable =
      typeof source === 'function' ? await source() : Readable.from([typeof source === 'string' ? Buffer.from(source, 'utf8') : source])

    if (method === METHOD_STORE) {
      for await (const chunk of input) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
        crc = zlib.crc32(buffer, crc)
        uncompressed += BigInt(buffer.length)
        await this.write(buffer)
      }
    } else {
      const deflate = zlib.createDeflateRaw(DEFLATE_OPTIONS)
      const drain = (async () => {
        for await (const out of deflate) await this.write(out as Buffer)
      })()
      try {
        for await (const chunk of input) {
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
          crc = zlib.crc32(buffer, crc)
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
    const compressed = this.offset - dataStart

    const descriptor = Buffer.alloc(DATA_DESCRIPTOR_BYTES)
    descriptor.writeUInt32LE(DATA_DESCRIPTOR, 0)
    descriptor.writeUInt32LE(crc >>> 0, 4)
    descriptor.writeBigUInt64LE(compressed, 8)
    descriptor.writeBigUInt64LE(uncompressed, 16)
    await this.write(descriptor)

    this.entries.push({ name, crc32: crc >>> 0, compressedSize: compressed, uncompressedSize: uncompressed, offset, method, dosTime, dosDate })
    this.centralDirectoryBytes += CENTRAL_HEADER_BYTES + name.length
  }

  async finalize(): Promise<{ sizeBytes: number; sha256: string; entries: number }> {
    if (this.finalized) throw new Error('[internal] ZIP archive already finalized')
    this.finalized = true
    const centralStart = this.offset
    for (const entry of this.entries) {
      const extra = Buffer.alloc(28)
      extra.writeUInt16LE(0x0001, 0)
      extra.writeUInt16LE(24, 2)
      extra.writeBigUInt64LE(entry.uncompressedSize, 4)
      extra.writeBigUInt64LE(entry.compressedSize, 12)
      extra.writeBigUInt64LE(entry.offset, 20)
      const header = Buffer.alloc(46)
      header.writeUInt32LE(CENTRAL_DIRECTORY_HEADER, 0)
      header.writeUInt16LE((3 << 8) | VERSION_ZIP64, 4)
      header.writeUInt16LE(VERSION_ZIP64, 6)
      header.writeUInt16LE(FLAG_DATA_DESCRIPTOR_UTF8, 8)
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

function entryLayoutBytes(entry: PartEntry): number {
  return LOCAL_HEADER_BYTES + DATA_DESCRIPTOR_BYTES + CENTRAL_HEADER_BYTES + 2 * Buffer.byteLength(entry.name)
}

function entryPayloadBytes(entry: PartEntry): number {
  return typeof entry.source === 'function' ? entry.estimatedBytes : Buffer.byteLength(entry.source)
}

function entrySizeUpperBound(entry: PartEntry): number {
  const bytes = entryPayloadBytes(entry)
  if (entry.compress === false) return entryLayoutBytes(entry) + bytes
  const deflateOverhead = Math.ceil(bytes / 4096) + Math.ceil(bytes / 16384) + Math.ceil(bytes / 33554432) + 13
  return entryLayoutBytes(entry) + bytes + deflateOverhead
}

async function trailerEntrySize(entry: PartEntry): Promise<number> {
  if (entry.compress === false || typeof entry.source === 'function') return entrySizeUpperBound(entry)
  const compressed = await deflateRaw(entry.source, DEFLATE_OPTIONS)
  return entryLayoutBytes(entry) + compressed.length
}

export type ZipPartSetOptions = {
  workspaceDir: string
  partSizeBytes: number
  startSeq: number
  filePrefix: string
  readme: (seq: number) => string
  onSeal: (part: SealedPart) => Promise<void>
  reserveBytes?: number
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

  constructor(private readonly options: ZipPartSetOptions) {
    this.currentSeq = options.startSeq
  }

  get sealedParts(): readonly SealedPart[] {
    return this.sealed
  }

  get nextSeq(): number {
    return this.currentSeq
  }

  private async openPart(): Promise<ZipArchiveWriter> {
    const fileName = partFileName(this.currentSeq)
    const writer = new ZipArchiveWriter(path.join(this.options.workspaceDir, `${this.options.filePrefix}-${fileName}`))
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
    const estimatedBytes = entries.reduce((sum, entry) => sum + entrySizeUpperBound(entry), 0)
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
    if (entries.reduce((sum, entry) => sum + entrySizeUpperBound(entry), 0) <= available) return true
    let remaining = available
    for (const entry of entries) {
      remaining -= await trailerEntrySize(entry)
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
