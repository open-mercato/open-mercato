/**
 * OpenAPI JSON Generator
 *
 * Generates a static openapi.generated.json file at build time.
 * This allows CLI tools (like MCP dev server) to access API endpoint
 * information without requiring a running Next.js app.
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import type { ModuleEntry, PackageResolver } from '../resolver'
import { getEnabledModuleIdentities } from '../module-identity'
import { SCAN_CONFIGS, stripModuleCodeExtension } from './scanner'
import { resolveNamedObjectExport } from './module-registry'
import { generatedDerivedCrudRouteIndex, readDerivedCrudFormSectionRouteIndex } from './form-sections'
import {
  calculateChecksum,
  calculateStructureChecksum,
  readChecksumRecord,
  writeChecksumRecord,
  logGenerationResult,
  type GeneratorResult,
  createGeneratorResult,
} from '../utils'

export interface GenerateOpenApiOptions {
  resolver: PackageResolver
  quiet?: boolean
}

type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

const HTTP_METHODS: HttpMethod[] = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']

interface ApiRouteInfo {
  path: string
  moduleId: string
  methods: HttpMethod[]
  openApiPath: string
  /** Set for legacy per-method files (`api/<method>/*.ts`), which serve exactly this method. */
  method?: HttpMethod
}

interface OpenApiInputManifest {
  version: 2
  inputPaths: string[]
}

interface OpenApiInputContext {
  enabled: ModuleEntry[]
  apiRoots: string[]
  moduleIdentity: Array<{
    id: string
    from: string
    appBase: string
    pkgBase: string
  }>
}

interface OpenApiBundleResult {
  doc: Record<string, any> | null
  inputPaths: string[]
  qualifierFailure?: string
}

const OPENAPI_INPUT_MANIFEST_VERSION = 2

function createOpenApiInputContext(resolver: PackageResolver): OpenApiInputContext {
  const enabled = resolver.loadEnabledModules()
  const apiRoots: string[] = []
  const moduleIdentity = enabled.map((entry) => {
    const roots = resolver.getModulePaths(entry)
    apiRoots.push(path.join(roots.appBase, 'api'), path.join(roots.pkgBase, 'api'))
    return {
      id: entry.id,
      from: entry.from ?? '@open-mercato/core',
      appBase: path.resolve(roots.appBase),
      pkgBase: path.resolve(roots.pkgBase),
    }
  })
  return { enabled, apiRoots, moduleIdentity }
}

function readOpenApiInputManifest(filePath: string): OpenApiInputManifest | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<OpenApiInputManifest>
    if (
      parsed.version !== OPENAPI_INPUT_MANIFEST_VERSION
      || !Array.isArray(parsed.inputPaths)
      || parsed.inputPaths.some((entry) => typeof entry !== 'string')
    ) {
      return null
    }
    return {
      version: OPENAPI_INPUT_MANIFEST_VERSION,
      inputPaths: Array.from(new Set(parsed.inputPaths.map((entry) => path.resolve(entry))))
        .sort((a, b) => a.localeCompare(b)),
    }
  } catch {
    return null
  }
}

/** All successful bundle inputs, including generated producers; null means unknown. */
export function getOpenApiGeneratorDependencies(resolver: PackageResolver): readonly string[] | null {
  return readOpenApiInputManifest(
    path.join(resolver.getOutputDir(), 'openapi.generated.inputs.json'),
  )?.inputPaths ?? null
}

/**
 * Returns source inputs from the last successful bundle, including paths since
 * deleted. An empty result does not prove that no dependencies exist: missing or
 * invalid manifests require the watcher's conservative unknown-change fallback.
 */
export function getOpenApiWatchInputs(resolver: PackageResolver): string[] {
  const inputPaths = getOpenApiGeneratorDependencies(resolver)
  if (!inputPaths) return []

  const packageNames = new Set([
    '@open-mercato/core',
    ...resolver.loadEnabledModules().map((entry) => entry.from ?? '@open-mercato/core'),
  ])
  const generatedRoots = Array.from(new Set([
    path.resolve(resolver.getOutputDir()),
    ...Array.from(packageNames, (name) => path.resolve(resolver.getPackageOutputDir(name))),
  ]))
  return inputPaths.filter((inputPath) => !generatedRoots.some((root) => {
    const relative = path.relative(root, inputPath)
    return relative === '' || (
      relative !== '..'
      && !relative.startsWith(`..${path.sep}`)
      && !path.isAbsolute(relative)
    )
  }))
}

