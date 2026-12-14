import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import ts from 'typescript-js'
import type { PackageResolver } from '../resolver'
import {
  validateStorageDriverPackageMetadata,
  type StorageCapabilities,
  type StorageCredentialMode,
  type StorageEdition,
  type StorageMode,
} from '@open-mercato/shared/lib/storage/storage-driver'
import { calculateStructureChecksum, createGeneratorResult, type GeneratorResult, writeGeneratedFile } from '../utils'

/**
 * App Storage Provider manifest generator.
 *
 * An app registers OSS, Enterprise, or custom storage drivers in `<app root>/src/providers/storage.ts`
 * (or `src/providers/storage.js`), exporting `storageProviders` and optional `retiredStorageProviderKeys`:
 *
 * ```ts
 * import localPackageMetadata from '@open-mercato/storage-provider-local/package.json'
 * import { defineStorageProviderRegistration } from '@open-mercato/shared/lib/storage/storage-driver'
 *
 * export const storageProviders = [
 *   defineStorageProviderRegistration({
 *     packageMetadata: localPackageMetadata,
 *     load: () => import('@open-mercato/storage-provider-local').then((mod) => mod.default),
 *     settings: (env = process.env) => ({ ... }),
 *   }),
 * ]
 * ```
 *
 * The generator only checks that the file exists — it never evaluates it — and writes
 * `storage-providers.generated.ts`, which re-exports `storageProviders` and `retiredStorageProviderKeys`
 * through a literal relative import (so bundlers and Next build tracing follow it) or exports empty arrays
 * when the app has no manifest.
 */

export const STORAGE_PROVIDERS_GENERATED_FILE = 'storage-providers.generated.ts'
export const STORAGE_PROVIDERS_CHECKSUM_FILE = 'storage-providers.generated.checksum'
const STORAGE_MANIFEST_BASENAME = 'src/providers/storage'

const SUPPORTED_MANIFEST_EXTENSIONS = ['.ts', '.js'] as const
const UNSUPPORTED_MANIFEST_EXTENSIONS = ['.tsx', '.mts', '.cts', '.mjs', '.cjs'] as const

export interface StorageProvidersOptions {
  resolver: PackageResolver
  quiet?: boolean
}

export interface StaticStorageProviderFact {
  readonly id: string
  readonly driverKey: string
  readonly packageName: string
  readonly mode: StorageMode
  readonly edition: StorageEdition
  readonly capabilities: StorageCapabilities
  readonly credentialModes: readonly StorageCredentialMode[]
}

function manifestPaths(appDir: string, extensions: readonly string[]): string[] {
  return extensions.map((extension) => path.join(appDir, `${STORAGE_MANIFEST_BASENAME}${extension}`))
}

export function getStorageProviderManifestPaths(appDir: string): string[] {
  return manifestPaths(appDir, [...SUPPORTED_MANIFEST_EXTENSIONS, ...UNSUPPORTED_MANIFEST_EXTENSIONS])
}

function manifestCandidates(appDir: string, extensions: readonly string[]): string[] {
  return manifestPaths(appDir, extensions).filter(
    (candidate) => fs.existsSync(candidate) && fs.statSync(candidate).isFile(),
  )
}

export function findStorageProviderManifest(appDir: string): string | null {
  const unsupported = manifestCandidates(appDir, UNSUPPORTED_MANIFEST_EXTENSIONS)
  if (unsupported.length > 0) {
    throw new Error(
      `[internal] Unsupported storage provider manifest ${unsupported.map((file) => path.relative(appDir, file)).join(', ')}: ` +
        `rename it to ${STORAGE_MANIFEST_BASENAME}.ts (or ${STORAGE_MANIFEST_BASENAME}.js).`,
    )
  }
  const supported = manifestCandidates(appDir, SUPPORTED_MANIFEST_EXTENSIONS)
  if (supported.length > 1) {
    throw new Error(
      `[internal] Multiple storage provider manifests found (${supported.map((file) => path.relative(appDir, file)).join(', ')}): keep exactly one.`,
    )
  }
  return supported[0] ?? null
}

function toImportSpecifier(fromDir: string, manifestFile: string): string {
  const withoutExtension = manifestFile.slice(0, -path.extname(manifestFile).length)
  const relative = path.relative(fromDir, withoutExtension).split(path.sep).join('/')
  return relative.startsWith('.') ? relative : `./${relative}`
}

