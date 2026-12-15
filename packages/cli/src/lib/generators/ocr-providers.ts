import fs from 'node:fs'
import path from 'node:path'
import type { PackageResolver } from '../resolver'
import { calculateStructureChecksum, createGeneratorResult, type GeneratorResult, writeGeneratedFile } from '../utils'

/**
 * App Document OCR provider manifest generator.
 *
 * An app registers npm OCR providers in `<app root>/src/providers/ocr.ts` (or `src/providers/ocr.js`),
 * exporting a named `ocrProviders` array. The generator never executes the manifest — it emits
 * `ocr-providers.generated.ts` with a literal relative import (or an empty array when absent).
 */

export const OCR_PROVIDERS_GENERATED_FILE = 'ocr-providers.generated.ts'
export const OCR_PROVIDERS_CHECKSUM_FILE = 'ocr-providers.generated.checksum'
const OCR_MANIFEST_BASENAME = 'src/providers/ocr'

const SUPPORTED_MANIFEST_EXTENSIONS = ['.ts', '.js'] as const
const UNSUPPORTED_MANIFEST_EXTENSIONS = ['.tsx', '.mts', '.cts', '.mjs', '.cjs'] as const

export interface OcrProvidersOptions {
  resolver: PackageResolver
  quiet?: boolean
}

function manifestPaths(appDir: string, extensions: readonly string[]): string[] {
  return extensions.map((extension) => path.join(appDir, `${OCR_MANIFEST_BASENAME}${extension}`))
}

export function getOcrProviderManifestPaths(appDir: string): string[] {
  return manifestPaths(appDir, [...SUPPORTED_MANIFEST_EXTENSIONS, ...UNSUPPORTED_MANIFEST_EXTENSIONS])
}

function manifestCandidates(appDir: string, extensions: readonly string[]): string[] {
  return manifestPaths(appDir, extensions)
    .filter((candidate) => fs.existsSync(candidate) && fs.statSync(candidate).isFile())
}

export function findOcrProviderManifest(appDir: string): string | null {
  const unsupported = manifestCandidates(appDir, UNSUPPORTED_MANIFEST_EXTENSIONS)
  if (unsupported.length > 0) {
    throw new Error(
      `[internal] Unsupported OCR provider manifest ${unsupported.map((file) => path.relative(appDir, file)).join(', ')}: ` +
        `rename it to ${OCR_MANIFEST_BASENAME}.ts (or ${OCR_MANIFEST_BASENAME}.js).`,
    )
  }
  const supported = manifestCandidates(appDir, SUPPORTED_MANIFEST_EXTENSIONS)
  if (supported.length > 1) {
    throw new Error(
      `[internal] Multiple OCR provider manifests found (${supported.map((file) => path.relative(appDir, file)).join(', ')}): keep exactly one.`,
    )
  }
  return supported[0] ?? null
}

function toImportSpecifier(fromDir: string, manifestFile: string): string {
  const withoutExtension = manifestFile.slice(0, -path.extname(manifestFile).length)
  const relative = path.relative(fromDir, withoutExtension).split(path.sep).join('/')
  return relative.startsWith('.') ? relative : `./${relative}`
}

export function renderOcrProvidersRegistry(outputDir: string, manifestFile: string | null): string {
  const header = `// AUTO-GENERATED — do not edit by hand.
// Source: <app root>/${OCR_MANIFEST_BASENAME}.ts (optional)
// Regenerate with: yarn generate
import type { OcrProviderRegistration } from '@open-mercato/shared/lib/ocr/provider'
`
  if (!manifestFile) {
    return `${header}
export const ocrProviders: ReadonlyArray<OcrProviderRegistration> = []
`
  }
  return `${header}import { ocrProviders as appOcrProviders } from '${toImportSpecifier(outputDir, manifestFile)}'

export const ocrProviders: ReadonlyArray<OcrProviderRegistration> = appOcrProviders
`
}

export async function generateOcrProviders(options: OcrProvidersOptions): Promise<GeneratorResult> {
  const { resolver, quiet } = options
  const result = createGeneratorResult()
  const outputDir = resolver.getOutputDir()
  const appDir = resolver.getAppDir()
  const manifestFile = findOcrProviderManifest(appDir)

  writeGeneratedFile({
    outFile: path.join(outputDir, OCR_PROVIDERS_GENERATED_FILE),
    checksumFile: path.join(outputDir, OCR_PROVIDERS_CHECKSUM_FILE),
    content: renderOcrProvidersRegistry(outputDir, manifestFile),
    structureChecksum: calculateStructureChecksum(
      manifestPaths(appDir, SUPPORTED_MANIFEST_EXTENSIONS),
    ),
    result,
    quiet,
  })

  return result
}
