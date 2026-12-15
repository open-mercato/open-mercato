/** @jest-environment node */

import fs from 'node:fs'
import path from 'node:path'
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
    expect(sessionsPred.sql).toContain('"user_id" in (select "id" from "users" where "tenant_id" = ?)')
    expect(sessionsPred.params).toEqual([ctx.tenantId])

    const msgPred = buildTenantScopedPredicate(inventory.tables.get('message_recipients')!, inventory.tables, ctx)
    expect(msgPred.sql).toContain('"message_id" in (select "id" from "messages" where "tenant_id" = ?)')
    expect(msgPred.params).toEqual([ctx.tenantId])

    const formsPred = buildTenantScopedPredicate(
      inventory.tables.get('forms_form_submission_revision')!,
      inventory.tables,
      ctx,
    )
    expect(formsPred.sql).toBe('"organization_id" in (?, ?)')
    expect(formsPred.params).toEqual(ctx.organizationIds)

    const kmsScopePred = buildTenantScopedPredicate(
      inventory.tables.get('enterprise_kms_scopes')!,
      inventory.tables,
      ctx,
    )
    expect(kmsScopePred.sql).toContain('"scope_kind" = ? and "logical_key_id" = ?')
    expect(kmsScopePred.params).toEqual(['tenant', ctx.tenantId])

    const ssoPred = buildTenantScopedPredicate(inventory.tables.get('sso_identities')!, inventory.tables, ctx)
    expect(ssoPred.sql).toContain('"tenant_id" = ?')
    expect(ssoPred.sql).toContain('"tenant_id" is null')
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
    ])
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
