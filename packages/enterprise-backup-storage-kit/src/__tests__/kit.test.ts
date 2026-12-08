import { chmod, mkdtemp, readdir, readFile, realpath, rm, statfs, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  assertPrivateCustodyFile,
  computeCanonicalTargetFingerprint,
  ensureContainedLocalPath,
  extractEndpointHost,
  normalizeRelativeArtifactPath,
  normalizeStoragePrefix,
  requireEnterpriseBackupStorageEnabled,
  writeStreamToPrivateFile,
} from '../index'

jest.mock('node:fs/promises', () => ({
  ...jest.requireActual('node:fs/promises'),
  statfs: jest.fn(),
}))

describe('@open-mercato/enterprise-backup-storage-kit', () => {
  let workDir: string

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), 'om-backup-kit-test-'))
    await chmod(workDir, 0o700)
  })

  afterEach(async () => {
    jest.mocked(statfs).mockReset()
    await rm(workDir, { recursive: true, force: true })
  })

  it('enforces enterprise backup storage activation flags', () => {
    expect(() => requireEnterpriseBackupStorageEnabled({})).toThrow(/enterprise/i)
    expect(() =>
      requireEnterpriseBackupStorageEnabled({ OM_ENABLE_ENTERPRISE_MODULES: 'true' }),
    ).toThrow(/enterprise/i)
    expect(() =>
      requireEnterpriseBackupStorageEnabled({
        OM_ENABLE_ENTERPRISE_MODULES: 'true',
        OM_ENABLE_ENTERPRISE_MODULES_BACKUPS: 'true',
      }),
    ).not.toThrow()
  })

  it('normalizes storage prefixes and rejects traversal', () => {
    expect(normalizeStoragePrefix('/backups/prod/')).toBe('backups/prod')
    expect(normalizeStoragePrefix('', 'backups')).toBe('backups')
    expect(() => normalizeStoragePrefix('../escape')).toThrow()
    expect(normalizeRelativeArtifactPath('data/e0001/0.chunk')).toBe('data/e0001/0.chunk')
    expect(() => normalizeRelativeArtifactPath('../etc/passwd')).toThrow()
    expect(() => normalizeRelativeArtifactPath('/abs/path')).toThrow()
  })

  it('enforces 0600 non-symlink custody files', async () => {
    const goodFile = join(workDir, 'key.pem')
    await writeFile(goodFile, 'secret', { mode: 0o600 })
    await expect(assertPrivateCustodyFile(goodFile, 'Private key')).resolves.toBe(goodFile)

    const looseFile = join(workDir, 'loose.pem')
    await writeFile(looseFile, 'secret', { mode: 0o644 })
    await chmod(looseFile, 0o644)
    await expect(assertPrivateCustodyFile(looseFile, 'Private key')).rejects.toThrow(/0600/)

    const linkFile = join(workDir, 'link.pem')
    await symlink(goodFile, linkFile)
    await expect(assertPrivateCustodyFile(linkFile, 'Private key')).rejects.toThrow(/non-symlink/)
  })

  it('contains downloaded paths and enforces maxDownloadBytes', async () => {
    const realWorkDir = await realpath(workDir)
    const target = await ensureContainedLocalPath(workDir, 'data/e0001/0.chunk')
    expect(target.startsWith(realWorkDir)).toBe(true)

    const payload = async function* () {
      yield Buffer.from('0123456789')
    }
    const result = await writeStreamToPrivateFile(target, payload(), { maxDownloadBytes: 20n })
    expect(result.bytes).toBe(10n)

    const tooBigTarget = join(workDir, 'too-big.bin')
    await expect(
      writeStreamToPrivateFile(tooBigTarget, payload(), { maxDownloadBytes: 5n }),
    ).rejects.toThrow(/maxDownloadBytes/)
  })

  it('refuses a write that would consume the disk reserve and removes the partial file', async () => {
    const disk = {
      type: 0n,
      bsize: 16n,
      frsize: 4n,
      blocks: 10n,
      bfree: 4n,
      bavail: 4n,
      files: 100n,
      ffree: 90n,
    }
    jest.mocked(statfs)
      .mockResolvedValueOnce(disk)
      .mockResolvedValueOnce(disk)
      .mockResolvedValueOnce({ ...disk, bfree: 2n, bavail: 2n })

    async function* payload() {
      yield Buffer.from('12345678')
      const [tmpFile] = await readdir(workDir)
      expect(await readFile(join(workDir, tmpFile), 'utf8')).toBe('12345678')
      yield Buffer.from('9')
    }

    await expect(
      writeStreamToPrivateFile(join(workDir, 'download.bin'), payload(), { reserveBytes: 8n }),
    ).rejects.toMatchObject({ code: 'staging_limit_exceeded' })
    expect(await readdir(workDir)).toEqual([])
  })

  it('computes deterministic canonical fingerprints and endpoint hosts', () => {
    const fp1 = computeCanonicalTargetFingerprint(['open-mercato/cloudflare-r2', 'acct', 'eu', 'bkt', 'backups', 'default'])
    const fp2 = computeCanonicalTargetFingerprint(['open-mercato/cloudflare-r2', 'acct', 'eu', 'bkt', 'backups', 'default'])
    expect(fp1).toBe(fp2)
    expect(fp1).toMatch(/^[a-f0-9]{64}$/)
    expect(extractEndpointHost('https://Acct.R2.CloudflareStorage.com/path')).toBe('acct.r2.cloudflarestorage.com')
    expect(extractEndpointHost('not-a-url')).toBeNull()
  })
})
