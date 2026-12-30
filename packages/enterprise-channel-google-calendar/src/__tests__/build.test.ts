import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

const packageDir = resolve(__dirname, '../..')
const buildScriptPath = join(packageDir, 'build.mjs')

describe('enterprise-channel-google-calendar build.mjs cross-platform glob handling', () => {
  it('uses POSIX relative glob patterns with cwd instead of path.join patterns', () => {
    const source = readFileSync(buildScriptPath, 'utf-8')
    expect(source).not.toMatch(/glob(?:\.sync)?\(\s*join\(/)
    expect(source).toContain("glob('src/**/*.{ts,tsx}'")
    expect(source).toContain("glob.sync('dist/**/*.js'")
    expect(source).toContain('cwd: __dirname')
    expect(source).toContain('absolute: true')
  })

  it('discovers ts/tsx entry points, ignores test/integration files, and rewrites .js extensions under paths with glob metacharacters', () => {
    const tmpRoot = join(packageDir, 'tmp')
    mkdirSync(tmpRoot, { recursive: true })
    const tempPkgDir = mkdtempSync(join(tmpRoot, 'build-[win-glob]-'))
    try {
      copyFileSync(buildScriptPath, join(tempPkgDir, 'build.mjs'))
      mkdirSync(join(tempPkgDir, 'src', 'sub'), { recursive: true })
      mkdirSync(join(tempPkgDir, 'src', '__tests__'), { recursive: true })
      mkdirSync(join(tempPkgDir, 'src', '__integration__'), { recursive: true })

      writeFileSync(join(tempPkgDir, 'src', 'helper.ts'), 'export const value = 7\n', 'utf-8')
      writeFileSync(join(tempPkgDir, 'src', 'sub', 'index.ts'), 'export const nested = "ok"\n', 'utf-8')
      writeFileSync(
        join(tempPkgDir, 'src', 'widget.tsx'),
        'export function CalendarWidget() { return <div>ok</div> }\n',
        'utf-8',
      )
      writeFileSync(
        join(tempPkgDir, 'src', 'index.ts'),
        [
          "export { value } from './helper'",
          "export { nested } from './sub'",
          "export { CalendarWidget } from './widget'",
          "export const loadHelper = () => import('./helper')",
          '',
        ].join('\n'),
        'utf-8',
      )
      writeFileSync(join(tempPkgDir, 'src', '__tests__', 'dir-ignored.ts'), 'export const ignored = true\n', 'utf-8')
      writeFileSync(join(tempPkgDir, 'src', '__integration__', 'dir-ignored.ts'), 'export const ignored = true\n', 'utf-8')
      writeFileSync(join(tempPkgDir, 'src', 'standalone.test.ts'), 'export const ignoredTest = true\n', 'utf-8')
      writeFileSync(join(tempPkgDir, 'src', 'widget.test.tsx'), 'export const IgnoredWidgetTest = () => <div />\n', 'utf-8')
      writeFileSync(join(tempPkgDir, 'src', 'standalone.spec.ts'), 'export const ignoredSpec = true\n', 'utf-8')

      execFileSync(process.execPath, [join(tempPkgDir, 'build.mjs')], {
        cwd: dirname(tempPkgDir),
        stdio: 'pipe',
      })

      const builtIndex = join(tempPkgDir, 'dist', 'index.js')
      expect(existsSync(builtIndex)).toBe(true)
      expect(existsSync(join(tempPkgDir, 'dist', 'helper.js'))).toBe(true)
      expect(existsSync(join(tempPkgDir, 'dist', 'sub', 'index.js'))).toBe(true)
      expect(existsSync(join(tempPkgDir, 'dist', 'widget.js'))).toBe(true)
      expect(existsSync(join(tempPkgDir, 'dist', '__tests__', 'dir-ignored.js'))).toBe(false)
      expect(existsSync(join(tempPkgDir, 'dist', '__integration__', 'dir-ignored.js'))).toBe(false)
      expect(existsSync(join(tempPkgDir, 'dist', 'standalone.test.js'))).toBe(false)
      expect(existsSync(join(tempPkgDir, 'dist', 'widget.test.js'))).toBe(false)
      expect(existsSync(join(tempPkgDir, 'dist', 'standalone.spec.js'))).toBe(false)

      const content = readFileSync(builtIndex, 'utf-8')
      expect(content).toContain('from "./helper.js"')
      expect(content).toContain('from "./sub/index.js"')
      expect(content).toContain('from "./widget.js"')
      expect(content).toContain('import("./helper.js")')
    } finally {
      rmSync(tempPkgDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
      try {
        rmdirSync(tmpRoot)
      } catch {
        // Ignore if another test run is concurrently using tmpRoot or it was already removed
      }
    }
  })
})
