/** @jest-environment node */
import path from 'path'
import os from 'os'
import { promises as fs } from 'fs'
import { LOCAL_STORAGE_ROOT_ENV_KEY, resolvePartitionRoot, resolveStorageRoot, STORAGE_ROOT_ENV_KEY } from '../storage'
import { LocalStorageDriver } from '../drivers/localDriver'

const PARTITION_ENV_KEY = 'ATTACHMENTS_PARTITION_PRODUCTS_MEDIA_ROOT'

describe('attachments storage root resolution', () => {
  let cwdSpy: jest.SpyInstance<string, []> | null = null

  afterEach(() => {
    delete process.env[LOCAL_STORAGE_ROOT_ENV_KEY]
    delete process.env[STORAGE_ROOT_ENV_KEY]
    delete process.env[PARTITION_ENV_KEY]
    cwdSpy?.mockRestore()
    cwdSpy = null
  })

  function mockCwd(value: string): void {
    cwdSpy = jest.spyOn(process, 'cwd').mockReturnValue(value)
  }

  it('keeps the historical cwd-relative default when no env var is set', () => {
    mockCwd(path.join(path.sep, 'srv', 'app'))

    expect(resolveStorageRoot()).toBe(path.join(path.sep, 'srv', 'app', 'storage', 'attachments'))
    expect(resolvePartitionRoot('productsMedia')).toBe(
      path.join(path.sep, 'srv', 'app', 'storage', 'attachments', 'productsMedia'),
    )
  })

  it('resolves the same partition path from any working directory once the base root is configured', () => {
    process.env[STORAGE_ROOT_ENV_KEY] = path.join(path.sep, 'var', 'lib', 'mercato', 'attachments')

    mockCwd(path.join(path.sep, 'srv', 'app'))
    const fromAppRoot = resolvePartitionRoot('productsMedia')
    cwdSpy?.mockRestore()

    mockCwd(path.join(path.sep, 'home', 'dev', 'worktree'))
    const fromWorktree = resolvePartitionRoot('productsMedia')

    expect(fromAppRoot).toBe(path.join(path.sep, 'var', 'lib', 'mercato', 'attachments', 'productsMedia'))
    expect(fromWorktree).toBe(fromAppRoot)
  })

  it('lets the per-partition env var win over the base root', () => {
    process.env[STORAGE_ROOT_ENV_KEY] = path.join(path.sep, 'var', 'lib', 'mercato', 'attachments')
    process.env[PARTITION_ENV_KEY] = path.join(path.sep, 'mnt', 'media')

    expect(resolvePartitionRoot('productsMedia')).toBe(path.join(path.sep, 'mnt', 'media'))
  })

  it('ignores a blank base root and falls back to the default', () => {
    process.env[STORAGE_ROOT_ENV_KEY] = '   '
    mockCwd(path.join(path.sep, 'srv', 'app'))

    expect(resolveStorageRoot()).toBe(path.join(path.sep, 'srv', 'app', 'storage', 'attachments'))
  })

  it('rejects a relative base root instead of creating a second store next to the process', () => {
    process.env[STORAGE_ROOT_ENV_KEY] = 'storage/attachments'

    expect(() => resolveStorageRoot()).toThrow(STORAGE_ROOT_ENV_KEY)
    expect(() => resolvePartitionRoot('productsMedia')).toThrow(STORAGE_ROOT_ENV_KEY)
  })

  it('prefers STORAGE_LOCAL_ROOT over legacy ATTACHMENTS_STORAGE_ROOT', () => {
    process.env[STORAGE_ROOT_ENV_KEY] = path.join(path.sep, 'var', 'lib', 'legacy')
    process.env[LOCAL_STORAGE_ROOT_ENV_KEY] = path.join(path.sep, 'var', 'lib', 'canonical')
    expect(resolveStorageRoot()).toBe(path.join(path.sep, 'var', 'lib', 'canonical'))
  })

  it('LocalStorageDriver.store enforces path containment and rejects symlinked ancestor escapes', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'om-legacy-local-'))
    const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'om-legacy-outside-'))
    process.env[LOCAL_STORAGE_ROOT_ENV_KEY] = tmpRoot
    try {
      const driver = new LocalStorageDriver()
      await driver.store({
        partitionCode: 'docs',
        orgId: '1',
        tenantId: '1',
        fileName: 'evil.txt',
        storagePath: '../../outside.txt',
        buffer: Buffer.from('nope'),
      })
      // Contained inside partition root, never written above tmpRoot
      expect(await fs.readFile(path.join(tmpRoot, 'docs', 'outside.txt'), 'utf8')).toBe('nope')
      await expect(fs.stat(path.join(path.dirname(tmpRoot), 'outside.txt'))).rejects.toThrow()

      const orgDir = path.join(tmpRoot, 'docs', 'org_1')
      await fs.mkdir(orgDir, { recursive: true })
      await fs.symlink(outsideDir, path.join(orgDir, 'tenant_1'))
      await expect(
        driver.store({
          partitionCode: 'docs',
          orgId: '1',
          tenantId: '1',
          fileName: 'symlink-escape.txt',
          storagePath: 'org_1/tenant_1/nested/escape.txt',
          buffer: Buffer.from('nope'),
        }),
      ).rejects.toThrow(/symlink/)
    } finally {
      delete process.env[LOCAL_STORAGE_ROOT_ENV_KEY]
      await fs.rm(tmpRoot, { recursive: true, force: true })
      await fs.rm(outsideDir, { recursive: true, force: true })
    }
  })
})
