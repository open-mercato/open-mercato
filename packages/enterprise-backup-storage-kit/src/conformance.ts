import { createHash, randomUUID } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BackupStorageDriverInstance } from '@open-mercato/shared/lib/backups/storage-driver'

export interface ConformanceFixture {
  driver: BackupStorageDriverInstance
  cleanup?: () => Promise<void>
}

/**
 * Reusable Jest conformance suite for any BackupStorageDriverInstance implementation.
 */
export function describeBackupStorageDriverContract(
  suiteName: string,
  createFixture: () => Promise<ConformanceFixture>,
): void {
  describe(`BackupStorageDriver conformance: ${suiteName}`, () => {
    let fixture: ConformanceFixture
    let localDir: string

    beforeEach(async () => {
      fixture = await createFixture()
      localDir = await mkdtemp(join(tmpdir(), 'om-backup-driver-conf-'))
      await chmod(localDir, 0o700)
    })

    afterEach(async () => {
      await fixture?.driver?.close?.().catch(() => undefined)
      await fixture?.cleanup?.().catch(() => undefined)
      await rm(localDir, { recursive: true, force: true }).catch(() => undefined)
    })

    it('probes read/write, uploads chunks + manifest, verifies, downloads, and deletes cleanly', async () => {
      const { driver } = fixture
      expect(driver.descriptor.providerId).toMatch(/^[a-z0-9._-]+\/[a-z0-9._-]+$/)
      expect(driver.descriptor.fingerprint).toMatch(/^[a-f0-9]{64}$/)

      const probeWrite = await driver.probe('write')
      expect(probeWrite.ok).toBe(true)
      const probeRead = await driver.probe('read')
      expect(probeRead.ok).toBe(true)

      const backupId = randomUUID()
      const prefix = driver.storagePrefixForBackup(backupId)
      expect(prefix).toContain(backupId)

      const srcDir = join(localDir, 'src')
      await mkdir(join(srcDir, 'data', 'e0001'), { recursive: true, mode: 0o700 })
      const chunkBytes = Buffer.from('encrypted-chunk-payload-0123456789abcdef', 'utf8')
      const chunkSha = createHash('sha256').update(chunkBytes).digest('hex')
      const chunkFile = join(srcDir, 'data', 'e0001', '0.chunk')
      const indexFile = join(srcDir, 'index.age')
      const manifestFile = join(srcDir, 'manifest.json')
      await writeFile(chunkFile, chunkBytes, { mode: 0o600 })
      await writeFile(indexFile, Buffer.from('encrypted-index-payload', 'utf8'), { mode: 0o600 })
      await writeFile(manifestFile, JSON.stringify({ backupId, chunkCount: 1 }), { mode: 0o600 })

      await driver.uploadFile(prefix, 'data/e0001/0.chunk', chunkFile)
      await driver.uploadFile(prefix, 'index.age', indexFile)
      await driver.uploadFile(prefix, 'manifest.json', manifestFile)

      const listed = await driver.listUploadedPaths(prefix)
      expect(listed.has('data/e0001/0.chunk')).toBe(true)
      expect(listed.has('index.age')).toBe(true)
      expect(listed.has('manifest.json')).toBe(true)

      if (driver.verifyUploadedChunk) {
        const ok = await driver.verifyUploadedChunk(prefix, 'data/e0001/0.chunk', {
          sha256: chunkSha,
          cipherBytes: String(chunkBytes.byteLength),
        })
        expect(ok).toBe(true)

        const bad = await driver.verifyUploadedChunk(prefix, 'data/e0001/0.chunk', {
          sha256: '0'.repeat(64),
          cipherBytes: String(chunkBytes.byteLength),
        })
        expect(bad).toBe(false)
      }

      // Single-file download (existing & missing)
      const singleDest = join(localDir, 'single-manifest.json')
      const found = await driver.downloadFile(prefix, 'manifest.json', singleDest)
      expect(found).not.toBeNull()
      expect(JSON.parse(await readFile(singleDest, 'utf8'))).toEqual({ backupId, chunkCount: 1 })

      const missing = await driver.downloadFile(prefix, 'does-not-exist.json', join(localDir, 'missing.json'))
      expect(missing).toBeNull()

      // Enforce maxDownloadBytes on downloadFile
      await expect(
        driver.downloadFile(prefix, 'data/e0001/0.chunk', join(localDir, 'too-big.chunk'), {
          maxDownloadBytes: 5n,
        }),
      ).rejects.toThrow(/maxDownloadBytes|staging_limit_exceeded/i)

      // Full artifact download
      const stagingDir = join(localDir, 'staged')
      await mkdir(stagingDir, { mode: 0o700 })
      const resolvedDir = await driver.downloadArtifact(prefix, stagingDir)
      expect(await readFile(join(resolvedDir, 'data', 'e0001', '0.chunk'))).toEqual(chunkBytes)
      expect(await readFile(join(resolvedDir, 'index.age'), 'utf8')).toBe('encrypted-index-payload')

      // Path traversal rejected
      await expect(driver.uploadFile(prefix, '../escape.txt', manifestFile)).rejects.toThrow()

      // Delete & idempotent repeat
      await driver.deleteArtifact(prefix)
      const afterDelete = await driver.listUploadedPaths(prefix)
      expect(afterDelete.size).toBe(0)
      await expect(driver.deleteArtifact(prefix)).resolves.toBeUndefined()
    })
  })
}
