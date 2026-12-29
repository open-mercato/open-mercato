import * as esbuild from 'esbuild'
import { glob } from 'glob'
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, rmSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { atomicWriteFileSync, createAtomicWritePlugin } from './lib/add-js-extension.mjs'
import { emitDeclarations } from './lib/emit-declarations.mjs'

// `*.typecheck.*` files exist only so `tsc --noEmit` can assert a type contract;
// nothing imports them, so they are excluded here for the same reason tests are —
// a published package should not ship them.
const DEFAULT_IGNORE = [
  '**/__tests__/**',
  '**/*.test.ts',
  '**/*.test.tsx',
  '**/*.typecheck.ts',
  '**/*.typecheck.tsx',
]

async function resolveEntryPoints(packageDir, entryPoints, extraIgnore) {
  if (Array.isArray(entryPoints)) return entryPoints
  return glob(entryPoints, {
    cwd: packageDir,
    ignore: [...DEFAULT_IGNORE, ...extraIgnore],
    absolute: true,
  })
}

function ownedSourceMapDigest(sourceMapPath, outbase) {
  try {
    const contents = readFileSync(sourceMapPath, 'utf8')
    const sourceMap = JSON.parse(contents)
    if (!Array.isArray(sourceMap?.sources) || !sourceMap.sources.length) return null
    if (sourceMap.sourceRoot !== undefined && typeof sourceMap.sourceRoot !== 'string') return null
    const owned = sourceMap.sources.every((source) => {
      if (typeof source !== 'string') return false
      const sourcePath = resolve(dirname(sourceMapPath), sourceMap.sourceRoot ?? '', source)
      const relativeSourcePath = relative(outbase, sourcePath)
      return relativeSourcePath !== '..' && !relativeSourcePath.startsWith(`..${sep}`) && !isAbsolute(relativeSourcePath)
    })
    return owned ? createHash('sha256').update(contents).digest('hex') : null
  } catch {
    return null
  }
}

function outputIdentity(filePath) {
  const stat = lstatSync(filePath, { bigint: true, throwIfNoEntry: false })
  return stat?.isFile() ? `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}` : null
}

async function snapshotCompiledOutputs(outdir, outbase) {
  const maps = await glob('**/*.map', { cwd: outdir, nodir: true, absolute: true, dot: true })
  return maps.flatMap((mapPath) => {
    const mapIdentity = outputIdentity(mapPath)
    if (!mapIdentity) return []
    const mapDigest = ownedSourceMapDigest(mapPath, outbase)
    if (!mapDigest) return []
    const outputPath = mapPath.slice(0, -4)
    return [{ mapPath, mapIdentity, mapDigest, outputPath, fileIdentity: outputIdentity(outputPath) }]
  })
}

async function copyJsonFiles(packageDir, outdir, ignore) {
  const srcRoot = join(packageDir, 'src')
  const jsonFiles = await glob('src/**/*.json', {
    cwd: packageDir,
    ignore: ['**/node_modules/**', ...ignore],
    absolute: true,
  })
  for (const jsonFile of jsonFiles) {
    const destPath = join(outdir, relative(srcRoot, jsonFile))
    atomicWriteFileSync(destPath, readFileSync(jsonFile))
  }
}

// Enterprise manifests still point `types` at sources and are changed by the core team only
// (CONTRIBUTING.md § Enterprise Module Contributions), so their builds emit no declarations yet.
export const isEnterprisePackage = (packageDir) => /^enterprise(-|$)/.test(basename(packageDir))

