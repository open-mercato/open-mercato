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
      actorUserId: null,
      mode: 'encrypted',
      profile: 'standard',
      includeFiles: true,
      partSizeBytes: DATA_EXIT_DEFAULT_PART_SIZE_BYTES,
      moduleIds: null,
      out: '/tmp/x',
      store: false,
      archivePassword: null,
    })
  })

  it('parses every flag', () => {
    const args = parseExportArgs([
      '--tenant',
      TENANT,
      '--mode',
      'plain',
      '--no-files',
      '--part-size',
      '128MB',
      '--modules',
      'sales, catalog',
      '--archive-password',
      'Cli-Secret-2026!',
    ])
    expect(args).toMatchObject({
      mode: 'plain',
      includeFiles: false,
      partSizeBytes: 128 * 1024 ** 2,
      moduleIds: ['sales', 'catalog'],
      archivePassword: 'Cli-Secret-2026!',
    })
  })

  it('rejects invalid input', () => {
    expect(() => parseExportArgs(['--tenant', 'nope'])).toThrow()
    expect(() => parseExportArgs(['--tenant', TENANT, '--mode', 'raw'])).toThrow()
    expect(() => parseExportArgs(['--tenant', TENANT, '--part-size', '1MB'])).toThrow()
    expect(() => parseExportArgs(['--tenant', TENANT, '--archive-password', 'short'])).toThrow()
    expect(() => parseExportArgs(['--tenant', TENANT, '--unknown'])).toThrow()
  })
})

describe('local output directory', () => {
  let root: string
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'dx-local-'))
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
    fs.symlinkSync(full, link, process.platform === 'win32' ? 'junction' : 'dir')
    await expect(prepareFreshOutputDir(link)).rejects.toThrow('symbolic link')
  })

  it('refuses linked ancestors before creating or using an output directory', async () => {
    const parent = path.join(root, 'parent')
    const link = path.join(root, 'linked-parent')
    fs.mkdirSync(parent)
    fs.symlinkSync(parent, link, process.platform === 'win32' ? 'junction' : 'dir')
    const output = path.join(link, 'out')

    await expect(prepareFreshOutputDir(output)).rejects.toThrow('symbolic link')
    expect(fs.readdirSync(parent)).toEqual([])

    const actualOutput = path.join(parent, 'out')
    fs.mkdirSync(actualOutput)
    await expect(prepareFreshOutputDir(output)).rejects.toThrow('symbolic link')
    const source = path.join(root, 'tmp.zip')
    fs.writeFileSync(source, 'zip')
    await expect(moveIntoOutputDir(source, output, 'part-0001.zip')).rejects.toThrow('symbolic link')
    expect(fs.readdirSync(actualOutput)).toEqual([])
    expect(fs.readFileSync(source, 'utf8')).toBe('zip')
  })

  it('requires the archive name to be a single path component', async () => {
    const dir = await prepareFreshOutputDir(path.join(root, 'out'))
    const source = path.join(root, 'tmp.zip')
    fs.writeFileSync(source, 'zip')
    await expect(moveIntoOutputDir(source, dir, path.join('nested', 'part-0001.zip'))).rejects.toThrow('must be a basename')
    expect(fs.readdirSync(dir)).toEqual([])
    expect(fs.readFileSync(source, 'utf8')).toBe('zip')
  })
})
