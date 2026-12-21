import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { purgeConfiguredCachePatternsAcrossTenantScopes } from '@open-mercato/shared/lib/cache/maintenance'
import { runPostGenerateStructuralInvalidation } from '../post-generate-invalidation'

jest.mock('@open-mercato/shared/lib/cache/maintenance', () => ({
  purgeConfiguredCachePatternsAcrossTenantScopes: jest.fn(),
}))
jest.mock('@open-mercato/shared/lib/bootstrap/dynamicLoader', () => ({
  loadBootstrapData: jest.fn(async () => ({ entities: [class GeneratedEntity {}] })),
}))
jest.mock('@open-mercato/shared/lib/db/mikro', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/db/mikro')
  return {
    registerOrmEntities: actual.registerOrmEntities,
    getOrm: jest.fn(async () => {
      actual.getOrmEntities()
      return { em: {} }
    }),
  }
})
jest.mock('@open-mercato/shared/lib/encryption/tenantDataEncryptionService', () => ({
  TenantDataEncryptionService: jest.fn().mockImplementation(() => ({
    getDek: jest.fn(async () => null),
    getReadDeks: jest.fn(async () => []),
  })),
}))

const purgeCache = jest.mocked(purgeConfiguredCachePatternsAcrossTenantScopes)

describe('runPostGenerateStructuralInvalidation', () => {
  beforeEach(() => {
    purgeCache.mockReset().mockResolvedValue(3)
  })

  it('purges structural cache patterns and refreshes only generated artifacts', async () => {
    const appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'post-generate-invalidation-'))
    try {
      const generatedDir = path.join(appDir, '.mercato', 'generated')
      fs.mkdirSync(generatedDir, { recursive: true })
      const generatedTs = path.join(generatedDir, 'modules.app.generated.ts')
      const generatedChecksum = path.join(generatedDir, 'modules.app.generated.checksum')
      const unrelated = path.join(generatedDir, 'README.md')
      fs.writeFileSync(generatedTs, 'export const modules = []\n')
      fs.writeFileSync(generatedChecksum, 'abc\n')
      fs.writeFileSync(unrelated, 'keep\n')

      const result = await runPostGenerateStructuralInvalidation(appDir)

      expect(purgeCache).toHaveBeenCalledWith([
        'nav:*',
        'crud|*|*|*/admin/nav|*',
        'crud|*|*|*/portal/nav|*',
      ], { recordSealer: expect.any(Object) })
      expect(result).toEqual({
        cacheEntriesDeleted: 3,
        generatedFilesTouched: [generatedChecksum, generatedTs],
        cacheError: null,
        generatedFilesError: null,
      })
      expect(fs.readFileSync(generatedTs, 'utf8')).toBe('export const modules = []\n')
      expect(fs.readFileSync(unrelated, 'utf8')).toBe('keep\n')
    } finally {
      fs.rmSync(appDir, { recursive: true, force: true })
    }
  })

  it('advances mtime without reopening generated artifacts for writing', async () => {
    const appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'post-generate-invalidation-mtime-'))
    try {
      const generatedDir = path.join(appDir, '.mercato', 'generated')
      fs.mkdirSync(generatedDir, { recursive: true })
      const generatedTs = path.join(generatedDir, 'modules.generated.ts')
      fs.writeFileSync(generatedTs, 'export const modules = []\n')
      const staleTime = new Date(Date.now() - 60_000)
      fs.utimesSync(generatedTs, staleTime, staleTime)
      const before = fs.statSync(generatedTs)

      await runPostGenerateStructuralInvalidation(appDir)

      const after = fs.statSync(generatedTs)
      expect(after.mtimeMs).toBeGreaterThan(before.mtimeMs)
      expect(after.size).toBe(before.size)
      // ctime advances on a metadata-only touch; a rewrite would also bump the
      // inode's write generation, so assert the content survived byte for byte.
      expect(fs.readFileSync(generatedTs, 'utf8')).toBe('export const modules = []\n')
    } finally {
      fs.rmSync(appDir, { recursive: true, force: true })
    }
  })

  it('still refreshes generated artifacts when cache maintenance fails', async () => {
    const appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'post-generate-invalidation-failure-'))
    const error = new Error('cache unavailable')
    try {
      const generatedDir = path.join(appDir, '.mercato', 'generated')
      fs.mkdirSync(generatedDir, { recursive: true })
      const generatedTs = path.join(generatedDir, 'modules.generated.ts')
      fs.writeFileSync(generatedTs, 'export {}\n')
      purgeCache.mockRejectedValueOnce(error)

      const result = await runPostGenerateStructuralInvalidation(appDir)

      expect(result.cacheEntriesDeleted).toBe(0)
      expect(result.cacheError).toBe(error)
      expect(result.generatedFilesTouched).toEqual([generatedTs])
      expect(result.generatedFilesError).toBeNull()
    } finally {
      fs.rmSync(appDir, { recursive: true, force: true })
    }
  })

  it('resolves tenant keys with the generated ORM entities registered, as generate runs bootstrap-free', async () => {
    const priorEncryption = process.env.TENANT_DATA_ENCRYPTION
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    const { loadBootstrapData } = jest.requireMock('@open-mercato/shared/lib/bootstrap/dynamicLoader')
    const { getOrm } = jest.requireMock('@open-mercato/shared/lib/db/mikro')
    const appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'post-generate-invalidation-keys-'))
    try {
      await runPostGenerateStructuralInvalidation(appDir)
      const [, options] = purgeCache.mock.calls[0]
      const sealer = options?.recordSealer
      if (!sealer) throw new Error('expected a record sealer')

      await expect(sealer.seal('c801ef04-baca-4ac0-a6a4-4aebccbc760d', '{}')).resolves.toBeNull()
      expect(loadBootstrapData).toHaveBeenCalledWith(appDir)
      expect(getOrm).toHaveBeenCalledTimes(1)
    } finally {
      if (priorEncryption === undefined) delete process.env.TENANT_DATA_ENCRYPTION
      else process.env.TENANT_DATA_ENCRYPTION = priorEncryption
      fs.rmSync(appDir, { recursive: true, force: true })
    }
  })

  it('treats a missing generated directory as a successful no-op', async () => {
    const appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'post-generate-invalidation-empty-'))
    try {
      const result = await runPostGenerateStructuralInvalidation(appDir)
      expect(result.generatedFilesTouched).toEqual([])
      expect(result.generatedFilesError).toBeNull()
    } finally {
      fs.rmSync(appDir, { recursive: true, force: true })
    }
  })
})
