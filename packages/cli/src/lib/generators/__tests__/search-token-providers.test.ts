import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { PackageResolver } from '../../resolver'
import {
  SEARCH_TOKEN_PROVIDERS_GENERATED_FILE,
  findSearchTokenProviderManifest,
  generateSearchTokenProviders,
  renderSearchTokenProvidersRegistry,
} from '../search-token-providers'

function makeResolver(appDir: string): PackageResolver {
  const outputDir = path.join(appDir, '.mercato', 'generated')
  return {
    getAppDir: () => appDir,
    getOutputDir: () => outputDir,
  } as unknown as PackageResolver
}

describe('generateSearchTokenProviders', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-search-token-gen-'))
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('emits an empty registry when src/providers/search-token.ts is absent', async () => {
    const resolver = makeResolver(tmpDir)
    const result = await generateSearchTokenProviders({ resolver, quiet: true })
    expect(result.errors).toEqual([])
    const outFile = path.join(tmpDir, '.mercato', 'generated', SEARCH_TOKEN_PROVIDERS_GENERATED_FILE)
    const content = fs.readFileSync(outFile, 'utf8')
    expect(content).toContain('export const searchTokenProviders: ReadonlyArray<SearchTokenProviderRegistration> = []')
  })

  it('re-exports app searchTokenProviders when src/providers/search-token.ts exists', async () => {
    const providerDir = path.join(tmpDir, 'src', 'providers')
    fs.mkdirSync(providerDir, { recursive: true })
    const manifestPath = path.join(providerDir, 'search-token.ts')
    fs.writeFileSync(manifestPath, 'export const searchTokenProviders = []\n', 'utf8')

    expect(findSearchTokenProviderManifest(tmpDir)).toBe(manifestPath)
    const resolver = makeResolver(tmpDir)
    await generateSearchTokenProviders({ resolver, quiet: true })
    const outFile = path.join(tmpDir, '.mercato', 'generated', SEARCH_TOKEN_PROVIDERS_GENERATED_FILE)
    const content = fs.readFileSync(outFile, 'utf8')
    expect(content).toContain("from '../../src/providers/search-token'")
    expect(content).toContain('export const searchTokenProviders: ReadonlyArray<SearchTokenProviderRegistration> = appSearchTokenProviders')
  })

  it('accepts src/providers/search-token.js as an alternate manifest extension', async () => {
    const providerDir = path.join(tmpDir, 'src', 'providers')
    fs.mkdirSync(providerDir, { recursive: true })
    const manifestPath = path.join(providerDir, 'search-token.js')
    fs.writeFileSync(manifestPath, 'export const searchTokenProviders = []\n', 'utf8')

    expect(findSearchTokenProviderManifest(tmpDir)).toBe(manifestPath)
    const resolver = makeResolver(tmpDir)
    await generateSearchTokenProviders({ resolver, quiet: true })
    const outFile = path.join(tmpDir, '.mercato', 'generated', SEARCH_TOKEN_PROVIDERS_GENERATED_FILE)
    const content = fs.readFileSync(outFile, 'utf8')
    expect(content).toContain("from '../../src/providers/search-token'")
  })

  it('rejects unsupported extensions and duplicate manifests', () => {
    const providerDir = path.join(tmpDir, 'src', 'providers')
    fs.mkdirSync(providerDir, { recursive: true })
    fs.writeFileSync(path.join(providerDir, 'search-token.mts'), '', 'utf8')
    expect(() => findSearchTokenProviderManifest(tmpDir)).toThrow(/Unsupported search-token provider manifest/)

    fs.rmSync(path.join(providerDir, 'search-token.mts'))
    fs.writeFileSync(path.join(providerDir, 'search-token.ts'), '', 'utf8')
    fs.writeFileSync(path.join(providerDir, 'search-token.js'), '', 'utf8')
    expect(() => findSearchTokenProviderManifest(tmpDir)).toThrow(/Multiple search-token provider manifests/)
    expect(renderSearchTokenProvidersRegistry('/tmp/out', null)).toContain('= []')
  })
})
