import fs from 'node:fs'
import path from 'node:path'

const API_ROOT = path.join(__dirname, '..')
const MODULE_ROOT = path.join(API_ROOT, '..')
const HTTP_METHOD_EXPORT = /export\s+(?:async\s+function|function|const)\s+(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/g
const FORBIDDEN_CART_LINE_COMMAND = /cart\.lines\./

function listFiles(dir: string, accept: (name: string) => boolean): string[] {
  const files: string[] = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name !== '__tests__') files.push(...listFiles(full, accept))
    } else if (entry.isFile() && accept(entry.name)) {
      files.push(full)
    }
  }
  return files
}

function exportedMethods(file: string): string[] {
  return [...fs.readFileSync(file, 'utf8').matchAll(HTTP_METHOD_EXPORT)].map((match) => match[1])
}

const routeFiles = listFiles(API_ROOT, (name) => name === 'route.ts')
const relative = (file: string) => path.relative(API_ROOT, file).split(path.sep).join('/')

describe('assisted_selling routes never mutate the buyer basket (spec §7.2, §10.5)', () => {
  it('enumerates every staff and storefront route', () => {
    expect(routeFiles.map(relative).sort()).toEqual([
      'proposals/[id]/reauthor/route.ts',
      'proposals/[id]/withdraw/route.ts',
      'settings/[storeId]/route.ts',
      'storefront/thread/events/route.ts',
      'storefront/thread/messages/route.ts',
      'storefront/thread/route.ts',
      'threads/[id]/assign/route.ts',
      'threads/[id]/join/route.ts',
      'threads/[id]/leave/route.ts',
      'threads/[id]/messages/route.ts',
      'threads/[id]/proposals/route.ts',
      'threads/[id]/route.ts',
      'threads/route.ts',
    ])
  })

  it('exports at least one method from every route and never PATCH or DELETE', () => {
    for (const file of routeFiles) {
      const methods = exportedMethods(file)
      expect({ file: relative(file), hasMethod: methods.length > 0 }).toEqual({ file: relative(file), hasMethod: true })
      expect({ file: relative(file), methods }).toEqual({ file: relative(file), methods: expect.not.arrayContaining(['PATCH', 'DELETE']) })
    }
  })

  it('exports PUT only from the settings route', () => {
    expect(routeFiles.filter((file) => exportedMethods(file).includes('PUT')).map(relative)).toEqual(['settings/[storeId]/route.ts'])
  })

  it('references no cart line command id in any route, command or lib file', () => {
    const sources = listFiles(MODULE_ROOT, (name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
    expect(sources.length).toBeGreaterThan(routeFiles.length)
    const offenders = sources.filter((file) => FORBIDDEN_CART_LINE_COMMAND.test(fs.readFileSync(file, 'utf8'))).map((file) => path.relative(MODULE_ROOT, file))
    expect(offenders).toEqual([])
  })
})
