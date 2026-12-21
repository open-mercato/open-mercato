/** @jest-environment node */
import fs from 'node:fs'
import path from 'node:path'

const API_ROOT = path.resolve(__dirname, '../..')
const MUTATING_METHODS = ['POST', 'PUT', 'PATCH', 'DELETE'] as const
const METHOD_DIRECTORIES = ['get', 'post', 'put', 'patch', 'delete'] as const

/** Buyer-token routes: the buyer edits their own basket there (§10). */
const BUYER_ROUTE_PREFIXES = ['current/']

/** The one staff write under `api/` (§10.2): it re-prices and never edits a line. */
const ALLOWED_STAFF_MUTATIONS = new Set(['carts/[id]/reprice/route.ts POST'])

/**
 * Proposal routes of slice CA9b (`api/proposals/**`), each with its method: authoring is a staff
 * write that creates a proposal cart, never a line of the buyer's basket (§10.2). CA9b fills this
 * in when it lands those routes; it is empty until then, so any proposal write fails the test.
 */
const PROPOSAL_ROUTE_MUTATIONS = new Set<string>()

function listSourceFiles(directory: string): string[] {
  const files: string[] = []
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === '__tests__') continue
    const fullPath = path.join(directory, entry.name)
    if (entry.isDirectory()) files.push(...listSourceFiles(fullPath))
    else if (/\.(ts|tsx)$/.test(entry.name) && !/\.(test|spec)\.tsx?$/.test(entry.name)) files.push(fullPath)
  }
  return files
}

function exportedMethods(source: string): string[] {
  const methods = new Set<string>()
  for (const method of [...MUTATING_METHODS, 'GET']) {
    const declared = new RegExp(`export\\s+(?:async\\s+)?(?:function|const|let|var)\\s+${method}\\b`)
    const reexported = new RegExp(`export\\s*\\{[^}]*\\b(?:as\\s+)?${method}\\b[^}]*\\}`)
    if (declared.test(source) || reexported.test(source)) methods.add(method)
  }
  return Array.from(methods)
}

type RouteModule = { file: string; methods: string[] }

function enumerateRoutes(): RouteModule[] {
  return listSourceFiles(API_ROOT)
    .map((file) => path.relative(API_ROOT, file).split(path.sep).join('/'))
    .filter((file) => file.endsWith('/route.ts') || file === 'route.ts' || METHOD_DIRECTORIES.some((dir) => file.startsWith(`${dir}/`)))
    .map((file) => {
      const source = fs.readFileSync(path.join(API_ROOT, file), 'utf8')
      const methodDirectory = METHOD_DIRECTORIES.find((dir) => file.startsWith(`${dir}/`))
      const methods = methodDirectory ? [methodDirectory.toUpperCase()] : exportedMethods(source)
      return { file, methods }
    })
}

describe('TC-CART-ADM-06: no staff route mutates a cart the principal does not own (§10.2)', () => {
  const routes = enumerateRoutes()

  it('finds the three admin routes', () => {
    const files = routes.map((route) => route.file)
    expect(files).toEqual(expect.arrayContaining(['carts/route.ts', 'carts/[id]/route.ts', 'carts/[id]/reprice/route.ts']))
  })

  it('outside the buyer-token routes, the only mutating export is POST carts/[id]/reprice', () => {
    const unexpected: string[] = []
    for (const route of routes) {
      if (BUYER_ROUTE_PREFIXES.some((prefix) => route.file.startsWith(prefix))) continue
      for (const method of route.methods) {
        if (!MUTATING_METHODS.includes(method as (typeof MUTATING_METHODS)[number])) continue
        const key = `${route.file} ${method}`
        if (ALLOWED_STAFF_MUTATIONS.has(key) || PROPOSAL_ROUTE_MUTATIONS.has(key)) continue
        unexpected.push(key)
      }
    }
    expect(unexpected).toEqual([])
  })

  it('the admin list and detail export GET only, and the re-price POST only', () => {
    const byFile = new Map(routes.map((route) => [route.file, route.methods.sort()]))
    expect(byFile.get('carts/route.ts')).toEqual(['GET'])
    expect(byFile.get('carts/[id]/route.ts')).toEqual(['GET'])
    expect(byFile.get('carts/[id]/reprice/route.ts')).toEqual(['POST'])
  })

  it('detects a mutating export in any form', () => {
    expect(exportedMethods('export async function PATCH(req: Request) {}')).toEqual(['PATCH'])
    expect(exportedMethods('export const DELETE = crud.DELETE')).toEqual(['DELETE'])
    expect(exportedMethods('const handler = () => null\nexport { handler as PUT }')).toEqual(['PUT'])
  })
})
