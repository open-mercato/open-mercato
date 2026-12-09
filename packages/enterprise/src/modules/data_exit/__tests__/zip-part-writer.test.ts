import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { assertSafeEntryName, ZipArchiveWriter, ZipPartSet, type SealedPart } from '../lib/zipPartWriter'
import { readZip } from './helpers/zip-reader'

let workspace: string

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dx-zip-'))
})

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true })
})

function randomBuffer(size: number): Buffer {
  return crypto.randomBytes(size)
}

describe('ZipArchiveWriter', () => {
  it('writes a standalone ZIP64 archive with deflated and stored entries', async () => {
    const filePath = path.join(workspace, 'a.zip')
    const writer = new ZipArchiveWriter(filePath)
    await writer.open()
    const jsonl = Array.from({ length: 200 }, (_, index) => JSON.stringify({ id: index, name: `row ${index}` })).join('\n') + '\n'
    const binary = randomBuffer(70_000)
    await writer.addEntry('modules/customers/people.jsonl', jsonl)
    await writer.addEntry('files/0d6c1d66-8e5a-4a8e-9a43-5e3f1b2f5d10', async () => Readable.from([binary.subarray(0, 30_000), binary.subarray(30_000)]), {
      compress: false,
    })
    const result = await writer.finalize()

    const entries = readZip(filePath)
    expect(entries.map((entry) => entry.name)).toEqual(['modules/customers/people.jsonl', 'files/0d6c1d66-8e5a-4a8e-9a43-5e3f1b2f5d10'])
    expect(entries[0].data.toString('utf8')).toBe(jsonl)
    expect(entries[1].data.equals(binary)).toBe(true)
    expect(result.sizeBytes).toBe(fs.statSync(filePath).size)
    expect(result.sha256).toBe(crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex'))
    expect(result.entries).toBe(2)
  })

  it('is accepted by the system unzip tool when available', async () => {
    let hasUnzip = true
    try {
      execFileSync('unzip', ['-v'], { stdio: 'ignore' })
    } catch {
      hasUnzip = false
    }
    if (!hasUnzip) return
    const filePath = path.join(workspace, 'b.zip')
    const writer = new ZipArchiveWriter(filePath)
    await writer.open()
    await writer.addEntry('README.txt', 'hello')
    await writer.addEntry('modules/a/b.jsonl', '{"x":1}\n')
    await writer.finalize()
    const output = execFileSync('unzip', ['-t', filePath]).toString()
    expect(output).toMatch(/No errors detected/)
  })

  it('rejects unsafe entry names', () => {
    expect(() => assertSafeEntryName('../evil')).toThrow()
    expect(() => assertSafeEntryName('/abs')).toThrow()
    expect(() => assertSafeEntryName('a//b')).toThrow()
    expect(() => assertSafeEntryName('modules/a/b.jsonl')).not.toThrow()
  })

  it('never creates a file over an existing one', async () => {
    const filePath = path.join(workspace, 'c.zip')
    fs.writeFileSync(filePath, 'x')
    await expect(new ZipArchiveWriter(filePath).open()).rejects.toThrow()
  })

  it('encrypts deflated, stored, empty, and streamed entries with WinZip AE-2 (AES-256)', async () => {
    const password = 'Correct-Horse-Battery-99!'
    const filePath = path.join(workspace, 'encrypted.zip')
    const writer = new ZipArchiveWriter(filePath, { password })
    await writer.open()
    const jsonl = Array.from({ length: 150 }, (_, index) => JSON.stringify({ id: index, email: `user${index}@example.com` })).join('\n') + '\n'
    const binary = randomBuffer(70_005)
    await writer.addEntry('modules/customers/people.jsonl', jsonl)
    await writer.addEntry(
      'files/streamed.bin',
      async () => Readable.from([binary.subarray(0, 17), binary.subarray(17, 30_003), binary.subarray(30_003)]),
      { compress: false },
    )
    await writer.addEntry('files/empty.txt', Buffer.alloc(0))
    const result = await writer.finalize()

    const rawBytes = fs.readFileSync(filePath)
    expect(rawBytes.toString('latin1')).not.toContain('user42@example.com')
    expect(result.sizeBytes).toBe(rawBytes.length)
    expect(result.sha256).toBe(crypto.createHash('sha256').update(rawBytes).digest('hex'))
    expect(result.entries).toBe(3)

    expect(() => readZip(filePath)).toThrow(/Password required/)
    expect(() => readZip(filePath, { password: 'Wrong-Password-00!' })).toThrow(/Wrong password/)

    const entries = readZip(filePath, { password })
    expect(entries.every((entry) => entry.encrypted)).toBe(true)
    expect(entries.map((entry) => entry.name)).toEqual(['modules/customers/people.jsonl', 'files/streamed.bin', 'files/empty.txt'])
    expect(entries[0].data.toString('utf8')).toBe(jsonl)
    expect(entries[1].data.equals(binary)).toBe(true)
    expect(entries[2].data.length).toBe(0)
  })

  it('is decrypted cleanly by bsdtar (libarchive) when available', async () => {
    let hasBsdtar = true
    try {
      execFileSync('bsdtar', ['--version'], { stdio: 'ignore' })
    } catch {
      hasBsdtar = false
    }
    if (!hasBsdtar) return
    const password = 'Archive-Passphrase-2026!'
    const filePath = path.join(workspace, 'ae2-compat.zip')
    const outDir = path.join(workspace, 'extracted')
    fs.mkdirSync(outDir, { recursive: true })
    const writer = new ZipArchiveWriter(filePath, { password })
    await writer.open()
    const binary = randomBuffer(45_003)
    await writer.addEntry('README.txt', 'hello encrypted world')
    await writer.addEntry('modules/customers/people.jsonl', '{"email":"anna@example.com"}\n')
    await writer.addEntry('files/blob.bin', binary, { compress: false })
    await writer.finalize()

    execFileSync('bsdtar', ['-xf', filePath, '--passphrase', password, '-C', outDir], { stdio: 'pipe' })
    expect(fs.readFileSync(path.join(outDir, 'README.txt'), 'utf8')).toBe('hello encrypted world')
    expect(fs.readFileSync(path.join(outDir, 'modules/customers/people.jsonl'), 'utf8')).toBe('{"email":"anna@example.com"}\n')
    expect(fs.readFileSync(path.join(outDir, 'files/blob.bin')).equals(binary)).toBe(true)

    const wrongDir = path.join(workspace, 'wrong')
    fs.mkdirSync(wrongDir, { recursive: true })
    expect(() =>
      execFileSync('bsdtar', ['-xf', filePath, '--passphrase', 'wrong-passphrase', '-C', wrongDir], { stdio: 'pipe' }),
    ).toThrow()
  })
})

describe('ZipPartSet', () => {
  const PART_SIZE = 64 * 1024

  function createPartSet(reserveBytes?: number) {
    const sealed: SealedPart[] = []
    const set = new ZipPartSet({
      workspaceDir: workspace,
      partSizeBytes: PART_SIZE,
      startSeq: 1,
      filePrefix: 'run',
      readme: (seq) => `part ${seq}`,
      reserveBytes,
      onSeal: async (part) => {
        sealed.push(part)
      },
    })
    return { sealed, set }
  }

  async function build(entries: Array<{ name: string; size: number; compress?: boolean }>): Promise<SealedPart[]> {
    const { sealed, set } = createPartSet(1024)
    for (const entry of entries) {
      const data = randomBuffer(entry.size)
      await set.add({ name: entry.name, source: data, estimatedBytes: entry.size, compress: entry.compress ?? false })
    }
    await set.finish((parts, finalSeq) => [
      { name: 'manifest.json', source: JSON.stringify({ parts: parts.length, finalSeq }), estimatedBytes: 100 },
    ])
    return sealed
  }

  it('keeps every part under the cap except dedicated oversize parts', async () => {
    const sealed = await build([
      { name: 'files/a', size: 20_000 },
      { name: 'files/b', size: 20_000 },
      { name: 'files/c', size: 20_000 },
      { name: 'files/big', size: 150_000 },
      { name: 'files/d', size: 10_000 },
    ])
    for (const part of sealed) {
      if (!part.oversize) expect(part.sizeBytes).toBeLessThanOrEqual(PART_SIZE)
    }
    const oversize = sealed.filter((part) => part.oversize)
    expect(oversize).toHaveLength(1)
    const oversizeEntries = readZip(oversize[0].filePath).map((entry) => entry.name)
    expect(oversizeEntries).toEqual(['README.txt', 'files/big'])
    expect(sealed.map((part) => part.seq)).toEqual(sealed.map((_, index) => index + 1))
  })

  it('makes every part standalone with README first and the manifest in the last part', async () => {
    const sealed = await build([
      { name: 'files/a', size: 30_000 },
      { name: 'files/b', size: 30_000 },
      { name: 'files/c', size: 30_000 },
    ])
    expect(sealed.length).toBeGreaterThan(1)
    for (const part of sealed) {
      const names = readZip(part.filePath).map((entry) => entry.name)
      expect(names[0]).toBe('README.txt')
      expect(part.sha256).toBe(crypto.createHash('sha256').update(fs.readFileSync(part.filePath)).digest('hex'))
    }
    const lastNames = readZip(sealed[sealed.length - 1].filePath).map((entry) => entry.name)
    expect(lastNames).toContain('manifest.json')
  })

  it('records attachment ids per sealed part', async () => {
    const sealed: SealedPart[] = []
    const set = new ZipPartSet({
      workspaceDir: workspace,
      partSizeBytes: PART_SIZE,
      startSeq: 3,
      filePrefix: 'run',
      readme: () => 'r',
      onSeal: async (part) => {
        sealed.push(part)
      },
      reserveBytes: 0,
    })
    await set.add({ name: 'files/x', source: Buffer.from('x'), estimatedBytes: 1, attachmentId: 'x' })
    await set.finish(() => [])
    expect(sealed[0]).toMatchObject({ seq: 3, attachmentIds: ['x'] })
  })

  it('budgets central-directory entries for many small files with UTF-8 paths', async () => {
    const { sealed, set } = createPartSet()
    const names = Array.from({ length: 420 }, (_, index) => `files/${'é'.repeat(60)}-${index}`)
    for (const name of names) {
      await set.add({ name, source: 'x', estimatedBytes: 1, compress: false })
    }
    await set.finish(() => [])

    expect(sealed.length).toBeGreaterThan(1)
    for (const part of sealed) {
      expect(part.oversize).toBe(false)
      expect(part.sizeBytes).toBeLessThanOrEqual(PART_SIZE)
    }
    expect(sealed.flatMap((part) => readZip(part.filePath).slice(1).map((entry) => entry.name))).toEqual(names)
  })

  it('rolls to a control part when a large manifest does not fit alongside the data', async () => {
    const { sealed, set } = createPartSet()
    const payload = randomBuffer(56_000)
    const metadata = randomBuffer(24_000).toString('hex')
    await set.add({ name: 'files/data', source: payload, estimatedBytes: payload.length, compress: false })
    await set.finish((parts, finalSeq, oversize) => {
      const source = JSON.stringify({ metadata, previousParts: parts.map((part) => part.seq), finalSeq, oversize })
      return [{ name: 'manifest.json', source, estimatedBytes: source.length }]
    })

    expect(sealed).toHaveLength(2)
    expect(sealed.every((part) => !part.oversize && part.sizeBytes <= PART_SIZE)).toBe(true)
    expect(readZip(sealed[0].filePath).map((entry) => entry.name)).toEqual(['README.txt', 'files/data'])
    const manifest = readZip(sealed[1].filePath).find((entry) => entry.name === 'manifest.json')
    expect(JSON.parse(manifest!.data.toString('utf8'))).toEqual({ metadata, previousParts: [1], finalSeq: 2, oversize: false })
  })

  it('marks a control part that alone cannot fit the cap and leaves earlier data parts capped', async () => {
    const { sealed, set } = createPartSet()
    const metadata = randomBuffer(140_000).toString('hex')
    await set.add({ name: 'files/data', source: 'x', estimatedBytes: 1 })
    await set.finish((_parts, finalSeq, oversize) => {
      const source = JSON.stringify({ metadata, finalSeq, oversize })
      return [{ name: 'manifest.json', source, estimatedBytes: source.length }]
    })

    expect(sealed).toHaveLength(2)
    expect(sealed[0].oversize).toBe(false)
    expect(sealed[0].sizeBytes).toBeLessThanOrEqual(PART_SIZE)
    expect(sealed[1].oversize).toBe(true)
    expect(sealed[1].sizeBytes).toBeGreaterThan(PART_SIZE)
    const controlEntries = readZip(sealed[1].filePath)
    expect(controlEntries.map((entry) => entry.name)).toEqual(['README.txt', 'manifest.json'])
    expect(JSON.parse(controlEntries[1].data.toString('utf8'))).toEqual({ metadata, finalSeq: 2, oversize: true })
  })

  it('budgets part sizes accurately and encrypts every part when archivePassword is set', async () => {
    const password = 'Multipart-Secret-Password-2026!'
    const sealed: SealedPart[] = []
    const set = new ZipPartSet({
      workspaceDir: workspace,
      partSizeBytes: PART_SIZE,
      startSeq: 1,
      filePrefix: 'run-enc',
      readme: (seq) => `part ${seq}`,
      archivePassword: password,
      onSeal: async (part) => {
        sealed.push(part)
      },
    })
    const names = Array.from({ length: 350 }, (_, index) => `files/entry-${index}.txt`)
    for (const name of names) {
      await set.add({ name, source: `payload-${name}`, estimatedBytes: 40, compress: false })
    }
    await set.finish((parts, finalSeq) => [
      { name: 'manifest.json', source: JSON.stringify({ parts: parts.length, finalSeq }), estimatedBytes: 120 },
    ])

    expect(sealed.length).toBeGreaterThan(1)
    for (const part of sealed) {
      expect(part.oversize).toBe(false)
      expect(part.sizeBytes).toBeLessThanOrEqual(PART_SIZE)
      const decrypted = readZip(part.filePath, { password })
      expect(decrypted.every((entry) => entry.encrypted)).toBe(true)
      expect(decrypted[0].name).toBe('README.txt')
    }
    const lastEntries = readZip(sealed[sealed.length - 1].filePath, { password })
    expect(lastEntries.some((entry) => entry.name === 'manifest.json')).toBe(true)
  })
})
