import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { PackageResolver } from '../../resolver'
import {
  BACKUP_STORAGE_PROVIDERS_GENERATED_FILE,
  findBackupStorageProviderManifest,
  generateBackupStorageProviders,
  renderBackupStorageProvidersRegistry,
} from '../backup-storage-providers'

function makeResolver(appDir: string): PackageResolver {
  const outputDir = path.join(appDir, '.mercato', 'generated')
  return {
    getAppDir: () => appDir,
    getOutputDir: () => outputDir,
  } as unknown as PackageResolver
}

describe('generateBackupStorageProviders', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-backup-storage-gen-'))
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('emits an empty registry when src/providers/backup-storage.ts is absent', async () => {
    const resolver = makeResolver(tmpDir)
    const result = await generateBackupStorageProviders({ resolver, quiet: true })
    expect(result.errors).toEqual([])
    const outFile = path.join(tmpDir, '.mercato', 'generated', BACKUP_STORAGE_PROVIDERS_GENERATED_FILE)
    const content = fs.readFileSync(outFile, 'utf8')
    expect(content).toContain('export const backupStorageProviders: ReadonlyArray<BackupStorageProviderRegistration> = []')
  })

  it('re-exports app backupStorageProviders when src/providers/backup-storage.ts exists', async () => {
    const providerDir = path.join(tmpDir, 'src', 'providers')
    fs.mkdirSync(providerDir, { recursive: true })
    const manifestPath = path.join(providerDir, 'backup-storage.ts')
    fs.writeFileSync(manifestPath, 'export const backupStorageProviders = []\n', 'utf8')

    expect(findBackupStorageProviderManifest(tmpDir)).toBe(manifestPath)
    const resolver = makeResolver(tmpDir)
    await generateBackupStorageProviders({ resolver, quiet: true })
    const outFile = path.join(tmpDir, '.mercato', 'generated', BACKUP_STORAGE_PROVIDERS_GENERATED_FILE)
    const content = fs.readFileSync(outFile, 'utf8')
    expect(content).toContain("from '../../src/providers/backup-storage'")
    expect(content).toContain('export const backupStorageProviders: ReadonlyArray<BackupStorageProviderRegistration> = appBackupStorageProviders')
  })

  it('rejects unsupported extensions and duplicate manifests', () => {
    const providerDir = path.join(tmpDir, 'src', 'providers')
    fs.mkdirSync(providerDir, { recursive: true })
    fs.writeFileSync(path.join(providerDir, 'backup-storage.mts'), '', 'utf8')
    expect(() => findBackupStorageProviderManifest(tmpDir)).toThrow(/Unsupported backup storage provider manifest/)

    fs.rmSync(path.join(providerDir, 'backup-storage.mts'))
    fs.writeFileSync(path.join(providerDir, 'backup-storage.ts'), '', 'utf8')
    fs.writeFileSync(path.join(providerDir, 'backup-storage.js'), '', 'utf8')
    expect(() => findBackupStorageProviderManifest(tmpDir)).toThrow(/Multiple backup storage provider manifests/)
    expect(renderBackupStorageProvidersRegistry('/tmp/out', null)).toContain('= []')
  })
})
