import fs from 'node:fs'
import path from 'node:path'

const REPO_ROOT = path.resolve(__dirname, '../../../../../..')
const ALLOWED_DECLARATION_FILES = new Set([
  'packages/shared/src/lib/retention/schedule.ts',
])
const SCAN_ROOTS = ['apps', 'packages']
const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  '.next',
  '.mercato',
  '.ai',
  '.stryker-tmp',
  'dist',
  'build',
  'coverage',
])
const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'])
const LOCAL_HELPER_DECLARATION_RE =
  /^\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function\*?|const|let|var|class)\s+(stableScheduleUuid|stableUuidFromString)\b/gm

function collectSourceFiles(dir: string, out: string[]): void {
  if (!fs.existsSync(dir)) return
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (IGNORED_DIRS.has(entry.name)) continue
    const fullPath = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      collectSourceFiles(fullPath, out)
    } else if (entry.isFile() && SOURCE_EXTENSIONS.has(path.extname(entry.name))) {
      out.push(fullPath)
    }
  }
}

function findLocalDeclarations(source: string): string[] {
  const hits: string[] = []
  for (const match of source.matchAll(LOCAL_HELPER_DECLARATION_RE)) {
    hits.push(match[0].trim())
  }
  return hits
}

describe('stable schedule UUID helper consolidation guard', () => {
  it('matches local declarations without flagging imports or re-exports', () => {
    expect(findLocalDeclarations('function stableScheduleUuid(k: string) {}')).toEqual([
      'function stableScheduleUuid',
    ])
    expect(findLocalDeclarations('export function stableUuidFromString(s: string) {}')).toEqual([
      'export function stableUuidFromString',
    ])
    expect(findLocalDeclarations('const stableScheduleUuid = (k: string) => k')).toEqual([
      'const stableScheduleUuid',
    ])
    expect(findLocalDeclarations('export const stableUuidFromString = (k: string) => k')).toEqual([
      'export const stableUuidFromString',
    ])
    expect(findLocalDeclarations("import { stableScheduleUuid } from '@open-mercato/shared/lib/retention/schedule'")).toEqual([])
    expect(findLocalDeclarations('export { stableScheduleUuid }')).toEqual([])
    expect(findLocalDeclarations('export { stableScheduleUuidV5 as stableScheduleUuid }')).toEqual([])
    expect(findLocalDeclarations('// function stableScheduleUuid(k: string) {}')).toEqual([])
  })

  it('forbids new local stableScheduleUuid or stableUuidFromString declarations outside shared retention/schedule.ts', () => {
    const files: string[] = []
    for (const root of SCAN_ROOTS) {
      collectSourceFiles(path.join(REPO_ROOT, root), files)
    }
    const violations: string[] = []
    for (const filePath of files) {
      const rel = path.relative(REPO_ROOT, filePath).split(path.sep).join('/')
      if (ALLOWED_DECLARATION_FILES.has(rel)) continue
      const content = fs.readFileSync(filePath, 'utf8')
      const hits = findLocalDeclarations(content)
      if (hits.length > 0) {
        violations.push(`${rel}: ${hits.join(', ')}`)
      }
    }
    expect(violations).toEqual([])
  })
})
