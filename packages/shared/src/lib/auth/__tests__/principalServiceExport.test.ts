import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const PACKAGE_ROOT = join(__dirname, '..', '..', '..', '..')
const SUBPATH = './lib/auth/principal-service'

type ExportTarget = { '@open-mercato/source'?: string; types?: string | string[]; default?: string }

function readExports(): Record<string, ExportTarget | string> {
  const packageJson = JSON.parse(readFileSync(join(PACKAGE_ROOT, 'package.json'), 'utf8')) as {
    exports?: Record<string, ExportTarget | string>
  }
  return packageJson.exports ?? {}
}

/**
 * Node's subpath resolution: an exact key wins outright, and only when none
 * matches do the `*` patterns compete on the longest static prefix. Mirroring
 * it here is the point of the test — a subpath that resolves only through a
 * wildcard is at the mercy of whichever resolver a consumer happens to run
 * (packed tarball, bundler, Jest), and those do not agree on wildcard handling.
 */
function resolveSubpath(exports: Record<string, ExportTarget | string>, subpath: string): string | null {
  if (Object.prototype.hasOwnProperty.call(exports, subpath)) return subpath
  let best: string | null = null
  for (const key of Object.keys(exports)) {
    const star = key.indexOf('*')
    if (star < 0) continue
    const prefix = key.slice(0, star)
    const suffix = key.slice(star + 1)
    if (!subpath.startsWith(prefix) || !subpath.endsWith(suffix)) continue
    if (subpath.length < prefix.length + suffix.length) continue
    if (!best || prefix.length > best.slice(0, best.indexOf('*')).length) best = key
  }
  return best
}

describe('@open-mercato/shared principal-service export map', () => {
  const exports = readExports()

  it('resolves through an explicit entry rather than a wildcard pattern', () => {
    expect(resolveSubpath(exports, SUBPATH)).toBe(SUBPATH)
  })

  it('maps the source condition to the source module, types to the built declaration and default to the built module', () => {
    const target = exports[SUBPATH]
    expect(typeof target).toBe('object')
    expect(target).toEqual({
      '@open-mercato/source': './src/lib/auth/principal-service.ts',
      types: './dist/lib/auth/principal-service.d.ts',
      default: './dist/lib/auth/principal-service.js',
    })
  })

  // Every target of the mapping must exist in a packed package. `types` and
  // `default` are produced by `yarn build:packages`, which the validation gate
  // runs before `yarn test`.
  it('ships every mapped file', () => {
    const target = exports[SUBPATH] as ExportTarget
    expect(existsSync(join(PACKAGE_ROOT, target['@open-mercato/source'] as string))).toBe(true)
    expect(existsSync(join(PACKAGE_ROOT, target.types as string))).toBe(true)
    expect(existsSync(join(PACKAGE_ROOT, target.default as string))).toBe(true)
  })

  it('keeps the module importable under the mapped default condition', async () => {
    const target = exports[SUBPATH] as ExportTarget
    await expect(import(join(PACKAGE_ROOT, target.default as string))).resolves.toBeDefined()
  })
})