function trackedPathRecord(filePath: string): string {
  try {
    const stat = fs.statSync(filePath)
    if (stat.isFile()) {
      return `${path.resolve(filePath)}:${calculateChecksum(fs.readFileSync(filePath, 'utf8'))}`
    }
    return `${path.resolve(filePath)}:${stat.size}:${stat.mtimeMs}`
  } catch {
    return `missing:${path.resolve(filePath)}`
  }
}

function calculateOpenApiInputFingerprint(
  resolver: PackageResolver,
  context: OpenApiInputContext,
  manifest: OpenApiInputManifest,
): string {
  const rootDir = resolver.getRootDir()
  const appDir = resolver.getAppDir()
  const configPaths = [
    resolver.getModulesConfigPath(),
    path.join(resolver.getOutputDir(), generatedDerivedCrudRouteIndex),
    path.join(rootDir, 'package.json'),
    path.join(rootDir, 'yarn.lock'),
    path.join(rootDir, 'package-lock.json'),
    path.join(rootDir, 'pnpm-lock.yaml'),
    path.join(rootDir, 'tsconfig.json'),
    path.join(rootDir, 'tsconfig.base.json'),
    path.join(appDir, 'package.json'),
    path.join(appDir, 'tsconfig.json'),
  ]
  const trackedRecords = [...manifest.inputPaths, ...configPaths]
    .map(trackedPathRecord)
    .sort((a, b) => a.localeCompare(b))
  return calculateChecksum(JSON.stringify({
    version: OPENAPI_INPUT_MANIFEST_VERSION,
    modules: context.moduleIdentity,
    routeStructure: calculateStructureChecksum(context.apiRoots),
    trackedRecords,
    environment: {
      node: process.version,
      nodeEnv: process.env.NODE_ENV ?? '',
      publicAppUrl: process.env.NEXT_PUBLIC_APP_URL ?? '',
    },
  }))
}

function resolveExistingPath(paths: string[]): string | null {
  for (const candidate of paths) {
    if (fs.existsSync(candidate)) return candidate
  }
  return null
}

function findNearestPackageRoot(startDir: string): string | null {
  let currentDir = startDir
  while (true) {
    if (fs.existsSync(path.join(currentDir, 'package.json'))) return currentDir
    const parentDir = path.dirname(currentDir)
    if (parentDir === currentDir) return null
    currentDir = parentDir
  }
}

/**
 * Walk API directories and return files keyed by their extensionless relative path.
 * Later bases override earlier ones, so pass the package directory before the app directory.
 */
function collectApiFiles(
  bases: string[],
  include: (name: string) => boolean,
  skipDirs?: (name: string) => boolean,
): Map<string, string> {
  const files = new Map<string, string>()
  const walk = (base: string, dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === '__tests__' || entry.name === '__mocks__') continue
        if (skipDirs?.(entry.name)) continue
        walk(base, fullPath)
      } else if (entry.isFile() && include(entry.name)) {
        const relPath = path.relative(base, fullPath).split(path.sep).join('/')
        files.set(stripModuleCodeExtension(relPath), fullPath)
      }
    }
  }
  for (const base of bases) {
    if (fs.existsSync(base)) walk(base, base)
  }
  return files
}

/**
 * Find all API route files and extract their OpenAPI specs.
 */
