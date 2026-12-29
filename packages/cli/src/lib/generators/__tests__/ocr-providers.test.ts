import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { PackageResolver } from '../../resolver'
import {
  OCR_PROVIDERS_GENERATED_FILE,
  generateOcrProviders,
} from '../ocr-providers'

let appDir: string
let outputDir: string

function createMockResolver(): PackageResolver {
  return {
    getAppDir: () => appDir,
    getOutputDir: () => outputDir,
  } as unknown as PackageResolver
}

function readGenerated(): string {
  return fs.readFileSync(path.join(outputDir, OCR_PROVIDERS_GENERATED_FILE), 'utf8')
}

beforeEach(() => {
  appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-ocr-providers-'))
  outputDir = path.join(appDir, '.mercato', 'generated')
  fs.mkdirSync(path.join(appDir, 'src', 'providers'), { recursive: true })
})

afterEach(() => {
  fs.rmSync(appDir, { recursive: true, force: true })
})

describe('generateOcrProviders', () => {
  it('writes an empty registry when no src/providers/ocr manifest exists', async () => {
    const result = await generateOcrProviders({ resolver: createMockResolver(), quiet: true })
    expect(result.filesWritten).toHaveLength(1)
    expect(readGenerated()).toContain('export const ocrProviders: ReadonlyArray<OcrProviderRegistration> = []')
  })

  it('re-exports ocrProviders via a literal relative import when src/providers/ocr.ts exists', async () => {
    fs.writeFileSync(path.join(appDir, 'src/providers/ocr.ts'), 'export const ocrProviders = []\n')
    await generateOcrProviders({ resolver: createMockResolver(), quiet: true })
    const content = readGenerated()
    expect(content).toContain("import { ocrProviders as appOcrProviders } from '../../src/providers/ocr'")
    expect(content).toContain('export const ocrProviders: ReadonlyArray<OcrProviderRegistration> = appOcrProviders')
  })

  it('rejects unsupported extensions and duplicate manifests', async () => {
    fs.writeFileSync(path.join(appDir, 'src/providers/ocr.mjs'), 'export const ocrProviders = []\n')
    await expect(generateOcrProviders({ resolver: createMockResolver(), quiet: true })).rejects.toThrow(/Unsupported/)

    fs.rmSync(path.join(appDir, 'src/providers/ocr.mjs'))
    fs.writeFileSync(path.join(appDir, 'src/providers/ocr.ts'), 'export const ocrProviders = []\n')
    fs.writeFileSync(path.join(appDir, 'src/providers/ocr.js'), 'export const ocrProviders = []\n')
    await expect(generateOcrProviders({ resolver: createMockResolver(), quiet: true })).rejects.toThrow(/Multiple/)
  })
})
