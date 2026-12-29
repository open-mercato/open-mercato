import { readFileSync } from 'node:fs'
import path from 'node:path'
import { MetadataStorage } from '@mikro-orm/core'
import { AiMcpToolPolicy } from '../../data/entities'
import { Migration20261223120000_ai_mcp_tool_policies } from '../Migration20261223120000_ai_mcp_tool_policies'

async function collectMigrationSql(direction: 'up' | 'down'): Promise<string[]> {
  const instance = Object.create(
    Migration20261223120000_ai_mcp_tool_policies.prototype,
  ) as {
    up: () => Promise<void>
    down: () => Promise<void>
  }
  const statements: string[] = []
  Object.defineProperty(instance, 'addSql', {
    value: (sql: string) => statements.push(sql),
  })
  await instance[direction]()
  return statements
}

describe('Migration20261223120000_ai_mcp_tool_policies', () => {
  it('executes up() and down() with scoped table, constraint, partial unique indexes, and clean rollback', async () => {
    const upSql = await collectMigrationSql('up')
    expect(upSql).toHaveLength(5)
    expect(upSql[0]).toContain('create table "ai_mcp_tool_policies"')
    expect(upSql[0]).toContain('constraint "ai_mcp_tool_policies_pkey" primary key ("id")')
    expect(upSql[0]).toContain(
      `constraint "ai_mcp_tool_policies_mutation_mode_chk" check ("mutation_mode" in ('deny', 'approval', 'direct'))`,
    )
    expect(upSql[0]).not.toContain('default now()')
    expect(upSql[1]).toContain(
      'create unique index "ai_mcp_tool_policies_tenant_org_tool_uq" on "ai_mcp_tool_policies" ("tenant_id", "organization_id", "tool_name") where "organization_id" is not null and "deleted_at" is null;',
    )
    expect(upSql[2]).toContain(
      'create unique index "ai_mcp_tool_policies_tenant_tool_null_org_uq" on "ai_mcp_tool_policies" ("tenant_id", "tool_name") where "organization_id" is null and "deleted_at" is null;',
    )
    expect(upSql[3]).toContain('create index "ai_mcp_tool_policies_tenant_org_active_idx"')
    expect(upSql[4]).toContain('create index "ai_mcp_tool_policies_tenant_org_updated_idx"')

    const downSql = await collectMigrationSql('down')
    expect(downSql).toEqual(['drop table if exists "ai_mcp_tool_policies" cascade;'])
  })

  it('keeps AiMcpToolPolicy entity metadata aligned with .snapshot-open-mercato.json', () => {
    const snapshotPath = path.resolve(__dirname, '..', '.snapshot-open-mercato.json')
    const snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8')) as {
      tables: Array<{
        name: string
        columns: Record<string, { name: string; nullable: boolean; default?: string | null }>
        indexes?: Array<{ keyName: string; unique?: boolean; primary?: boolean }>
        checks?: Array<{ name: string; expression: string }>
      }>
    }

    const snapshotTable = snapshot.tables.find((table) => table.name === 'ai_mcp_tool_policies')
    expect(snapshotTable).toBeDefined()
    expect(Object.keys(snapshotTable!.columns).sort()).toEqual([
      'created_at',
      'deleted_at',
      'id',
      'mutation_mode',
      'organization_id',
      'tenant_id',
      'tool_name',
      'updated_at',
      'updated_by_user_id',
    ])
    expect(snapshotTable!.columns.created_at?.default).toBeNull()
    expect(snapshotTable!.columns.updated_at?.default).toBeNull()

    const snapshotIndexNames = new Set((snapshotTable!.indexes ?? []).map((idx) => idx.keyName))
    expect(snapshotIndexNames.has('ai_mcp_tool_policies_pkey')).toBe(true)
    expect(snapshotIndexNames.has('ai_mcp_tool_policies_tenant_org_tool_uq')).toBe(true)
    expect(snapshotIndexNames.has('ai_mcp_tool_policies_tenant_tool_null_org_uq')).toBe(true)
    expect(snapshotIndexNames.has('ai_mcp_tool_policies_tenant_org_active_idx')).toBe(true)
    expect(snapshotIndexNames.has('ai_mcp_tool_policies_tenant_org_updated_idx')).toBe(true)

    const meta = Object.values(MetadataStorage.getMetadata()).find(
      (entry) => entry.className === AiMcpToolPolicy.name,
    )
    expect(meta).toBeDefined()
    expect(meta?.collection).toBe('ai_mcp_tool_policies')
    const entityIndexNames = new Set(
      [...(meta?.indexes ?? []), ...(meta?.uniques ?? [])]
        .map((entry) => entry.name)
        .filter(Boolean) as string[],
    )
    expect(entityIndexNames.has('ai_mcp_tool_policies_tenant_org_tool_uq')).toBe(true)
    expect(entityIndexNames.has('ai_mcp_tool_policies_tenant_tool_null_org_uq')).toBe(true)
    expect(entityIndexNames.has('ai_mcp_tool_policies_tenant_org_active_idx')).toBe(true)
    expect(entityIndexNames.has('ai_mcp_tool_policies_tenant_org_updated_idx')).toBe(true)
  })
})
