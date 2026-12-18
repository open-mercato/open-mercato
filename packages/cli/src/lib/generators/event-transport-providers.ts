import fs from 'node:fs'
import path from 'node:path'
import type { PackageResolver } from '../resolver'
import { calculateStructureChecksum, createGeneratorResult, type GeneratorResult, writeGeneratedFile } from '../utils'

/**
 * App browser event transport provider manifest generator.
 *
 * An app registers npm browser event transport providers in `<app root>/src/providers/event-transport.ts`
 * (or `src/providers/event-transport.js`), exporting a named array `eventTransportProviders`.
 *
 * The generator only checks that the file exists — it never evaluates it — and writes
 * `event-transport-providers.generated.ts`, which re-exports `eventTransportProviders` through a
 * literal relative import (so bundlers and Next build tracing follow it) or exports an empty list
 * when the app has no manifest.
 */

export const EVENT_TRANSPORT_PROVIDERS_GENERATED_FILE = 'event-transport-providers.generated.ts'
export const EVENT_TRANSPORT_PROVIDERS_CHECKSUM_FILE = 'event-transport-providers.generated.checksum'
const EVENT_TRANSPORT_MANIFEST_BASENAME = 'src/providers/event-transport'

const SUPPORTED_MANIFEST_EXTENSIONS = ['.ts', '.js'] as const
const UNSUPPORTED_MANIFEST_EXTENSIONS = ['.tsx', '.mts', '.cts', '.mjs', '.cjs'] as const

export interface EventTransportProvidersOptions {
  resolver: PackageResolver
  quiet?: boolean
}

function manifestPaths(appDir: string, extensions: readonly string[]): string[] {
  return extensions.map((extension) => path.join(appDir, `${EVENT_TRANSPORT_MANIFEST_BASENAME}${extension}`))
}

export function getEventTransportProviderManifestPaths(appDir: string): string[] {
  return manifestPaths(appDir, [...SUPPORTED_MANIFEST_EXTENSIONS, ...UNSUPPORTED_MANIFEST_EXTENSIONS])
}

function manifestCandidates(appDir: string, extensions: readonly string[]): string[] {
  return manifestPaths(appDir, extensions).filter(
    (candidate) => fs.existsSync(candidate) && fs.statSync(candidate).isFile(),
  )
}

export function findEventTransportProviderManifest(appDir: string): string | null {
  const unsupported = manifestCandidates(appDir, UNSUPPORTED_MANIFEST_EXTENSIONS)
  if (unsupported.length > 0) {
    throw new Error(
      `[internal] Unsupported event transport provider manifest ${unsupported.map((file) => path.relative(appDir, file)).join(', ')}: ` +
        `rename it to ${EVENT_TRANSPORT_MANIFEST_BASENAME}.ts (or ${EVENT_TRANSPORT_MANIFEST_BASENAME}.js).`,
    )
  }
  const supported = manifestCandidates(appDir, SUPPORTED_MANIFEST_EXTENSIONS)
  if (supported.length > 1) {
    throw new Error(
      `[internal] Multiple event transport provider manifests found (${supported.map((file) => path.relative(appDir, file)).join(', ')}): keep exactly one.`,
    )
  }
  return supported[0] ?? null
}

function toImportSpecifier(fromDir: string, manifestFile: string): string {
  const withoutExtension = manifestFile.slice(0, -path.extname(manifestFile).length)
  const relative = path.relative(fromDir, withoutExtension).split(path.sep).join('/')
  return relative.startsWith('.') ? relative : `./${relative}`
}

export function renderEventTransportProvidersRegistry(
  outputDir: string,
  manifestFile: string | null,
): string {
  const header = `// AUTO-GENERATED — do not edit by hand.
// Source: <app root>/${EVENT_TRANSPORT_MANIFEST_BASENAME}.ts (optional)
// Regenerate with: yarn generate
import type { EventTransportRegistration } from '@open-mercato/events/transport'
`
  if (!manifestFile) {
    return `${header}
export const eventTransportProviders: ReadonlyArray<EventTransportRegistration> = []
`
  }
  return `${header}import { eventTransportProviders as appEventTransportProviders } from '${toImportSpecifier(outputDir, manifestFile)}'

export const eventTransportProviders: ReadonlyArray<EventTransportRegistration> = appEventTransportProviders
`
}

export async function generateEventTransportProviders(
  options: EventTransportProvidersOptions,
): Promise<GeneratorResult> {
  const { resolver, quiet } = options
  const result = createGeneratorResult()
  const outputDir = resolver.getOutputDir()
  const appDir = resolver.getAppDir()
  const manifestFile = findEventTransportProviderManifest(appDir)

  writeGeneratedFile({
    outFile: path.join(outputDir, EVENT_TRANSPORT_PROVIDERS_GENERATED_FILE),
    checksumFile: path.join(outputDir, EVENT_TRANSPORT_PROVIDERS_CHECKSUM_FILE),
    content: renderEventTransportProvidersRegistry(outputDir, manifestFile),
    structureChecksum: calculateStructureChecksum(
      manifestPaths(appDir, SUPPORTED_MANIFEST_EXTENSIONS),
    ),
    result,
    quiet,
  })

  return result
}
