import { FulltextProviderError, setFulltextProviderManifestLoader, type FulltextProviderRegistration } from '../search/fulltext-provider'
import { asValue } from 'awilix'
import type { BootstrapData } from './types'
import type { AppDiRegistrar } from '../di/container'
import { defineProcessDiRegistrar } from '../di/process-registrar'
import { findAppRoot, type AppRoot } from './appResolver'
import { registerEntityIds } from '../encryption/entityIds'
import { createLogger } from '../logger'
import { parseBooleanWithDefault } from '../boolean'
import { getTelemetryRuntime, reportTelemetryError } from '../telemetry/runtime'
import {
  CacheProviderError,
  readCacheProviderManifest,
  readSelectedCacheProviderId,
  setCacheProviderRegistrations,
  type CacheProviderRegistration,
} from '../cache/providers'
import {
  RateLimitProviderError,
  prepareRateLimitProviderSelection,
  readRateLimitProviderManifest,
  readSelectedRateLimitProviderId,
  setRateLimitProviderRegistrations,
  type RateLimitProviderRegistration,
} from '../ratelimit/provider'
import { readRateLimitEnabled } from '../ratelimit/config'
import {
  getKmsDatabaseBindingChecker,
  KmsDriverError,
  prepareKmsDriver,
  readKmsDriverManifest,
  readKmsMaintenanceProfiles,
  readSelectedKmsDriverId,
  setKmsDriverManifestLoader,
  setKmsDriverRegistrations,
  setKmsMaintenanceProfiles,
  type KmsDriverManifest,
  type KmsMaintenanceProfile,
  type PreparedKmsDriver,
} from '../encryption/kms-driver'
import {
  OcrProviderError,
  readOcrProviderManifest,
  readSelectedOcrProvider,
  setOcrProviderManifestLoader,
  setOcrProviderRegistrations,
  type OcrProviderManifest,
} from '../ocr/provider'
import {
  BACKUP_STORAGE_PROVIDER_ENV,
  BackupStorageDriverError,
  registerBackupStorageProviderManifest,
  validateBackupStorageProviderRegistrations,
  type BackupStorageProviderManifest,
  type BackupStorageProviderRegistration,
} from '../backups/storage-driver'
import {
  StorageDriverError,
  registerStorageProviderManifest,
  validateStorageProviderRegistrations,
  type StorageProviderManifest,
  type StorageProviderRegistration,
} from '../storage/storage-driver'
import {
  isSearchTokenProviderError,
  prepareSearchTokenProvider,
  SearchTokenProviderError,
  setSearchTokenProviderManifestLoader,
  setSearchTokenProviderRegistrations,
  validateSearchTokenProviderRegistrations,
  type SearchTokenProviderManifest,
  type SearchTokenProviderRegistration,
  type SearchTokenProviderWithPostgresSupport,
} from '../search/tokenProvider'
import {
  isRateLimitAdmissionProviderError,
  prepareRateLimitAdmissionProvider,
  RateLimitAdmissionProviderError,
  readSelectedRateLimitAdmissionProviderId,
  setRateLimitAdmissionProviderManifestLoader,
  setRateLimitAdmissionProviderRegistrations,
  validateRateLimitAdmissionProviderRegistrations,
  type RateLimitAdmissionProviderManifest,
  type RateLimitAdmissionProviderRegistration,
} from '../ratelimit/admission'
import {
  applyModuleOverridesFromEnabledModules,
  type ModuleEntryWithOverrides,
} from '../../modules/overrides'
import {
  ensureMikroOrmV7GeneratedCacheCompatibility,
  recoverMikroOrmV7GeneratedCacheFromImportError,
} from './generatedCacheRecovery'
import { markBootstrapRegistrationsFailed } from './bootstrapRegistrations'
import { CLIENT_ONLY_STUB_NAMESPACE, createClientOnlyStubPlugin } from './clientOnlyModules'
import path from 'node:path'
import fs from 'node:fs'
import crypto from 'node:crypto'
import { createRequire, isBuiltin } from 'node:module'
import { pathToFileURL } from 'node:url'

let activeBootstrapLoads = 0
const sharedBootstrapBuilds = new Map<string, Promise<Set<string> | null>>()
const apiRoutesBuilds = new Map<string, Promise<Record<string, unknown>>>()
let esbuildRuntime: typeof import('esbuild') | null = null
let esbuildStopPromise: Promise<void> | null = null

const logger = createLogger('shared').child({ component: 'bootstrap' })

async function getEsbuildRuntime(): Promise<typeof import('esbuild')> {
  if (esbuildStopPromise) await esbuildStopPromise
  if (esbuildRuntime) return esbuildRuntime

  const loadedRuntime = await import('esbuild')
  esbuildRuntime ??= loadedRuntime
  return esbuildRuntime
}

async function withEsbuildLifecycle<T>(load: () => Promise<T>): Promise<T> {
  activeBootstrapLoads += 1

  try {
    return await load()
  } finally {
    activeBootstrapLoads -= 1
    if (activeBootstrapLoads === 0) {
      sharedBootstrapBuilds.clear()
      apiRoutesBuilds.clear()
    }
    if (activeBootstrapLoads === 0 && esbuildRuntime) {
      // esbuild keeps a helper process alive after build(). Bootstrap compilation
      // is a bounded phase, so release it once every concurrent loader is done.
      // A later build() call transparently starts a fresh helper process.
      const runtimeToStop = esbuildRuntime
      esbuildRuntime = null
      const stopPromise = runtimeToStop.stop().catch((err) => {
        logger.warn('Failed to stop the bootstrap compiler service', { err })
      })
      esbuildStopPromise = stopPromise
      try {
        await stopPromise
      } finally {
        if (esbuildStopPromise === stopPromise) esbuildStopPromise = null
      }
    }
  }
}

/**
 * Thrown when an expected generated source file is absent.
 *
 * Optional registries treat this as the supported compatibility case (an app
 * that never generated the file), which is what makes it distinguishable from
 * a file that exists but fails to compile or import.
 */
class GeneratedFileNotFoundError extends Error {
  readonly filePath: string

  constructor(filePath: string) {
    super(`Generated file not found: ${filePath}`)
    this.name = 'GeneratedFileNotFoundError'
    this.filePath = filePath
  }
}

function splitBareSpecifier(specifier: string): { packageName: string; subpath: string } | null {
  const segments = specifier.split('/')
  const nameLength = specifier.startsWith('@') ? 2 : 1
  if (segments.length <= nameLength || segments.slice(0, nameLength).some((segment) => !segment)) return null
  return {
    packageName: segments.slice(0, nameLength).join('/'),
    subpath: segments.slice(nameLength).join('/'),
  }
}

/**
 * Rewrites an externalized `pkg/subpath` specifier to the file Node's ESM resolver can load
 * when `pkg` publishes no `exports` map (#6993). Builtins, packages with `exports`, subpaths
 * that already carry an extension and anything that fails to resolve keep the original
 * specifier, so the bundle never gets worse than before.
 */
function rewriteLegacySubpathSpecifier(
  specifier: string,
  appRequire: NodeRequire,
  onRewrite: (manifestPath: string) => void,
): string {
  if (isBuiltin(specifier)) return specifier
  const parts = splitBareSpecifier(specifier)
  if (!parts || path.posix.extname(parts.subpath)) return specifier
  try {
    const manifestPath = appRequire.resolve(`${parts.packageName}/package.json`)
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as { exports?: unknown }
    if (manifest.exports != null) return specifier
    const resolvedFile = appRequire.resolve(specifier)
    const relativeFile = path.relative(path.dirname(manifestPath), resolvedFile)
    if (!relativeFile || relativeFile.startsWith('..') || path.isAbsolute(relativeFile)) return specifier
    onRewrite(manifestPath)
    return `${parts.packageName}/${relativeFile.split(path.sep).join('/')}`
  } catch {
    return specifier
  }
}

/**
 * esbuild plugins for the CLI bundle, in resolution order. The client-only stub must come
 * first so it wins over the alias and external plugins for `*.client` dynamic imports.
 *
 * Exported so the wiring itself is testable: a test that only exercises
 * `createClientOnlyStubPlugin` in isolation stays green if the plugin is dropped from this
 * list, which would silently reintroduce #4623.
 */
export function createCliBundlePlugins(
  appRoot: string,
  options: { onLegacySubpathRewrite?: (manifestPath: string) => void } = {},
): import('esbuild').Plugin[] {
  // Plugin to resolve the @/ alias the way the app tsconfig maps it:
  // `@/.mercato/*` to the app root, every other `@/*` to the app's src/ directory.
  const aliasPlugin: import('esbuild').Plugin = {
    name: 'alias-resolver',
    setup(build) {
      build.onResolve({ filter: /^@\// }, (args) => {
        const rest = args.path.slice('@/'.length)
        const bases = rest.startsWith('.mercato/')
          ? [path.join(appRoot, rest)]
          : [path.join(appRoot, 'src', rest), path.join(appRoot, rest)]
        for (const base of bases) {
          if (fs.existsSync(base) && fs.statSync(base).isFile()) {
            return { path: base }
          }
          for (const suffix of ['.ts', '.tsx', '/index.ts', '/index.tsx']) {
            if (fs.existsSync(base + suffix)) {
              return { path: base + suffix }
            }
          }
        }
        // Nothing matched — hand esbuild the literal mapping so it reports the
        // missing file against the path the app author actually wrote.
        return { path: path.join(appRoot, rest) }
      })
    },
  }

  // Node's ESM resolver only maps an extensionless package subpath (`next/link`) when the
  // package publishes an `exports` map; legacy packages need the real file path instead.
  const appRequire = createRequire(path.join(appRoot, 'package.json'))
  const externalSpecifierCache = new Map<string, string>()
  const onLegacySubpathRewrite = options.onLegacySubpathRewrite ?? (() => undefined)
  const resolveExternalSpecifier = (specifier: string): string => {
    const cached = externalSpecifierCache.get(specifier)
    if (cached !== undefined) return cached
    const resolved = rewriteLegacySubpathSpecifier(specifier, appRequire, onLegacySubpathRewrite)
    externalSpecifierCache.set(specifier, resolved)
    return resolved
  }

  // Plugin to mark non-JSON package imports as external
  const externalNonJsonPlugin: import('esbuild').Plugin = {
    name: 'external-non-json',
    setup(build) {
      // Mark all package imports as external EXCEPT JSON files
      // Filter matches paths that don't start with . or / (package imports like @open-mercato/shared)
      build.onResolve({ filter: /^[^./]/ }, (args) => {
        // Skip Windows absolute paths (e.g., C:\...) - they're local files, not packages
        if (/^[a-zA-Z]:/.test(args.path)) {
          return null // Let esbuild handle it
        }
        // If it's a JSON file, let esbuild bundle it
        if (args.path.endsWith('.json')) {
          return null // Let esbuild handle it
        }
        // Otherwise mark as external
        return { path: resolveExternalSpecifier(args.path), external: true }
      })
    },
  }

  return [createClientOnlyStubPlugin(), aliasPlugin, externalNonJsonPlugin]
}

