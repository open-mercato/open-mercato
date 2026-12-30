import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

const packageDir = resolve(__dirname, '../..')
const buildScriptPath = join(packageDir, 'build.mjs')

describe('google-auth build.mjs cross-platform glob handling', () => {
  it('uses POSIX relative glob patterns with cwd instead of path.join patterns', () => {
    const source = readFileSync(buildScriptPath, 'utf-8')
    expect(source).not.toMatch(/glob(?:\.sync)?\(\s*join\(/)
    expect(source).toContain("glob('src/**/*.ts'")
    expect(source).toContain("glob.sync('dist/**/*.js'")
    expect(source).toContain('cwd: __dirname')
    expect(source).toContain('absolute: true')
  })

  it('discovers entry points and rewrites .js extensions even when package path contains glob metacharacters', () => {
    const tempPkgDir = mkdtempSync(join(packageDir, '.tmp-build-[win-glob]-'))
    try {
      copyFileSync(buildScriptPath, join(tempPkgDir, 'build.mjs'))
      mkdirSync(join(tempPkgDir, 'src', 'sub'), { recursive: true })
      mkdirSync(join(tempPkgDir, 'src', '__tests__'), { recursive: true })

      writeFileSync(join(tempPkgDir, 'src', 'helper.ts'), 'export const value = 42\n', 'utf-8')
      writeFileSync(join(tempPkgDir, 'src', 'sub', 'index.ts'), 'export const nested = "ok"\n', 'utf-8')
      writeFileSync(
        join(tempPkgDir, 'src', 'index.ts'),
        [
          "export { value } from './helper'",
          "export { nested } from './sub'",
          "export const loadHelper = () => import('./helper')",
          '',
        ].join('\n'),
        'utf-8',
      )
      writeFileSync(join(tempPkgDir, 'src', '__tests__', 'ignored.test.ts'), 'export const ignored = true\n', 'utf-8')

      execFileSync(process.execPath, [join(tempPkgDir, 'build.mjs')], {
        cwd: dirname(tempPkgDir),
        stdio: 'pipe',
      })

      const builtIndex = join(tempPkgDir, 'dist', 'index.js')
      expect(existsSync(builtIndex)).toBe(true)
      expect(existsSync(join(tempPkgDir, 'dist', 'helper.js'))).toBe(true)
      expect(existsSync(join(tempPkgDir, 'dist', 'sub', 'index.js'))).toBe(true)
      expect(existsSync(join(tempPkgDir, 'dist', '__tests__', 'ignored.test.js'))).toBe(false)

      const content = readFileSync(builtIndex, 'utf-8')
      expect(content).toContain('from "./helper.js"')
      expect(content).toContain('from "./sub/index.js"')
      expect(content).toContain('import("./helper.js")')
    } finally {
      rmSync(tempPkgDir, { recursive: true, force: true })
    }
  })
})