async function findApiRoutes(
  resolver: PackageResolver,
  enabled: ModuleEntry[],
): Promise<ApiRouteInfo[]> {
  const routes: ApiRouteInfo[] = []

  for (const entry of enabled) {
    const modId = entry.id
    const roots = resolver.getModulePaths(entry)

    const apiApp = path.join(roots.appBase, 'api')
    const apiPkg = path.join(roots.pkgBase, 'api')

    const addRoute = (fullPath: string, routeSegs: string[], methods: HttpMethod[], method?: HttpMethod) => {
      const metadataPath = resolveNamedObjectExport(fullPath, 'metadata')?.path
      const routePath = typeof metadataPath === 'string' && metadataPath
        ? metadataPath
        : `/${modId}${routeSegs.length ? '/' + routeSegs.join('/') : ''}`
      const apiPath = `/api/${routePath.replace(/^\/+/, '')}`
        // Convert [param] to {param} for OpenAPI format
        .replace(/\[([^\]]+)\]/g, '{$1}')

      routes.push({
        path: fullPath,
        moduleId: modId,
        methods,
        openApiPath: apiPath,
        ...(method ? { method } : {}),
      })
    }

    // Collect the same files the API route manifest serves (package first, app overrides):
    // route.* files, plain api/*.ts files, and legacy api/<method>/*.ts files.
    const routeFiles = collectApiFiles([apiPkg, apiApp], SCAN_CONFIGS.apiRoutes.include)
    for (const [logicalPath, fullPath] of routeFiles) {
      addRoute(fullPath, logicalPath.split('/').slice(0, -1), await detectMethods(fullPath))
    }

    const plainFiles = collectApiFiles(
      [apiPkg, apiApp],
      SCAN_CONFIGS.apiPlainFiles.include,
      SCAN_CONFIGS.apiPlainFiles.skipDirs,
    )
    for (const [logicalPath, fullPath] of plainFiles) {
      const methods = await detectMethods(fullPath)
      if (methods.length === 0) continue
      addRoute(fullPath, logicalPath.split('/'), methods)
    }

    for (const method of HTTP_METHODS) {
      const methodDir = method.toLowerCase()
      const methodFiles = collectApiFiles(
        [path.join(apiPkg, methodDir), path.join(apiApp, methodDir)],
        SCAN_CONFIGS.apiMethodFiles.include,
      )
      for (const [logicalPath, fullPath] of methodFiles) {
        addRoute(fullPath, logicalPath.split('/'), [method], method)
      }
    }
  }

  const enabledIds = new Set(enabled.map(({ id }) => id))
  const derived = readDerivedCrudFormSectionRouteIndex(resolver.getOutputDir())
  routes.push(...derived.filter(({ moduleId }) => enabledIds.has(moduleId)).map(({ moduleId, routePath, methods, fileName }) => ({
    moduleId, methods,
    path: path.join(resolver.getOutputDir(), fileName),
    openApiPath: `/api${routePath}`.replace(/\[([^\]]+)\]/g, '{$1}'),
  })))
  return routes
}

/**
 * Detect which HTTP methods are exported from a route file.
 */
async function detectMethods(filePath: string): Promise<HttpMethod[]> {
  const methods: HttpMethod[] = []
  const content = fs.readFileSync(filePath, 'utf-8')

  for (const method of HTTP_METHODS) {
    // Check for export { GET }, export const GET, export async function GET
    const patterns = [
      new RegExp(`export\\s+(const|async\\s+function|function)\\s+${method}\\b`),
      new RegExp(`export\\s*\\{[^}]*\\b${method}\\b[^}]*\\}`),
    ]
    if (patterns.some((p) => p.test(content))) {
      methods.push(method)
    }
  }

  return methods
}

/**
 * Parse openApi export from route file source code statically.
 * This extracts basic operation info without needing to compile the file.
 */
