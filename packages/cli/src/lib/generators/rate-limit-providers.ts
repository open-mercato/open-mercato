import fs from 'node:fs'
import path from 'node:path'
import type { PackageResolver } from '../resolver'
import { calculateStructureChecksum, createGeneratorResult, type GeneratorResult, writeGeneratedFile } from '../utils'

/**
 * App rate-limit provider manifest generator.
 *
 * An app opts into third-party or Enterprise rate-limit providers with
 * `<app root>/src/providers/rate-limit.ts` (or `src/providers/rate-limit.js`).
 * The file must export a named array `rateLimitProviders`.
 *
 * The generator only checks that the file exists — it never evaluates it — and
 * writes `rate-limit-providers.generated.ts`, which re-exports `rateLimitProviders`
 * through a literal relative import (so bundlers and Next build tracing follow it)
 * or, when the app has no manifest, exports an empty list.
 */

export const RATE_LIMIT_PROVIDERS_GENERATED_FILE = 'rate-limit-providers.generated.ts'
export const RATE_LIMIT_PROVIDERS_CHECKSUM_FILE = 'rate-limit-providers.generated.checksum'
const RATE_LIMIT_MANIFEST_BASENAME = 'src/providers/rate-limit'

const SUPPORTED_MANIFEST_EXTENSIONS = ['.ts', '.js'] as const
const UNSUPPORTED_MANIFEST_EXTENSIONS = ['.tsx', '.mts', '.cts', '.mjs', '.cjs'] as const

export interface RateLimitProvidersOptions {
  resolver: PackageResolver
  quiet?: boolean
}

function manifestPaths(appDir: string, extensions: readonly string[]): string[] {
  return extensions.map((extension) => path.join(appDir, `${RATE_LIMIT_MANIFEST_BASENAME}${extension}`))
}

export function getRateLimitProviderManifestPaths(appDir: string): string[] {
  return manifestPaths(appDir, [...SUPPORTED_MANIFEST_EXTENSIONS, ...UNSUPPORTED_MANIFEST_EXTENSIONS])
}

function manifestCandidates(appDir: string, extensions: readonly string[]): string[] {
  return manifestPaths(appDir, extensions)
    .filter((candidate) => fs.existsSync(candidate) && fs.statSync(candidate).isFile())
}

export function findRateLimitProviderManifest(appDir: string): string | null {
  const unsupported = manifestCandidates(appDir, UNSUPPORTED_MANIFEST_EXTENSIONS)
  if (unsupported.length > 0) {
    throw new Error(
      `[internal] Unsupported rate-limit provider manifest ${unsupported.map((file) => path.relative(appDir, file)).join(', ')}: ` +
        `rename it to ${RATE_LIMIT_MANIFEST_BASENAME}.ts (or ${RATE_LIMIT_MANIFEST_BASENAME}.js).`,
    )
  }
  const supported = manifestCandidates(appDir, SUPPORTED_MANIFEST_EXTENSIONS)
  if (supported.length > 1) {
    throw new Error(
      `[internal] Multiple rate-limit provider manifests found (${supported.map((file) => path.relative(appDir, file)).join(', ')}): keep exactly one.`,
    )
  }
  return supported[0] ?? null
}

function toImportSpecifier(fromDir: string, manifestFile: string): string {
  const withoutExtension = manifestFile.slice(0, -path.extname(manifestFile).length)
  const relative = path.relative(fromDir, withoutExtension).split(path.sep).join('/')
  return relative.startsWith('.') ? relative : `./${relative}`
}

export function renderRateLimitProvidersRegistry(outputDir: string, manifestFile: string | null): string {
  const header = `// AUTO-GENERATED — do not edit by hand.
// Source: <app root>/${RATE_LIMIT_MANIFEST_BASENAME}.ts (optional)
// Regenerate with: yarn generate
import type { RateLimitProviderRegistration } from '@open-mercato/shared/lib/ratelimit/provider'
`
  if (!manifestFile) {
    return `${header}
export const rateLimitProviders: RateLimitProviderRegistration[] = []
`
  }
  return `${header}import { rateLimitProviders as appRateLimitProviders } from '${toImportSpecifier(outputDir, manifestFile)}'

export const rateLimitProviders: RateLimitProviderRegistration[] = appRateLimitProviders
`
}

export async function generateRateLimitProviders(options: RateLimitProvidersOptions): Promise<GeneratorResult> {
  const { resolver, quiet } = options
  const result = createGeneratorResult()
  const outputDir = resolver.getOutputDir()
  const appDir = resolver.getAppDir()
  const manifestFile = findRateLimitProviderManifest(appDir)

  writeGeneratedFile({
    outFile: path.join(outputDir, RATE_LIMIT_PROVIDERS_GENERATED_FILE),
    checksumFile: path.join(outputDir, RATE_LIMIT_PROVIDERS_CHECKSUM_FILE),
    content: renderRateLimitProvidersRegistry(outputDir, manifestFile),
    structureChecksum: calculateStructureChecksum(
      manifestPaths(appDir, SUPPORTED_MANIFEST_EXTENSIONS),
    ),
    result,
    quiet,
  })

  return result
}
