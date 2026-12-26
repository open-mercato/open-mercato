import fs from 'node:fs'
import path from 'node:path'
import { metadata } from '../index'
import { features } from '../acl'
import { setup } from '../setup'

describe('ledger_invoices module skeleton', () => {
  it('declares the two features named by the spec, owned by this module', () => {
    expect(features.map((feature) => feature.id).sort()).toEqual([
      'ledger_invoices.invoices.post',
      'ledger_invoices.settings.manage',
    ])
    expect(features.every((feature) => feature.module === 'ledger_invoices')).toBe(true)
  })

  it('grants every feature to admin and none to other roles', () => {
    const roles = setup.defaultRoleFeatures ?? {}
    expect(Object.keys(roles)).toEqual(['admin'])
    expect([...(roles.admin ?? [])].sort()).toEqual(features.map((feature) => feature.id).sort())
  })

  it('requires the ledger, sales and currencies modules and treats configs as optional', () => {
    expect(metadata.name).toBe('ledger_invoices')
    expect(metadata.requires).toEqual(['ledger', 'sales', 'currencies'])
    expect(metadata.optionalRequires).toEqual(['configs'])
  })

  it('seeds nothing', () => {
    expect(setup.seedDefaults).toBeUndefined()
    expect(setup.seedExamples).toBeUndefined()
    expect(setup.onTenantCreated).toBeUndefined()
  })

  it('leaves the sales module untouched: no sales source file refers to this module', () => {
    const salesRoot = path.resolve(__dirname, '../../../../../core/src/modules/sales')
    const offenders: string[] = []
    const visit = (directory: string) => {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const entryPath = path.join(directory, entry.name)
        if (entry.isDirectory()) {
          if (entry.name !== 'node_modules') visit(entryPath)
        } else if (/\.(ts|tsx|json)$/.test(entry.name) && /ledger_invoices|sales_invoices_gl_posting/.test(fs.readFileSync(entryPath, 'utf8'))) {
          offenders.push(path.relative(salesRoot, entryPath))
        }
      }
    }
    visit(salesRoot)
    expect(offenders).toEqual([])
  })
})
