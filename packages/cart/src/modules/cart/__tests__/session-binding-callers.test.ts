import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'

const PACKAGES_ROOT = resolve(__dirname, '../../../../..')
const REPO_ROOT = resolve(PACKAGES_ROOT, '..')
const SCANNED_ROOTS = [PACKAGES_ROOT, join(REPO_ROOT, 'apps')]
const PASSES_SESSION_ID = /\bcheckoutSessionId\b(?!\s*:\s*(?:undefined|null)\b)/
const FACADE = join('cart', 'src', 'modules', 'cart', 'lib', 'cartService.ts')
const SKIPPED_DIRECTORIES = new Set(['node_modules', 'dist', '__tests__', '__integration__', 'generated', '.turbo', '.next', '.mercato', 'docs'])
const SOURCE_FILE = /\.(ts|tsx|mts|cts|js|mjs)$/
const TEST_FILE = /\.(test|spec)\.[a-z]+$/

type SessionBoundCall = { file: string; method: string; args: string }

function listSourceFiles(directory: string): string[] {
  const files: string[] = []
  for (const entry of readdirSync(directory)) {
    if (SKIPPED_DIRECTORIES.has(entry)) continue
    const path = join(directory, entry)
    const stats = statSync(path)
    if (stats.isDirectory()) files.push(...listSourceFiles(path))
    else if (SOURCE_FILE.test(entry) && !TEST_FILE.test(entry)) files.push(path)
  }
  return files
}

function readCallArguments(source: string, openParenIndex: number): string {
  let depth = 0
  for (let index = openParenIndex; index < source.length; index += 1) {
    const character = source[index]
    if (character === '(') depth += 1
    if (character === ')') {
      depth -= 1
      if (depth === 0) return source.slice(openParenIndex + 1, index)
    }
  }
  return source.slice(openParenIndex + 1)
}

/**
 * Calls of `cartService.unlock` / `.markConverted` (in a file that resolves or types the
 * `cartService` DI key) and command-bus dispatches of `cart.unlock` / `cart.markConverted`.
 */
function findSessionBoundCalls(file: string, source: string): SessionBoundCall[] {
  const calls: SessionBoundCall[] = []
  const usesCartService = /cartService|CartService/.test(source)
  const patterns = [
    ...(usesCartService ? [/\.\s*(unlock|markConverted)\s*\(/g] : []),
    /\.\s*execute\s*(?:<[^>]*>)?\s*\(\s*['"`]cart\.(unlock|markConverted)['"`]/g,
  ]
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) {
      const openParenIndex = source.indexOf('(', match.index ?? 0)
      calls.push({ file, method: match[1], args: readCallArguments(source, openParenIndex) })
    }
  }
  return calls
}

describe('TC-CART-LOCK-03 static guard: in-repo callers bind unlock and markConverted to the checkout session', () => {
  it('finds a call without checkoutSessionId and accepts one that passes it', () => {
    const offending = "const carts = container.resolve<CartService>('cartService')\nawait carts.unlock({ cartId, tenantId, organizationId })"
    const bound = "await cartService.markConverted({ cartId, tenantId, organizationId, checkoutSessionId: session.id, salesOrderId })"
    const dispatched = "await commandBus.execute('cart.unlock', { input: { cartId, tenantId, organizationId }, ctx })"
    expect(findSessionBoundCalls('a.ts', offending)).toEqual([{ file: 'a.ts', method: 'unlock', args: '{ cartId, tenantId, organizationId }' }])
    expect(findSessionBoundCalls('b.ts', bound)[0].args).toContain('checkoutSessionId')
    expect(findSessionBoundCalls('c.ts', dispatched)).toHaveLength(1)
    expect(findSessionBoundCalls('d.ts', 'mutex.unlock()')).toEqual([])
    const explicitlyUnbound = "await cartService.unlock({ cartId, tenantId, organizationId, checkoutSessionId: undefined })"
    expect(PASSES_SESSION_ID.test(findSessionBoundCalls('e.ts', explicitlyUnbound)[0].args)).toBe(false)
  })

  it('every caller under packages/** and apps/** passes checkoutSessionId', () => {
    const calls = SCANNED_ROOTS.flatMap((root) => listSourceFiles(root))
      .filter((file) => !relative(PACKAGES_ROOT, file).endsWith(FACADE))
      .flatMap((file) => findSessionBoundCalls(relative(REPO_ROOT, file), readFileSync(file, 'utf8')))
    const unbound = calls.filter((call) => !PASSES_SESSION_ID.test(call.args))
    expect(unbound).toEqual([])
  })
})