const CLI_BUNDLE_EMPTY_ASSET_EXTENSIONS = [
  '.svg', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.ico', '.bmp',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.css', '.scss', '.sass', '.less',
] as const

/**
 * esbuild loaders for every CLI/worker/scheduler bundle of app sources. Next.js
 * accepts image, font and stylesheet imports in module components, so the same
 * files must bundle here too (#12430). These processes never render those
 * components, so each asset becomes an empty module; that also keeps esbuild
 * from writing a stray `.css` file next to the compiled registry.
 */
export const CLI_BUNDLE_LOADERS: Record<string, 'json' | 'empty'> = {
  '.json': 'json',
  ...Object.fromEntries(CLI_BUNDLE_EMPTY_ASSET_EXTENSIONS.map((extension) => [extension, 'empty' as const])),
}

/** Exported for tests that seed cache sidecars; bump it whenever the sidecar shape changes. */
export const DYNAMIC_LOADER_CACHE_VERSION = 6

type DynamicLoaderCacheMetadata = {
  version: number
  inputHash: string
  outputHash: string
  dependencies: Record<string, string>
  isolated?: boolean
  buildId?: string
  chunks?: string[]
}

function cacheMetadataPath(jsPath: string): string {
  return `${jsPath}.cache.json`
}

function contentHash(content: Buffer | string): string {
  return crypto.createHash('sha256').update(content).digest('hex')
}

function parseJsonConfig(content: string): unknown {
  let normalized = ''
  let inString = false
  let escaped = false

  for (let index = 0; index < content.length; index += 1) {
    const character = content[index]
    const nextCharacter = content[index + 1]

    if (inString) {
      normalized += character
      if (escaped) {
        escaped = false
      } else if (character === '\\') {
        escaped = true
      } else if (character === '"') {
        inString = false
      }
      continue
    }

    if (character === '"') {
      inString = true
      normalized += character
      continue
    }

    if (character === '/' && nextCharacter === '/') {
      while (index < content.length && content[index] !== '\n') index += 1
      normalized += '\n'
      continue
    }

    if (character === '/' && nextCharacter === '*') {
      index += 2
      while (index < content.length && !(content[index] === '*' && content[index + 1] === '/')) {
        index += 1
      }
      index += 1
      continue
    }

    if (character === ',') {
      let lookahead = index + 1
      while (lookahead < content.length && /\s/.test(content[lookahead])) lookahead += 1
      if (content[lookahead] === '}' || content[lookahead] === ']') continue
    }

    normalized += character
  }

  return JSON.parse(normalized)
}

function resolveExistingConfigPath(candidate: string): string | null {
  for (const configPath of [candidate, `${candidate}.json`, path.join(candidate, 'tsconfig.json')]) {
    if (fs.existsSync(configPath) && fs.statSync(configPath).isFile()) return configPath
  }
  return null
}

function resolvePackageConfig(configPath: string, reference: string): string | null {
  try {
    const resolved = createRequire(pathToFileURL(configPath)).resolve(reference)
    return path.extname(resolved) === '.json' ? resolved : null
  } catch {
    return null
  }
}

function resolveExtendedConfig(configPath: string, reference: string): string {
  if (path.isAbsolute(reference) || reference.startsWith('.')) {
    const resolved = resolveExistingConfigPath(path.resolve(path.dirname(configPath), reference))
    if (resolved) return resolved
  } else {
    for (const packageReference of [reference, `${reference}/tsconfig.json`]) {
      const resolved = resolvePackageConfig(configPath, packageReference)
      if (resolved) return resolved
    }
  }

  throw new Error(`[internal] TypeScript config extends target not found: ${reference}`)
}

function collectTsconfigPaths(entryPath: string, visited: Set<string> = new Set()): string[] {
  const configPath = path.resolve(entryPath)
  if (visited.has(configPath)) return []
  visited.add(configPath)

  const parsed = parseJsonConfig(fs.readFileSync(configPath, 'utf8'))
  if (typeof parsed !== 'object' || parsed === null || !('extends' in parsed)) return [configPath]

  const extendsValue = parsed.extends
  const references = typeof extendsValue === 'string'
    ? [extendsValue]
    : Array.isArray(extendsValue) && extendsValue.every((value) => typeof value === 'string')
      ? extendsValue
      : []

  return [
    ...references.flatMap((reference) => collectTsconfigPaths(
      resolveExtendedConfig(configPath, reference),
      visited,
    )),
    configPath,
  ]
}

function hashFilesRelativeTo(appRoot: string, filePaths: string[]): Record<string, string> {
  return Object.fromEntries(filePaths.map((filePath) => [
    path.relative(appRoot, filePath).split(path.sep).join('/'),
    contentHash(fs.readFileSync(filePath)),
  ]))
}

function cacheInputHash(tsPath: string, appRoot: string, tsconfigPaths: string[]): string {
  const hash = crypto.createHash('sha256')
  hash.update(JSON.stringify({
    version: DYNAMIC_LOADER_CACHE_VERSION,
    sourceHash: contentHash(fs.readFileSync(tsPath)),
    tsconfigHashes: hashFilesRelativeTo(appRoot, tsconfigPaths),
  }))
  return hash.digest('hex')
}

function dependenciesAreValid(
  appRoot: string,
  dependencies: Record<string, string>,
  knownHashes: Map<string, string | null> = new Map(),
): boolean {
  return Object.entries(dependencies).every(([relativePath, expectedHash]) => {
    const dependencyPath = path.resolve(appRoot, relativePath)
    if (!knownHashes.has(dependencyPath)) {
      knownHashes.set(
        dependencyPath,
        fs.existsSync(dependencyPath) ? contentHash(fs.readFileSync(dependencyPath)) : null,
      )
    }
    return knownHashes.get(dependencyPath) === expectedHash
  })
}

function collectDependencyHashes(
  appRoot: string,
  inputs: Record<string, unknown>,
): Record<string, string> {
  return Object.fromEntries(
    Object.keys(inputs)
      .filter((inputPath) => !inputPath.startsWith(`${CLIENT_ONLY_STUB_NAMESPACE}:`))
      .map((inputPath) => {
        const absolutePath = path.isAbsolute(inputPath)
          ? inputPath
          : path.resolve(appRoot, inputPath)
        const relativePath = path.relative(appRoot, absolutePath).split(path.sep).join('/')
        return [relativePath, contentHash(fs.readFileSync(absolutePath))]
      })
      .sort(([left], [right]) => left.localeCompare(right)),
  )
}

function readCacheMetadata(metadataPath: string): DynamicLoaderCacheMetadata | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(metadataPath, 'utf8'))
    if (
      typeof parsed === 'object'
      && parsed !== null
      && 'version' in parsed
      && parsed.version === DYNAMIC_LOADER_CACHE_VERSION
      && 'inputHash' in parsed
      && typeof parsed.inputHash === 'string'
      && 'outputHash' in parsed
      && typeof parsed.outputHash === 'string'
      && 'dependencies' in parsed
      && typeof parsed.dependencies === 'object'
      && parsed.dependencies !== null
      && Object.values(parsed.dependencies).every((hash) => typeof hash === 'string')
    ) {
      return {
        version: parsed.version,
        inputHash: parsed.inputHash,
        outputHash: parsed.outputHash,
        dependencies: parsed.dependencies as Record<string, string>,
        ...('isolated' in parsed && parsed.isolated === true ? { isolated: true } : {}),
        ...('buildId' in parsed && typeof parsed.buildId === 'string' ? { buildId: parsed.buildId } : {}),
        ...('chunks' in parsed
          && Array.isArray(parsed.chunks)
          && parsed.chunks.every((chunk: unknown) => typeof chunk === 'string')
          ? { chunks: parsed.chunks as string[] }
          : {}),
      }
    }
  } catch {
    return null
  }
  return null
}

function cacheIsValid(
  appRoot: string,
  jsPath: string,
  metadataPath: string,
  expectedInputHash: string,
  options: {
    requireShared?: boolean
    requireIsolated?: boolean
    knownHashes?: Map<string, string | null>
  } = {},
): boolean {
  if (!fs.existsSync(jsPath)) return false
  const metadata = readCacheMetadata(metadataPath)
  if (!metadata || metadata.inputHash !== expectedInputHash) return false
  if (options.requireShared && metadata.isolated) return false
  if (options.requireIsolated && !metadata.isolated) return false
  return contentHash(fs.readFileSync(jsPath)) === metadata.outputHash
    && dependenciesAreValid(appRoot, metadata.dependencies, options.knownHashes)
}

/**
 * Options for `compileAndImport`.
 *
 * Both paths default to the generated-registry layout (`<appRoot>/.mercato/generated/<file>.ts`
 * compiled to a `.mjs` sibling). Sources that live elsewhere in the app — `src/di.ts` — MUST pass
 * both explicitly: the default app root is derived by walking three directories up from the source,
 * which only holds inside `.mercato/generated`.
 *
 * `bootstrapEntry` marks a member of the shared bootstrap build: it is imported from that build
 * when it succeeded, and compiled on its own (and marked isolated) only when it did not.
 */
type CompileAndImportOptions = {
  appRoot?: string
  outFile?: string
  allowRecovery?: boolean
  silent?: boolean
  bootstrapEntry?: boolean
}

/**
 * Options for `compileAppSourceFile`.
 *
 * `appRoot` anchors the tsconfig, the `@/` alias resolution and the dependency
 * cache; `outFile` is the absolute path of the artifact to write. `format`
 * selects the module system of that artifact — `'cjs'` exists for the Jest
 * runtime, which cannot `import()` an ESM sibling.
 */
export type CompileAppSourceOptions = {
  appRoot: string
  outFile: string
  format?: 'esm' | 'cjs'
  silent?: boolean
}

