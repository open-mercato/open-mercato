/**
 * Reports review feedback round 2, P3.4: embeds render in one bottom
 * "Analytics" section. The migration moves every stored embed to `bottom`,
 * changes the column default, and the core record pages no longer render the
 * branch-added `after-header` spots.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  Migration20261211130000 as EmbedBottomPlacement,
  queryIndexReindexEntityTypes,
} from '../migrations/Migration20261211130000'
import { ReportEmbed } from '../data/entities'
import { readEmbedPlacement } from '../lib/embed-render'

function migrationSql(direction: 'up' | 'down'): string[] {
  const statements: string[] = []
  const migration = Object.create(EmbedBottomPlacement.prototype) as InstanceType<typeof EmbedBottomPlacement>
  ;(migration as unknown as { addSql: (sql: string) => void }).addSql = (sql: string) => statements.push(sql)
  void migration[direction]()
  return statements
}

describe('embed placement migration (P3.4)', () => {
  it('moves every existing row to bottom and changes the column default', () => {
    expect(migrationSql('up')).toEqual([
      `update "reports_embeds" set "placement" = 'bottom' where "placement" <> 'bottom';`,
      `alter table "reports_embeds" alter column "placement" set default 'bottom';`,
    ])
  })

  it('restores the after-header default on down', () => {
    expect(migrationSql('down')).toEqual([
      `alter table "reports_embeds" alter column "placement" set default 'after-header';`,
      `update "reports_embeds" set "placement" = 'after-header' where "placement" = 'bottom';`,
    ])
  })

  it('declares the embed query-index projection it rewrites', () => {
    expect(queryIndexReindexEntityTypes).toEqual(['reports:embed'])
  })

  it('matches the entity default and the schema snapshot', () => {
    expect(new ReportEmbed().placement).toBe('bottom')
    const snapshot = JSON.parse(readFileSync(join(__dirname, '..', 'migrations', '.snapshot-open-mercato.json'), 'utf8')) as {
      tables: Array<{ name: string; columns: Record<string, { default?: string | null }> }>
    }
    const table = snapshot.tables.find((entry) => entry.name === 'reports_embeds')
    expect(table?.columns.placement?.default).toBe(`'bottom'`)
  })

  it('reads any legacy stored placement as bottom', () => {
    for (const legacy of ['after-header', 'tab', 'sidebar', null, undefined]) {
      expect(readEmbedPlacement(legacy)).toBe('bottom')
    }
  })
})

describe('core record pages (D-12)', () => {
  const pages = [
    'customers/backend/customers/companies-v2/[id]/page.tsx',
    'customers/backend/customers/companies/[id]/page.tsx',
    'customers/backend/customers/deals/[id]/page.tsx',
    'customers/backend/customers/people-v2/[id]/page.tsx',
    'customers/backend/customers/people/[id]/page.tsx',
    'sales/backend/sales/documents/[id]/page.tsx',
  ]

  it.each(pages)('%s renders no after-header embed spot', (page) => {
    const source = readFileSync(join(__dirname, '..', '..', page), 'utf8')
    expect(source).not.toContain(':after-header')
  })
})
