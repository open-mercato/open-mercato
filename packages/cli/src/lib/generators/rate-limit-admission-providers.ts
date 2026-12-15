import fs from 'node:fs'
import path from 'node:path'
import type { PackageResolver } from '../resolver'
import { calculateStructureChecksum, createGeneratorResult, type GeneratorResult, writeGeneratedFile } from '../utils'

/**
 * App rate-limit admission provider manifest generator.
 *
 * An app registers optional regional/edge admission providers (for example
 * `@open-mercato/enterprise-rate-limit-vercel-firewall`) in
 * `<app root>/src/providers/rate-limit-admission.ts` (or `.js`), exporting a named array:
 *
 * ```ts
 * import type { RateLimitAdmissionProviderRegistration } from '@open-mercato/shared/lib/ratelimit/admission'
 *
 * export const rateLimitAdmissionProviders: ReadonlyArray<RateLimitAdmissionProviderRegistration> = []
 * ```
 *
 * The generator only checks that the file exists — it never evaluates it — and writes
 * `rate-limit-admission-providers.generated.ts`, re-exporting `rateLimitAdmissionProviders`
 * through a literal relative import so bundlers and standalone traces include it, or exporting
 * an empty array when the app has no manifest.
 */

export const RATE_LIMIT_ADMISSION_PROVIDERS_GENERATED_FILE = 'rate-limit-admission-providers.generated.ts'
export const RATE_LIMIT_ADMISSION_PROVIDERS_CHECKSUM_FILE = 'rate-limit-admission-providers.generated.checksum'
const RATE_LIMIT_ADMISSION_MANIFEST_BASENAME = 'src/providers/rate-limit-admission'

const SUPPORTED_MANIFEST_EXTENSIONS = ['.ts', '.js'] as const
const UNSUPPORTED_MANIFEST_EXTENSIONS = ['.tsx', '.mts', '.cts', '.mjs', '.cjs'] as const

export interface RateLimitAdmissionProvidersOptions {
  resolver: PackageResolver
  quiet?: boolean
}

function manifestPaths(appDir: string, extensions: readonly string[]): string[] {
  return extensions.map((extension) => path.join(appDir, `${RATE_LIMIT_ADMISSION_MANIFEST_BASENAME}${extension}`))
}

export function getRateLimitAdmissionProviderManifestPaths(appDir: string): string[] {
  return manifestPaths(appDir, [...SUPPORTED_MANIFEST_EXTENSIONS, ...UNSUPPORTED_MANIFEST_EXTENSIONS])
}

function manifestCandidates(appDir: string, extensions: readonly string[]): string[] {
  return manifestPaths(appDir, extensions).filter(
    (candidate) => fs.existsSync(candidate) && fs.statSync(candidate).isFile(),
  )
}

export function findRateLimitAdmissionProviderManifest(appDir: string): string | null {
  const unsupported = manifestCandidates(appDir, UNSUPPORTED_MANIFEST_EXTENSIONS)
  if (unsupported.length > 0) {
    throw new Error(
      `[internal] Unsupported rate-limit admission provider manifest ${unsupported.map((file) => path.relative(appDir, file)).join(', ')}: ` +
        `rename it to ${RATE_LIMIT_ADMISSION_MANIFEST_BASENAME}.ts (or ${RATE_LIMIT_ADMISSION_MANIFEST_BASENAME}.js).`,
    )
  }
  const supported = manifestCandidates(appDir, SUPPORTED_MANIFEST_EXTENSIONS)
  if (supported.length > 1) {
    throw new Error(
      `[internal] Multiple rate-limit admission provider manifests found (${supported.map((file) => path.relative(appDir, file)).join(', ')}): keep exactly one.`,
    )
  }
  return supported[0] ?? null
}

function toImportSpecifier(fromDir: string, manifestFile: string): string {
  const withoutExtension = manifestFile.slice(0, -path.extname(manifestFile).length)
  const relative = path.relative(fromDir, withoutExtension).split(path.sep).join('/')
  return relative.startsWith('.') ? relative : `./${relative}`
}

export function renderRateLimitAdmissionProvidersRegistry(
  outputDir: string,
  manifestFile: string | null,
): string {
  const header = `// AUTO-GENERATED — do not edit by hand.
// Source: <app root>/${RATE_LIMIT_ADMISSION_MANIFEST_BASENAME}.ts (optional)
// Regenerate with: yarn generate
import type { RateLimitAdmissionProviderRegistration } from '@open-mercato/shared/lib/ratelimit/admission'
`
  if (!manifestFile) {
    return `${header}
export const rateLimitAdmissionProviders: ReadonlyArray<RateLimitAdmissionProviderRegistration> = []
`
  }
  return `${header}import { rateLimitAdmissionProviders as appRateLimitAdmissionProviders } from '${toImportSpecifier(outputDir, manifestFile)}'

export const rateLimitAdmissionProviders: ReadonlyArray<RateLimitAdmissionProviderRegistration> = appRateLimitAdmissionProviders
`
}

export async function generateRateLimitAdmissionProviders(
  options: RateLimitAdmissionProvidersOptions,
): Promise<GeneratorResult> {
  const { resolver, quiet } = options
  const result = createGeneratorResult()
  const outputDir = resolver.getOutputDir()
  const appDir = resolver.getAppDir()
  const manifestFile = findRateLimitAdmissionProviderManifest(appDir)

  writeGeneratedFile({
    outFile: path.join(outputDir, RATE_LIMIT_ADMISSION_PROVIDERS_GENERATED_FILE),
    checksumFile: path.join(outputDir, RATE_LIMIT_ADMISSION_PROVIDERS_CHECKSUM_FILE),
    content: renderRateLimitAdmissionProvidersRegistry(outputDir, manifestFile),
    structureChecksum: calculateStructureChecksum(
      manifestPaths(appDir, SUPPORTED_MANIFEST_EXTENSIONS),
    ),
    result,
    quiet,
  })

  return result
}