/**
 * Compile one app-owned TypeScript source and its relative import graph into a
 * single JavaScript artifact, leaving every package import external.
 *
 * This is the only supported way to load app source (`apps/<app>/src/**`,
 * `.mercato/generated/**`) from a plain Node process. Those files are never
 * compiled to `dist`, and Node's own type stripping cannot load them: it
 * requires explicit file extensions on relative specifiers and rejects the
 * decorator and enum syntax the entities and DI files use.
 *
 * The artifact is cached against the content of the entry, its whole bundled
 * dependency graph, and the tsconfig chain, so an edit anywhere in the graph
 * invalidates it.
 *
 * The build runs inside the shared esbuild lifecycle. Callers outside a
 * bootstrap load — the generated-registry loader compiling an `@app` module —
 * would otherwise hold a build on a service another scope is entitled to
 * `stop()`, and would leave the helper process running afterwards. Nesting is
 * safe: the scope only releases the service when the last participant exits.
 */
export async function compileAppSourceFile(
  tsPath: string,
  options: CompileAppSourceOptions,
): Promise<string> {
  return withEsbuildLifecycle(() => compileAppSourceFileWithActiveEsbuild(tsPath, options))
}

async function compileAppSourceFileWithActiveEsbuild(
  tsPath: string,
  options: CompileAppSourceOptions,
  marker: { isolated?: boolean } = {},
): Promise<string> {
  const { appRoot, outFile } = options
  const format = options.format ?? 'esm'
  const appTsconfig = path.join(appRoot, 'tsconfig.json')
  const metadataPath = cacheMetadataPath(outFile)

  const tsExists = fs.existsSync(tsPath)
  const tsconfigExists = fs.existsSync(appTsconfig)

  if (!tsExists) {
    throw new GeneratedFileNotFoundError(tsPath)
  }
  if (!tsconfigExists) {
    throw new Error(`App TypeScript config not found: ${appTsconfig}`)
  }

  const tsconfigPaths = collectTsconfigPaths(appTsconfig)
  const expectedInputHash = cacheInputHash(tsPath, appRoot, tsconfigPaths)

  if (cacheIsValid(appRoot, outFile, metadataPath, expectedInputHash, { requireIsolated: marker.isolated })) {
    return outFile
  }

  fs.mkdirSync(path.dirname(outFile), { recursive: true })
  // Dynamically import esbuild only when needed
  const esbuild = await getEsbuildRuntime()

  const rewrittenPackageManifests = new Set<string>()
  // Use esbuild.build with bundling to handle JSON imports
  const result = await esbuild.build({
    entryPoints: [tsPath],
    outfile: outFile,
    absWorkingDir: appRoot,
    bundle: true,
    metafile: true,
    format,
    ...(options.silent ? { logLevel: 'silent' } : {}),
    platform: 'node',
    target: 'node18',
    tsconfig: appTsconfig,
    plugins: createCliBundlePlugins(appRoot, {
      onLegacySubpathRewrite: (manifestPath) => rewrittenPackageManifests.add(manifestPath),
    }),
    loader: CLI_BUNDLE_LOADERS,
  })
  const metadata: DynamicLoaderCacheMetadata = {
    version: DYNAMIC_LOADER_CACHE_VERSION,
    inputHash: expectedInputHash,
    outputHash: contentHash(fs.readFileSync(outFile)),
    dependencies: {
      ...collectDependencyHashes(appRoot, result.metafile.inputs),
      ...hashFilesRelativeTo(appRoot, tsconfigPaths),
      ...hashFilesRelativeTo(appRoot, [...rewrittenPackageManifests]),
    },
    ...(marker.isolated ? { isolated: true } : {}),
  }
  fs.writeFileSync(metadataPath, JSON.stringify(metadata))

  return outFile
}

const BOOTSTRAP_GENERATED_ENTRIES = [
  'entities.ids.generated',
  'modules.cli.generated',
  'di.generated',
  'search.generated',
  'command-loaders.generated',
  'web-research-adapters.generated',
  'command-interceptors.generated',
  'interceptors.generated',
  'enrichers.generated',
  'workflows.generated',
  'events.generated',
  'crud-form-section-facts.generated',
  'entities.generated',
  'bootstrap-registrations.generated',
] as const

const SHARED_CHUNK_DIR = 'chunks'
const STALE_CHUNK_MIN_AGE_MS = 7 * 24 * 60 * 60 * 1000

type BootstrapEntry = { source: string; outFile: string }

function appDiOutFile(generatedDir: string): string {
  return path.join(generatedDir, 'app-di.compiled.mjs')
}

function appModulesOutFile(generatedDir: string): string {
  return path.join(generatedDir, 'app-modules-overrides.compiled.mjs')
}

function sharedChunksEnabled(): boolean {
  return parseBooleanWithDefault(process.env.OM_DYNAMIC_LOADER_SHARED_CHUNKS, true)
}

/**
 * Every source the CLI/worker bootstrap imports, as one fixed set. It does not depend on the
 * caller: two consumers that built different sets would get different chunk graphs and still
 * evaluate a shared app module twice.
 */
function collectBootstrapEntries(appDir: string, generatedDir: string): BootstrapEntry[] {
  return [
    ...BOOTSTRAP_GENERATED_ENTRIES.map((baseName) => ({
      source: path.join(generatedDir, `${baseName}.ts`),
      outFile: path.join(generatedDir, `${baseName}.mjs`),
    })),
    { source: path.join(appDir, 'src', 'modules.ts'), outFile: appModulesOutFile(generatedDir) },
    { source: path.join(appDir, 'src', 'di.ts'), outFile: appDiOutFile(generatedDir) },
  ].filter((entry) => fs.existsSync(entry.source))
}

/**
 * Mark the chunks of the build this process loads as in use. A process imports some chunks only
 * on first use (lazy subscribers, workers, commands), long after bootstrap, so a chunk must
 * outlive every process that loaded a build referencing it. Pruning keys off this mtime.
 */
function touchChunks(generatedDir: string, chunks: string[]): void {
  const now = new Date()
  for (const chunk of chunks) {
    try {
      fs.utimesSync(path.join(generatedDir, chunk), now, now)
    } catch (err) {
      logger.debug('Could not mark a bootstrap chunk as in use', { chunk, err })
    }
  }
}

/**
 * Remove chunks that the current build does not reference and that no bootstrap has loaded for
 * `STALE_CHUNK_MIN_AGE_MS`. A process running longer than that window without a restart, while
 * another process rebuilds the app, can still miss a lazy chunk; restart long-lived workers
 * after changing app code.
 */
function pruneStaleChunks(generatedDir: string, currentChunks: Set<string>): void {
  const chunkDir = path.join(generatedDir, SHARED_CHUNK_DIR)
  if (!fs.existsSync(chunkDir)) return
  const cutoff = Date.now() - STALE_CHUNK_MIN_AGE_MS
  for (const fileName of fs.readdirSync(chunkDir)) {
    const chunkPath = path.resolve(chunkDir, fileName)
    if (currentChunks.has(chunkPath)) continue
    try {
      if (fs.statSync(chunkPath).mtimeMs < cutoff) fs.rmSync(chunkPath, { force: true })
    } catch (err) {
      logger.debug('Could not prune a stale bootstrap chunk', { chunkPath, err })
    }
  }
}

/**
 * Compile every bootstrap entry in one esbuild build with code splitting, so an app module
 * reached from several registries lands in one shared chunk and is evaluated once per process
 * (#8634). Each entry keeps its usual output path and `.cache.json` sidecar; the sidecar also
 * lists the build's chunks, so a missing or changed chunk invalidates it.
 *
 * Every sidecar of one build carries the same `buildId`, so entries left over from an older build
 * never pass as current. Resolves the absolute output paths the build covers, or `null` when the
 * shared build is disabled or failed. The callers then compile each
 * entry on its own, as before, which keeps a broken optional registry from taking the other
 * registries down with it.
 */
async function buildSharedBootstrapEntries(
  appDir: string,
  generatedDir: string,
): Promise<Set<string> | null> {
  const appTsconfig = path.join(appDir, 'tsconfig.json')
  if (!fs.existsSync(appTsconfig)) return null

  ensureMikroOrmV7GeneratedCacheCompatibility(appDir)

  const entries = collectBootstrapEntries(appDir, generatedDir)
  if (entries.length === 0) return null
  const builtOutputs = new Set(entries.map((entry) => path.resolve(entry.outFile)))

  const tsconfigPaths = collectTsconfigPaths(appTsconfig)
  const inputHashes = entries.map((entry) => cacheInputHash(entry.source, appDir, tsconfigPaths))
  const knownHashes = new Map<string, string | null>()
  const upToDate = entries.every((entry, index) => cacheIsValid(
    appDir,
    entry.outFile,
    cacheMetadataPath(entry.outFile),
    inputHashes[index],
    { requireShared: true, knownHashes },
  ))
  const cachedMetadata = upToDate
    ? entries.map((entry) => readCacheMetadata(cacheMetadataPath(entry.outFile)))
    : []
  const cachedBuildId = cachedMetadata[0]?.buildId
  if (
    upToDate
    && cachedBuildId
    && cachedMetadata.every((metadata) => metadata?.buildId === cachedBuildId)
  ) {
    touchChunks(generatedDir, cachedMetadata[0]?.chunks ?? [])
    return builtOutputs
  }

  try {
    const esbuild = await getEsbuildRuntime()
    const rewrittenPackageManifests = new Set<string>()
    const result = await esbuild.build({
      entryPoints: entries.map((entry) => ({
        in: entry.source,
        out: path.relative(generatedDir, entry.outFile).replace(/\.mjs$/, ''),
      })),
      outdir: generatedDir,
      outExtension: { '.js': '.mjs' },
      chunkNames: `${SHARED_CHUNK_DIR}/[name]-[hash]`,
      absWorkingDir: appDir,
      bundle: true,
      splitting: true,
      metafile: true,
      format: 'esm',
      logLevel: 'silent',
      platform: 'node',
      target: 'node18',
      tsconfig: appTsconfig,
      plugins: createCliBundlePlugins(appDir, {
        onLegacySubpathRewrite: (manifestPath) => rewrittenPackageManifests.add(manifestPath),
      }),
      loader: CLI_BUNDLE_LOADERS,
    })

    const chunkPaths = Object.keys(result.metafile.outputs)
      .map((outputPath) => path.resolve(appDir, outputPath))
      .filter((outputPath) => !builtOutputs.has(outputPath))
    const buildId = crypto.randomUUID()
    const chunks = chunkPaths.map((chunkPath) => path.relative(generatedDir, chunkPath))
    const dependencies = {
      ...collectDependencyHashes(appDir, result.metafile.inputs),
      ...hashFilesRelativeTo(appDir, tsconfigPaths),
      ...hashFilesRelativeTo(appDir, [...rewrittenPackageManifests]),
      ...hashFilesRelativeTo(appDir, chunkPaths),
    }
    entries.forEach((entry, index) => {
      const metadata: DynamicLoaderCacheMetadata = {
        version: DYNAMIC_LOADER_CACHE_VERSION,
        inputHash: inputHashes[index],
        outputHash: contentHash(fs.readFileSync(entry.outFile)),
        dependencies,
        buildId,
        chunks,
      }
      fs.writeFileSync(cacheMetadataPath(entry.outFile), JSON.stringify(metadata))
    })
    pruneStaleChunks(generatedDir, new Set(chunkPaths))
    return builtOutputs
  } catch (err) {
    logger.warn(
      'Shared bootstrap build failed; compiling bootstrap entries separately, so app module state may be duplicated across registries',
      { err },
    )
    reportTelemetryError(err, { module: 'shared', code: 'shared.bootstrap_shared_build_failed' })
    return null
  }
}

