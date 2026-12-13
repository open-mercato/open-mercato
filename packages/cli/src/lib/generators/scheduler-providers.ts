import fs from 'node:fs'
import path from 'node:path'
import type { PackageResolver } from '../resolver'
import { calculateStructureChecksum, createGeneratorResult, type GeneratorResult, writeGeneratedFile } from '../utils'

/**
 * App scheduler trigger provider manifest generator.
 *
 * An app registers npm scheduler trigger providers in `<app root>/src/providers/scheduler.ts`
 * (or `src/providers/scheduler.js`), exporting a named array `schedulerProviders`.
 *
 * The generator only checks that the file exists — it never evaluates it — and writes
 * `scheduler-providers.generated.ts`, which re-exports `schedulerProviders` through a
 * literal relative import (so bundlers and Next build tracing follow it) or exports an empty list
 * when the app has no manifest.
 */

export const SCHEDULER_PROVIDERS_GENERATED_FILE = 'scheduler-providers.generated.ts'
export const SCHEDULER_PROVIDERS_CHECKSUM_FILE = 'scheduler-providers.generated.checksum'
const SCHEDULER_MANIFEST_BASENAME = 'src/providers/scheduler'

const SUPPORTED_MANIFEST_EXTENSIONS = ['.ts', '.js'] as const
const UNSUPPORTED_MANIFEST_EXTENSIONS = ['.tsx', '.mts', '.cts', '.mjs', '.cjs'] as const

export interface SchedulerProvidersOptions {
  resolver: PackageResolver
  quiet?: boolean
}

function manifestPaths(appDir: string, extensions: readonly string[]): string[] {
  return extensions.map((extension) => path.join(appDir, `${SCHEDULER_MANIFEST_BASENAME}${extension}`))
}

export function getSchedulerProviderManifestPaths(appDir: string): string[] {
  return manifestPaths(appDir, [...SUPPORTED_MANIFEST_EXTENSIONS, ...UNSUPPORTED_MANIFEST_EXTENSIONS])
}

function manifestCandidates(appDir: string, extensions: readonly string[]): string[] {
  return manifestPaths(appDir, extensions).filter(
    (candidate) => fs.existsSync(candidate) && fs.statSync(candidate).isFile(),
  )
}

export function findSchedulerProviderManifest(appDir: string): string | null {
  const unsupported = manifestCandidates(appDir, UNSUPPORTED_MANIFEST_EXTENSIONS)
  if (unsupported.length > 0) {
    throw new Error(
      `[internal] Unsupported scheduler trigger provider manifest ${unsupported.map((file) => path.relative(appDir, file)).join(', ')}: ` +
        `rename it to ${SCHEDULER_MANIFEST_BASENAME}.ts (or ${SCHEDULER_MANIFEST_BASENAME}.js).`,
    )
  }
  const supported = manifestCandidates(appDir, SUPPORTED_MANIFEST_EXTENSIONS)
  if (supported.length > 1) {
    throw new Error(
      `[internal] Multiple scheduler trigger provider manifests found (${supported.map((file) => path.relative(appDir, file)).join(', ')}): keep exactly one.`,
    )
  }
  return supported[0] ?? null
}

function toImportSpecifier(fromDir: string, manifestFile: string): string {
  const withoutExtension = manifestFile.slice(0, -path.extname(manifestFile).length)
  const relative = path.relative(fromDir, withoutExtension).split(path.sep).join('/')
  return relative.startsWith('.') ? relative : `./${relative}`
}

export function renderSchedulerProvidersRegistry(
  outputDir: string,
  manifestFile: string | null,
): string {
  const header = `// AUTO-GENERATED — do not edit by hand.
// Source: <app root>/${SCHEDULER_MANIFEST_BASENAME}.ts (optional)
// Regenerate with: yarn generate
import type { SchedulerTriggerProviderRegistration } from '@open-mercato/scheduler/trigger-provider'
`
  if (!manifestFile) {
    return `${header}
export const schedulerProviders: ReadonlyArray<SchedulerTriggerProviderRegistration> = []
`
  }
  return `${header}import { schedulerProviders as appSchedulerProviders } from '${toImportSpecifier(outputDir, manifestFile)}'

export const schedulerProviders: ReadonlyArray<SchedulerTriggerProviderRegistration> = appSchedulerProviders
`
}

export async function generateSchedulerProviders(
  options: SchedulerProvidersOptions,
): Promise<GeneratorResult> {
  const { resolver, quiet } = options
  const result = createGeneratorResult()
  const outputDir = resolver.getOutputDir()
  const appDir = resolver.getAppDir()
  const manifestFile = findSchedulerProviderManifest(appDir)

  writeGeneratedFile({
    outFile: path.join(outputDir, SCHEDULER_PROVIDERS_GENERATED_FILE),
    checksumFile: path.join(outputDir, SCHEDULER_PROVIDERS_CHECKSUM_FILE),
    content: renderSchedulerProvidersRegistry(outputDir, manifestFile),
    structureChecksum: calculateStructureChecksum(
      manifestPaths(appDir, SUPPORTED_MANIFEST_EXTENSIONS),
    ),
    result,
    quiet,
  })

  return result
}
