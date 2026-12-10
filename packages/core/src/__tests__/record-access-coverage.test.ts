import fs from 'node:fs'
import path from 'node:path'

const MODULES_ROOT = path.resolve(__dirname, '../modules')
const GOVERNED_MODULES = ['customers', 'sales', 'catalog']
const EXEMPTIONS_PATH = path.resolve(__dirname, 'record-access-coverage.exemptions.json')

const GET_EXPORT_PATTERN = /export\s+(?:async\s+)?function\s+GET\b|export\s+const\s+GET\b|export\s+const\s+\{[^}]*\bGET\b[^}]*\}|export\s+\{[^}]*\bGET\b[^}]*\}/
const DIRECT_READ_PATTERN = /\bfindWithDecryption\b|\bfindOneWithDecryption\b|\bfindAndCountWithDecryption\b|\bem\.find|\bgetKysely\b|\.execute\(/
const ACCESS_PATTERN = /\bresolveRouteRecordReadGuard\(|\bcreateRecordReadGuard\(|\bgetRecordAccess\(|\baccessSubject\s*:|\bmakeCrudRoute\s*(?:<[^>]*>)?\(/

function collectRouteFiles(directory: string): string[] {
  if (!fs.existsSync(directory)) return []
  const files: string[] = []
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === '__tests__' || entry.name === '__integration__') continue
    const entryPath = path.join(directory, entry.name)
    if (entry.isDirectory()) files.push(...collectRouteFiles(entryPath))
    else if (entry.isFile() && entry.name === 'route.ts') files.push(entryPath)
  }
  return files
}

function readExemptions(): Record<string, string> {
  const parsed: unknown = JSON.parse(fs.readFileSync(EXEMPTIONS_PATH, 'utf8'))
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('[internal] record access coverage exemptions must be an object')
  }
  return parsed as Record<string, string>
}

function toModuleRelativePath(filePath: string): string {
  return path.relative(MODULES_ROOT, filePath).split(path.sep).join('/')
}

function findUncoveredGetRoutes(): string[] {
  return GOVERNED_MODULES
    .flatMap((moduleId) => collectRouteFiles(path.join(MODULES_ROOT, moduleId, 'api')))
    .filter((filePath) => {
      const source = fs.readFileSync(filePath, 'utf8')
      return GET_EXPORT_PATTERN.test(source) && DIRECT_READ_PATTERN.test(source) && !ACCESS_PATTERN.test(source)
    })
    .map(toModuleRelativePath)
    .sort()
}

describe('record access coverage pattern', () => {
  it('does not accept a file that only mentions guard identifiers', () => {
    const source = "import { resolveRouteRecordReadGuard } from '@open-mercato/shared/lib/access/route'\nconst accessSubject = null\n// makeCrudRoute"
    expect(ACCESS_PATTERN.test(source)).toBe(false)
  })

  it.each([
    'const guard = resolveRouteRecordReadGuard(container, { request, auth })',
    'const guard = createRecordReadGuard(container, subject)',
    'const access = getRecordAccess(container)',
    'await queryEngine.query(entityId, { tenantId, accessSubject: subject })',
    'const crud = makeCrudRoute<Input>({ orm })',
  ])('accepts an actual guard call: %s', (source) => {
    expect(ACCESS_PATTERN.test(source)).toBe(true)
  })
})

describe('record access coverage for direct GET reads', () => {
  const exemptions = readExemptions()
  const uncovered = findUncoveredGetRoutes()

  it('every exemption carries a non-empty reason', () => {
    const missingReasons = Object.entries(exemptions)
      .filter(([, reason]) => typeof reason !== 'string' || reason.trim().length === 0)
      .map(([routePath]) => routePath)
    expect(missingReasons).toEqual([])
  })

  it('every GET route reading governed modules directly uses the record access facade or is exempted', () => {
    const offenders = uncovered.filter((routePath) => !(routePath in exemptions))
    expect(offenders).toEqual([])
  })

  it('exemptions do not outlive the routes they cover', () => {
    const uncoveredSet = new Set(uncovered)
    const stale = Object.keys(exemptions).filter((routePath) => !uncoveredSet.has(routePath))
    expect(stale).toEqual([])
  })
})