/**
 * Prepare the shared bootstrap build once per app root for the current esbuild lifecycle scope.
 * Every loader of a bootstrap entry awaits the same promise, so concurrent loads never build
 * twice and a later lifecycle scope re-validates the cache.
 */
function ensureSharedBootstrapBuild(appDir: string, generatedDir: string): Promise<Set<string> | null> {
  if (!sharedChunksEnabled()) return Promise.resolve(null)
  const key = path.resolve(appDir)
  let pending = sharedBootstrapBuilds.get(key)
  if (!pending) {
    pending = buildSharedBootstrapEntries(appDir, generatedDir)
    sharedBootstrapBuilds.set(key, pending)
  }
  return pending
}

/**
 * Compile a TypeScript file to JavaScript using esbuild bundler.
 * This bundles the file and all its dependencies, handling JSON imports properly.
 * The compiled file is written next to the source file with a .mjs extension unless
 * `outFile` says otherwise.
 */
async function compileAndImport(
  tsPath: string,
  options: CompileAndImportOptions = {},
): Promise<Record<string, unknown>> {
  const allowRecovery = options.allowRecovery ?? true
  const jsPath = options.outFile ?? tsPath.replace(/\.ts$/, '.mjs')
  const appRoot = options.appRoot ?? path.dirname(path.dirname(path.dirname(tsPath)))

  const sharedOutputs = options.bootstrapEntry
    ? await ensureSharedBootstrapBuild(appRoot, path.join(appRoot, '.mercato', 'generated'))
    : null
  if (!fs.existsSync(tsPath)) throw new GeneratedFileNotFoundError(tsPath)
  if (!sharedOutputs?.has(path.resolve(jsPath)) || !fs.existsSync(jsPath)) {
    await withEsbuildLifecycle(() => compileAppSourceFileWithActiveEsbuild(
      tsPath,
      { appRoot, outFile: jsPath, silent: options.silent },
      { isolated: options.bootstrapEntry },
    ))
  }

  // Import the compiled JavaScript
  try {
    const outputHash = contentHash(fs.readFileSync(jsPath))
    const fileUrl = `${pathToFileURL(jsPath).href}?cache=${outputHash}`
    return await import(fileUrl)
  } catch (error) {
    if (!allowRecovery) {
      throw error
    }

    const recovered = recoverMikroOrmV7GeneratedCacheFromImportError(appRoot, error)
    if (!recovered.applied) {
      throw error
    }

    sharedBootstrapBuilds.delete(path.resolve(appRoot))
    return compileAndImport(tsPath, { ...options, allowRecovery: false })
  }
}


/**
 * Registers an app-owned generated value on the request container.
 *
 * The app registers these statically from `src/di.ts`, which `createRequestContainer`
 * reaches through the `@/` alias — and that alias only exists under the bundler.
 * A CLI or MCP process runs plain Node, so the import fails, the failure is
 * swallowed, and the value is simply absent with no diagnostic. Routing it through
 * a registrar built from the same generated file keeps both processes in step.
 */
function appValueRegistrar(key: string, value: unknown): BootstrapData['diRegistrars'][number] {
  return defineProcessDiRegistrar((container) => {
    container.register({ [key]: asValue(value) })
  })
}

const API_ROUTES_WORKER_DIR = 'api-routes-worker'

/**
 * Compile and import `api-routes.generated.ts` into its own code-split bundle so
 * standalone workers (e.g. events worker running CALL_OPEN_MERCATO rules) have the
 * full API route manifest without eagerly evaluating app-local route modules
 * (`next/server`, `@open-mercato/ui`, etc.) at process boot, and without letting a
 * broken app-local route break the shared bootstrap chunk graph.
 *
 * Intentionally keeps `splitting: true` even when `OM_DYNAMIC_LOADER_SHARED_CHUNKS=0`
 * so app-local route modules remain lazy until a route's `load()` is invoked.
 */
async function loadApiRoutesManifestWithActiveEsbuild(
  appDir: string,
  generatedDir: string,
): Promise<Record<string, unknown>> {
  const key = path.resolve(appDir)
  let pending = apiRoutesBuilds.get(key)
  if (!pending) {
    pending = buildAndImportApiRoutesManifest(appDir, generatedDir)
    apiRoutesBuilds.set(key, pending)
  }
  return pending
}

async function buildAndImportApiRoutesManifest(
  appDir: string,
  generatedDir: string,
): Promise<Record<string, unknown>> {
  const tsPath = path.join(generatedDir, 'api-routes.generated.ts')
  if (!fs.existsSync(tsPath)) {
    logger.debug('Optional generated registry not present, using empty fallback', {
      file: path.basename(tsPath),
    })
    return { apiRoutes: [] }
  }

  const appTsconfig = path.join(appDir, 'tsconfig.json')
  const outdir = path.join(generatedDir, API_ROUTES_WORKER_DIR)
  const outFile = path.join(outdir, 'api-routes.generated.mjs')
  const metadataPath = cacheMetadataPath(outFile)

  try {
    if (!fs.existsSync(appTsconfig)) {
      throw new Error(`App TypeScript config not found: ${appTsconfig}`)
    }
    // `ensureMikroOrmV7GeneratedCacheCompatibility` already ran once in
    // `loadBootstrapDataWithActiveEsbuild` before this runs in `Promise.all`;
    // re-running it here would scan and potentially delete sibling `.mjs` files concurrently.
    const tsconfigPaths = collectTsconfigPaths(appTsconfig)
    const inputHash = cacheInputHash(tsPath, appDir, tsconfigPaths)
    const isCached = cacheIsValid(appDir, outFile, metadataPath, inputHash)
    let outputHash: string
    if (isCached) {
      const cachedMetadata = readCacheMetadata(metadataPath)
      touchChunks(outdir, cachedMetadata?.chunks ?? [])
      outputHash = cachedMetadata?.outputHash ?? contentHash(fs.readFileSync(outFile))
    } else {
      fs.mkdirSync(outdir, { recursive: true })
      const esbuild = await getEsbuildRuntime()
      const rewrittenPackageManifests = new Set<string>()
      const result = await esbuild.build({
        entryPoints: [{ in: tsPath, out: 'api-routes.generated' }],
        outdir,
        outExtension: { '.js': '.mjs' },
        chunkNames: `${SHARED_CHUNK_DIR}/[name]-[hash]`,
        absWorkingDir: appDir,
        bundle: true,
        splitting: true,
        metafile: true,
        format: 'esm',
        logLevel: 'silent',
        platform: 'node',
        target: 'node18',
        tsconfig: appTsconfig,
        plugins: createCliBundlePlugins(appDir, {
          onLegacySubpathRewrite: (manifestPath) => rewrittenPackageManifests.add(manifestPath),
        }),
        loader: CLI_BUNDLE_LOADERS,
      })
      const entryOutput = path.resolve(outFile)
      const chunkPaths = Object.keys(result.metafile.outputs)
        .map((outputPath) => path.resolve(appDir, outputPath))
        .filter((outputPath) => outputPath !== entryOutput)
      outputHash = contentHash(fs.readFileSync(outFile))
      const metadata: DynamicLoaderCacheMetadata = {
        version: DYNAMIC_LOADER_CACHE_VERSION,
        inputHash,
        outputHash,
        dependencies: {
          ...collectDependencyHashes(appDir, result.metafile.inputs),
          ...hashFilesRelativeTo(appDir, tsconfigPaths),
          ...hashFilesRelativeTo(appDir, [...rewrittenPackageManifests]),
          ...hashFilesRelativeTo(appDir, chunkPaths),
        },
        buildId: crypto.randomUUID(),
        chunks: chunkPaths.map((chunkPath) => path.relative(outdir, chunkPath)),
      }
      fs.writeFileSync(metadataPath, JSON.stringify(metadata))
      pruneStaleChunks(outdir, new Set(chunkPaths))
    }

    return await import(`${pathToFileURL(outFile).href}?cache=${outputHash}`)
  } catch (error) {
    logger.error('Failed to load generated registry', {
      file: path.basename(tsPath),
      filePath: tsPath,
      err: error,
    })
    reportTelemetryError(error, { module: 'shared', code: 'shared.api_routes_load_failed' })
    return { apiRoutes: [] }
  }
}

/**
 * Load a generated registry that older apps may not have generated yet.
 *
 * An absent source file is the supported compatibility case and resolves to
 * `fallback` with a debug log. Any other failure — a compile error, a broken import, a
 * runtime throw at module scope — still resolves to `fallback` so bootstrap
 * keeps working, but is reported at error level: a registry that silently
 * degrades to nothing is exactly how command interceptors stopped applying in
 * worker/CLI processes (#4327, #4491).
 *
 * `onLoadFailure` runs for a broken file; `onMissing` runs for an absent one, for
 * registries whose absence must not read as "nothing registered".
 */
async function loadOptionalGeneratedModule(
  tsPath: string,
  fallback: Record<string, unknown>,
  onLoadFailure?: (error: unknown) => void,
  onMissing?: () => void,
): Promise<Record<string, unknown>> {
  try {
    return await compileAndImport(tsPath, { bootstrapEntry: true })
  } catch (error) {
    if (error instanceof GeneratedFileNotFoundError) {
      logger.debug('Optional generated registry not present, using empty fallback', {
        file: path.basename(tsPath),
      })
      onMissing?.()
      return fallback
    }

    logger.error('Failed to load generated registry', {
      file: path.basename(tsPath),
      filePath: tsPath,
      err: error,
    })
    onLoadFailure?.(error)
    return fallback
  }
}

