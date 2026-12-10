import fs from 'node:fs'
import path from 'node:path'
import type { PackageResolver } from '../resolver'
import { calculateStructureChecksum, createGeneratorResult, type GeneratorResult, writeGeneratedFile } from '../utils'

export const QUEUE_PROVIDERS_GENERATED_FILE = 'queue-providers.generated.ts'
const manifestBase = 'src/providers/queue'
const supportedExtensions = ['.ts', '.js']
const unsupportedExtensions = ['.tsx', '.mts', '.cts', '.mjs', '.cjs']

export function getQueueProviderManifestPaths(appDir: string): string[] {
  return [...supportedExtensions, ...unsupportedExtensions].map((extension) => path.join(appDir, manifestBase + extension))
}

export async function generateQueueProviders({ resolver, quiet }: {
  resolver: PackageResolver
  quiet?: boolean
}): Promise<GeneratorResult> {
  const appDir = resolver.getAppDir()
  const outputDir = resolver.getOutputDir()
  const inputs = getQueueProviderManifestPaths(appDir)
  const sourceFiles = inputs.filter((file) => fs.existsSync(file) && fs.statSync(file).isFile())
  if (sourceFiles.some((file) => !supportedExtensions.includes(path.extname(file))) || sourceFiles.length > 1) {
    throw new Error('[internal] Keep exactly one queue provider manifest at src/providers/queue.ts or src/providers/queue.js')
  }
  const [source] = sourceFiles
  const relativePath = source
    ? path.relative(outputDir, source.slice(0, -path.extname(source).length)).split(path.sep).join('/')
    : null
  const specifier = relativePath && (relativePath.startsWith('.') ? relativePath : `./${relativePath}`)
  const content = [
    '// AUTO-GENERATED — do not edit by hand.',
    '// Source: <app root>/src/providers/queue.ts (optional)',
    "import type { QueueProviderManifest } from '@open-mercato/queue/driver'",
    ...(specifier ? [`import * as appQueueManifest from ${JSON.stringify(specifier)}`] : []),
    '',
    `const manifest: QueueProviderManifest = ${specifier ? 'appQueueManifest' : '{ queueProviders: [] }'}`,
    'export const queueProviders = manifest.queueProviders',
    'export const queueRouteQualifications = manifest.queueRouteQualifications',
    '',
  ].join('\n')
  const result = createGeneratorResult()
  writeGeneratedFile({
    outFile: path.join(outputDir, QUEUE_PROVIDERS_GENERATED_FILE),
    checksumFile: path.join(outputDir, 'queue-providers.generated.checksum'),
    content,
    structureChecksum: calculateStructureChecksum(inputs),
    result,
    quiet,
  })
  return result
}
