import fs from 'node:fs'
import path from 'node:path'

describe('legacy @open-mercato/ledger module export aliases', () => {
  const pkgRoot = path.resolve(__dirname, '../../../..')
  const pkg = JSON.parse(fs.readFileSync(path.join(pkgRoot, 'package.json'), 'utf8')) as {
    exports: Record<string, unknown>
  }

  const aliases = [
    ['sales_invoices_gl_posting', 'ledger_invoices'],
    ['journal_entry_line_dimensions', 'ledger_dimensions'],
  ] as const

  it.each(aliases)('maps ./modules/%s/* export subpaths to ./src/modules/%s/* and ./dist/modules/%s/*', (legacyId, canonicalId) => {
    const keys = Object.keys(pkg.exports)
    const wildcardKey = `./modules/${legacyId}/*`
    expect(keys).toContain(wildcardKey)
    expect(keys.indexOf(wildcardKey)).toBeLessThan(keys.indexOf('./*'))

    for (const depth of ['*', '*/*', '*/*/*', '*/*/*/*', '*/*/*/*/*']) {
      const entry = pkg.exports[`./modules/${legacyId}/${depth}`] as { '@open-mercato/source': string[]; types: string; default: string }
      expect(entry).toEqual({
        '@open-mercato/source': [`./src/modules/${canonicalId}/${depth}.ts`, `./src/modules/${canonicalId}/${depth}.tsx`],
        types: `./dist/modules/${canonicalId}/${depth}.d.ts`,
        default: `./dist/modules/${canonicalId}/${depth}.js`,
      })
      const jsonEntry = pkg.exports[`./modules/${legacyId}/${depth}.json`]
      expect(jsonEntry).toBe(`./src/modules/${canonicalId}/${depth}.json`)
    }
  })

  it('keeps canonical source targets resolvable for legacy consumer imports', () => {
    const targets = [
      'src/modules/ledger_invoices/index.ts',
      'src/modules/ledger_invoices/acl.ts',
      'src/modules/ledger_invoices/data/entities.ts',
      'src/modules/ledger_invoices/i18n/en.json',
      'src/modules/ledger_dimensions/index.ts',
      'src/modules/ledger_dimensions/acl.ts',
      'src/modules/ledger_dimensions/data/entities.ts',
      'src/modules/ledger_dimensions/i18n/en.json',
    ]
    for (const target of targets) {
      expect(fs.existsSync(path.join(pkgRoot, target))).toBe(true)
    }
  })
})
