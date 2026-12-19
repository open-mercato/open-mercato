import fs from 'node:fs'
import path from 'node:path'

import { metadata } from '../index'

const MODULE_ROOT = path.resolve(__dirname, '..')
const IMPORTS_CUSTOMER_GROUPS = /@open-mercato\/core\/modules\/customer_groups|modules\/customer_groups\/|@open-mercato\/customer-groups(['"/])/
const RESOLVES_CUSTOMER_GROUPS_SERVICE = /resolve(?:<[^>]*>)?\(\s*['"]customerGroups?[A-Za-z]*['"]/
const CUSTOMER_GROUPS_DI_NAMES = ['customerGroupsService', 'customerPurchaseApprovalService', 'customerPurchaseApprovalServiceFactory']
const SOFT_READER_FILE = path.join('lib', 'approvalGate.ts')

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
}

function collectSourceFiles(dir: string, acc: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'migrations' || entry.name === '__tests__') continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      collectSourceFiles(full, acc)
      continue
    }
    if (/\.tsx?$/.test(entry.name)) acc.push(full)
  }
  return acc
}

describe('cart does not depend on customer_groups', () => {
  it('does not declare customer_groups as a required module', () => {
    expect(metadata.requires ?? []).not.toContain('customer_groups')
  })

  it('still declares its real dependencies', () => {
    expect(metadata.requires).toEqual(['catalog', 'sales', 'promotions'])
  })

  it('neither imports the customer_groups module nor resolves its services', () => {
    const offenders = collectSourceFiles(MODULE_ROOT)
      .filter((file) => {
        const source = fs.readFileSync(file, 'utf8')
        return IMPORTS_CUSTOMER_GROUPS.test(source) || RESOLVES_CUSTOMER_GROUPS_SERVICE.test(source)
      })
      .map((file) => path.relative(MODULE_ROOT, file))

    expect(offenders).toEqual([])
  })

  it('declares customer_groups as an optional peer', () => {
    expect(metadata.optionalRequires ?? []).toContain('customer_groups')
  })

  it('names the customer_groups services only as tryResolve arguments in lib/approvalGate.ts', () => {
    const quotedName = new RegExp(`['"\`](${CUSTOMER_GROUPS_DI_NAMES.join('|')})['"\`]`, 'g')
    const softResolution = new RegExp(`tryResolve(?:<[^>]*>)?\\(\\s*\\w+\\s*,\\s*['"](${CUSTOMER_GROUPS_DI_NAMES.join('|')})['"]\\s*\\)`, 'g')
    const mentions = collectSourceFiles(MODULE_ROOT).flatMap((file) => {
      const source = stripComments(fs.readFileSync(file, 'utf8'))
      const relative = path.relative(MODULE_ROOT, file)
      const total = source.match(quotedName)?.length ?? 0
      const soft = source.match(softResolution)?.length ?? 0
      return total > 0 ? [{ file: relative, total, soft }] : []
    })

    expect(mentions.map((mention) => mention.file)).toEqual([SOFT_READER_FILE])
    expect(mentions[0].soft).toBe(mentions[0].total)
    expect(mentions[0].total).toBeGreaterThan(0)
  })
})