// Shared package builder. Every packages/*/build.mjs should call this instead of
// inlining its own esbuild + addJsExtension plugin.
//
// Options:
//   name                 — friendly label for console output (default: basename of packageDir)
//   entryPoints          — glob string or absolute path array (default: 'src/**/*.{ts,tsx}')
//   extraIgnore          — extra glob ignore patterns for entry discovery
//   outdir               — output directory relative to packageDir (default: 'dist')
//   outbase              — esbuild outbase relative to packageDir (default: 'src')
//   format/platform/target/jsx/sourcemap/bundle — esbuild passthroughs
//   esbuildOverrides     — raw esbuild options merged last (write is always forced off)
//   extraPlugins         — esbuild plugins prepended before the atomic-write plugin
//   rewriteOptions       — options for createAtomicWritePlugin (skipExtensions, skipTemplateLiterals, resolveGeneratedImport)
//   clearDist            — prune obsolete source-map-owned outputs after successful compilation (default: false)
//   copyJson             — copy src/**/*.json to dist after build (default: false)
//   copyJsonIgnore       — extra ignore patterns for JSON copy
//   watch                — use esbuild.context().watch() instead of one-shot build (default: false)
//   declarations         — emit .d.ts files with tsc after the build (default: true, except in
//                          Enterprise packages; never in watch mode).
//                          `true` emits `outbase` into `outdir`; `{ roots: [{ dir, outDir }] }` emits several
//                          source roots in one tsc run; `false` skips (for extra builds of the same package).
//   beforeBuild({packageDir, outdir})         — optional async hook run before build
//   afterBuild({packageDir, outdir, result})  — optional async hook run after successful build
export async function buildPackage(packageDir, userOptions = {}) {
  const {
    name = basename(packageDir),
    entryPoints = 'src/**/*.{ts,tsx}',
    extraIgnore = [],
    outdir = 'dist',
    outbase = 'src',
    format = 'esm',
    platform = 'node',
    target = 'node18',
    jsx = 'automatic',
    sourcemap = true,
    bundle = false,
    esbuildOverrides = {},
    extraPlugins = [],
    rewriteOptions = {},
    clearDist = false,
    copyJson = false,
    copyJsonIgnore = [],
    watch = false,
    declarations = !isEnterprisePackage(packageDir),
    beforeBuild,
    afterBuild,
  } = userOptions

  const resolvedOutdir = join(packageDir, outdir)
  const resolvedOutbase = join(packageDir, outbase)

  let previousOutputs = clearDist
    ? await snapshotCompiledOutputs(resolvedOutdir, resolvedOutbase)
    : []

  if (typeof beforeBuild === 'function') {
    await beforeBuild({ packageDir, outdir: resolvedOutdir })
  }

  const resolvedEntryPoints = await resolveEntryPoints(packageDir, entryPoints, extraIgnore)
  if (resolvedEntryPoints.length === 0) {
    console.error(`[build:${name}] no entry points found`)
    process.exit(1)
  }
  console.log(`[build:${name}] found ${resolvedEntryPoints.length} entry points`)

  const buildOptions = {
    absWorkingDir: packageDir,
    entryPoints: resolvedEntryPoints,
    outdir: resolvedOutdir,
    outbase: resolvedOutbase,
    format,
    platform,
    target,
    jsx,
    sourcemap,
    bundle,
    ...esbuildOverrides,
    write: false,
    plugins: [
      ...extraPlugins,
      createAtomicWritePlugin(rewriteOptions),
      {
        name: 'prune-obsolete-outputs',
        setup(build) {
          build.onEnd((result) => {
            if (result.errors.length || !result.outputFiles?.length) return
            const currentOutputPaths = new Set(result.outputFiles.map((file) => file.path))
            for (const { mapPath, mapIdentity, mapDigest, outputPath, fileIdentity } of previousOutputs) {
              if (currentOutputPaths.has(mapPath) || outputIdentity(mapPath) !== mapIdentity) continue
              if (currentOutputPaths.has(outputPath) || outputIdentity(outputPath) !== fileIdentity) continue
              if (ownedSourceMapDigest(mapPath, resolvedOutbase) !== mapDigest) continue
              rmSync(outputPath, { force: true })
              rmSync(mapPath, { force: true })
            }
            previousOutputs = []
          })
        },
      },
    ],
  }

  if (watch) {
    const context = await esbuild.context(buildOptions)
    await context.watch()
    console.log(`[build:${name}] watching for changes...`)
    return { context }
  }

  const result = await esbuild.build(buildOptions)
  if (result.errors && result.errors.length > 0) {
    console.error(`[build:${name}] build errors:`, result.errors)
    process.exit(1)
  }

  if (copyJson) {
    await copyJsonFiles(packageDir, resolvedOutdir, copyJsonIgnore)
  }

  if (typeof afterBuild === 'function') {
    await afterBuild({ packageDir, outdir: resolvedOutdir, result })
  }

  if (declarations) {
    await emitDeclarations(packageDir, {
      name,
      roots: declarations === true ? [{ dir: outbase, outDir: outdir }] : declarations.roots,
    })
  }

  console.log(`[build:${name}] built successfully`)
  return { result }
}