function parseOpenApiFromSource(filePath: string): Record<string, any> | null {
  try {
    const content = fs.readFileSync(filePath, 'utf-8')

    // Check if file exports openApi
    if (!content.includes('export const openApi') && !content.includes('export { openApi')) {
      return null
    }

    // Extract operationId, summary, description from the source
    const result: Record<string, any> = {}
    const methods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']

    for (const method of methods) {
      // Look for method specs in the openApi object
      // Pattern: GET: { operationId: '...', summary: '...', ... }
      const methodPattern = new RegExp(
        `${method}\\s*:\\s*\\{([^}]+(?:\\{[^}]*\\}[^}]*)*)\\}`,
        's'
      )
      const methodMatch = content.match(methodPattern)

      if (methodMatch) {
        const methodContent = methodMatch[1]
        const spec: Record<string, any> = {}

        // Extract operationId
        const opIdMatch = methodContent.match(/operationId\s*:\s*['"]([^'"]+)['"]/)
        if (opIdMatch) spec.operationId = opIdMatch[1]

        // Extract summary
        const summaryMatch = methodContent.match(/summary\s*:\s*['"]([^'"]+)['"]/)
        if (summaryMatch) spec.summary = summaryMatch[1]

        // Extract description
        const descMatch = methodContent.match(/description\s*:\s*['"]([^'"]+)['"]/)
        if (descMatch) spec.description = descMatch[1]

        // Extract tags
        const tagsMatch = methodContent.match(/tags\s*:\s*\[([^\]]*)\]/)
        if (tagsMatch) {
          const tagsContent = tagsMatch[1]
          const tags = tagsContent.match(/['"]([^'"]+)['"]/g)
          if (tags) {
            spec.tags = tags.map(t => t.replace(/['"]/g, ''))
          }
        }

        if (Object.keys(spec).length > 0) {
          result[method] = spec
        }
      }
    }

    return Object.keys(result).length > 0 ? result : null
  } catch {
    return null
  }
}

/**
 * Generate a complete OpenAPI document by bundling route files with esbuild
 * and executing the bundle to call buildOpenApiDocument from @open-mercato/shared.
 *
 * esbuild compiles TypeScript with legacy decorator support (reads experimentalDecorators
 * from tsconfig.json), avoiding the TC39 decorator mismatch that breaks tsx-based imports.
 * External packages (zod, mikro-orm, etc.) are resolved from node_modules at runtime.
 */
async function generateOpenApiViaBundle(
  routes: ApiRouteInfo[],
  resolver: PackageResolver,
  quiet: boolean
): Promise<OpenApiBundleResult> {
  let esbuild: typeof import('esbuild')
  try {
    esbuild = await import('esbuild')
  } catch {
    if (!quiet) console.log('[OpenAPI] esbuild not available, skipping bundle approach')
    return { doc: null, inputPaths: [] }
  }

  const { execFileSync } = await import('node:child_process')

  const rootDir = resolver.getRootDir()
  const appDir = resolver.getAppDir()
  const sharedPackageRoot = resolver.getPackageRoot('@open-mercato/shared')
  const corePackageRoot = resolver.getPackageRoot('@open-mercato/core')
  const tsconfigPath = resolveExistingPath([
    path.join(appDir, 'tsconfig.json'),
    path.join(rootDir, 'tsconfig.base.json'),
    path.join(rootDir, 'tsconfig.json'),
  ])
  const generatorPath = path.join(sharedPackageRoot, 'src', 'lib', 'openapi', 'generator.ts')
  const coreGeneratedRoot = path.join(corePackageRoot, 'generated')

  if (!fs.existsSync(generatorPath)) {
    if (!quiet) {
      console.log(`[OpenAPI] Generator source not found at ${generatorPath}, skipping bundle approach`)
    }
    return { doc: null, inputPaths: [] }
  }

  let inputPaths: string[] = []

  // Build the entry script that imports all routes and calls buildOpenApiDocument
  const importLines: string[] = [
    `import { buildOpenApiDocument } from ${JSON.stringify(generatorPath)};`,
  ]
  const routeMapLines: string[] = []

  for (let i = 0; i < routes.length; i++) {
    const route = routes[i]
    importLines.push(`import * as R${i} from ${JSON.stringify(route.path)};`)
    // Use [param] format so normalizePath in buildOpenApiDocument extracts path params
    const bracketPath = route.openApiPath.replace(/\{([^}]+)\}/g, '[$1]')
    routeMapLines.push(`  [${JSON.stringify(bracketPath)}, ${JSON.stringify(route.moduleId)}, ${JSON.stringify(route.method ?? null)}, R${i}],`)
  }

  const entryScript = `${importLines.join('\n')}

const routeEntries = [
${routeMapLines.join('\n')}
];

const modules = new Map();
for (const [apiPath, moduleId, method, mod] of routeEntries) {
  if (!modules.has(moduleId)) modules.set(moduleId, { id: moduleId, apis: [] });
  // Legacy per-method files serve only their directory's method, via a default or named handler.
  const handlers = method
    ? { [method]: mod.default ?? mod[method] ?? mod.handler, openApi: mod.openApi }
    : mod;
  modules.get(moduleId).apis.push({
    path: apiPath,
    handlers,
    metadata: mod.metadata,
  });
}

const doc = buildOpenApiDocument([...modules.values()], {
  title: 'Open Mercato API',
  version: '1.0.0',
  description: 'Auto-generated OpenAPI specification',
  servers: [{ url: process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000' }],
});

// Deep-clone to break shared object references before serializing.
// The zodToJsonSchema memo cache returns the same object instance for
// fields like currencyCode that appear on both parent and child schemas.
// A naive WeakSet-based circular-ref guard would drop the second occurrence,
// causing properties to vanish from the generated spec (while the field
// still appears in the 'required' array, since those are plain strings).
const deepClone = (v, ancestors = []) => {
  if (v === null || typeof v !== 'object') return v;
  if (typeof v === 'bigint') return Number(v);
  if (typeof v === 'function') return undefined;
  if (ancestors.includes(v)) return undefined;  // true circular ref
  const next = [...ancestors, v];
  if (Array.isArray(v)) return v.map((item) => deepClone(item, next));
  const out = {};
  for (const [k, val] of Object.entries(v)) {
    const cloned = deepClone(val, next);
    if (cloned !== undefined) out[k] = cloned;
  }
  return out;
};
process.stdout.write(JSON.stringify(deepClone(doc), (_, v) =>
  typeof v === 'bigint' ? Number(v) : v
));
`

  // Plugin: stub next/* imports (not available outside Next.js app context).
  // The stub is CommonJS on purpose: esbuild rejects a named import that an ESM
  // stub does not declare (e.g. `ImageResponse` from `next/og`), and one such
  // import would fail the whole bundle and drop the schemas of every route.
  // A CommonJS stub accepts any named import, like the missing-package stub below.
  // The listed names are own properties because esbuild copies only those to the import
  // namespace: they stay callable at module load, any other name is `undefined` there.
  const stubNextPlugin = {
    name: 'stub-next',
    setup(build: any) {
      build.onResolve({ filter: /^next($|\/)/ }, () => ({
        path: 'next-stub',
        namespace: 'next-stub',
      }))
      build.onLoad({ filter: /.*/, namespace: 'next-stub' }, () => ({
        contents: [
          'const p = new Proxy(function(){}, {',
          '  get() { return p; },',
          '  apply() { return p; },',
          '  construct() { return p; },',
          '});',
          'for (const name of [',
          '  "default", "NextRequest", "NextResponse", "headers", "cookies", "after",',
          '  "redirect", "notFound", "useRouter", "usePathname",',
          '  "useSearchParams", "permanentRedirect", "revalidatePath",',
          ']) p[name] = p;',
          'module.exports = p;',
        ].join('\n'),
        loader: 'js' as const,
      }))
    },
  }

  // Plugin: resolve workspace imports, aliases, and subpath imports
  const resolveProjectImportsPlugin = {
    name: 'resolve-project-imports',
    setup(build: any) {
      // @open-mercato/<pkg>/<path> → packageRoot/src/<path>.ts
      build.onResolve({ filter: /^@open-mercato\// }, (args: any) => {
        const withoutScope = args.path.slice('@open-mercato/'.length)
        const slashIdx = withoutScope.indexOf('/')
        const pkg = slashIdx === -1 ? withoutScope : withoutScope.slice(0, slashIdx)
        const rest = slashIdx === -1 ? '' : withoutScope.slice(slashIdx + 1)
        const packageName = `@open-mercato/${pkg}`
        const packageRoot = resolver.getPackageRoot(packageName)

        const base = rest
          ? path.join(packageRoot, 'src', rest)
          : path.join(packageRoot, 'src', 'index')

        for (const ext of ['.ts', '.tsx', '/index.ts', '/index.tsx']) {
          if (fs.existsSync(base + ext)) return { path: base + ext }
        }
        return undefined
      })

      // @/.mercato/* → app/.mercato/* (tsconfig paths)
      build.onResolve({ filter: /^@\/\.mercato\// }, (args: any) => {
        const rest = args.path.slice('@/'.length) // '.mercato/generated/...'
        const base = path.join(appDir, rest)
        for (const ext of ['.ts', '.tsx', '/index.ts', '/index.tsx', '']) {
          if (fs.existsSync(base + ext)) return { path: base + ext }
        }
        return undefined
      })

      // @/* → app/src/* (tsconfig paths)
      build.onResolve({ filter: /^@\// }, (args: any) => {
        const rest = args.path.slice('@/'.length)
        const base = path.join(appDir, 'src', rest)
        for (const ext of ['.ts', '.tsx', '/index.ts', '/index.tsx']) {
          if (fs.existsSync(base + ext)) return { path: base + ext }
        }
        return undefined
      })

      // #generated/* → importer package generated/*, then core package generated/* (Node subpath imports)
      build.onResolve({ filter: /^#generated\// }, (args: any) => {
        const rest = args.path.slice('#generated/'.length)
        const generatedRoots = [coreGeneratedRoot]
        const importerPackageRoot = typeof args.importer === 'string' && args.importer
          ? findNearestPackageRoot(path.dirname(args.importer))
          : null
        if (importerPackageRoot) generatedRoots.unshift(path.join(importerPackageRoot, 'generated'))
        for (const generatedRoot of generatedRoots) {
          const base = path.join(generatedRoot, rest)
          for (const ext of ['.ts', '/index.ts']) {
            if (fs.existsSync(base + ext)) return { path: base + ext }
          }
        }
        return undefined
      })
    },
  }

  // Plugin: externalize installed packages, stub missing ones
  const nodeBuiltins = new Set([
    'assert', 'buffer', 'child_process', 'cluster', 'console', 'constants',
    'crypto', 'dgram', 'dns', 'domain', 'events', 'fs', 'http', 'http2',
    'https', 'module', 'net', 'os', 'path', 'perf_hooks', 'process',
    'punycode', 'querystring', 'readline', 'repl', 'stream', 'string_decoder',
    'sys', 'timers', 'tls', 'tty', 'url', 'util', 'v8', 'vm', 'wasi',
    'worker_threads', 'zlib', 'async_hooks', 'diagnostics_channel', 'inspector',
    'trace_events',
  ])
  const externalNonWorkspacePlugin = {
    name: 'external-non-workspace',
    setup(build: any) {
      build.onResolve({ filter: /^[^./]/ }, (args: any) => {
        if (path.isAbsolute(args.path)) return undefined
        if (args.path.startsWith('@open-mercato/')) return undefined
        if (args.path.startsWith('@/')) return undefined
        if (args.path.startsWith('#generated/')) return undefined
        if (args.path.startsWith('next')) return undefined
        // Let esbuild handle Node builtins (with or without node: prefix)
        if (args.path.startsWith('node:')) return undefined
        const topLevel = args.path.split('/')[0]
        if (nodeBuiltins.has(topLevel)) return undefined

        // Extract package name (handle scoped packages like @mikro-orm/core)
        const pkgName = args.path.startsWith('@')
          ? args.path.split('/').slice(0, 2).join('/')
          : topLevel
        const pkgDir = path.join(rootDir, 'node_modules', pkgName)
        if (fs.existsSync(pkgDir)) return { external: true }

        // Package not installed — provide CJS stub (allows any named import)
        return { path: args.path, namespace: 'missing-pkg' }
      })
      build.onLoad({ filter: /.*/, namespace: 'missing-pkg' }, () => ({
        contents: 'var h={get:(_,k)=>k==="__esModule"?true:p};var p=new Proxy(function(){return p},{get:h.get,apply:()=>p,construct:()=>p});module.exports=p;',
        loader: 'js' as const,
      }))
    },
  }

  const bundleDir = fs.mkdtempSync(path.join(resolver.getOutputDir(), '.openapi-'))
  const bundlePath = path.join(bundleDir, 'bundle.mjs')
  try {
    const buildResult = await esbuild.build({
      stdin: {
        contents: entryScript,
        resolveDir: appDir,
        sourcefile: 'openapi-entry.ts',
        loader: 'ts',
      },
      bundle: true,
      metafile: true,
      absWorkingDir: rootDir,
      format: 'esm',
      platform: 'node',
      target: 'node24',
      outfile: bundlePath,
      write: true,
      ...(tsconfigPath ? { tsconfig: tsconfigPath } : {}),
      logLevel: 'silent',
      jsx: 'automatic',
      plugins: [stubNextPlugin, resolveProjectImportsPlugin, externalNonWorkspacePlugin],
    })

    inputPaths = Object.keys(buildResult.metafile?.inputs ?? {})
      .filter((inputPath) => !inputPath.startsWith('<'))
      .map((inputPath) => path.resolve(rootDir, inputPath))
      .filter((inputPath) => fs.existsSync(inputPath))
      .sort((a, b) => a.localeCompare(b))

    const stdout = execFileSync(process.execPath, [bundlePath], {
      timeout: 60_000,
      maxBuffer: 20 * 1024 * 1024,
      encoding: 'utf-8',
      env: { ...process.env, NODE_NO_WARNINGS: '1' },
      cwd: rootDir,
    })

    const lastLine = stdout.trim().split('\n').pop()!
    const doc = JSON.parse(lastLine) as Record<string, any>

    if (!quiet) {
      const pathCount = Object.keys(doc.paths || {}).length
      const withBody = Object.values(doc.paths || {}).reduce((n: number, methods: any) => {
        for (const m of Object.values(methods)) {
          if ((m as any)?.requestBody) n++
        }
        return n
      }, 0)
      console.log(`[OpenAPI] Bundle approach: ${pathCount} paths, ${withBody} with requestBody schemas`)
    }

    return { doc, inputPaths }
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err)
    const stderr = (err as any)?.stderr
    const esbuildErrors = (err as any)?.errors as Array<{ text: string; location?: { file: string } }> | undefined
    if (!quiet) {
      console.log(`[OpenAPI] Bundle approach failed, will use static fallback: ${errMsg.split('\n')[0]}`)
      if (esbuildErrors?.length) {
        const unique = new Map<string, string>()
        for (const e of esbuildErrors) {
          const key = e.text
          if (!unique.has(key)) unique.set(key, e.location?.file ?? '')
        }
        for (const [text, file] of [...unique.entries()].slice(0, 10)) {
          // esbuild reports the file relative to absWorkingDir; a basename alone
          // ("route.ts") does not tell which of hundreds of route files failed.
          console.log(`[OpenAPI]   ${text}${file ? ` (${file})` : ''}`)
        }
        if (unique.size > 10) console.log(`[OpenAPI]   ... and ${unique.size - 10} more`)
      }
      if (stderr) {
        for (const line of String(stderr).trim().split('\n').slice(0, 3)) {
          console.log(`[OpenAPI]   ${line}`)
        }
      }
    }
    const qualifierFailure = /Cannot derive CrudForm section host: [^\r\n]+/.exec(`${errMsg}\n${String(stderr ?? '')}`)?.[0]
    return { doc: null, inputPaths, qualifierFailure }
  } finally {
    // Shut down esbuild's persistent Go service so it does not deadlock at
    // process exit when a plugin request is still in flight.
    try { await esbuild.stop() } catch {}
    try { fs.rmSync(bundleDir, { recursive: true, force: true }) } catch {}
  }
}