function recordBootstrapRegistrationsFailure(error: unknown): void {
  markBootstrapRegistrationsFailed()
  getTelemetryRuntime()?.reportError(error, { module: 'shared', code: 'shared.bootstrap_registrations_load_failed' })
}

function recordBootstrapRegistrationsMissing(): void {
  markBootstrapRegistrationsFailed()
  logger.warn('Generated bootstrap registrations are missing; registries that protect data fail closed until `yarn generate` runs', {
    file: 'bootstrap-registrations.generated.ts',
  })
}

function resolveAppRootOrThrow(appRoot?: string): AppRoot {
  const normalizedAppRoot = appRoot ? path.resolve(appRoot) : null
  const resolved: AppRoot | null = normalizedAppRoot
    ? {
        generatedDir: path.join(normalizedAppRoot, '.mercato', 'generated'),
        appDir: normalizedAppRoot,
        mercatoDir: path.join(normalizedAppRoot, '.mercato'),
      }
    : findAppRoot()

  if (!resolved) {
    throw new Error(
      'Could not find app root with .mercato/generated directory. ' +
        'Make sure you run this command from within a Next.js app directory, ' +
        'or run "yarn mercato generate" first to create the generated files.',
    )
  }

  return resolved
}

/**
 * Load the app-level DI registrar (`src/di.ts`) for the dynamic bootstrap path.
 *
 * The Next.js runtime imports `@/di` statically from its own `src/bootstrap.ts` and hands the
 * registrar to `createBootstrap`. Worker, scheduler and CLI processes bootstrap through
 * `bootstrapFromAppRoot` instead, where the `@/` alias does not exist — so without this the app's
 * DI registrations silently never ran there, and every request container paid a failed
 * `import('@/di')` resolution (the compatibility fallback in `lib/di/container.ts`).
 *
 * An absent `src/di.ts` is the supported case and resolves to `null` quietly. A file that exists
 * but cannot be compiled, imported, or does not export `register` is reported at error level and
 * still resolves to `null`, so a broken app DI module degrades the same way a broken generated
 * registry does (#4327, #4491) instead of taking the whole process down.
 */
async function loadAppDiRegistrar(appDir: string): Promise<AppDiRegistrar | null> {
  const tsPath = path.join(appDir, 'src', 'di.ts')
  if (!fs.existsSync(tsPath)) {
    logger.debug('App-level DI module not present, skipping its registrations', { filePath: tsPath })
    return null
  }

  try {
    const appDiModule = await compileAndImport(tsPath, {
      appRoot: appDir,
      outFile: appDiOutFile(path.join(appDir, '.mercato', 'generated')),
      bootstrapEntry: true,
    })
    const register = appDiModule.register
    if (typeof register !== 'function') {
      logger.error('App-level DI module exports no register(); its registrations are skipped', {
        filePath: tsPath,
      })
      return null
    }
    return register as AppDiRegistrar
  } catch (error) {
    logger.error('Failed to load the app-level DI module; its registrations are skipped', {
      filePath: tsPath,
      err: error,
    })
    return null
  }
}

/**
 * Override domains whose applier is not registered by `registerBuiltInModuleOverrideAppliers()`
 * but by importing a domain package for its side effect. `bootstrap-common.ts` does this with a
 * static import right before it dispatches; the dynamic bootstrap path has no bundler to lean on,
 * so it resolves the same modules here — lazily, and only when an app actually declares the
 * domain, so `@open-mercato/shared` keeps its rule of never taking a runtime dependency on a
 * domain package (soft-optional coupling, `packages/core/AGENTS.md` → Cross-Module Coupling).
 */
const OPTIONAL_OVERRIDE_APPLIER_MODULES: Record<string, string> = {
  ai: '@open-mercato/ai-assistant/modules/ai_assistant/lib/ai-overrides',
}

/**
 * Import the side-effect module that registers the applier for every declared override domain
 * that has no built-in one. A domain package the app does not install is not an error — there
 * is nothing for that domain to apply to — so a failed resolution is logged and skipped, and the
 * dispatcher's own "domain not yet wired" warning still fires behind it.
 */
async function ensureOptionalOverrideAppliers(enabledModules: ModuleEntryWithOverrides[]): Promise<void> {
  for (const [domain, specifier] of Object.entries(OPTIONAL_OVERRIDE_APPLIER_MODULES)) {
    const declared = enabledModules.some((entry) => {
      const overrides = entry?.overrides as Record<string, unknown> | undefined
      return Boolean(overrides && overrides[domain])
    })
    if (!declared) continue
    try {
      await import(/* webpackIgnore: true */ /* turbopackIgnore: true */ specifier)
    } catch (error) {
      logger.debug('Optional override applier module is not installed; the domain has nothing to apply to', {
        domain,
        specifier,
        err: error,
      })
    }
  }
}

/**
 * Dispatch `entry.overrides` declared in the app's `src/modules.ts` for the dynamic
 * bootstrap path.
 *
 * The Next.js runtime imports `enabledModules` statically from its own `src/modules.ts` and
 * calls `applyModuleOverridesFromEnabledModules` from `bootstrap-common.ts` before any registry
 * first-loads. Worker, scheduler and CLI processes bootstrap through `bootstrapFromAppRoot`
 * instead, which only ever compiled the generated `modules.cli.generated.ts` — so an app's
 * `entry.overrides` (encryption maps, ACL features, CLI commands, workers, event subscribers,
 * setup, …) silently never applied there. `seed-encryption` seeding the base encryption maps
 * instead of the app's `overrides.encryption.maps` was the concrete symptom (#5582).
 *
 * An app layout with no `src/modules.ts` at all is logged and skipped — that is a real
 * compatibility case, handled the same way an absent `src/di.ts` is. A file that is *present*
 * but fails to compile or import is not: it throws, matching how this same function treats
 * every other mandatory input and how the Next.js runtime treats this same file (a static
 * import in `bootstrap-common.ts`). Degrading there would put `seed-encryption` back on the
 * base encryption maps while still printing success — #5582's outcome, only quieter.
 */
async function loadAppModuleOverrides(appDir: string): Promise<void> {
  const tsPath = path.join(appDir, 'src', 'modules.ts')
  if (!fs.existsSync(tsPath)) {
    logger.debug('App-level modules file not present, skipping entry.overrides dispatch', { filePath: tsPath })
    return
  }

  let enabledModules: unknown
  try {
    const appModulesModule = await compileAndImport(tsPath, {
      appRoot: appDir,
      outFile: appModulesOutFile(path.join(appDir, '.mercato', 'generated')),
      bootstrapEntry: true,
    })
    enabledModules = appModulesModule.enabledModules
  } catch (error) {
    throw new Error(
      `[internal] Failed to load the app-level modules file (${tsPath}); entry.overrides cannot be applied. ` +
        'Refusing to bootstrap with a partial override set.',
      { cause: error },
    )
  }

  if (!Array.isArray(enabledModules)) {
    throw new Error(
      `[internal] The app-level modules file (${tsPath}) exports no enabledModules array; ` +
        'entry.overrides cannot be applied. Refusing to bootstrap with a partial override set.',
    )
  }

  await ensureOptionalOverrideAppliers(enabledModules as ModuleEntryWithOverrides[])
  applyModuleOverridesFromEnabledModules(enabledModules as ModuleEntryWithOverrides[])
}

const CACHE_PROVIDERS_GENERATED_FILE = 'cache-providers.generated.ts'

/**
 * Load the app's generated infrastructure registration in plain Node processes.
 * Both dynamic app bootstrap and bootstrap-free maintenance commands use this path.
 */
export async function loadCacheProviderManifestFromAppRoot(
  appDir: string,
  { generatedDir = path.join(appDir, '.mercato', 'generated'), format = 'esm' }: {
    generatedDir?: string
    format?: 'esm' | 'cjs'
  } = {},
): Promise<CacheProviderRegistration[]> {
  const manifestPath = path.join(generatedDir, CACHE_PROVIDERS_GENERATED_FILE)
  if (!fs.existsSync(manifestPath)) {
    setCacheProviderRegistrations([])
    return []
  }

  const outFile = path.join(generatedDir, `cache-providers.compiled.${format === 'cjs' ? 'cjs' : 'mjs'}`)
  let loaded: Record<string, unknown>
  try {
    if (format === 'cjs') {
      await compileAppSourceFile(manifestPath, { appRoot: appDir, outFile, format, silent: true })
      const requireManifest = createRequire(outFile)
      delete requireManifest.cache[outFile]
      loaded = requireManifest(outFile)
    } else {
      loaded = await compileAndImport(manifestPath, { appRoot: appDir, outFile, allowRecovery: false, silent: true })
    }
  } catch (error) {
    throw new CacheProviderError(
      'load_failed',
      'The cache provider manifest could not be loaded. Check src/providers/cache.ts.',
      { cause: error },
    )
  }

  const registrations = readCacheProviderManifest(loaded)
  setCacheProviderRegistrations(registrations)
  return registrations
}

const RATE_LIMIT_PROVIDERS_GENERATED_FILE = 'rate-limit-providers.generated.ts'

export async function loadRateLimitProviderManifestFromAppRoot(
  appDir: string,
  { generatedDir = path.join(appDir, '.mercato', 'generated'), format = 'esm' }: {
    generatedDir?: string
    format?: 'esm' | 'cjs'
  } = {},
): Promise<RateLimitProviderRegistration[]> {
  const manifestPath = path.join(generatedDir, RATE_LIMIT_PROVIDERS_GENERATED_FILE)
  if (!fs.existsSync(manifestPath)) {
    setRateLimitProviderRegistrations([])
    return []
  }

  const outFile = path.join(generatedDir, `rate-limit-providers.compiled.${format === 'cjs' ? 'cjs' : 'mjs'}`)
  let loaded: Record<string, unknown>
  try {
    if (format === 'cjs') {
      await compileAppSourceFile(manifestPath, { appRoot: appDir, outFile, format, silent: true })
      const requireManifest = createRequire(outFile)
      delete requireManifest.cache[outFile]
      loaded = requireManifest(outFile)
    } else {
      loaded = await compileAndImport(manifestPath, { appRoot: appDir, outFile, allowRecovery: false, silent: true })
    }
  } catch (error) {
    throw new RateLimitProviderError(
      'load_failed',
      'The rate-limit provider manifest could not be loaded. Check src/providers/rate-limit.ts.',
      { cause: error },
    )
  }

  const registrations = readRateLimitProviderManifest(loaded)
  setRateLimitProviderRegistrations(registrations)
  return registrations
}

const KMS_DRIVERS_GENERATED_FILE = 'kms-drivers.generated.ts'

