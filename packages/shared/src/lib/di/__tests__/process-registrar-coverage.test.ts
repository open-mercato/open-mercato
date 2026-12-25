/**
 * `processContainerCompatibilityReason()` in `packages/shared/src/lib/di/container.ts`
 * disables the `OM_PROCESS_CONTAINER_ROOT=on` optimization for the entire application
 * if even ONE enabled module `di.ts` registrar omits `defineProcessDiRegistrar(...)`
 * — and only logs that fallback at `logger.debug`.
 *
 * This guard scans every workspace module and app `di.ts` file (plus every module
 * declared in `apps/mercato/src/modules.ts`) so a newly added or edited module
 * cannot silently disable process-root DI again.
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'

const repoRoot = path.resolve(__dirname, '../../../../../..')
const scanRoots = ['packages', 'apps'].map((dir) => path.join(repoRoot, dir))

const NON_MODULE_PACKAGE_ROOT_HELPERS = new Set([
  'packages/ai-assistant/src/di.ts',
  'packages/search/src/di.ts',
])

const COMPAT_SHIM_PATTERN = /^packages\/core\/src\/compat\/modules\/[^/]+\/di\.ts$/

function collectDiFiles(dir: string, out: string[]): void {
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return
  }
  for (const entry of entries) {
    if (entry === 'node_modules' || entry === 'dist' || entry === '.next' || entry === '.mercato') continue
    const full = path.join(dir, entry)
    let isDir = false
    try {
      isDir = statSync(full).isDirectory()
    } catch {
      continue
    }
    if (isDir) {
      collectDiFiles(full, out)
    } else if (entry === 'di.ts') {
      out.push(full)
    }
  }
}

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ')
}

function toRepoRelative(file: string): string {
  return path.relative(repoRoot, file).split(path.sep).join('/')
}

function buildWorkspacePackageRoots(): Map<string, string> {
  const map = new Map<string, string>()
  const packagesDir = path.join(repoRoot, 'packages')
  for (const entry of readdirSync(packagesDir)) {
    const pkgJsonPath = path.join(packagesDir, entry, 'package.json')
    if (!existsSync(pkgJsonPath)) continue
    const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as { name?: string }
    if (typeof pkg.name === 'string' && pkg.name.length > 0) {
      map.set(pkg.name, path.join(packagesDir, entry))
    }
  }
  return map
}

function parseEnabledModulesSource(source: string): Array<{ id: string; from: string }> {
  const cleaned = stripComments(source)
  const entries: Array<{ id: string; from: string }> = []
  const pattern = /\{\s*id:\s*['"]([^'"]+)['"]\s*,\s*from:\s*['"]([^'"]+)['"]/g
  let match: RegExpExecArray | null
  while ((match = pattern.exec(cleaned)) !== null) {
    entries.push({ id: match[1], from: match[2] })
  }
  return entries
}

const allDiFiles: string[] = []
for (const root of scanRoots) collectDiFiles(root, allDiFiles)

const moduleAndAppDiFiles = allDiFiles
  .map((file) => ({ file, rel: toRepoRelative(file) }))
  .filter(({ rel }) => !NON_MODULE_PACKAGE_ROOT_HELPERS.has(rel) && !COMPAT_SHIM_PATTERN.test(rel))

const compatShimDiFiles = allDiFiles
  .map((file) => ({ file, rel: toRepoRelative(file) }))
  .filter(({ rel }) => COMPAT_SHIM_PATTERN.test(rel))

describe('Process-safe DI registrar coverage', () => {
  it('scans the full workspace so the guard cannot pass vacuously', () => {
    expect(moduleAndAppDiFiles.length).toBeGreaterThan(80)
  })

  it('marks every workspace module and app di.ts registrar with defineProcessDiRegistrar', () => {
    const missing = moduleAndAppDiFiles
      .filter(({ file }) => !/\bdefineProcessDiRegistrar\s*\(/.test(stripComments(readFileSync(file, 'utf8'))))
      .map(({ rel }) => rel)
      .sort()

    expect(missing).toEqual([])
  })

  it('covers every module di.ts referenced in apps/mercato/src/modules.ts', () => {
    const modulesSource = readFileSync(path.join(repoRoot, 'apps/mercato/src/modules.ts'), 'utf8')
    const declared = parseEnabledModulesSource(modulesSource)
    expect(declared.length).toBeGreaterThan(40)

    const packageRoots = buildWorkspacePackageRoots()
    const checkedDiFiles: string[] = []
    const missing: string[] = []

    for (const entry of declared) {
      const diPath = entry.from === '@app'
        ? path.join(repoRoot, 'apps/mercato/src/modules', entry.id, 'di.ts')
        : packageRoots.has(entry.from)
          ? path.join(packageRoots.get(entry.from)!, 'src/modules', entry.id, 'di.ts')
          : null

      if (!diPath || !existsSync(diPath)) continue
      const rel = toRepoRelative(diPath)
      checkedDiFiles.push(rel)
      const source = stripComments(readFileSync(diPath, 'utf8'))
      if (!/\bdefineProcessDiRegistrar\s*\(/.test(source)) {
        missing.push(rel)
      }
    }

    expect(checkedDiFiles.length).toBeGreaterThan(40)
    expect(missing).toEqual([])
  })

  it('keeps deprecated compat di.ts shims pointing only to process-safe module registrars', () => {
    const packageRoots = buildWorkspacePackageRoots()
    const invalid: string[] = []

    for (const { file, rel } of compatShimDiFiles) {
      const source = stripComments(readFileSync(file, 'utf8'))
      const reexport = source.match(/export\s+\*\s+from\s+['"](@open-mercato\/[^/'"]+)\/modules\/([^/'"]+)\/di['"]/)
      if (!reexport) {
        invalid.push(`${rel}: missing expected re-export`)
        continue
      }
      const pkgRoot = packageRoots.get(reexport[1])
      if (!pkgRoot) {
        invalid.push(`${rel}: unknown package ${reexport[1]}`)
        continue
      }
      const targetDi = path.join(pkgRoot, 'src/modules', reexport[2], 'di.ts')
      if (!existsSync(targetDi) || !/\bdefineProcessDiRegistrar\s*\(/.test(stripComments(readFileSync(targetDi, 'utf8')))) {
        invalid.push(`${rel}: target ${toRepoRelative(targetDi)} is not process-safe`)
      }
    }

    expect(invalid).toEqual([])
  })
})