export function renderStorageProvidersRegistry(
  outputDir: string,
  manifestFile: string | null,
): string {
  const header = `// AUTO-GENERATED — do not edit by hand.
// Source: <app root>/${STORAGE_MANIFEST_BASENAME}.ts (optional)
// Regenerate with: yarn generate
import type { StorageProviderRegistration } from '@open-mercato/shared/lib/storage/storage-driver'
`
  if (!manifestFile) {
    return `${header}
export const storageProviders: ReadonlyArray<StorageProviderRegistration> = []
export const retiredStorageProviderKeys: ReadonlyArray<string> = []
`
  }
  return `${header}import * as appStorageManifest from '${toImportSpecifier(outputDir, manifestFile)}'

export const storageProviders: ReadonlyArray<StorageProviderRegistration> =
  Array.isArray((appStorageManifest as { storageProviders?: unknown }).storageProviders)
    ? (appStorageManifest as { storageProviders: ReadonlyArray<StorageProviderRegistration> }).storageProviders
    : []

export const retiredStorageProviderKeys: ReadonlyArray<string> =
  Array.isArray((appStorageManifest as { retiredStorageProviderKeys?: unknown }).retiredStorageProviderKeys)
    ? (appStorageManifest as { retiredStorageProviderKeys: ReadonlyArray<string> }).retiredStorageProviderKeys
    : []
`
}

/**
 * Statically extracts sanitized `openMercato.storageDriver` metadata from package.json
 * imports in `<appDir>/src/providers/storage.{ts,js}` without evaluating runtime code
 * or reading environment variables. Used by module-facts for agent discoverability.
 */
export function extractStaticStorageProviderFacts(appDir: string): StaticStorageProviderFact[] {
  const manifestFile = findStorageProviderManifest(appDir)
  if (!manifestFile) return []

  const sourceText = fs.readFileSync(manifestFile, 'utf8')
  const sourceFile = ts.createSourceFile(manifestFile, sourceText, ts.ScriptTarget.Latest, true)
  const specifiers: string[] = []
  for (const statement of sourceFile.statements) {
    if (
      ts.isImportDeclaration(statement) &&
      !statement.importClause?.isTypeOnly &&
      ts.isStringLiteralLike(statement.moduleSpecifier)
    ) {
      const specifier = statement.moduleSpecifier.text.trim()
      if (specifier.endsWith('/package.json') || specifier === './package.json') {
        specifiers.push(specifier)
      }
    }
  }
  if (specifiers.length === 0) return []

  const appPkgJson = path.join(appDir, 'package.json')
  const requireFromApp = createRequire(fs.existsSync(appPkgJson) ? appPkgJson : manifestFile)
  const facts: StaticStorageProviderFact[] = []
  const seenIds = new Set<string>()

  for (const specifier of specifiers) {
    let resolvedPath: string | null = null
    if (specifier.startsWith('.')) {
      const candidate = path.resolve(path.dirname(manifestFile), specifier)
      if (fs.existsSync(candidate)) resolvedPath = candidate
    } else {
      try {
        resolvedPath = requireFromApp.resolve(specifier)
      } catch {
        resolvedPath = null
      }
    }
    if (!resolvedPath) continue
    try {
      const rawJson = JSON.parse(fs.readFileSync(resolvedPath, 'utf8')) as unknown
      const validated = validateStorageDriverPackageMetadata(rawJson)
      if (seenIds.has(validated.driver.id)) continue
      seenIds.add(validated.driver.id)
      facts.push({
        id: validated.driver.id,
        driverKey: validated.driver.driverKey,
        packageName: validated.packageName,
        mode: validated.driver.mode,
        edition: validated.driver.edition,
        capabilities: validated.driver.capabilities,
        credentialModes: validated.driver.credentialModes,
      })
    } catch {
      // Skip non-storage package.json imports cleanly
    }
  }

  return facts.sort((a, b) => a.driverKey.localeCompare(b.driverKey))
}

export async function generateStorageProviders(
  options: StorageProvidersOptions,
): Promise<GeneratorResult> {
  const { resolver, quiet } = options
  const result = createGeneratorResult()
  const outputDir = resolver.getOutputDir()
  const appDir = resolver.getAppDir()
  const manifestFile = findStorageProviderManifest(appDir)

  writeGeneratedFile({
    outFile: path.join(outputDir, STORAGE_PROVIDERS_GENERATED_FILE),
    checksumFile: path.join(outputDir, STORAGE_PROVIDERS_CHECKSUM_FILE),
    content: renderStorageProvidersRegistry(outputDir, manifestFile),
    structureChecksum: calculateStructureChecksum(
      manifestPaths(appDir, SUPPORTED_MANIFEST_EXTENSIONS),
    ),
    result,
    quiet,
  })

  return result
}