type NodeKmsManifestOptions = { generatedDir?: string; format?: 'esm' | 'cjs' }

async function readNodeKmsManifest(
  appDir: string,
  { generatedDir = path.join(appDir, '.mercato', 'generated'), format = 'esm' }: NodeKmsManifestOptions = {},
): Promise<KmsDriverManifest> {
  const manifestPath = path.join(generatedDir, KMS_DRIVERS_GENERATED_FILE)
  if (!fs.existsSync(manifestPath)) return { kmsDrivers: [] }

  const outFile = path.join(generatedDir, `kms-drivers.compiled.${format === 'cjs' ? 'cjs' : 'mjs'}`)
  try {
    if (format === 'cjs') {
      await compileAppSourceFile(manifestPath, { appRoot: appDir, outFile, format, silent: true })
      const requireManifest = createRequire(outFile)
      delete requireManifest.cache[outFile]
      return requireManifest(outFile)
    }
    return await compileAndImport(manifestPath, { appRoot: appDir, outFile, allowRecovery: false, silent: true })
  } catch (error) {
    throw new KmsDriverError(
      'load_failed',
      '[internal] The KMS driver manifest could not be loaded. Check src/providers/kms.ts.',
      { cause: error },
    )
  }
}

/** Load and register the generated manifest explicitly, including for CommonJS consumers. */
export async function loadKmsDriverManifestFromAppRoot(appDir: string, options?: NodeKmsManifestOptions): Promise<unknown[]> {
  const manifest = await readNodeKmsManifest(appDir, options)
  const registrations = readKmsDriverManifest(manifest)
  const maintenanceProfiles = readKmsMaintenanceProfiles(manifest)
  setKmsDriverRegistrations(registrations)
  setKmsMaintenanceProfiles(maintenanceProfiles)
  return registrations
}

/** Load and register both drivers and optional maintenance profiles for maintenance CLIs. */
export async function loadKmsMaintenanceManifestFromAppRoot(
  appRoot?: string,
  options?: NodeKmsManifestOptions,
): Promise<{ kmsDrivers: unknown[]; kmsMaintenanceProfiles: Record<string, KmsMaintenanceProfile> }> {
  const resolved = resolveAppRootOrThrow(appRoot)
  const manifest = await readNodeKmsManifest(resolved.appDir, {
    generatedDir: options?.generatedDir ?? resolved.generatedDir,
    format: options?.format,
  })
  const kmsDrivers = readKmsDriverManifest(manifest)
  const kmsMaintenanceProfiles = readKmsMaintenanceProfiles(manifest)
  setKmsDriverRegistrations(kmsDrivers)
  setKmsMaintenanceProfiles(kmsMaintenanceProfiles)
  return { kmsDrivers, kmsMaintenanceProfiles }
}

const BACKUP_STORAGE_PROVIDERS_GENERATED_FILE = 'backup-storage-providers.generated.ts'

async function readNodeBackupStorageProviderManifest(
  appDir: string,
  { generatedDir = path.join(appDir, '.mercato', 'generated'), format = 'esm' }: NodeKmsManifestOptions = {},
): Promise<BackupStorageProviderManifest> {
  const manifestPath = path.join(generatedDir, BACKUP_STORAGE_PROVIDERS_GENERATED_FILE)
  if (!fs.existsSync(manifestPath)) return { backupStorageProviders: [] }

  const outFile = path.join(
    generatedDir,
    `backup-storage-providers.compiled.${format === 'cjs' ? 'cjs' : 'mjs'}`,
  )
  try {
    if (format === 'cjs') {
      await compileAppSourceFile(manifestPath, { appRoot: appDir, outFile, format, silent: true })
      const requireManifest = createRequire(outFile)
      delete requireManifest.cache[outFile]
      return requireManifest(outFile)
    }
    return (await compileAndImport(manifestPath, {
      appRoot: appDir,
      outFile,
      allowRecovery: false,
      silent: true,
    })) as unknown as BackupStorageProviderManifest
  } catch (error) {
    throw new BackupStorageDriverError(
      'incompatible_driver',
      '[internal] The backup storage provider manifest could not be loaded. Check src/providers/backup-storage.ts.',
      { cause: error },
    )
  }
}

/** Load and register the generated backup storage provider manifest from an app checkout. */
export async function loadBackupStorageProviderManifestFromAppRoot(
  appDir: string,
  options?: NodeKmsManifestOptions,
): Promise<readonly BackupStorageProviderRegistration[]> {
  const loaded = await readNodeBackupStorageProviderManifest(appDir, options)
  const list = Array.isArray(loaded?.backupStorageProviders) ? loaded.backupStorageProviders : []
  const validated = validateBackupStorageProviderRegistrations(list)
  registerBackupStorageProviderManifest(validated)
  return validated
}

const STORAGE_PROVIDERS_GENERATED_FILE = 'storage-providers.generated.ts'

async function readNodeStorageProviderManifest(
  appDir: string,
  { generatedDir = path.join(appDir, '.mercato', 'generated'), format = 'esm' }: NodeKmsManifestOptions = {},
): Promise<StorageProviderManifest> {
  const manifestPath = path.join(generatedDir, STORAGE_PROVIDERS_GENERATED_FILE)
  if (!fs.existsSync(manifestPath)) {
    return { storageProviders: [], retiredStorageProviderKeys: [] }
  }

  const outFile = path.join(
    generatedDir,
    `storage-providers.compiled.${format === 'cjs' ? 'cjs' : 'mjs'}`,
  )
  try {
    if (format === 'cjs') {
      await compileAppSourceFile(manifestPath, { appRoot: appDir, outFile, format, silent: true })
      const requireManifest = createRequire(outFile)
      delete requireManifest.cache[outFile]
      return requireManifest(outFile)
    }
    return (await compileAndImport(manifestPath, {
      appRoot: appDir,
      outFile,
      allowRecovery: false,
      silent: true,
    })) as unknown as StorageProviderManifest
  } catch (error) {
    throw new StorageDriverError(
      'incompatible_driver',
      '[internal] The storage provider manifest could not be loaded. Check src/providers/storage.ts.',
      { cause: error },
    )
  }
}

/** Load and register the generated storage provider manifest from an app checkout. */
export async function loadStorageProviderManifestFromAppRoot(
  appDir: string,
  options?: NodeKmsManifestOptions,
): Promise<{
  readonly storageProviders: readonly StorageProviderRegistration[]
  readonly retiredStorageProviderKeys: readonly string[]
}> {
  const loaded = await readNodeStorageProviderManifest(appDir, options)
  const list = Array.isArray(loaded?.storageProviders) ? loaded.storageProviders : []
  const retired = Array.isArray(loaded?.retiredStorageProviderKeys) ? loaded.retiredStorageProviderKeys : []
  const validated = validateStorageProviderRegistrations(list, retired)
  registerStorageProviderManifest(validated.storageProviders, validated.retiredStorageProviderKeys)
  return validated
}

const SEARCH_TOKEN_PROVIDERS_GENERATED_FILE = 'search-token-providers.generated.ts'

async function readNodeSearchTokenProviderManifest(
  appDir: string,
  { generatedDir = path.join(appDir, '.mercato', 'generated'), format = 'esm' }: NodeKmsManifestOptions = {},
): Promise<SearchTokenProviderManifest> {
  const manifestPath = path.join(generatedDir, SEARCH_TOKEN_PROVIDERS_GENERATED_FILE)
  if (!fs.existsSync(manifestPath)) return { searchTokenProviders: [] }

  const outFile = path.join(
    generatedDir,
    `search-token-providers.compiled.${format === 'cjs' ? 'cjs' : 'mjs'}`,
  )
  try {
    if (format === 'cjs') {
      await compileAppSourceFile(manifestPath, { appRoot: appDir, outFile, format, silent: true })
      const requireManifest = createRequire(outFile)
      delete requireManifest.cache[outFile]
      return requireManifest(outFile)
    }
    return (await compileAndImport(manifestPath, {
      appRoot: appDir,
      outFile,
      allowRecovery: false,
      silent: true,
    })) as unknown as SearchTokenProviderManifest
  } catch (error) {
    if (isSearchTokenProviderError(error)) throw error
    throw new SearchTokenProviderError(
      'load_failed',
      '[internal] The search-token provider manifest could not be loaded. Check src/providers/search-token.ts.',
      { cause: error },
    )
  }
}

/** Load and register the generated search-token provider manifest from an app checkout. */
export async function loadSearchTokenProviderManifestFromAppRoot(
  appDir: string,
  options?: NodeKmsManifestOptions,
): Promise<readonly SearchTokenProviderRegistration[]> {
  const loaded = await readNodeSearchTokenProviderManifest(appDir, options)
  if (!loaded || typeof loaded !== 'object' || !Array.isArray(loaded.searchTokenProviders)) {
    throw new SearchTokenProviderError(
      'invalid_registration',
      '[internal] The app search-token provider manifest must export a searchTokenProviders array.',
    )
  }
  const validated = validateSearchTokenProviderRegistrations(loaded.searchTokenProviders)
  setSearchTokenProviderRegistrations(validated)
  return validated
}

/** Early search-token provider preparation for CLI/worker entrypoints booting from an app root. */
export async function prepareSearchTokenProviderFromAppRoot(
  appRoot?: string,
  options?: NodeKmsManifestOptions,
): Promise<SearchTokenProviderWithPostgresSupport> {
  const resolved = resolveAppRootOrThrow(appRoot)
  setSearchTokenProviderManifestLoader(() =>
    readNodeSearchTokenProviderManifest(resolved.appDir, {
      generatedDir: options?.generatedDir ?? resolved.generatedDir,
      format: options?.format,
    }),
  )
  return prepareSearchTokenProvider()
}

const FULLTEXT_PROVIDERS_GENERATED_FILE = 'fulltext-providers.generated.ts'

