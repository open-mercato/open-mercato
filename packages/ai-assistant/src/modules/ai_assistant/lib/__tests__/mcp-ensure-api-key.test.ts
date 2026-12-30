import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ApiKeyVerificationRateLimitError } from '@open-mercato/shared/lib/auth/apiKeyVerificationRateLimit'

const mockedLoggerWarn = jest.fn()
jest.mock('@open-mercato/shared/lib/logger', () => {
  const mocked: Record<string, jest.Mock> = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: (...args: unknown[]) => mockedLoggerWarn(...args),
    error: jest.fn(),
    child: jest.fn(),
  }
  mocked.child.mockImplementation(() => mocked)
  return { createLogger: jest.fn(() => mocked) }
})

jest.mock('@open-mercato/core/modules/api_keys/services/apiKeyService', () => ({
  createApiKey: jest.fn(),
  deleteApiKey: jest.fn(),
  findApiKeyBySecret: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn(),
}))

import {
  createApiKey,
  deleteApiKey,
  findApiKeyBySecret,
} from '@open-mercato/core/modules/api_keys/services/apiKeyService'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { ensureMcpApiKey, DEFAULT_MCP_KEY_NAME } from '../mcp-ensure-api-key'

const mockedCreateApiKey = createApiKey as jest.Mock
const mockedDeleteApiKey = deleteApiKey as jest.Mock
const mockedFindApiKeyBySecret = findApiKeyBySecret as jest.Mock
const mockedFindOneWithDecryption = findOneWithDecryption as jest.Mock
const mockedFindWithDecryption = findWithDecryption as jest.Mock

const owner = {
  id: 'user-1',
  tenantId: 'tenant-1',
  email: 'superadmin@acme.com',
  organizationId: 'org-1',
}

function createEm() {
  return { find: jest.fn().mockResolvedValue([]) } as any
}

