import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { metadata } from '../index'

const MODULE_ROOT = join(__dirname, '..')
const COMMERCE_PEERS = ['cart', 'ecommerce', 'customer_groups', 'availability', 'promotions', 'shipping_carriers']
const PEER_IMPORT = new RegExp(
  `(?:from\\s+|import\\s*\\(\\s*)['"][^'"]*modules/(?:${COMMERCE_PEERS.join('|')})/`,
)

function sourceFiles(directory: string): string[] {
  return readdirSync(directory).flatMap((entry) => {
    const path = join(directory, entry)
    if (statSync(path).isDirectory()) {
      return entry === '__tests__' || entry === '__integration__' || entry === 'i18n' ? [] : sourceFiles(path)
    }
    return /\.(ts|tsx)$/.test(entry) ? [path] : []
  })
}

describe('checkout Phase A non-regression (C10, D-R5-18)', () => {
  it('declares no hard requires, so pay links boot without any commerce peer', () => {
    expect((metadata as Record<string, unknown>).requires).toBeUndefined()
    expect(metadata.optionalRequires).toEqual(['customer_accounts', 'catalog', 'sales', 'audit_logs'])
  })

  it('reaches cart, ecommerce, customer_groups, availability, promotions and shipping_carriers only through DI', () => {
    const offenders = sourceFiles(MODULE_ROOT)
      .filter((file) => PEER_IMPORT.test(readFileSync(file, 'utf8')))
      .map((file) => relative(MODULE_ROOT, file))
    expect(offenders).toEqual([])
  })
})
