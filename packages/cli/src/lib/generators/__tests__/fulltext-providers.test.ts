import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { PackageResolver } from '../../resolver'
import {
  FULLTEXT_PROVIDERS_GENERATED_FILE,
  findFulltextProviderManifest,
  generateFulltextProviders,
  renderFulltextProvidersRegistry,
} from '../fulltext-providers'

function makeResolver(appDir: string, outputDir: string): PackageResolver {
  return {
    getAppDir: () => appDir,
    getOutputDir: () => outputDir,
  } as unknown as PackageResolver
}

describe('generateFulltextProviders', () => {
  let tmpDir: string
  let outputDir: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-fulltext-providers-gen-'))
    outputDir = path.join(tmpDir, '.mercato', 'generated')
    fs.mkdirSync(path.join(tmpDir, 'src', 'providers'), { recursive: true })
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('emits an empty registry when src/providers/fulltext.ts is absent', async () => {
    await generateFulltextProviders({ resolver: makeResolver(tmpDir, outputDir), quiet: true })
    const content = fs.readFileSync(path.join(outputDir, FULLTEXT_PROVIDERS_GENERATED_FILE), 'utf8')
    expect(content).toContain("import type { FulltextProviderRegistration } from '@open-mercato/search/fulltext/provider'")
    expect(content).toContain('export const fulltextProviders: ReadonlyArray<FulltextProviderRegistration> = []')
  })

  it('re-exports app fulltextProviders via a literal relative import when src/providers/fulltext.ts exists', async () => {
    const manifestPath = path.join(tmpDir, 'src', 'providers', 'fulltext.ts')
    fs.writeFileSync(manifestPath, 'export const fulltextProviders = []\n', 'utf8')
    await generateFulltextProviders({ resolver: makeResolver(tmpDir, outputDir), quiet: true })
    const content = fs.readFileSync(path.join(outputDir, FULLTEXT_PROVIDERS_GENERATED_FILE), 'utf8')
    expect(content).toContain("import { fulltextProviders as appFulltextProviders } from '../../src/providers/fulltext'")
    expect(content).toContain('export const fulltextProviders: ReadonlyArray<FulltextProviderRegistration> = appFulltextProviders')
  })

  it('accepts src/providers/fulltext.js as an alternate manifest extension', () => {
    const manifestPath = path.join(tmpDir, 'src', 'providers', 'fulltext.js')
    fs.writeFileSync(manifestPath, 'export const fulltextProviders = []\n', 'utf8')
    expect(findFulltextProviderManifest(tmpDir)).toBe(manifestPath)
    const rendered = renderFulltextProvidersRegistry(outputDir, manifestPath)
    expect(rendered).toContain("from '../../src/providers/fulltext'")
  })

  it('rejects unsupported extensions and duplicate manifests', () => {
    const providerDir = path.join(tmpDir, 'src', 'providers')
    fs.writeFileSync(path.join(providerDir, 'fulltext.mjs'), 'export const fulltextProviders = []\n', 'utf8')
    expect(() => findFulltextProviderManifest(tmpDir)).toThrow(/Unsupported fulltext provider manifest/)

    fs.rmSync(path.join(providerDir, 'fulltext.mjs'))
    fs.writeFileSync(path.join(providerDir, 'fulltext.ts'), 'export const fulltextProviders = []\n', 'utf8')
    fs.writeFileSync(path.join(providerDir, 'fulltext.js'), 'export const fulltextProviders = []\n', 'utf8')
    expect(() => findFulltextProviderManifest(tmpDir)).toThrow(/Multiple fulltext provider manifests/)
  })
})