/**
 * Build OpenAPI paths from discovered routes.
 * Extracts basic operation info from route files statically.
 */
function buildOpenApiPaths(routes: ApiRouteInfo[]): Record<string, any> {
  const paths: Record<string, any> = {}

  for (const route of routes) {
    const pathEntry: Record<string, any> = {}

    // Try to extract OpenAPI specs from source
    const openApiSpec = parseOpenApiFromSource(route.path)

    for (const method of route.methods) {
      const methodLower = method.toLowerCase()
      const spec = openApiSpec?.[method]

      // Generate a default operationId if not found
      const pathSegments = route.openApiPath
        .replace(/^\/api\//, '')
        .replace(/\{[^}]+\}/g, 'by_id')
        .split('/')
        .filter(Boolean)
        .join('_')
      const defaultOperationId = `${methodLower}_${pathSegments}`

      pathEntry[methodLower] = {
        operationId: spec?.operationId || defaultOperationId,
        summary: spec?.summary || `${method} ${route.openApiPath}`,
        description: spec?.description || `${method} operation for ${route.openApiPath}`,
        tags: spec?.tags || [route.openApiPath.split('/')[2] || 'api'],
        responses: {
          '200': {
            description: 'Successful response',
          },
        },
      }
    }

    if (Object.keys(pathEntry).length > 0) {
      paths[route.openApiPath] = { ...paths[route.openApiPath], ...pathEntry }
    }
  }

  return paths
}

