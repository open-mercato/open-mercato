import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { PackageResolver } from '../../resolver'
import {
  VECTOR_PROVIDERS_GENERATED_FILE,
  findVectorProviderManifest,
  generateVectorProviders,
  renderVectorProvidersRegistry,
} from '../vector-providers'

function makeResolver(appDir: string, outputDir: string): PackageResolver {
  return {
    getAppDir: () => appDir,
    getOutputDir: () => outputDir,
  } as unknown as PackageResolver
}

describe('generateVectorProviders', () => {
  let tmpDir: string
  let outputDir: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-vector-providers-gen-'))
    outputDir = path.join(tmpDir, '.mercato', 'generated')
    fs.mkdirSync(path.join(tmpDir, 'src', 'providers'), { recursive: true })
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('emits an empty registry when src/providers/vector.ts is absent', async () => {
    await generateVectorProviders({ resolver: makeResolver(tmpDir, outputDir), quiet: true })
    const content = fs.readFileSync(path.join(outputDir, VECTOR_PROVIDERS_GENERATED_FILE), 'utf8')
    expect(content).toContain("import type { VectorStoreProviderRegistration } from '@open-mercato/search/vector/provider'")
    expect(content).toContain('export const vectorProviders: ReadonlyArray<VectorStoreProviderRegistration> = []')
  })

  it('re-exports app vectorProviders via a literal relative import when src/providers/vector.ts exists', async () => {
    const manifestPath = path.join(tmpDir, 'src', 'providers', 'vector.ts')
    fs.writeFileSync(manifestPath, 'export const vectorProviders = []\n', 'utf8')
    await generateVectorProviders({ resolver: makeResolver(tmpDir, outputDir), quiet: true })
    const content = fs.readFileSync(path.join(outputDir, VECTOR_PROVIDERS_GENERATED_FILE), 'utf8')
    expect(content).toContain("import { vectorProviders as appVectorProviders } from '../../src/providers/vector'")
    expect(content).toContain('export const vectorProviders: ReadonlyArray<VectorStoreProviderRegistration> = appVectorProviders')
  })

  it('accepts src/providers/vector.js as an alternate manifest extension', () => {
    const manifestPath = path.join(tmpDir, 'src', 'providers', 'vector.js')
    fs.writeFileSync(manifestPath, 'export const vectorProviders = []\n', 'utf8')
    expect(findVectorProviderManifest(tmpDir)).toBe(manifestPath)
    const rendered = renderVectorProvidersRegistry(outputDir, manifestPath)
    expect(rendered).toContain("from '../../src/providers/vector'")
  })

  it('rejects unsupported extensions and duplicate manifests', () => {
    const providerDir = path.join(tmpDir, 'src', 'providers')
    fs.writeFileSync(path.join(providerDir, 'vector.mjs'), 'export const vectorProviders = []\n', 'utf8')
    expect(() => findVectorProviderManifest(tmpDir)).toThrow(/Unsupported vector store provider manifest/)

    fs.rmSync(path.join(providerDir, 'vector.mjs'))
    fs.writeFileSync(path.join(providerDir, 'vector.ts'), 'export const vectorProviders = []\n', 'utf8')
    fs.writeFileSync(path.join(providerDir, 'vector.js'), 'export const vectorProviders = []\n', 'utf8')
    expect(() => findVectorProviderManifest(tmpDir)).toThrow(/Multiple vector store provider manifests/)
  })
})
