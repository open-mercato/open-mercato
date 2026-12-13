// Check the version being committed. Unstaged changes may legitimately differ
// from the index when a contributor splits translations across commits.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'

const inputs = [
  ':(glob)**/i18n/*.json',
  ':(exclude,glob)**/create-app/template/**',
  'packages/shared/src/lib/i18n/config.ts',
  'packages/shared/src/lib/i18n/iso639.ts',
  'scripts/i18n-check-sync.ts',
  'scripts/i18n-check-values.mjs',
  'scripts/i18n-values-scanner.mjs',
  'scripts/lib/i18n-locale-set.mjs',
  'scripts/i18n-values-allowlist.json',
  'scripts/i18n-baseline.json',
  'scripts/i18n-check-staged.mjs',
]
const changes = spawnSync('git', ['diff', '--cached', '--quiet', '--', ...inputs])
if (changes.status === 0) process.exit(0)
if (changes.status !== 1) throw changes.error ?? new Error('Could not read staged translation changes')

function findNodeModules(startDir) {
  let current = path.resolve(startDir)
  while (true) {
    const candidate = path.join(current, 'node_modules')
    if (fs.existsSync(candidate)) return candidate
    const parent = path.dirname(current)
    if (parent === current) return null
    current = parent
  }
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-staged-i18n-'))
try {
  const files = execFileSync('git', ['ls-files', '-z', '--', ...inputs])
  const prefix = `${dir.replaceAll('\\', '/')}/`
  execFileSync('git', ['checkout-index', '-z', '--stdin', `--prefix=${prefix}`], { input: files })
  const nodeModulesDir = findNodeModules(process.cwd())
  if (!nodeModulesDir) throw new Error('Could not locate node_modules for staged i18n check')
  fs.symlinkSync(nodeModulesDir, path.join(dir, 'node_modules'), 'junction')
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}\n')
  const hasHead = spawnSync('git', ['rev-parse', '--verify', '--quiet', 'HEAD']).status === 0
  const mergeHeads = spawnSync('git', ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'], { encoding: 'utf8' })
  const baseRefs = [
    ...(hasHead ? ['HEAD'] : []),
    ...(mergeHeads.status === 0 ? mergeHeads.stdout.trim().split(/\s+/) : []),
  ]
  for (const args of [
    [path.join(dir, 'scripts/i18n-check-sync.ts')],
    [path.join(dir, 'scripts/i18n-check-values.mjs'), '--baseline', ...baseRefs.flatMap((ref) => ['--base-ref', ref])],
  ]) {
    const check = spawnSync(process.execPath, args, { stdio: 'inherit' })
    if (check.status !== 0) {
      process.exitCode = check.status ?? 1
      break
    }
  }
} finally {
  fs.rmSync(dir, { recursive: true, force: true })
}