/**
 * Generate the OpenAPI JSON file.
 */
export async function generateOpenApi(options: GenerateOpenApiOptions): Promise<GeneratorResult> {
  const { resolver, quiet = false } = options
  const result = createGeneratorResult()

  const outputDir = resolver.getOutputDir()
  const outFile = path.join(outputDir, 'openapi.generated.json')
  const checksumFile = path.join(outputDir, 'openapi.generated.checksum')
  const inputManifestFile = path.join(outputDir, 'openapi.generated.inputs.json')

  getEnabledModuleIdentities(resolver, resolver.loadEnabledModules())

  // Ensure output directory exists
  if (!fs.existsSync(outputDir)) {
    fs.mkdirSync(outputDir, { recursive: true })
  }

  const inputContext = createOpenApiInputContext(resolver)
  const existingChecksums = readChecksumRecord(checksumFile)
  const existingManifest = readOpenApiInputManifest(inputManifestFile)

  if (
    existingChecksums?.structure
    && existingManifest
    && fs.existsSync(outFile)
    && calculateChecksum(fs.readFileSync(outFile, 'utf8')) === existingChecksums.content
    && calculateOpenApiInputFingerprint(resolver, inputContext, existingManifest) === existingChecksums.structure
  ) {
    result.filesUnchanged.push(outFile)
    if (!quiet) {
      console.log(`[OpenAPI] Skipped (inputs unchanged): ${outFile}`)
    }
    return result
  }

  // Find all API routes
  const routes = await findApiRoutes(resolver, inputContext.enabled)

  if (!quiet) {
    console.log(`[OpenAPI] Found ${routes.length} API route files`)
  }

  // Determine project root (cli package is at packages/cli/src/lib/generators/)
  // Try esbuild bundle approach first — produces full requestBody/response schemas
  const bundleResult = await generateOpenApiViaBundle(routes, resolver, quiet)
  let doc: Record<string, any> | null = bundleResult.doc

  if (!doc && readDerivedCrudFormSectionRouteIndex(outputDir).length) {
    throw new Error(bundleResult.qualifierFailure ?? '[generate] Could not validate generated CrudForm section-policy OpenAPI schemas')
  }

  // Fallback to static regex approach (extracts operationId/summary/tags but no schemas)
  if (!doc) {
    if (!quiet) {
      console.warn(
        '[OpenAPI] ⚠ Bundling failed; falling back to static regex extraction — '
        + 'request/response schemas are OMITTED from the generated document. '
        + 'The usual cause is a route file importing a module specifier that does not resolve.',
      )
    }
    const paths = buildOpenApiPaths(routes)
    doc = {
      openapi: '3.1.0',
      info: {
        title: 'Open Mercato API',
        version: '1.0.0',
        description: 'Auto-generated OpenAPI specification',
      },
      servers: [
        { url: process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000' },
      ],
      paths,
      components: {
        securitySchemes: {
          bearerAuth: {
            type: 'http',
            scheme: 'bearer',
            bearerFormat: 'JWT',
            description: 'Send an `Authorization: Bearer <token>` header with a valid API token.',
          },
        },
      },
    }
  }

  const output = JSON.stringify(doc, null, 2)
  const checksum = calculateChecksum(output)
  let structureChecksum = ''

  if (bundleResult.doc && bundleResult.inputPaths.length > 0) {
    const manifest: OpenApiInputManifest = {
      version: OPENAPI_INPUT_MANIFEST_VERSION,
      inputPaths: Array.from(new Set(bundleResult.inputPaths)).sort((a, b) => a.localeCompare(b)),
    }
    fs.writeFileSync(inputManifestFile, `${JSON.stringify(manifest, null, 2)}\n`)
    structureChecksum = calculateOpenApiInputFingerprint(resolver, inputContext, manifest)
  } else {
    try { fs.unlinkSync(inputManifestFile) } catch {}
  }

  // Check if unchanged
  const existingOutputMatches = fs.existsSync(outFile)
    && calculateChecksum(fs.readFileSync(outFile, 'utf8')) === checksum
  if (existingChecksums && existingChecksums.content === checksum && existingOutputMatches) {
    if (existingChecksums.structure !== structureChecksum) {
      writeChecksumRecord(checksumFile, { content: checksum, structure: structureChecksum })
    }
    result.filesUnchanged.push(outFile)
    if (!quiet) {
      console.log(`[OpenAPI] Skipped (unchanged): ${outFile}`)
    }
    return result
  }

  // Write the file
  fs.writeFileSync(outFile, output)
  writeChecksumRecord(checksumFile, { content: checksum, structure: structureChecksum })

  result.filesWritten.push(outFile)

  if (!quiet) {
    logGenerationResult(outFile, true)
    const pathCount = Object.keys(doc.paths || {}).length
    console.log(`[OpenAPI] Generated ${pathCount} API paths`)
  }

  return result
}
