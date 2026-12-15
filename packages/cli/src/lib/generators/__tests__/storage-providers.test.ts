import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { PackageResolver } from '../../resolver'
import {
  STORAGE_PROVIDERS_GENERATED_FILE,
  extractStaticStorageProviderFacts,
  findStorageProviderManifest,
  generateStorageProviders,
  renderStorageProvidersRegistry,
} from '../storage-providers'

function makeResolver(appDir: string): PackageResolver {
  const outputDir = path.join(appDir, '.mercato', 'generated')
  return {
    getAppDir: () => appDir,
    getOutputDir: () => outputDir,
  } as unknown as PackageResolver
}

describe('generateStorageProviders', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-storage-gen-'))
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('emits empty storageProviders and retiredStorageProviderKeys when src/providers/storage.ts is absent', async () => {
    const resolver = makeResolver(tmpDir)
    const result = await generateStorageProviders({ resolver, quiet: true })
    expect(result.errors).toEqual([])
    const outFile = path.join(tmpDir, '.mercato', 'generated', STORAGE_PROVIDERS_GENERATED_FILE)
    const content = fs.readFileSync(outFile, 'utf8')
    expect(content).toContain('export const storageProviders: ReadonlyArray<StorageProviderRegistration> = []')
    expect(content).toContain('export const retiredStorageProviderKeys: ReadonlyArray<string> = []')
  })

  it('re-exports app storageProviders and retiredStorageProviderKeys when src/providers/storage.ts exists', async () => {
    const providerDir = path.join(tmpDir, 'src', 'providers')
    fs.mkdirSync(providerDir, { recursive: true })
    const manifestPath = path.join(providerDir, 'storage.ts')
    fs.writeFileSync(
      manifestPath,
      'export const storageProviders = []\nexport const retiredStorageProviderKeys = ["old-cloud"]\n',
      'utf8',
    )

    expect(findStorageProviderManifest(tmpDir)).toBe(manifestPath)
    const resolver = makeResolver(tmpDir)
    await generateStorageProviders({ resolver, quiet: true })
    const outFile = path.join(tmpDir, '.mercato', 'generated', STORAGE_PROVIDERS_GENERATED_FILE)
    const content = fs.readFileSync(outFile, 'utf8')
    expect(content).toContain("from '../../src/providers/storage'")
    expect(content).toContain('export const storageProviders: ReadonlyArray<StorageProviderRegistration>')
    expect(content).toContain('export const retiredStorageProviderKeys: ReadonlyArray<string>')
  })

  it('rejects unsupported extensions and duplicate manifests', () => {
    const providerDir = path.join(tmpDir, 'src', 'providers')
    fs.mkdirSync(providerDir, { recursive: true })
    fs.writeFileSync(path.join(providerDir, 'storage.mts'), '', 'utf8')
    expect(() => findStorageProviderManifest(tmpDir)).toThrow(/Unsupported storage provider manifest/)

    fs.rmSync(path.join(providerDir, 'storage.mts'))
    fs.writeFileSync(path.join(providerDir, 'storage.ts'), '', 'utf8')
    fs.writeFileSync(path.join(providerDir, 'storage.js'), '', 'utf8')
    expect(() => findStorageProviderManifest(tmpDir)).toThrow(/Multiple storage provider manifests/)
    expect(renderStorageProvidersRegistry('/tmp/out', null)).toContain('= []')
  })

  it('statically extracts sanitized openMercato.storageDriver metadata without evaluating runtime code', () => {
    const providerDir = path.join(tmpDir, 'src', 'providers')
    const pkgDir = path.join(tmpDir, 'node_modules', '@open-mercato', 'fake-local-storage')
    fs.mkdirSync(providerDir, { recursive: true })
    fs.mkdirSync(pkgDir, { recursive: true })
    fs.writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify({ name: 'test-app', private: true }), 'utf8')
    fs.writeFileSync(
      path.join(pkgDir, 'package.json'),
      JSON.stringify({
        name: '@open-mercato/fake-local-storage',
        version: '0.11.0',
        openMercato: {
          storageDriver: {
            contractVersion: 1,
            id: 'open-mercato/local',
            driverKey: 'local',
            mode: 'local',
            edition: 'oss',
            credentialModes: ['none'],
            capabilities: {
              streamingUpload: true,
              streamingDownload: true,
              conditionalCreateOnly: true,
              signedUrls: false,
              listObjects: true,
              pendingUploadCleanup: true,
            },
          },
        },
      }),
      'utf8',
    )
    fs.writeFileSync(
      path.join(providerDir, 'storage.ts'),
      `import localPkg from '@open-mercato/fake-local-storage/package.json'\n` +
        `throw new Error('must never be executed by static extractor')\n`,
      'utf8',
    )

    const facts = extractStaticStorageProviderFacts(tmpDir)
    expect(facts).toHaveLength(1)
    expect(facts[0]).toMatchObject({
      id: 'open-mercato/local',
      driverKey: 'local',
      packageName: '@open-mercato/fake-local-storage',
      mode: 'local',
      edition: 'oss',
      credentialModes: ['none'],
    })
  })
})