/** Load the generated full-text provider manifest from an app checkout. */
export async function loadFulltextProviderManifestFromAppRoot(
  appDir: string,
  { generatedDir = path.join(appDir, '.mercato', 'generated'), format = 'esm' }: NodeKmsManifestOptions = {},
): Promise<readonly FulltextProviderRegistration[]> {
  const manifestPath = path.join(generatedDir, FULLTEXT_PROVIDERS_GENERATED_FILE)
  if (!fs.existsSync(manifestPath)) return []
  const outFile = path.join(
    generatedDir,
    `fulltext-providers.compiled.${format === 'cjs' ? 'cjs' : 'mjs'}`,
  )
  try {
    let loaded: Record<string, unknown>
    if (format === 'cjs') {
      await compileAppSourceFile(manifestPath, { appRoot: appDir, outFile, format, silent: true })
      const requireManifest = createRequire(outFile)
      delete requireManifest.cache[outFile]
      loaded = requireManifest(outFile) as Record<string, unknown>
    } else {
      loaded = await compileAndImport(manifestPath, {
        appRoot: appDir,
        outFile,
        allowRecovery: false,
        silent: true,
      })
    }
    if (!loaded || typeof loaded !== 'object' || !Array.isArray(loaded.fulltextProviders)) {
      throw new FulltextProviderError('contract_mismatch', { retryable: false })
    }
    return loaded.fulltextProviders as FulltextProviderRegistration[]
  } catch (error) {
    getTelemetryRuntime()?.reportError(error, {
      module: 'shared',
      code: 'shared.fulltext_provider_manifest_load_failed',
    })
    throw new FulltextProviderError('contract_mismatch', { retryable: false })
  }
}

const RATE_LIMIT_ADMISSION_PROVIDERS_GENERATED_FILE = 'rate-limit-admission-providers.generated.ts'

async function readNodeRateLimitAdmissionProviderManifest(
  appDir: string,
  { generatedDir = path.join(appDir, '.mercato', 'generated'), format = 'esm' }: NodeKmsManifestOptions = {},
): Promise<RateLimitAdmissionProviderManifest> {
  const manifestPath = path.join(generatedDir, RATE_LIMIT_ADMISSION_PROVIDERS_GENERATED_FILE)
  if (!fs.existsSync(manifestPath)) return { rateLimitAdmissionProviders: [] }

  const outFile = path.join(
    generatedDir,
    `rate-limit-admission-providers.compiled.${format === 'cjs' ? 'cjs' : 'mjs'}`,
  )
  try {
    if (format === 'cjs') {
      await compileAppSourceFile(manifestPath, { appRoot: appDir, outFile, format, silent: true })
      const requireManifest = createRequire(outFile)
      delete requireManifest.cache[outFile]
      return requireManifest(outFile)
    }
    return (await compileAndImport(manifestPath, {
      appRoot: appDir,
      outFile,
      allowRecovery: false,
      silent: true,
    })) as unknown as RateLimitAdmissionProviderManifest
  } catch (error) {
    if (isRateLimitAdmissionProviderError(error)) throw error
    throw new RateLimitAdmissionProviderError(
      'load_failed',
      '[internal] The rate-limit admission provider manifest could not be loaded. Check src/providers/rate-limit-admission.ts.',
      { cause: error },
    )
  }
}

/** Load and register the generated rate-limit admission provider manifest from an app checkout. */
export async function loadRateLimitAdmissionProviderManifestFromAppRoot(
  appDir: string,
  options?: NodeKmsManifestOptions,
): Promise<readonly RateLimitAdmissionProviderRegistration[]> {
  const loaded = await readNodeRateLimitAdmissionProviderManifest(appDir, options)
  if (!loaded || typeof loaded !== 'object' || !Array.isArray(loaded.rateLimitAdmissionProviders)) {
    throw new RateLimitAdmissionProviderError(
      'invalid_registration',
      '[internal] The app rate-limit admission provider manifest must export a rateLimitAdmissionProviders array.',
    )
  }
  const validated = validateRateLimitAdmissionProviderRegistrations(loaded.rateLimitAdmissionProviders)
  setRateLimitAdmissionProviderRegistrations(validated)
  return validated
}

/** Early rate-limit admission provider preparation for Node entrypoints booting from an app root. */
export async function prepareRateLimitAdmissionProviderFromAppRoot(
  appRoot?: string,
  options?: NodeKmsManifestOptions,
): Promise<Awaited<ReturnType<typeof prepareRateLimitAdmissionProvider>>> {
  if (!readSelectedRateLimitAdmissionProviderId(process.env)) {
    return { kind: 'disabled' }
  }
  const resolved = resolveAppRootOrThrow(appRoot)
  setRateLimitAdmissionProviderManifestLoader(() =>
    readNodeRateLimitAdmissionProviderManifest(resolved.appDir, {
      generatedDir: options?.generatedDir ?? resolved.generatedDir,
      format: options?.format,
    }),
  )
  return prepareRateLimitAdmissionProvider()
}

/**
 * True when the current CLI invocation is `entities check-kms-readiness`, which inspects KMS
 * readiness through its own strict read-only Vault reader and must not crash during bootstrap if
 * `OM_KMS_DRIVER` is already set or unreachable.
 */
export function isKmsReadinessCheckCliInvocation(argv: ReadonlyArray<string> = process.argv): boolean {
  const positional: string[] = []
  for (const arg of argv.slice(2)) {
    if (arg === '--') break
    if (arg.startsWith('-')) continue
    positional.push(arg)
    if (positional.length === 2) break
  }
  return positional[0] === 'entities' && positional[1] === 'check-kms-readiness'
}

/**
 * Early KMS provider phase for processes that consume tenant keys without the full app bootstrap
 * (the encryption preflight child process, key-consuming maintenance commands). Loads the app
 * registrations when `OM_KMS_DRIVER` is set, runs any registered database binding check, then
 * starts the selected driver.
 */
export async function prepareKmsDriverFromAppRoot(appRoot?: string): Promise<PreparedKmsDriver> {
  const selectedId = readSelectedKmsDriverId(process.env)
  if (!selectedId) {
    if (!getKmsDatabaseBindingChecker()) return { kind: 'legacy' }
    return prepareKmsDriver()
  }
  const resolved = resolveAppRootOrThrow(appRoot)
  setKmsDriverManifestLoader(() => readNodeKmsManifest(resolved.appDir, { generatedDir: resolved.generatedDir }))
  return prepareKmsDriver()
}

const OCR_PROVIDERS_GENERATED_FILE = 'ocr-providers.generated.ts'

type NodeOcrManifestOptions = { generatedDir?: string; format?: 'esm' | 'cjs' }

async function readNodeOcrManifest(
  appDir: string,
  { generatedDir = path.join(appDir, '.mercato', 'generated'), format = 'esm' }: NodeOcrManifestOptions = {},
): Promise<OcrProviderManifest> {
  const manifestPath = path.join(generatedDir, OCR_PROVIDERS_GENERATED_FILE)
  if (!fs.existsSync(manifestPath)) return { ocrProviders: [] }

  const outFile = path.join(generatedDir, `ocr-providers.compiled.${format === 'cjs' ? 'cjs' : 'mjs'}`)
  try {
    if (format === 'cjs') {
      await compileAppSourceFile(manifestPath, { appRoot: appDir, outFile, format, silent: true })
      const requireManifest = createRequire(outFile)
      delete requireManifest.cache[outFile]
      return requireManifest(outFile)
    }
    return await compileAndImport(manifestPath, { appRoot: appDir, outFile, allowRecovery: false, silent: true })
  } catch (error) {
    throw new OcrProviderError(
      'load_failed',
      '[internal] The OCR provider manifest could not be loaded. Check src/providers/ocr.ts.',
      { cause: error },
    )
  }
}

/** Load and register the generated OCR provider manifest explicitly, including for CommonJS consumers. */
export async function loadOcrProviderManifestFromAppRoot(appDir: string, options?: NodeOcrManifestOptions): Promise<unknown[]> {
  const registrations = readOcrProviderManifest(await readNodeOcrManifest(appDir, options))
  setOcrProviderRegistrations(registrations)
  return registrations
}

/** Register the lazy OCR provider manifest loader for CLI/worker processes without throwing on invalid OCR env vars. */
export async function prepareOcrProviderFromAppRoot(appRoot?: string): Promise<void> {
  try {
    const selection = readSelectedOcrProvider(process.env)
    if (selection.kind === 'off') return
  } catch {
    // Defer invalid OM_DOCUMENT_OCR_PROVIDER errors to OCR call sites / readiness snapshots so unrelated CLI commands still boot.
  }
  const resolved = resolveAppRootOrThrow(appRoot)
  const manifestPath = path.join(resolved.generatedDir, OCR_PROVIDERS_GENERATED_FILE)
  if (!fs.existsSync(manifestPath)) return
  setOcrProviderManifestLoader(() => readNodeOcrManifest(resolved.appDir, { generatedDir: resolved.generatedDir }))
}

/**
 * Dynamically load bootstrap data from a resolved app directory.
 *
 * IMPORTANT: This only works in unbundled contexts (CLI, tsx).
 * Do NOT use this in Next.js bundled code - use static imports instead.
 *
 * For CLI context, we skip loading modules.generated.ts which has Next.js dependencies.
 * CLI commands are discovered separately via the CLI module system.
 *
 * @param appRoot - Optional explicit app root path. If not provided, will search from cwd.
 * @returns The loaded bootstrap data
 * @throws Error if app root cannot be found or generated files are missing
 */