describe('ensureMcpApiKey', () => {
  let workDir: string
  let filePath: string

  beforeEach(async () => {
    jest.clearAllMocks()
    workDir = await fs.mkdtemp(join(tmpdir(), 'mcp-key-test-'))
    filePath = join(workDir, 'shared', 'mcp-api-key')
    mockedFindOneWithDecryption.mockResolvedValue(owner)
    mockedFindWithDecryption.mockResolvedValue([{ role: { id: 'role-1' } }])
    mockedCreateApiKey.mockResolvedValue({
      record: { id: 'key-new', keyPrefix: 'omk_new.' },
      secret: 'omk_new1.aaaabbbbccccddddeeeeffff',
    })
  })

  afterEach(async () => {
    await fs.rm(workDir, { recursive: true, force: true })
  })

  describe('hybrid host handoff', () => {
    const original = process.env.OM_DEV_HYBRID_MCP
    const posix = process.getuid ? it : it.skip

    beforeEach(() => {
      process.env.OM_DEV_HYBRID_MCP = '1'
      filePath = join(workDir, '.mercato', 'mcp-shared', 'mcp-api-key')
    })

    afterEach(() => {
      if (original === undefined) delete process.env.OM_DEV_HYBRID_MCP
      else process.env.OM_DEV_HYBRID_MCP = original
      jest.restoreAllMocks()
    })

    posix('creates and rotates through private exclusive files and reuses only the bound key', async () => {
      const em = createEm()
      const opened = jest.spyOn(fs, 'open')
      await ensureMcpApiKey({ em, filePath })
      expect(mockedCreateApiKey).toHaveBeenCalledWith(em, expect.objectContaining({
        createdBy: owner.id, sessionUserId: owner.id, tenantId: owner.tenantId, organizationId: owner.organizationId, roles: ['role-1'],
      }), expect.anything())
      expect((await fs.stat(join(workDir, '.mercato', 'mcp-shared'))).mode & 0o777).toBe(0o700)
      const initial = await fs.stat(filePath)
      expect(initial.mode & 0o777).toBe(0o600)
      mockedFindApiKeyBySecret.mockResolvedValue({
        id: 'key-new', name: DEFAULT_MCP_KEY_NAME, createdBy: owner.id,
        sessionUserId: owner.id, tenantId: owner.tenantId, organizationId: owner.organizationId, rolesJson: ['role-1'],
      })
      expect((await ensureMcpApiKey({ em, filePath })).status).toBe('valid')
      expect((await fs.stat(filePath)).ino).toBe(initial.ino)
      await ensureMcpApiKey({ em, filePath, rotate: true })
      const rotated = await fs.stat(filePath)
      expect(rotated.ino).not.toBe(initial.ino)
      expect(rotated.mode & 0o777).toBe(0o600)
      expect(opened.mock.calls.filter(([, flags]) => flags === 'wx').map(([, , mode]) => mode)).toEqual([0o600, 0o600])
    })

    posix('replaces an unbound or outdated key even when its file is private', async () => {
      const em = createEm()
      await ensureMcpApiKey({ em, filePath })
      const key = { id: 'key-old', name: DEFAULT_MCP_KEY_NAME, createdBy: owner.id, tenantId: owner.tenantId }
      mockedFindApiKeyBySecret.mockResolvedValueOnce({ ...key, rolesJson: ['role-1'] })
      expect((await ensureMcpApiKey({ em, filePath })).status).toBe('created')
      mockedFindApiKeyBySecret.mockResolvedValueOnce({ ...key, sessionUserId: owner.id, rolesJson: ['old-role'] })
      expect((await ensureMcpApiKey({ em, filePath })).status).toBe('created')
    })

    posix('rotates a previously exposed file without trusting its contents', async () => {
      const directory = join(workDir, '.mercato', 'mcp-shared')
      await fs.mkdir(directory, { recursive: true })
      await fs.chmod(directory, 0o755)
      await fs.writeFile(filePath, 'omk_old1.synthetic')
      await fs.chmod(filePath, 0o644)
      await ensureMcpApiKey({ em: createEm(), filePath })
      expect(mockedFindApiKeyBySecret).not.toHaveBeenCalled()
      expect((await fs.stat(directory)).mode & 0o777).toBe(0o700)
      expect((await fs.stat(filePath)).mode & 0o777).toBe(0o600)
    })

    posix('rejects links or ownership mismatches before database access', async () => {
      await fs.mkdir(join(workDir, '.mercato', 'mcp-shared'), { recursive: true, mode: 0o700 })
      const outside = join(workDir, 'outside')
      await fs.writeFile(outside, 'synthetic')
      await fs.symlink(outside, filePath)
      await expect(ensureMcpApiKey({ em: createEm(), filePath })).rejects.toThrow('Unsafe hybrid')
      await fs.unlink(filePath)
      await fs.link(outside, filePath)
      await expect(ensureMcpApiKey({ em: createEm(), filePath })).rejects.toThrow('Unsafe hybrid')
      await fs.unlink(filePath)
      jest.spyOn(process, 'getuid').mockReturnValue(999999)
      await expect(ensureMcpApiKey({ em: createEm(), filePath })).rejects.toThrow('Unsafe hybrid')
      expect(mockedFindApiKeyBySecret).not.toHaveBeenCalled()
      expect(mockedCreateApiKey).not.toHaveBeenCalled()
      expect(await fs.readFile(outside, 'utf8')).toBe('synthetic')
    })
  })

  it('returns valid without touching the DB when the file secret resolves to a live key of the same name', async () => {
    await fs.mkdir(join(workDir, 'shared'), { recursive: true })
    await fs.writeFile(filePath, 'omk_old1.secret\n')
    mockedFindApiKeyBySecret.mockResolvedValue({
      id: 'key-old',
      name: DEFAULT_MCP_KEY_NAME,
      keyPrefix: 'omk_old1.sec',
      sessionUserId: owner.id, tenantId: owner.tenantId, organizationId: owner.organizationId, rolesJson: [],
    })

    const em = createEm()
    const result = await ensureMcpApiKey({ em, filePath })

    expect(result).toEqual({ status: 'valid', keyId: 'key-old', keyPrefix: 'omk_old1.sec' })
    expect(mockedCreateApiKey).not.toHaveBeenCalled()
    expect(mockedDeleteApiKey).not.toHaveBeenCalled()
    expect((await fs.readFile(filePath, 'utf8')).trim()).toBe('omk_old1.secret')
    if (process.getuid) {
      expect((await fs.stat(filePath)).mode & 0o777).toBe(0o600)
    }
  })

  it('tightens an existing 0644 secret file to 0600 on non-hybrid reuse', async () => {
    if (!process.getuid) return
    await fs.mkdir(join(workDir, 'shared'), { recursive: true })
    await fs.writeFile(filePath, 'omk_old1.secret\n')
    await fs.chmod(filePath, 0o644)
    mockedFindApiKeyBySecret.mockResolvedValue({
      id: 'key-old',
      name: DEFAULT_MCP_KEY_NAME,
      keyPrefix: 'omk_old1.sec',
      sessionUserId: owner.id,
      tenantId: owner.tenantId,
      organizationId: owner.organizationId,
      rolesJson: [],
      sessionTokenHash: null,
    })

    const result = await ensureMcpApiKey({ em: createEm(), filePath })

    expect(result).toEqual({ status: 'valid', keyId: 'key-old', keyPrefix: 'omk_old1.sec' })
    expect((await fs.stat(filePath)).mode & 0o777).toBe(0o600)
    expect(mockedLoggerWarn).not.toHaveBeenCalled()
  })

  it('logs a warning with message-first Logger.warn order and still returns valid when chmod fails on non-hybrid reuse (e.g. read-only mount)', async () => {
    if (!process.getuid) return
    await fs.mkdir(join(workDir, 'shared'), { recursive: true })
    await fs.writeFile(filePath, 'omk_old1.secret\n')
    await fs.chmod(filePath, 0o644)
    mockedFindApiKeyBySecret.mockResolvedValue({
      id: 'key-old',
      name: DEFAULT_MCP_KEY_NAME,
      keyPrefix: 'omk_old1.sec',
      sessionUserId: owner.id,
      tenantId: owner.tenantId,
      organizationId: owner.organizationId,
      rolesJson: [],
      sessionTokenHash: null,
    })
    const realOpen = fs.open.bind(fs)
    const openSpy = jest.spyOn(fs, 'open').mockImplementationOnce(async (...args) => {
      const handle = await realOpen(...args)
      jest
        .spyOn(handle, 'chmod')
        .mockRejectedValueOnce(Object.assign(new Error('EROFS: read-only file system'), { code: 'EROFS' }))
      return handle
    })

    try {
      const result = await ensureMcpApiKey({ em: createEm(), filePath })
      expect(result).toEqual({ status: 'valid', keyId: 'key-old', keyPrefix: 'omk_old1.sec' })
      expect(mockedLoggerWarn).toHaveBeenCalledWith(
        expect.stringContaining('0600'),
        expect.objectContaining({ filePath, error: expect.stringContaining('EROFS') }),
      )
    } finally {
      openSpy.mockRestore()
    }
  })

  it('skips chmod without warning when an existing non-hybrid secret file is already 0600', async () => {
    if (!process.getuid) return
    await fs.mkdir(join(workDir, 'shared'), { recursive: true })
    await fs.writeFile(filePath, 'omk_old1.secret\n', { mode: 0o600 })
    await fs.chmod(filePath, 0o600)
    mockedFindApiKeyBySecret.mockResolvedValue({
      id: 'key-old',
      name: DEFAULT_MCP_KEY_NAME,
      keyPrefix: 'omk_old1.sec',
      sessionUserId: owner.id,
      tenantId: owner.tenantId,
      organizationId: owner.organizationId,
      rolesJson: [],
      sessionTokenHash: null,
    })
    const openSpy = jest.spyOn(fs, 'open')

    try {
      const result = await ensureMcpApiKey({ em: createEm(), filePath })
      expect(result).toEqual({ status: 'valid', keyId: 'key-old', keyPrefix: 'omk_old1.sec' })
      expect(openSpy).not.toHaveBeenCalled()
      expect(mockedLoggerWarn).not.toHaveBeenCalled()
    } finally {
      openSpy.mockRestore()
    }
  })

  it('accepts stricter 0400 secret files without chmod or warning on non-hybrid reuse', async () => {
    if (!process.getuid) return
    await fs.mkdir(join(workDir, 'shared'), { recursive: true })
    await fs.writeFile(filePath, 'omk_old1.secret\n', { mode: 0o600 })
    await fs.chmod(filePath, 0o400)
    mockedFindApiKeyBySecret.mockResolvedValue({
      id: 'key-old',
      name: DEFAULT_MCP_KEY_NAME,
      keyPrefix: 'omk_old1.sec',
      sessionUserId: owner.id,
      tenantId: owner.tenantId,
      organizationId: owner.organizationId,
      rolesJson: [],
      sessionTokenHash: null,
    })
    const openSpy = jest.spyOn(fs, 'open')

    try {
      const result = await ensureMcpApiKey({ em: createEm(), filePath })
      expect(result).toEqual({ status: 'valid', keyId: 'key-old', keyPrefix: 'omk_old1.sec' })
      expect(openSpy).not.toHaveBeenCalled()
      expect(mockedLoggerWarn).not.toHaveBeenCalled()
      expect((await fs.stat(filePath)).mode & 0o777).toBe(0o400)
    } finally {
      openSpy.mockRestore()
    }
  })

  it('does not follow a symlink when tightening permissions on non-hybrid reuse', async () => {
    if (!process.getuid) return
    await fs.mkdir(join(workDir, 'shared'), { recursive: true })
    const targetPath = join(workDir, 'outside-secret')
    await fs.writeFile(targetPath, 'omk_old1.secret\n')
    await fs.chmod(targetPath, 0o644)
    await fs.symlink(targetPath, filePath)
    mockedFindApiKeyBySecret.mockResolvedValue({
      id: 'key-old',
      name: DEFAULT_MCP_KEY_NAME,
      keyPrefix: 'omk_old1.sec',
      sessionUserId: owner.id,
      tenantId: owner.tenantId,
      organizationId: owner.organizationId,
      rolesJson: [],
      sessionTokenHash: null,
    })

    const result = await ensureMcpApiKey({ em: createEm(), filePath })
    expect(result).toEqual({ status: 'valid', keyId: 'key-old', keyPrefix: 'omk_old1.sec' })
    expect((await fs.stat(targetPath)).mode & 0o777).toBe(0o644)
    expect(mockedLoggerWarn).toHaveBeenCalledWith(
      expect.stringContaining('non-regular'),
      expect.objectContaining({ filePath }),
    )
  })

  it('uses an exclusive 0600 temp file and cleans up when rename fails', async () => {
    const renameSpy = jest
      .spyOn(fs, 'rename')
      .mockRejectedValueOnce(new Error('EXDEV: cross-device link'))
    try {
      await expect(ensureMcpApiKey({ em: createEm(), filePath })).rejects.toThrow(/EXDEV/)
      const entries = await fs.readdir(join(workDir, 'shared'))
      expect(entries).toEqual([])
    } finally {
      renameSpy.mockRestore()
    }
  })

  it('preserves the existing key and secret file when verification is temporarily throttled', async () => {
    await fs.mkdir(join(workDir, 'shared'), { recursive: true })
    await fs.writeFile(filePath, 'omk_old1.secret\n')
    mockedFindApiKeyBySecret.mockRejectedValueOnce(new ApiKeyVerificationRateLimitError(1000))
    await expect(ensureMcpApiKey({ em: createEm(), filePath }))
      .rejects.toBeInstanceOf(ApiKeyVerificationRateLimitError)
    expect(mockedCreateApiKey).not.toHaveBeenCalled()
    expect(mockedDeleteApiKey).not.toHaveBeenCalled()
    expect(await fs.readFile(filePath, 'utf8')).toBe('omk_old1.secret\n')
  })

  it('creates a key owned by the superadmin and writes the secret file when no file exists', async () => {
    const em = createEm()
    const result = await ensureMcpApiKey({ em, filePath })

    expect(result).toEqual({ status: 'created', keyId: 'key-new', keyPrefix: 'omk_new.' })
    expect(mockedCreateApiKey).toHaveBeenCalledWith(
      em,
      expect.objectContaining({
        name: DEFAULT_MCP_KEY_NAME,
        tenantId: 'tenant-1',
        organizationId: owner.organizationId,
        sessionUserId: owner.id,
        roles: [],
        createdBy: 'user-1',
      }),
      expect.anything(),
    )
    expect((await fs.readFile(filePath, 'utf8')).trim()).toBe('omk_new1.aaaabbbbccccddddeeeeffff')
    if (process.getuid) {
      expect((await fs.stat(filePath)).mode & 0o777).toBe(0o600)
    }
  })

  it('resolves the owner with an encrypted-email-aware $or filter', async () => {
    const em = createEm()
    await ensureMcpApiKey({ em, filePath })

    expect(mockedFindOneWithDecryption).toHaveBeenCalledWith(
      em,
      expect.anything(),
      expect.objectContaining({
        deletedAt: null,
        $or: expect.arrayContaining([
          { email: 'superadmin@acme.com' },
          expect.objectContaining({ emailHash: expect.anything() }),
        ]),
      }),
      expect.anything(),
      expect.anything(),
    )
  })

  it('uses OM_INIT_DEV_FALLBACK_EMAIL in development and ignores it in production', async () => {
    const previousEnv = process.env
    process.env = {
      ...previousEnv,
      NODE_ENV: 'development',
      OM_INIT_SUPERADMIN_EMAIL: '',
      OM_INIT_DEV_FALLBACK_EMAIL: 'custom-dev-owner@example.test',
    }
    try {
      const em = createEm()
      await ensureMcpApiKey({ em, filePath })
      expect(mockedFindOneWithDecryption).toHaveBeenLastCalledWith(
        em,
        expect.anything(),
        expect.objectContaining({
          $or: expect.arrayContaining([{ email: 'custom-dev-owner@example.test' }]),
        }),
        expect.anything(),
        expect.anything(),
      )

      process.env.NODE_ENV = 'production'
      await fs.rm(filePath, { force: true })
      await ensureMcpApiKey({ em, filePath })
      expect(mockedFindOneWithDecryption).toHaveBeenLastCalledWith(
        em,
        expect.anything(),
        expect.objectContaining({
          $or: expect.arrayContaining([{ email: 'superadmin@acme.com' }]),
        }),
        expect.anything(),
        expect.anything(),
      )
    } finally {
      process.env = previousEnv
    }
  })

  it('scopes stale-key cleanup to the owner tenant', async () => {
    const em = createEm()
    await ensureMcpApiKey({ em, filePath })

    expect(em.find).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ name: DEFAULT_MCP_KEY_NAME, tenantId: 'tenant-1', deletedAt: null }),
    )
  })

  it('soft-deletes stale keys with the same name before creating a replacement', async () => {
    await fs.mkdir(join(workDir, 'shared'), { recursive: true })
    await fs.writeFile(filePath, 'omk_stale.secret\n')
    mockedFindApiKeyBySecret.mockResolvedValue(null)

    const em = createEm()
    em.find.mockResolvedValue([{ id: 'stale-1' }, { id: 'stale-2' }])

    const result = await ensureMcpApiKey({ em, filePath })

    expect(result.status).toBe('created')
    expect(mockedDeleteApiKey).toHaveBeenCalledTimes(2)
    expect(mockedDeleteApiKey).toHaveBeenCalledWith(em, 'stale-1', expect.anything())
    expect(mockedDeleteApiKey).toHaveBeenCalledWith(em, 'stale-2', expect.anything())
  })

  it('rotates even when the file secret is valid if rotate is set', async () => {
    await fs.mkdir(join(workDir, 'shared'), { recursive: true })
    await fs.writeFile(filePath, 'omk_old1.secret\n')
    mockedFindApiKeyBySecret.mockResolvedValue({
      id: 'key-old',
      name: DEFAULT_MCP_KEY_NAME,
      keyPrefix: 'omk_old1.sec',
      sessionUserId: owner.id,
      tenantId: owner.tenantId,
      organizationId: owner.organizationId,
      rolesJson: [],
      sessionTokenHash: null,
    })

    const em = createEm()
    const result = await ensureMcpApiKey({ em, filePath, rotate: true })

    expect(result.status).toBe('created')
    expect(mockedFindApiKeyBySecret).not.toHaveBeenCalled()
    expect((await fs.readFile(filePath, 'utf8')).trim()).toBe('omk_new1.aaaabbbbccccddddeeeeffff')
    if (process.getuid) {
      expect((await fs.stat(filePath)).mode & 0o777).toBe(0o600)
    }
  })

  it('rotates when the file secret resolves to a key with a different name', async () => {
    await fs.mkdir(join(workDir, 'shared'), { recursive: true })
    await fs.writeFile(filePath, 'omk_old1.secret\n')
    mockedFindApiKeyBySecret.mockResolvedValue({
      id: 'key-other',
      name: '__session_something__',
      keyPrefix: 'omk_old1.sec',
    })

    const em = createEm()
    const result = await ensureMcpApiKey({ em, filePath })

    expect(result.status).toBe('created')
    expect(mockedCreateApiKey).toHaveBeenCalled()
  })

  it('throws a clear error when the owner user does not exist', async () => {
    mockedFindOneWithDecryption.mockResolvedValue(null)

    const em = createEm()
    await expect(ensureMcpApiKey({ em, filePath })).rejects.toThrow(/owner not found/)
    expect(mockedCreateApiKey).not.toHaveBeenCalled()
  })
})
