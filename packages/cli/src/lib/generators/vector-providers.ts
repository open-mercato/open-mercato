import fs from 'node:fs'
import path from 'node:path'
import type { PackageResolver } from '../resolver'
import { calculateStructureChecksum, createGeneratorResult, type GeneratorResult, writeGeneratedFile } from '../utils'

/**
 * App vector store provider manifest generator.
 *
 * An app registers npm vector store providers in `<app root>/src/providers/vector.ts`
 * (or `src/providers/vector.js`), exporting a named array `vectorProviders`.
 *
 * The generator only checks that the file exists — it never evaluates it — and writes
 * `vector-providers.generated.ts`, which re-exports `vectorProviders` through a
 * literal relative import (so bundlers and Next build tracing follow it) or exports an empty list
 * when the app has no manifest.
 */

export const VECTOR_PROVIDERS_GENERATED_FILE = 'vector-providers.generated.ts'
export const VECTOR_PROVIDERS_CHECKSUM_FILE = 'vector-providers.generated.checksum'
const VECTOR_MANIFEST_BASENAME = 'src/providers/vector'

const SUPPORTED_MANIFEST_EXTENSIONS = ['.ts', '.js'] as const
const UNSUPPORTED_MANIFEST_EXTENSIONS = ['.tsx', '.mts', '.cts', '.mjs', '.cjs'] as const

export interface VectorProvidersOptions {
  resolver: PackageResolver
  quiet?: boolean
}

function manifestPaths(appDir: string, extensions: readonly string[]): string[] {
  return extensions.map((extension) => path.join(appDir, `${VECTOR_MANIFEST_BASENAME}${extension}`))
}

export function getVectorProviderManifestPaths(appDir: string): string[] {
  return manifestPaths(appDir, [...SUPPORTED_MANIFEST_EXTENSIONS, ...UNSUPPORTED_MANIFEST_EXTENSIONS])
}

function manifestCandidates(appDir: string, extensions: readonly string[]): string[] {
  return manifestPaths(appDir, extensions).filter(
    (candidate) => fs.existsSync(candidate) && fs.statSync(candidate).isFile(),
  )
}

export function findVectorProviderManifest(appDir: string): string | null {
  const unsupported = manifestCandidates(appDir, UNSUPPORTED_MANIFEST_EXTENSIONS)
  if (unsupported.length > 0) {
    throw new Error(
      `[internal] Unsupported vector store provider manifest ${unsupported.map((file) => path.relative(appDir, file)).join(', ')}: ` +
        `rename it to ${VECTOR_MANIFEST_BASENAME}.ts (or ${VECTOR_MANIFEST_BASENAME}.js).`,
    )
  }
  const supported = manifestCandidates(appDir, SUPPORTED_MANIFEST_EXTENSIONS)
  if (supported.length > 1) {
    throw new Error(
      `[internal] Multiple vector store provider manifests found (${supported.map((file) => path.relative(appDir, file)).join(', ')}): keep exactly one.`,
    )
  }
  return supported[0] ?? null
}

function toImportSpecifier(fromDir: string, manifestFile: string): string {
  const withoutExtension = manifestFile.slice(0, -path.extname(manifestFile).length)
  const relative = path.relative(fromDir, withoutExtension).split(path.sep).join('/')
  return relative.startsWith('.') ? relative : `./${relative}`
}

export function renderVectorProvidersRegistry(
  outputDir: string,
  manifestFile: string | null,
): string {
  const header = `// AUTO-GENERATED — do not edit by hand.
// Source: <app root>/${VECTOR_MANIFEST_BASENAME}.ts (optional)
// Regenerate with: yarn generate
import type { VectorStoreProviderRegistration } from '@open-mercato/search/vector/provider'
`
  if (!manifestFile) {
    return `${header}
export const vectorProviders: ReadonlyArray<VectorStoreProviderRegistration> = []
`
  }
  return `${header}import { vectorProviders as appVectorProviders } from '${toImportSpecifier(outputDir, manifestFile)}'

export const vectorProviders: ReadonlyArray<VectorStoreProviderRegistration> = appVectorProviders
`
}

export async function generateVectorProviders(
  options: VectorProvidersOptions,
): Promise<GeneratorResult> {
  const { resolver, quiet } = options
  const result = createGeneratorResult()
  const outputDir = resolver.getOutputDir()
  const appDir = resolver.getAppDir()
  const manifestFile = findVectorProviderManifest(appDir)

  writeGeneratedFile({
    outFile: path.join(outputDir, VECTOR_PROVIDERS_GENERATED_FILE),
    checksumFile: path.join(outputDir, VECTOR_PROVIDERS_CHECKSUM_FILE),
    content: renderVectorProvidersRegistry(outputDir, manifestFile),
    structureChecksum: calculateStructureChecksum(
      manifestPaths(appDir, SUPPORTED_MANIFEST_EXTENSIONS),
    ),
    result,
    quiet,
  })

  return result
}
