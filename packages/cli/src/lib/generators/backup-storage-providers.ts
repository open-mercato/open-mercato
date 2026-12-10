import fs from 'node:fs'
import path from 'node:path'
import type { PackageResolver } from '../resolver'
import { calculateStructureChecksum, createGeneratorResult, type GeneratorResult, writeGeneratedFile } from '../utils'

/**
 * App Backup Storage provider manifest generator.
 *
 * An app registers Enterprise/custom backup storage drivers in `<app root>/src/providers/backup-storage.ts`
 * (or `src/providers/backup-storage.js`), exporting a named array:
 *
 * ```ts
 * import packageMetadata from '@open-mercato/enterprise-backup-storage-cloudflare-r2/package.json'
 * import { defineBackupStorageProviderRegistration } from '@open-mercato/shared/lib/backups/storage-driver'
 *
 * export const backupStorageProviders = [
 *   defineBackupStorageProviderRegistration({
 *     packageMetadata,
 *     load: () => import('@open-mercato/enterprise-backup-storage-cloudflare-r2').then((mod) => mod.default),
 *     settings: (env) => ...,
 *   }),
 * ]
 * ```
 *
 * The generator only checks that the file exists — it never evaluates it — and writes
 * `backup-storage-providers.generated.ts`, which re-exports `backupStorageProviders` through a
 * literal relative import (so bundlers and Next build tracing follow it) or exports an empty list
 * when the app has no manifest.
 */

export const BACKUP_STORAGE_PROVIDERS_GENERATED_FILE = 'backup-storage-providers.generated.ts'
export const BACKUP_STORAGE_PROVIDERS_CHECKSUM_FILE = 'backup-storage-providers.generated.checksum'
const BACKUP_STORAGE_MANIFEST_BASENAME = 'src/providers/backup-storage'

const SUPPORTED_MANIFEST_EXTENSIONS = ['.ts', '.js'] as const
const UNSUPPORTED_MANIFEST_EXTENSIONS = ['.tsx', '.mts', '.cts', '.mjs', '.cjs'] as const

export interface BackupStorageProvidersOptions {
  resolver: PackageResolver
  quiet?: boolean
}

function manifestPaths(appDir: string, extensions: readonly string[]): string[] {
  return extensions.map((extension) => path.join(appDir, `${BACKUP_STORAGE_MANIFEST_BASENAME}${extension}`))
}

export function getBackupStorageProviderManifestPaths(appDir: string): string[] {
  return manifestPaths(appDir, [...SUPPORTED_MANIFEST_EXTENSIONS, ...UNSUPPORTED_MANIFEST_EXTENSIONS])
}

function manifestCandidates(appDir: string, extensions: readonly string[]): string[] {
  return manifestPaths(appDir, extensions).filter(
    (candidate) => fs.existsSync(candidate) && fs.statSync(candidate).isFile(),
  )
}

export function findBackupStorageProviderManifest(appDir: string): string | null {
  const unsupported = manifestCandidates(appDir, UNSUPPORTED_MANIFEST_EXTENSIONS)
  if (unsupported.length > 0) {
    throw new Error(
      `[internal] Unsupported backup storage provider manifest ${unsupported.map((file) => path.relative(appDir, file)).join(', ')}: ` +
        `rename it to ${BACKUP_STORAGE_MANIFEST_BASENAME}.ts (or ${BACKUP_STORAGE_MANIFEST_BASENAME}.js).`,
    )
  }
  const supported = manifestCandidates(appDir, SUPPORTED_MANIFEST_EXTENSIONS)
  if (supported.length > 1) {
    throw new Error(
      `[internal] Multiple backup storage provider manifests found (${supported.map((file) => path.relative(appDir, file)).join(', ')}): keep exactly one.`,
    )
  }
  return supported[0] ?? null
}

function toImportSpecifier(fromDir: string, manifestFile: string): string {
  const withoutExtension = manifestFile.slice(0, -path.extname(manifestFile).length)
  const relative = path.relative(fromDir, withoutExtension).split(path.sep).join('/')
  return relative.startsWith('.') ? relative : `./${relative}`
}

export function renderBackupStorageProvidersRegistry(
  outputDir: string,
  manifestFile: string | null,
): string {
  const header = `// AUTO-GENERATED — do not edit by hand.
// Source: <app root>/${BACKUP_STORAGE_MANIFEST_BASENAME}.ts (optional)
// Regenerate with: yarn generate
import type { BackupStorageProviderRegistration } from '@open-mercato/shared/lib/backups/storage-driver'
`
  if (!manifestFile) {
    return `${header}
export const backupStorageProviders: ReadonlyArray<BackupStorageProviderRegistration> = []
`
  }
  return `${header}import { backupStorageProviders as appBackupStorageProviders } from '${toImportSpecifier(outputDir, manifestFile)}'

export const backupStorageProviders: ReadonlyArray<BackupStorageProviderRegistration> = appBackupStorageProviders
`
}

export async function generateBackupStorageProviders(
  options: BackupStorageProvidersOptions,
): Promise<GeneratorResult> {
  const { resolver, quiet } = options
  const result = createGeneratorResult()
  const outputDir = resolver.getOutputDir()
  const appDir = resolver.getAppDir()
  const manifestFile = findBackupStorageProviderManifest(appDir)

  writeGeneratedFile({
    outFile: path.join(outputDir, BACKUP_STORAGE_PROVIDERS_GENERATED_FILE),
    checksumFile: path.join(outputDir, BACKUP_STORAGE_PROVIDERS_CHECKSUM_FILE),
    content: renderBackupStorageProvidersRegistry(outputDir, manifestFile),
    structureChecksum: calculateStructureChecksum(
      manifestPaths(appDir, SUPPORTED_MANIFEST_EXTENSIONS),
    ),
    result,
    quiet,
  })

  return result
}
