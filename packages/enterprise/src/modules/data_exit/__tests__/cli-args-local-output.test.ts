import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseExportArgs, parseSize } from '../lib/cliArgs'
import { DATA_EXIT_DEFAULT_PART_SIZE_BYTES } from '../lib/constants'
import { moveIntoOutputDir, prepareFreshOutputDir } from '../lib/localOutput'

const TENANT = '11111111-1111-4111-8111-111111111111'

describe('parseSize', () => {
  it('parses binary units', () => {
    expect(parseSize('1GB')).toBe(1024 ** 3)
    expect(parseSize('64 mib')).toBe(64 * 1024 ** 2)
    expect(parseSize('2048')).toBe(2048)
  })

  it('rejects garbage', () => {
    expect(() => parseSize('lots')).toThrow()
  })
})

describe('parseExportArgs', () => {
  it('applies safe defaults', () => {
    expect(parseExportArgs(['--tenant', TENANT, '--out', '/tmp/x'])).toEqual({
      tenantId: TENANT,
      organizationId: null,
      mode: 'encrypted',
      includeFiles: true,
      partSizeBytes: DATA_EXIT_DEFAULT_PART_SIZE_BYTES,
      moduleIds: null,
      out: '/tmp/x',
      store: false,
    })
  })

  it('parses every flag', () => {
    const args = parseExportArgs(['--tenant', TENANT, '--mode', 'plain', '--no-files', '--part-size', '128MB', '--modules', 'sales, catalog'])
    expect(args).toMatchObject({ mode: 'plain', includeFiles: false, partSizeBytes: 128 * 1024 ** 2, moduleIds: ['sales', 'catalog'] })
  })

  it('rejects invalid input', () => {
    expect(() => parseExportArgs(['--tenant', 'nope'])).toThrow()
    expect(() => parseExportArgs(['--tenant', TENANT, '--mode', 'raw'])).toThrow()
    expect(() => parseExportArgs(['--tenant', TENANT, '--part-size', '1MB'])).toThrow()
    expect(() => parseExportArgs(['--tenant', TENANT, '--unknown'])).toThrow()
  })
})

describe('local output directory', () => {
  let root: string
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'dx-local-'))
  })
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true })
  })

  it('creates a private directory and moves parts without overwriting', async () => {
    const dir = await prepareFreshOutputDir(path.join(root, 'out'))
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700)
    const source = path.join(root, 'tmp.zip')
    fs.writeFileSync(source, 'zip')
    const target = await moveIntoOutputDir(source, dir, 'part-0001.zip')
    expect(fs.readFileSync(target, 'utf8')).toBe('zip')
    expect(fs.existsSync(source)).toBe(false)
    fs.writeFileSync(source, 'again')
    await expect(moveIntoOutputDir(source, dir, 'part-0001.zip')).rejects.toThrow()
  })

  it('refuses non-empty directories and symlinks', async () => {
    const full = path.join(root, 'full')
    fs.mkdirSync(full)
    fs.writeFileSync(path.join(full, 'x'), 'x')
    await expect(prepareFreshOutputDir(full)).rejects.toThrow('must be empty')
    const link = path.join(root, 'link')
    fs.symlinkSync(full, link)
    await expect(prepareFreshOutputDir(link)).rejects.toThrow('symbolic link')
  })
})
