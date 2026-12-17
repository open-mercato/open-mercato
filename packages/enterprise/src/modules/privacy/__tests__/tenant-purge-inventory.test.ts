/** @jest-environment node */

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import * as moduleRegistry from '@open-mercato/shared/lib/modules/registry'
import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'
import {
  buildTenantPurgeStaticInventory,
  buildTenantScopedPredicate,
  discoverExternalStoreInventory,
  inspectLiveDatabaseInventory,
} from '../lib/tenantPurgeInventory'

const REPO_ROOT = path.resolve(__dirname, '../../../../../..')

function collectAllMonorepoModuleRoots(): string[] {
  const packagesDir = path.join(REPO_ROOT, 'packages')
  const roots: string[] = []
  for (const pkg of fs.readdirSync(packagesDir).sort()) {
    const candidate = path.join(packagesDir, pkg, 'src', 'modules')
    if (fs.existsSync(candidate)) roots.push(candidate)
  }
  const templateModules = path.join(packagesDir, 'create-app', 'template', 'src', 'modules')
  if (fs.existsSync(templateModules)) roots.push(templateModules)
  return roots
}

describe('tenant purge inventory', () => {
  it('resolves every monorepo snapshot table to an explicit purge, global, or retained-evidence rule (fails on any unmapped table)', () => {
    const inventory = buildTenantPurgeStaticInventory({
      snapshotRoots: collectAllMonorepoModuleRoots(),
    })

    if (inventory.unmappedTables.length > 0) {
      const details = inventory.unmappedTables
        .map((entry) => `${entry.moduleId}:${entry.table} — ${entry.reason}`)
        .join('\n')
      throw new Error(`Unmapped snapshot tables in tenant purge inventory:\n${details}`)
    }

    expect(inventory.unmappedTables).toEqual([])
    expect(inventory.tables.size).toBeGreaterThan(200)

    // Retained instance governance evidence is preserved, never in deletionOrder
    expect(inventory.retainedEvidenceTables).toEqual([
      'privacy_governance_operations',
      'privacy_governance_plans',
    ])
    const deleteNames = inventory.deletionOrder.map((rule) => rule.table)
    expect(deleteNames).not.toContain('privacy_governance_operations')
    expect(deleteNames).not.toContain('privacy_governance_plans')

    // Global tables are never in deletionOrder
    expect(inventory.globalTables).toContain('feature_toggles')
    expect(inventory.globalTables).toContain('example_items')
    expect(inventory.globalTables).toContain('backup_runs')
    expect(deleteNames).not.toContain('feature_toggles')
    expect(deleteNames).not.toContain('example_items')

    // `tenants` MUST be deleted strictly last
    expect(deleteNames[deleteNames.length - 1]).toBe('tenants')

    // Children come strictly before parents
    const idx = (name: string) => deleteNames.indexOf(name)
    expect(idx('organizations')).toBeGreaterThanOrEqual(0)
    expect(idx('organizations')).toBeLessThan(idx('tenants'))
    expect(idx('sessions')).toBeLessThan(idx('users'))
    expect(idx('user_roles')).toBeLessThan(idx('users'))
    expect(idx('user_roles')).toBeLessThan(idx('roles'))
    expect(idx('customer_deal_people')).toBeLessThan(idx('customer_deals'))
    expect(idx('customer_deal_people')).toBeLessThan(idx('customer_entities'))
    expect(idx('message_recipients')).toBeLessThan(idx('messages'))
    expect(idx('data_exit_parts')).toBeLessThan(idx('data_exit_runs'))
    expect(idx('enterprise_kms_dek_envelopes')).toBeLessThan(idx('enterprise_kms_scopes'))
    expect(idx('forms_form_submission_revision')).toBeLessThan(idx('organizations'))

    // Self-referencing RESTRICT and cycle-breaking columns are captured
    const cartsRule = inventory.tables.get('carts')
    expect(cartsRule?.selfRefNullColumns).toContain('proposed_to_cart_id')
    const promotionsRule = inventory.tables.get('promotions')
    expect(promotionsRule?.cycleBreakNullColumns).toContain('rule_group_id')
  })

  it('fails closed when a snapshot table resolves to no rule', () => {
    const inventory = buildTenantPurgeStaticInventory({
      snapshotRoots: collectAllMonorepoModuleRoots(),
      extraSnapshotTables: [
        {
          name: 'mystery_orphan_table',
          moduleId: 'mystery',
          columns: ['id', 'label'],
          nullableColumns: new Set(['label']),
          foreignKeys: [],
        },
      ],
    })

    expect(inventory.unmappedTables).toEqual([
      expect.objectContaining({
        table: 'mystery_orphan_table',
        moduleId: 'mystery',
      }),
    ])
    expect(inventory.tables.get('mystery_orphan_table')?.kind).toBe('unmapped')
  })

  it('builds tenant-scoped SQL predicates for tenant_column, organization_column, fk_parent, explicit_parent, and explicit_scope_column', () => {
    const inventory = buildTenantPurgeStaticInventory({
      snapshotRoots: collectAllMonorepoModuleRoots(),
    })
    const ctx = {
      tenantId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      organizationIds: [
        '11111111-1111-4111-8111-111111111111',
        '22222222-2222-4222-8222-222222222222',
      ],
    }

    const sessionsPred = buildTenantScopedPredicate(inventory.tables.get('sessions')!, inventory.tables, ctx)
    expect(sessionsPred.sql).toContain('"sessions"."user_id" in (select "purge-parent-1"."id" from only public."users" as "purge-parent-1" where "purge-parent-1"."tenant_id" = ?)')
    expect(sessionsPred.params).toEqual([ctx.tenantId])

    const msgPred = buildTenantScopedPredicate(inventory.tables.get('message_recipients')!, inventory.tables, ctx)
    expect(msgPred.sql).toContain('"message_recipients"."message_id" in (select "purge-parent-1"."id" from only public."messages" as "purge-parent-1" where "purge-parent-1"."tenant_id" = ?)')
    expect(msgPred.params).toEqual([ctx.tenantId])

    const formsPred = buildTenantScopedPredicate(
      inventory.tables.get('forms_form_submission_revision')!,
      inventory.tables,
      ctx,
    )
    expect(formsPred.sql).toBe('"forms_form_submission_revision"."organization_id" in (?, ?)')
    expect(formsPred.params).toEqual(ctx.organizationIds)

    const kmsScopePred = buildTenantScopedPredicate(
      inventory.tables.get('enterprise_kms_scopes')!,
      inventory.tables,
      ctx,
    )
    expect(kmsScopePred.sql).toContain('"enterprise_kms_scopes"."scope_kind" = ? and "enterprise_kms_scopes"."logical_key_id" = ?')
    expect(kmsScopePred.params).toEqual(['tenant', ctx.tenantId])

    const ssoPred = buildTenantScopedPredicate(inventory.tables.get('sso_identities')!, inventory.tables, ctx)
    expect(ssoPred.sql).toContain('"tenant_id" = ?')
    expect(ssoPred.sql).toContain('"tenant_id" is null')
  })

  describe('owner declarations', () => {
    let root: string

    beforeEach(() => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), 'tenant-purge-inventory-'))
    })

    afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

    function writeSnapshot(moduleId: string, tables: Record<string, string[]>): string {
      const moduleDir = path.join(root, moduleId)
      const migrations = path.join(moduleDir, 'migrations')
      fs.mkdirSync(migrations, { recursive: true })
      fs.writeFileSync(path.join(migrations, '.snapshot-open-mercato.json'), JSON.stringify({
        tables: Object.entries(tables).map(([name, columns]) => ({
          name,
          indexes: columns.includes('id') ? [{ columnNames: ['id'], primary: true }] : [],
          columns: Object.fromEntries(columns.map((column) => [column, {}])),
        })),
      }))
      return moduleDir
    }

    it('uses only the snapshot owner’s declarations and falls back per missing module', () => {
      writeSnapshot('purge_owner_fixture', { owned_rows: ['id', 'tenant_id'], shared_lookup: ['id'] })
      const disabled = writeSnapshot('purge_disabled_fixture', { disabled_lookup: ['id'] })
      fs.writeFileSync(path.join(disabled, 'privacy.ts'), `export const privacy = {
        dataClasses: [],
        tenantPurge: { disabled_lookup: { kind: 'global', reason: 'Shared lookup' } },
      }`)
      const privacy: PrivacyModuleDeclaration = {
        dataClasses: [],
        tenantPurge: {
          shared_lookup: { kind: 'global', reason: 'Shared lookup' },
          foreign_rows: { kind: 'retained_evidence', reason: 'Attempt to exempt a foreign table' },
        },
      }
      writeSnapshot('purge_foreign_fixture', { foreign_rows: ['id', 'tenant_id'] })

      const registry = jest.spyOn(moduleRegistry, 'getModules').mockReturnValue([{ id: 'purge_owner_fixture', privacy }])
      try {
        const inventory = buildTenantPurgeStaticInventory({ snapshotRoots: [root] })
        expect(inventory.unmappedTables).toEqual([])
        expect(inventory.globalTables).toEqual(['disabled_lookup', 'shared_lookup'])
        expect(inventory.tables.get('foreign_rows')?.kind).toBe('tenant_column')
      } finally {
        registry.mockRestore()
      }
    })

    it('fails closed for malformed declarations, invalid links, and recursive scope', () => {
      const malformed = writeSnapshot('purge_malformed_fixture', { malformed_rows: ['id', 'tenant_id'] })
      fs.writeFileSync(path.join(malformed, 'privacy.js'), 'exports.privacy = { dataClasses: 42 }')
      writeSnapshot('purge_links_fixture', {
        tenant_rows: ['id', 'tenant_id'],
        invalid_rows: ['id', 'tenant_id', 'parent_id'],
        cycle_first: ['id', 'parent_id'],
        cycle_second: ['id', 'parent_id'],
      })
      const inventory = buildTenantPurgeStaticInventory({
        snapshotRoots: [root],
        privacyDeclarations: [{
          moduleId: 'purge_links_fixture',
          dataClasses: [],
          tenantPurge: {
            invalid_rows: { kind: 'parent_links', links: [
              { column: 'parent_id', parentTable: 'tenant_rows', parentColumn: 'missing' },
            ] },
            cycle_first: { kind: 'parent_links', links: [
              { column: 'parent_id', parentTable: 'cycle_second', parentColumn: 'id' },
            ] },
            cycle_second: { kind: 'parent_links', links: [
              { column: 'parent_id', parentTable: 'cycle_first', parentColumn: 'id' },
            ] },
          },
        }],
      })
      expect(inventory.unmappedTables).toEqual(expect.arrayContaining([
        expect.objectContaining({ table: 'malformed_rows', reason: expect.stringContaining('dataClasses') }),
        expect.objectContaining({ table: 'invalid_rows', reason: expect.stringContaining('tenant_rows.missing') }),
        expect.objectContaining({ table: 'cycle_first', reason: expect.stringContaining('cyclic') }),
        expect.objectContaining({ table: 'cycle_second', reason: expect.stringContaining('cyclic') }),
      ]))
      expect(inventory.deletionOrder.map((rule) => rule.table)).toEqual(['tenant_rows'])
    })

    it('rejects links backed only by composite or partial unique indexes', () => {
      const moduleId = 'purge_index_fixture'
      const moduleDir = writeSnapshot(moduleId, {})
      fs.writeFileSync(path.join(moduleDir, 'migrations', '.snapshot-open-mercato.json'), JSON.stringify({
        tables: [
          {
            name: 'tenant_parents',
            columns: { id: {}, tenant_id: {}, shared_key: {} },
            indexes: [
              { primary: true, columnNames: ['id'] },
              { unique: true, columnNames: ['tenant_id', 'shared_key'] },
              { unique: true, columnNames: ['shared_key'], expression: 'create unique index on tenant_parents (shared_key) where tenant_id is null' },
            ],
          },
          { name: 'tenant_children', columns: { id: {}, tenant_id: { nullable: true }, parent_key: {} } },
        ],
      }))
      const inventory = buildTenantPurgeStaticInventory({
        snapshotRoots: [root],
        privacyDeclarations: [{
          moduleId,
          dataClasses: [],
          tenantPurge: {
            tenant_children: {
              kind: 'nullable_tenant_fallback',
              links: [{ column: 'parent_key', parentTable: 'tenant_parents', parentColumn: 'shared_key' }],
            },
          },
        }],
      })
      expect(inventory.unmappedTables).toEqual([
        expect.objectContaining({ table: 'tenant_children', reason: expect.stringContaining('candidate key') }),
      ])
    })

    it.each(['restrict', 'set null'])(
      'handles a three-table deletion cycle with a %s foreign key',
      (deleteRule) => {
        const moduleId = 'purge_cycle_fixture'
        const inventory = buildTenantPurgeStaticInventory({
          snapshotRoots: [],
          extraSnapshotTables: [
            {
              name: 'cycle_child',
              moduleId,
              candidateKeyColumns: new Set(['id']),
              columns: ['id', 'parent_id'],
              nullableColumns: new Set(),
              foreignKeys: [],
            },
            {
              name: 'cycle_parent',
              moduleId,
              candidateKeyColumns: new Set(['id']),
              columns: ['id', 'tenant_id', 'child_id'],
              nullableColumns: new Set(['child_id']),
              foreignKeys: [{
                columnNames: ['child_id'],
                referencedTableName: 'cycle_middle',
                referencedColumnNames: ['id'],
                deleteRule,
              }],
            },
            {
              name: 'cycle_middle',
              moduleId,
              columns: ['id', 'tenant_id', 'child_id'],
              nullableColumns: new Set(),
              foreignKeys: [{
                columnNames: ['child_id'],
                referencedTableName: 'cycle_child',
                referencedColumnNames: ['id'],
                deleteRule: 'restrict',
              }],
            },
          ],
          privacyDeclarations: [{
            moduleId,
            dataClasses: [],
            tenantPurge: {
              cycle_child: { kind: 'parent_links', links: [
                { column: 'parent_id', parentTable: 'cycle_parent', parentColumn: 'id' },
              ] },
            },
          }],
        })
        if (deleteRule === 'set null') {
          expect(inventory.unmappedTables).toEqual([])
          expect(inventory.deletionOrder.map((rule) => rule.table)).toEqual(['cycle_middle', 'cycle_child', 'cycle_parent'])
          expect(inventory.tables.get('cycle_parent')?.cycleBreakNullColumns).toEqual(['child_id'])
        } else {
          expect(inventory.unmappedTables).toEqual([
            expect.objectContaining({ table: 'cycle_child', reason: expect.stringContaining('deletion cycle') }),
          ])
        }
      },
    )

    it('binds discriminator values and omits the parent branch when the table is absent', () => {
      writeSnapshot('purge_discriminator_fixture', {
        owner_parent: ['id', 'tenant_id'],
        scoped_rows: ['id', 'owner_type', 'owner_id', 'parent_id'],
      })
      const inventory = buildTenantPurgeStaticInventory({
        snapshotRoots: [root],
        privacyDeclarations: [{
          moduleId: 'purge_discriminator_fixture',
          dataClasses: [],
          tenantPurge: {
            scoped_rows: {
              kind: 'discriminator_scope',
              discriminatorColumn: 'owner_type',
              discriminatorValue: "tenant's scope",
              tenantColumn: 'owner_id',
              extraParentLinks: [{ column: 'parent_id', parentTable: 'owner_parent', parentColumn: 'id' }],
            },
          },
        }],
      })
      expect(inventory.unmappedTables).toEqual([])
      const rule = inventory.tables.get('scoped_rows')!
      const ctx = { tenantId: 'tenant-id', organizationIds: [] }
      expect(buildTenantScopedPredicate(rule, inventory.tables, ctx)).toEqual({
        sql: '(("scoped_rows"."owner_type" = ? and "scoped_rows"."owner_id" = ?) or "scoped_rows"."parent_id" in (select "purge-parent-1"."id" from only public."owner_parent" as "purge-parent-1" where "purge-parent-1"."tenant_id" = ?))',
        params: ["tenant's scope", 'tenant-id', 'tenant-id'],
      })
      expect(buildTenantScopedPredicate(rule, inventory.tables, {
        ...ctx,
        liveTableSet: new Set(['scoped_rows']),
      })).toEqual({
        sql: '("scoped_rows"."owner_type" = ? and "scoped_rows"."owner_id" = ?)',
        params: ["tenant's scope", 'tenant-id'],
      })
    })
  })

  it.each([
    ['purge_child.parent_id', ['purge_child']],
    ['purge_parent.kind', ['purge_parent', 'purge_child']],
    ['purge_parent.owner_id', ['purge_parent', 'purge_child']],
    ['purge_parent.root_id', ['purge_parent', 'purge_child']],
    ['purge_root.id', ['purge_parent', 'purge_child']],
    ['purge_root.organization_id', ['purge_root', 'purge_parent', 'purge_child']],
  ] as const)('blocks every rule affected by missing live column %s', async (missing, affected) => {
    const moduleId = 'purge_live_fixture'
    const columns = {
      purge_root: ['id', 'organization_id'],
      purge_parent: ['id', 'kind', 'owner_id', 'root_id'],
      purge_child: ['id', 'parent_id'],
    }
    const inventory = buildTenantPurgeStaticInventory({
      snapshotRoots: [],
      extraSnapshotTables: Object.entries(columns).map(([name, tableColumns]) => ({
        name, moduleId, columns: tableColumns, nullableColumns: new Set(),
        candidateKeyColumns: new Set(['id']), foreignKeys: [],
      })),
      privacyDeclarations: [{
        moduleId,
        dataClasses: [],
        tenantPurge: {
          purge_child: {
            kind: 'parent_links',
            links: [{ column: 'parent_id', parentTable: 'purge_parent', parentColumn: 'id' }],
          },
          purge_parent: {
            kind: 'discriminator_scope',
            discriminatorColumn: 'kind',
            discriminatorValue: 'tenant',
            tenantColumn: 'owner_id',
            extraParentLinks: [{ column: 'root_id', parentTable: 'purge_root', parentColumn: 'id' }],
          },
        },
      }],
    })
    expect(inventory.unmappedTables).toEqual([])
    const fakeEm = {
      fork: () => ({
        getConnection: () => ({
          execute: async (sql: string) => sql.includes('pg_catalog.pg_index')
            ? Object.keys(columns).map((tableName) => ({ tableName, columnName: 'id' }))
            : Object.entries(columns).flatMap(([tableName, tableColumns]) =>
              tableColumns.filter((columnName) => `${tableName}.${columnName}` !== missing)
                .map((columnName) => ({ tableName, columnName, typeOid: '2950', collationOid: '0' }))),
        }),
      }),
    }

    const live = await inspectLiveDatabaseInventory(fakeEm as never, inventory)
    expect(live.unmappedLiveTables.map(({ table }) => table).sort()).toEqual([...affected].sort())
    for (const { table, reason } of live.unmappedLiveTables) {
      expect(reason).toContain(missing)
      expect(live.liveTableSet.has(table)).toBe(false)
    }
  })

  it('classifies live tables outside snapshots with tenant_id as outside_inventory and without tenant_id as unmappedLiveTables', async () => {
    const staticInventory = buildTenantPurgeStaticInventory({
      snapshotRoots: collectAllMonorepoModuleRoots(),
    })
    const fakeEm = {
      fork: () => ({
        getConnection: () => ({
          execute: async () => [
            { tableName: 'tenants', columnName: 'id' },
            { tableName: 'mikro_orm_migrations', columnName: 'id' },
            { tableName: 'mikro_orm_migrations_privacy', columnName: 'id' },
            { tableName: 'vector_search', columnName: 'id' },
            { tableName: 'vector_search', columnName: 'tenant_id' },
            { tableName: 'feature_toggle_audit_logs', columnName: 'id' },
            { tableName: 'feature_toggle_audit_logs', columnName: 'organization_id' },
            { tableName: 'rogue_unscoped_table', columnName: 'id' },
            { tableName: 'rogue_unscoped_table', columnName: 'payload' },
            { tableName: 'partitioned_tenant_rows', columnName: 'tenant_id', multiRelation: true },
            { tableName: 'MixedCaseCustomTable', columnName: 'tenant_id' },
          ],
        }),
      }),
    }

    const live = await inspectLiveDatabaseInventory(fakeEm as never, staticInventory)
    expect(live.outsideInventoryTables.map((r) => ({ table: r.table, col: r.outsideScopeColumn }))).toEqual([
      { table: 'feature_toggle_audit_logs', col: 'organization_id' },
      { table: 'vector_search', col: 'tenant_id' },
    ])
    expect(live.unmappedLiveTables).toEqual([
      expect.objectContaining({ table: 'rogue_unscoped_table' }),
      expect.objectContaining({ table: 'partitioned_tenant_rows', reason: expect.stringContaining('partitioned or inherited') }),
      expect.objectContaining({ table: 'MixedCaseCustomTable', reason: expect.stringContaining('unsupported identifier format') }),
    ])
    expect(live.liveTableSet.has('partitioned_tenant_rows')).toBe(false)
  })

  it('discovers owner_prune_expired external stores and flags unmapped derivedStores', () => {
    const stores = discoverExternalStoreInventory([
      {
        id: 'agent_orchestrator',
        privacy: {
          dataClasses: [
            {
              id: 'agent_orchestrator.runs',
              subjectKinds: ['customers:person'],
              tables: ['process_instances'],
              handler: 'agentOrchestratorPrivacyHandler',
              eraseMode: 'delete',
              capabilities: ['export', 'erase', 'retention'],
              derivedStores: ['agent-run-artifacts'],
            },
          ],
        },
      },
      {
        id: 'custom_blobs',
        privacy: {
          dataClasses: [
            {
              id: 'custom_blobs.files',
              subjectKinds: ['customers:person'],
              tables: ['custom_blob_refs'],
              handler: 'customBlobsHandler',
              eraseMode: 'delete',
              capabilities: ['export', 'erase'],
              derivedStores: ['custom-s3-bucket'],
            },
          ],
        },
      },
    ])

    expect(stores).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'attachments' }),
        expect.objectContaining({ kind: 'data_exit_parts' }),
        expect.objectContaining({
          kind: 'owner_prune_expired',
          moduleId: 'agent_orchestrator',
          classId: 'agent_orchestrator.runs',
          handler: 'agentOrchestratorPrivacyHandler',
        }),
        expect.objectContaining({
          kind: 'unmapped',
          moduleId: 'custom_blobs',
          classId: 'custom_blobs.files',
        }),
      ]),
    )
  })
})
