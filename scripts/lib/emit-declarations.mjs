import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { glob } from 'glob'
import { atomicWriteFileSync } from './add-js-extension.mjs'

const require = createRequire(import.meta.url)
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

// Mirrors DEFAULT_IGNORE in scripts/build-package.mjs: every module esbuild compiles
// into dist gets a declaration, so wildcard `exports` resolve types for the same files.
const IGNORE = [
  '**/node_modules/**',
  '**/__tests__/**',
  '**/*.test.ts',
  '**/*.test.tsx',
  '**/*.typecheck.ts',
  '**/*.typecheck.tsx',
]

// Relative specifiers ending in .json inside emitted declarations
// (`import x from './en.json'`, `import("./en.json")`).
const JSON_SPECIFIER = /(?:from\s+|import\(\s*)(['"])(\.{1,2}\/[^'"]+\.json)\1/g

const toPosix = (value) => value.split(sep).join('/')

function tscBin() {
  return join(dirname(require.resolve('typescript/package.json')), 'bin', 'tsc')
}

/**
 * Emit `.d.ts` files for a package's sources next to its built JavaScript, so the
 * published `types` export condition can point at `dist/**\/*.d.ts` instead of the
 * TypeScript sources.
 *
 * One `tsc --emitDeclarationOnly --noCheck` run covers every root (a package can
 * build several source roots, e.g. core's `src` and `generated`), using the
 * package's own tsconfig.json for compiler options. Sibling @open-mercato packages
 * resolve as external libraries and are not re-emitted. Declarations are staged in
 * a temp directory, then written atomically under each root's outDir; stale `.d.ts`
 * files from removed sources are pruned. Authored `.d.ts` files in a root are copied
 * as-is, and JSON files that emitted declarations import are copied when the
 * runtime build did not already place them in dist.
 *
 * Declaration diagnostics (e.g. TS4058, TS7056) fail the build: they mean a public
 * type cannot be written to the published declarations.
 *
 * @param {string} packageDir absolute package directory
 * @param {{ name?: string, roots?: Array<{ dir: string, outDir: string }> }} [options]
 */
export async function emitDeclarations(packageDir, options = {}) {
  const { name = packageDir, roots = [{ dir: 'src', outDir: 'dist' }] } = options
  const existingRoots = roots.filter((root) => existsSync(join(packageDir, root.dir)))
  if (existingRoots.length === 0) return { files: 0 }

  const packageTsconfig = join(packageDir, 'tsconfig.json')
  const stageDir = mkdtempSync(join(tmpdir(), 'om-declarations-'))
  try {
    const configPath = join(stageDir, 'tsconfig.json')
    const config = {
      extends: existsSync(packageTsconfig) ? packageTsconfig : join(repoRoot, 'tsconfig.base.json'),
      compilerOptions: {
        noEmit: false,
        declaration: true,
        emitDeclarationOnly: true,
        declarationMap: false,
        noCheck: true,
        incremental: false,
        composite: false,
        rootDir: packageDir,
        // A `paths` entry that names a sibling's source makes that file part of this program, and
        // tsc then writes its declaration into the sibling's src. Resolve siblings by `exports`.
        paths: {},
        outDir: join(stageDir, 'out'),
      },
      include: existingRoots.flatMap((root) => [
        toPosix(join(packageDir, root.dir, '**/*.ts')),
        toPosix(join(packageDir, root.dir, '**/*.tsx')),
      ]),
      exclude: IGNORE.map((pattern) => toPosix(join(packageDir, pattern))),
    }
    writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`)

    const run = spawnSync(process.execPath, [tscBin(), '-p', configPath], {
      cwd: packageDir,
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
    })
    if (run.error || run.status !== 0) {
      process.stderr.write(run.stdout ?? '')
      process.stderr.write(run.stderr ?? '')
      throw new Error(`[build:${name}] declaration emit failed (tsc exit ${run.status ?? run.signal})`)
    }

    const written = new Set()
    let files = 0
    for (const root of existingRoots) {
      const sourceRoot = join(packageDir, root.dir)
      const targetRoot = join(packageDir, root.outDir)
      const stagedRoot = join(stageDir, 'out', root.dir)
      const emitted = existsSync(stagedRoot)
        ? await glob('**/*.d.ts', { cwd: stagedRoot, nodir: true })
        : []
      for (const file of emitted) {
        const target = join(targetRoot, file)
        const contents = readFileSync(join(stagedRoot, file), 'utf8')
        atomicWriteFileSync(target, contents)
        written.add(target)
        files += 1
        copyReferencedJson(contents, join(sourceRoot, dirname(file)), dirname(target))
      }
      const authored = await glob('**/*.d.ts', { cwd: sourceRoot, nodir: true, ignore: IGNORE })
      for (const file of authored) {
        const target = join(targetRoot, file)
        if (written.has(target)) continue
        atomicWriteFileSync(target, readFileSync(join(sourceRoot, file)))
        written.add(target)
        files += 1
      }
    }

    // Remove declarations left behind by deleted or renamed sources. esbuild never
    // writes .d.ts files, so every .d.ts under a root's outDir belongs to this step.
    for (const root of existingRoots) {
      const targetRoot = join(packageDir, root.outDir)
      const previous = await glob('**/*.d.ts', { cwd: targetRoot, nodir: true, absolute: true })
      for (const file of previous) {
        if (written.has(file)) continue
        const owningRoot = existingRoots
          .map((candidate) => join(packageDir, candidate.outDir))
          .filter((dir) => !relative(dir, file).startsWith('..'))
          .sort((a, b) => b.length - a.length)[0]
        if (owningRoot === targetRoot) rmSync(file, { force: true })
      }
    }

    console.log(`[build:${name}] emitted ${files} declaration files`)
    return { files }
  } finally {
    rmSync(stageDir, { recursive: true, force: true })
  }
}

function copyReferencedJson(declaration, sourceDir, targetDir) {
  for (const match of declaration.matchAll(JSON_SPECIFIER)) {
    const source = resolve(sourceDir, match[2])
    const target = resolve(targetDir, match[2])
    if (existsSync(target) || !existsSync(source)) continue
    atomicWriteFileSync(target, readFileSync(source))
  }
}
