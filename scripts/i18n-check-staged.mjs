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

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-staged-i18n-'))
try {
  const files = execFileSync('git', ['ls-files', '-z', '--', ...inputs])
  execFileSync('git', ['checkout-index', '-z', '--stdin', `--prefix=${dir}/`], { input: files })
  fs.symlinkSync(path.resolve('node_modules'), path.join(dir, 'node_modules'), 'junction')
  const hasHead = spawnSync('git', ['rev-parse', '--verify', '--quiet', 'HEAD']).status === 0
  for (const args of [
    [path.join(dir, 'scripts/i18n-check-sync.ts')],
    [path.join(dir, 'scripts/i18n-check-values.mjs'), '--baseline', ...(hasHead ? ['--base-ref', 'HEAD'] : [])],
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