async function loadBootstrapDataWithActiveEsbuild(appRoot?: string): Promise<BootstrapData> {
  const resolved = resolveAppRootOrThrow(appRoot)

  const { generatedDir } = resolved

  if (!(await ensureSharedBootstrapBuild(resolved.appDir, generatedDir))) {
    ensureMikroOrmV7GeneratedCacheCompatibility(resolved.appDir)
  }

  // IMPORTANT: Load entity IDs FIRST and register them before loading modules.
  // This is because modules (e.g., ce.ts files) use E.xxx.xxx at module scope,
  // and they need entity IDs to be available when they're imported.
  const entityIdsModule = await compileAndImport(path.join(generatedDir, 'entities.ids.generated.ts'), { bootstrapEntry: true })
  registerEntityIds(entityIdsModule.E as BootstrapData['entityIds'])

  // Now load the rest of the generated files.
  // modules.cli.generated.ts excludes Next.js-dependent code (routes, APIs, widgets)
  const [
    modulesModule,
    diModule,
    searchModule,
    commandLoadersModule,
    webResearchModule,
    commandInterceptorsModule,
    interceptorsModule,
    enrichersModule,
    workflowsModule,
    eventsModule,
    crudFormSectionModule,
    apiRoutesModule,
  ] = await Promise.all([
    compileAndImport(path.join(generatedDir, 'modules.cli.generated.ts'), { bootstrapEntry: true }),
    compileAndImport(path.join(generatedDir, 'di.generated.ts'), { bootstrapEntry: true }),
    loadOptionalGeneratedModule(path.join(generatedDir, 'search.generated.ts'), { searchModuleConfigs: [] }),
    loadOptionalGeneratedModule(path.join(generatedDir, 'command-loaders.generated.ts'), { commandLoaderEntries: [] }),
    loadOptionalGeneratedModule(path.join(generatedDir, 'web-research-adapters.generated.ts'), {
      webResearchAdapterEntries: [],
    }),
    loadOptionalGeneratedModule(path.join(generatedDir, 'command-interceptors.generated.ts'), {
      commandInterceptorEntries: [],
    }),
    loadOptionalGeneratedModule(
      path.join(generatedDir, 'interceptors.generated.ts'),
      { interceptorEntries: [] },
      (error) => {
        getTelemetryRuntime()?.reportError(error, { module: 'shared', code: 'shared.api_interceptors_load_failed' })
        throw error
      },
    ),
    loadOptionalGeneratedModule(
      path.join(generatedDir, 'enrichers.generated.ts'),
      { enricherEntries: [] },
      (error) => {
        getTelemetryRuntime()?.reportError(error, { module: 'shared', code: 'shared.response_enrichers_load_failed' })
        throw error
      },
    ),
    loadOptionalGeneratedModule(path.join(generatedDir, 'workflows.generated.ts'), { allCodeWorkflows: [] }),
    loadOptionalGeneratedModule(path.join(generatedDir, 'events.generated.ts'), {}),
    loadOptionalGeneratedModule(path.join(generatedDir, 'crud-form-section-facts.generated.ts'), {
      crudFormSectionServerModules: [],
    }),
    // Standalone workers (e.g. events worker running CALL_OPEN_MERCATO rules) never
    // execute the Next.js API catch-all dispatcher, so they need the API route manifest
    // registered during bootstrap. Compile it in its own code-split bundle so app-local
    // routes stay lazy and cannot break the shared bootstrap chunk graph.
    loadApiRoutesManifestWithActiveEsbuild(resolved.appDir, generatedDir),
  ])
  const entitiesModule = crudFormSectionModule.crudFormSectionOrmEntities
    ? null
    : await compileAndImport(path.join(generatedDir, 'entities.generated.ts'), { bootstrapEntry: true })
  const entities = crudFormSectionModule.crudFormSectionOrmEntities ?? entitiesModule?.entities
  const entityOwnershipEntries = (
    crudFormSectionModule.crudFormSectionOrmEntityOwnership
    ?? entitiesModule?.entityOwnershipEntries
  ) as BootstrapData['entityOwnershipEntries'] | undefined

  return {
    modules: modulesModule.modules as BootstrapData['modules'],
    apiRoutes: (Array.isArray(apiRoutesModule.apiRoutes) ? apiRoutesModule.apiRoutes : []) as BootstrapData['apiRoutes'],
    entities: entities as BootstrapData['entities'],
    ...(Array.isArray(entityOwnershipEntries) ? { entityOwnershipEntries } : {}),
    diRegistrars: [
      ...(diModule.diRegistrars as BootstrapData['diRegistrars']),
      appValueRegistrar('webResearchAdapterEntries', webResearchModule.webResearchAdapterEntries ?? []),
    ],
    entityIds: entityIdsModule.E as BootstrapData['entityIds'],
    // Search configs are needed by workers for indexing
    searchModuleConfigs: (searchModule.searchModuleConfigs ?? []) as BootstrapData['searchModuleConfigs'],
    commandLoaderEntries: (commandLoadersModule.commandLoaderEntries ?? []) as BootstrapData['commandLoaderEntries'],
    // Command interceptors must apply in worker/CLI processes too — the
    // interceptor registry is per-process, so relying on the Next.js runtime's
    // registration silently no-ops every interceptor for queued/CLI commands
    // (#4327).
    commandInterceptorEntries: (commandInterceptorsModule.commandInterceptorEntries ??
      []) as BootstrapData['commandInterceptorEntries'],
    // Code workflow definitions are needed by workers to resume code-defined instances
    codeWorkflows: (workflowsModule.allCodeWorkflows ?? []) as BootstrapData['codeWorkflows'],
    eventModuleConfigs: eventsModule.eventModuleConfigs as BootstrapData['eventModuleConfigs'],
    crudFormSectionServerModules: (crudFormSectionModule.crudFormSectionServerModules ?? []) as BootstrapData['crudFormSectionServerModules'],
    // API interceptors must apply in CLI/MCP processes too — API-backed AI tools
    // execute CRUD routes in-process, so leaving interceptorEntries empty silently
    // bypasses module API interceptors on MCP tool calls.
    interceptorEntries: (interceptorsModule.interceptorEntries ?? []) as BootstrapData['interceptorEntries'],
    // Response enrichers populate watchedTables for post-commit presence invalidation
    // in worker/scheduler/CLI processes and provide intentional CRUD-read parity with HTTP.
    enricherEntries: (enrichersModule.enricherEntries ?? []) as BootstrapData['enricherEntries'],
    // Empty UI-related data - not needed for CLI
    dashboardWidgetEntries: [],
    injectionWidgetEntries: [],
    injectionTables: [],
    componentOverrideEntries: [],
  }
}

export async function loadBootstrapData(appRoot?: string): Promise<BootstrapData> {
  return withEsbuildLifecycle(() => loadBootstrapDataWithActiveEsbuild(appRoot))
}

/**
 * The Next.js runtime fills the notification type registry from the app's
 * `src/bootstrap-common.ts`. Worker and CLI processes act on notifications too:
 * the persistent `deliver-notification` subscriber resolves a type's default
 * channels and `nonOptOut` flag, and notification actions dispatch only the
 * commands a registered type declares. Without this the registry is empty there
 * and those lookups silently fall back as if the type did not exist.
 */
async function registerNotificationTypesForProcess(notificationTypes: unknown[]): Promise<void> {
  if (notificationTypes.length === 0) return
  const { registerNotificationTypes } = await import(
    '@open-mercato/core/modules/notifications/lib/notification-type-registry'
  )
  registerNotificationTypes(notificationTypes as Parameters<typeof registerNotificationTypes>[0], { replace: true })
}

/**
 * Create and execute bootstrap in CLI context.
 *
 * This is a convenience function that finds the app root, loads the generated
 * data dynamically, and runs bootstrap. Use this in CLI entry points.
 *
 * Returns the loaded bootstrap data so the CLI can register modules directly
 * (avoids module resolution issues when importing @open-mercato/cli/mercato).
 *
 * @param appRoot - Optional explicit app root path
 * @returns The loaded bootstrap data (modules, entities, etc.)
 */
export async function bootstrapFromAppRoot(appRoot?: string): Promise<BootstrapData> {
  const { createBootstrap, waitForAsyncRegistration } = await import('./factory.js')
  const resolved = resolveAppRootOrThrow(appRoot)
  // All generated and app-source loads compile through esbuild, so they share one lifecycle
  // scope: without it `loadBootstrapData` releases the helper process and each later load silently
  // starts a new one that nothing ever stops.
  const {
    data,
    appDiRegistrar,
    runBootstrapRegistrations,
    notificationTypes,
  } = await withEsbuildLifecycle(async () => {
    // Dispatch the app's `entry.overrides` (src/modules.ts) BEFORE any registry
    // first-loads — the `bootstrap()` call below runs `registerModules(data.modules)`,
    // and `registerCliModules` in the mercato bin right after this function returns;
    // both read the override side-registry this populates.
    await loadAppModuleOverrides(resolved.appDir)
    if (readSelectedCacheProviderId(process.env)) {
      await loadCacheProviderManifestFromAppRoot(resolved.appDir, { generatedDir: resolved.generatedDir })
    }
    if (readRateLimitEnabled(process.env) && readSelectedRateLimitProviderId(process.env)) {
      await loadRateLimitProviderManifestFromAppRoot(resolved.appDir, { generatedDir: resolved.generatedDir })
      await prepareRateLimitProviderSelection({ skipStartupHealthcheck: true })
    }
    await prepareRateLimitAdmissionProviderFromAppRoot(resolved.appDir, { generatedDir: resolved.generatedDir })
    // Register the KMS driver manifest loader lazily even when OM_KMS_DRIVER is unset so read-only
    // diagnostics like `entities check-kms-readiness` can resolve registered driver settings.
    setKmsDriverManifestLoader(() => readNodeKmsManifest(resolved.appDir, { generatedDir: resolved.generatedDir }))
    if (!isKmsReadinessCheckCliInvocation()) {
      await prepareKmsDriverFromAppRoot(resolved.appDir)
    }
    await prepareOcrProviderFromAppRoot(resolved.appDir)
    await prepareSearchTokenProviderFromAppRoot(resolved.appDir, {
      generatedDir: resolved.generatedDir,
    })
    const fulltextSelected = Boolean(process.env.FULLTEXT_DRIVER?.trim() || process.env.MEILISEARCH_HOST?.trim())
    const fulltextRegistrations = fulltextSelected
      ? await loadFulltextProviderManifestFromAppRoot(resolved.appDir, { generatedDir: resolved.generatedDir })
      : []
    setFulltextProviderManifestLoader(async () => ({ fulltextProviders: fulltextRegistrations }))
    if (process.env[BACKUP_STORAGE_PROVIDER_ENV]?.trim()) {
      await loadBackupStorageProviderManifestFromAppRoot(resolved.appDir, {
        generatedDir: resolved.generatedDir,
      })
    }
    await loadStorageProviderManifestFromAppRoot(resolved.appDir, {
      generatedDir: resolved.generatedDir,
    })
    const data = await loadBootstrapData(resolved.appDir)
    const [appDiRegistrar, bootstrapRegistrationsModule, notificationsModule] = await Promise.all([
      loadAppDiRegistrar(resolved.appDir),
      loadOptionalGeneratedModule(
        path.join(resolved.generatedDir, 'bootstrap-registrations.generated.ts'),
        { runBootstrapRegistrations: () => undefined },
        recordBootstrapRegistrationsFailure,
        recordBootstrapRegistrationsMissing,
      ),
      loadOptionalGeneratedModule(
        path.join(resolved.generatedDir, 'notifications.generated.ts'),
        { notificationTypes: [] },
      ),
    ])
    return {
      data,
      appDiRegistrar,
      runBootstrapRegistrations: bootstrapRegistrationsModule.runBootstrapRegistrations as () => void,
      notificationTypes: Array.isArray(notificationsModule.notificationTypes) ? notificationsModule.notificationTypes : [],
    }
  })
  runBootstrapRegistrations()
  await registerNotificationTypesForProcess(notificationTypes)
  const bootstrap = createBootstrap(data, appDiRegistrar ? { appDiRegistrar } : {})
  bootstrap()
  // In CLI context, wait for async registrations (UI widgets, search configs, etc.)
  await waitForAsyncRegistration()

  return data
}
