import fs from 'node:fs'
import path from 'node:path'
import type { PackageResolver } from '../resolver'
import { calculateStructureChecksum, createGeneratorResult, type GeneratorResult, writeGeneratedFile } from '../utils'

/**
 * App KMS driver manifest generator.
 *
 * An app registers npm KMS drivers with `<app root>/src/providers/kms.ts` (or
 * `src/providers/kms.js`), exporting a named array:
 *
 * ```ts
 * import packageMetadata from '@acme/kms-driver/package.json'
 * import { defineKmsDriverRegistration } from '@open-mercato/shared/lib/encryption/kms-driver'
 *
 * export const kmsDrivers = [
 *   defineKmsDriverRegistration({
 *     packageMetadata,
 *     load: () => import('@acme/kms-driver').then((mod) => mod.kmsDriver),
 *     settings: () => ({}),
 *   }),
 * ]
 * ```
 *
 * The generator only checks that the file exists — it never evaluates it — and
 * writes `kms-drivers.generated.ts`, which re-exports `kmsDrivers` through a
 * literal relative import (so bundlers and Next build tracing follow it) or, when
 * the app has no manifest, exports an empty list.
 */

export const KMS_DRIVERS_GENERATED_FILE = 'kms-drivers.generated.ts'
export const KMS_DRIVERS_CHECKSUM_FILE = 'kms-drivers.generated.checksum'
const KMS_MANIFEST_BASENAME = 'src/providers/kms'

const SUPPORTED_MANIFEST_EXTENSIONS = ['.ts', '.js'] as const
const UNSUPPORTED_MANIFEST_EXTENSIONS = ['.tsx', '.mts', '.cts', '.mjs', '.cjs'] as const

export interface KmsDriversOptions {
  resolver: PackageResolver
  quiet?: boolean
}

function manifestPaths(appDir: string, extensions: readonly string[]): string[] {
  return extensions.map((extension) => path.join(appDir, `${KMS_MANIFEST_BASENAME}${extension}`))
}

export function getKmsDriverManifestPaths(appDir: string): string[] {
  return manifestPaths(appDir, [...SUPPORTED_MANIFEST_EXTENSIONS, ...UNSUPPORTED_MANIFEST_EXTENSIONS])
}

function manifestCandidates(appDir: string, extensions: readonly string[]): string[] {
  return manifestPaths(appDir, extensions)
    .filter((candidate) => fs.existsSync(candidate) && fs.statSync(candidate).isFile())
}

export function findKmsDriverManifest(appDir: string): string | null {
  const unsupported = manifestCandidates(appDir, UNSUPPORTED_MANIFEST_EXTENSIONS)
  if (unsupported.length > 0) {
    throw new Error(
      `[internal] Unsupported KMS driver manifest ${unsupported.map((file) => path.relative(appDir, file)).join(', ')}: ` +
        `rename it to ${KMS_MANIFEST_BASENAME}.ts (or ${KMS_MANIFEST_BASENAME}.js).`,
    )
  }
  const supported = manifestCandidates(appDir, SUPPORTED_MANIFEST_EXTENSIONS)
  if (supported.length > 1) {
    throw new Error(
      `[internal] Multiple KMS driver manifests found (${supported.map((file) => path.relative(appDir, file)).join(', ')}): keep exactly one.`,
    )
  }
  return supported[0] ?? null
}

function toImportSpecifier(fromDir: string, manifestFile: string): string {
  const withoutExtension = manifestFile.slice(0, -path.extname(manifestFile).length)
  const relative = path.relative(fromDir, withoutExtension).split(path.sep).join('/')
  return relative.startsWith('.') ? relative : `./${relative}`
}

export function renderKmsDriversRegistry(outputDir: string, manifestFile: string | null): string {
  const header = `// AUTO-GENERATED — do not edit by hand.
// Source: <app root>/${KMS_MANIFEST_BASENAME}.ts (optional)
// Regenerate with: yarn generate
import type { KmsDriverRegistration, KmsMaintenanceProfile } from '@open-mercato/shared/lib/encryption/kms-driver'
`
  if (!manifestFile) {
    return `${header}
export const kmsDrivers: ReadonlyArray<KmsDriverRegistration> = []
export const kmsMaintenanceProfiles: Readonly<Record<string, KmsMaintenanceProfile>> = {}
`
  }
  return `${header}import * as appKmsManifest from '${toImportSpecifier(outputDir, manifestFile)}'

export const kmsDrivers: ReadonlyArray<KmsDriverRegistration> = appKmsManifest.kmsDrivers
export const kmsMaintenanceProfiles: Readonly<Record<string, KmsMaintenanceProfile>> =
  'kmsMaintenanceProfiles' in appKmsManifest && appKmsManifest.kmsMaintenanceProfiles
    ? (appKmsManifest.kmsMaintenanceProfiles as Readonly<Record<string, KmsMaintenanceProfile>>)
    : {}
`
}

export async function generateKmsDrivers(options: KmsDriversOptions): Promise<GeneratorResult> {
  const { resolver, quiet } = options
  const result = createGeneratorResult()
  const outputDir = resolver.getOutputDir()
  const appDir = resolver.getAppDir()
  const manifestFile = findKmsDriverManifest(appDir)

  writeGeneratedFile({
    outFile: path.join(outputDir, KMS_DRIVERS_GENERATED_FILE),
    checksumFile: path.join(outputDir, KMS_DRIVERS_CHECKSUM_FILE),
    content: renderKmsDriversRegistry(outputDir, manifestFile),
    structureChecksum: calculateStructureChecksum(
      manifestPaths(appDir, SUPPORTED_MANIFEST_EXTENSIONS),
    ),
    result,
    quiet,
  })

  return result
}
