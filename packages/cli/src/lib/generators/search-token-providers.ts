import fs from 'node:fs'
import path from 'node:path'
import type { PackageResolver } from '../resolver'
import { calculateStructureChecksum, createGeneratorResult, type GeneratorResult, writeGeneratedFile } from '../utils'

/**
 * App search-token provider manifest generator.
 *
 * An app registers npm search-token providers in `<app root>/src/providers/search-token.ts`
 * (or `src/providers/search-token.js`), exporting a named array:
 *
 * ```ts
 * import packageMetadata from '@open-mercato/search-token-provider-postgres/package.json'
 * import { defineSearchTokenProviderRegistration } from '@open-mercato/shared/lib/search/tokenProvider'
 *
 * export const searchTokenProviders = [
 *   defineSearchTokenProviderRegistration({
 *     packageMetadata,
 *     load: () => import('@open-mercato/search-token-provider-postgres').then(({ searchTokenProvider }) => searchTokenProvider),
 *     settings: () => ({}),
 *   }),
 * ]
 * ```
 *
 * The generator only checks that the file exists — it never evaluates it — and writes
 * `search-token-providers.generated.ts`, which re-exports `searchTokenProviders` through a
 * literal relative import (so bundlers and Next build tracing follow it) or exports an empty list
 * when the app has no manifest.
 */

export const SEARCH_TOKEN_PROVIDERS_GENERATED_FILE = 'search-token-providers.generated.ts'
export const SEARCH_TOKEN_PROVIDERS_CHECKSUM_FILE = 'search-token-providers.generated.checksum'
const SEARCH_TOKEN_MANIFEST_BASENAME = 'src/providers/search-token'

const SUPPORTED_MANIFEST_EXTENSIONS = ['.ts', '.js'] as const
const UNSUPPORTED_MANIFEST_EXTENSIONS = ['.tsx', '.mts', '.cts', '.mjs', '.cjs'] as const

export interface SearchTokenProvidersOptions {
  resolver: PackageResolver
  quiet?: boolean
}

function manifestPaths(appDir: string, extensions: readonly string[]): string[] {
  return extensions.map((extension) => path.join(appDir, `${SEARCH_TOKEN_MANIFEST_BASENAME}${extension}`))
}

export function getSearchTokenProviderManifestPaths(appDir: string): string[] {
  return manifestPaths(appDir, [...SUPPORTED_MANIFEST_EXTENSIONS, ...UNSUPPORTED_MANIFEST_EXTENSIONS])
}

function manifestCandidates(appDir: string, extensions: readonly string[]): string[] {
  return manifestPaths(appDir, extensions).filter(
    (candidate) => fs.existsSync(candidate) && fs.statSync(candidate).isFile(),
  )
}

export function findSearchTokenProviderManifest(appDir: string): string | null {
  const unsupported = manifestCandidates(appDir, UNSUPPORTED_MANIFEST_EXTENSIONS)
  if (unsupported.length > 0) {
    throw new Error(
      `[internal] Unsupported search-token provider manifest ${unsupported.map((file) => path.relative(appDir, file)).join(', ')}: ` +
        `rename it to ${SEARCH_TOKEN_MANIFEST_BASENAME}.ts (or ${SEARCH_TOKEN_MANIFEST_BASENAME}.js).`,
    )
  }
  const supported = manifestCandidates(appDir, SUPPORTED_MANIFEST_EXTENSIONS)
  if (supported.length > 1) {
    throw new Error(
      `[internal] Multiple search-token provider manifests found (${supported.map((file) => path.relative(appDir, file)).join(', ')}): keep exactly one.`,
    )
  }
  return supported[0] ?? null
}

function toImportSpecifier(fromDir: string, manifestFile: string): string {
  const withoutExtension = manifestFile.slice(0, -path.extname(manifestFile).length)
  const relative = path.relative(fromDir, withoutExtension).split(path.sep).join('/')
  return relative.startsWith('.') ? relative : `./${relative}`
}

export function renderSearchTokenProvidersRegistry(
  outputDir: string,
  manifestFile: string | null,
): string {
  const header = `// AUTO-GENERATED — do not edit by hand.
// Source: <app root>/${SEARCH_TOKEN_MANIFEST_BASENAME}.ts (optional)
// Regenerate with: yarn generate
import type { SearchTokenProviderRegistration } from '@open-mercato/shared/lib/search/tokenProvider'
`
  if (!manifestFile) {
    return `${header}
export const searchTokenProviders: ReadonlyArray<SearchTokenProviderRegistration> = []
`
  }
  return `${header}import { searchTokenProviders as appSearchTokenProviders } from '${toImportSpecifier(outputDir, manifestFile)}'

export const searchTokenProviders: ReadonlyArray<SearchTokenProviderRegistration> = appSearchTokenProviders
`
}

export async function generateSearchTokenProviders(
  options: SearchTokenProvidersOptions,
): Promise<GeneratorResult> {
  const { resolver, quiet } = options
  const result = createGeneratorResult()
  const outputDir = resolver.getOutputDir()
  const appDir = resolver.getAppDir()
  const manifestFile = findSearchTokenProviderManifest(appDir)

  writeGeneratedFile({
    outFile: path.join(outputDir, SEARCH_TOKEN_PROVIDERS_GENERATED_FILE),
    checksumFile: path.join(outputDir, SEARCH_TOKEN_PROVIDERS_CHECKSUM_FILE),
    content: renderSearchTokenProvidersRegistry(outputDir, manifestFile),
    structureChecksum: calculateStructureChecksum(
      manifestPaths(appDir, SUPPORTED_MANIFEST_EXTENSIONS),
    ),
    result,
    quiet,
  })

  return result
}
