import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { buildTenantPurgeStaticInventory, buildTenantScopedPredicate, inspectLiveDatabaseInventory } from '../lib/tenantPurgeInventory'

test('TC-PRIVACY-012: tenant purge predicates delete only direct and parent-linked rows in the target tenant', async () => {
  const suffix = randomUUID().replaceAll('-', '')
  const parentTable = `purge_fixture_parent_${suffix}`
  const childTable = `purge_fixture_child_${suffix}`
  const moduleId = 'purge_fixture'
  const inventory = buildTenantPurgeStaticInventory({
    snapshotRoots: [],
    extraSnapshotTables: [
      { name: parentTable, moduleId, columns: ['id', 'tenant_id'], candidateKeyColumns: new Set(['id']), nullableColumns: new Set(), foreignKeys: [] },
      {
        name: childTable,
        moduleId,
        columns: ['id', 'scope_kind', 'scope_key', 'parent_id'],
        nullableColumns: new Set(['parent_id']),
        foreignKeys: [],
      },
    ],
    privacyDeclarations: [{
      moduleId,
      dataClasses: [],
      tenantPurge: {
        [childTable]: {
          kind: 'discriminator_scope',
          discriminatorColumn: 'scope_kind',
          discriminatorValue: 'tenant',
          tenantColumn: 'scope_key',
          extraParentLinks: [{ column: 'parent_id', parentTable, parentColumn: 'id' }],
        },
      },
    }],
  })
  expect(inventory.unmappedTables).toEqual([])
  expect(inventory.deletionOrder.map((rule) => rule.table)).toEqual([childTable, parentTable])
  const predicate = buildTenantScopedPredicate(inventory.tables.get(childTable)!, inventory.tables, {
    tenantId: 'target',
    organizationIds: [],
    liveTableSet: new Set([parentTable, childTable]),
  })

  await withClient(async (client) => {
    await client.query('begin')
    try {
      await client.query(`
        create table public.${parentTable} (id integer primary key, tenant_id text not null);
        create table public.${childTable} (
          id integer primary key, scope_kind text not null, scope_key text not null, parent_id integer
        );
        insert into public.${parentTable} values (1, 'target'), (2, 'control');
        insert into public.${childTable} values
          (1, 'tenant', 'target', null),
          (2, 'legacy', 'unrelated', 1),
          (3, 'tenant', 'control', 2),
          (4, 'legacy', 'target', 2),
          (5, 'instance', 'target', null);
        create temporary table ${parentTable} (id integer primary key, tenant_id text not null);
        insert into pg_temp.${parentTable} values (1, 'control'), (2, 'target');
        create temporary table ${childTable} (id integer primary key);
        insert into pg_temp.${childTable} values (6);
      `)
      let parameter = 0
      const sql = predicate.sql.replaceAll('?', () => `$${++parameter}`)
      const deleted = await client.query<{ id: number }>(
        `delete from public.${childTable} where ${sql} returning id`,
        predicate.params,
      )
      expect(deleted.rows.map(({ id }) => id).sort()).toEqual([1, 2])
      const remaining = await client.query<{ id: number }>(
        `select id from public.${childTable} order by id`,
      )
      expect(remaining.rows.map(({ id }) => id)).toEqual([3, 4, 5])
      expect((await client.query(`select id from pg_temp.${childTable}`)).rows).toEqual([{ id: 6 }])
    } finally {
      await client.query('rollback')
    }
  })
})

for (const { description, globallyUnique, missingParentScope, mismatchedIndexCollation } of [
  { description: 'accepts a live global key', globallyUnique: true, missingParentScope: false },
  { description: 'blocks a tenant-local key despite the snapshot', globallyUnique: false, missingParentScope: false },
  { description: 'blocks a unique index with a different collation', globallyUnique: true, missingParentScope: false, mismatchedIndexCollation: true },
  { description: 'blocks a missing parent tenant_id even when the child has tenant_id', globallyUnique: true, missingParentScope: true },
]) {
  test(`TC-PRIVACY-012: preflight ${description}`, async () => {
    const suffix = randomUUID().replaceAll('-', '')
    const parentTable = `purge_fixture_parent_${suffix}`
    const childTable = `purge_fixture_child_${suffix}`
    const moduleId = 'purge_key_fixture'
    const inventory = buildTenantPurgeStaticInventory({
      snapshotRoots: [],
      extraSnapshotTables: [
        {
          name: parentTable,
          moduleId,
          columns: ['id', 'tenant_id', 'shared_key'],
          candidateKeyColumns: new Set(['id', 'shared_key']),
          nullableColumns: new Set(),
          foreignKeys: [],
        },
        {
          name: childTable,
          moduleId,
          columns: ['id', 'tenant_id', 'parent_key'],
          nullableColumns: new Set(),
          foreignKeys: [],
        },
      ],
      privacyDeclarations: [{
        moduleId,
        dataClasses: [],
        tenantPurge: {
          [childTable]: {
            kind: 'parent_links',
            links: [{ column: 'parent_key', parentTable, parentColumn: 'shared_key' }],
          },
        },
      }],
    })
    expect(inventory.unmappedTables).toEqual([])

    await withClient(async (client) => {
      await client.query('begin')
      try {
        await client.query(`
          create table public.${parentTable} (
            id integer primary key, tenant_id text not null, shared_key text collate "C" not null,
            unique (tenant_id, shared_key)
          );
          create table public.${childTable} (
            id integer primary key, tenant_id text not null, parent_key text collate "C" not null,
            foreign key (tenant_id, parent_key) references public.${parentTable} (tenant_id, shared_key)
          );
          create temporary table ${parentTable} (shared_key text);
          create index on public.${parentTable} (shared_key);
          create unique index on public.${parentTable} (shared_key) where tenant_id = 'target';
          create unique index on public.${parentTable} ((shared_key || id::text));
          ${globallyUnique ? `create unique index on public.${parentTable}
            (shared_key${mismatchedIndexCollation ? ' collate "POSIX"' : ''}) include (id);` : ''}
          insert into public.${parentTable} values (1, 'target', '42'), (2, 'control', '${globallyUnique ? 43 : 42}');
          insert into public.${childTable} values (1, 'target', '42'), (2, 'control', '${globallyUnique ? 43 : 42}');
        `)
        if (missingParentScope) {
          await client.query(`alter table public.${parentTable} drop column tenant_id cascade`)
        }
        const em = {
          fork: () => ({
            getConnection: () => ({
              execute: async (sql: string) => (await client.query(sql)).rows,
            }),
          }),
        }
        const live = await inspectLiveDatabaseInventory(em as never, inventory)
        const allowed = globallyUnique && !missingParentScope && !mismatchedIndexCollation
        if (missingParentScope) {
          expect(live.unmappedLiveTables).toContainEqual(
            expect.objectContaining({ table: parentTable, reason: expect.stringContaining(`${parentTable}.tenant_id`) }),
          )
        }
        expect(live.unmappedLiveTables.filter(({ table }) => table === childTable)).toEqual(
          allowed ? [] : [expect.objectContaining({
            reason: expect.stringContaining(missingParentScope ? `${parentTable}.tenant_id` : 'live single-column candidate key'),
          })],
        )
        expect(live.liveTableSet.has(childTable)).toBe(allowed)
        const predicate = buildTenantScopedPredicate(inventory.tables.get(childTable)!, inventory.tables, {
          tenantId: 'target',
          organizationIds: [],
          liveTableSet: live.liveTableSet,
        })
        let parameter = 0
        const sql = predicate.sql.replaceAll('?', () => `$${++parameter}`)
        const matched = await client.query(
          `select id from public.${childTable} where ${sql} order by id`,
          predicate.params,
        )
        const deleted = await client.query(
          `delete from public.${childTable} where ${sql} returning id`,
          predicate.params,
        )
        const expected = allowed ? [{ id: 1 }] : []
        expect(matched.rows).toEqual(expected)
        expect(deleted.rows).toEqual(expected)
        const remaining = await client.query(`select id from public.${childTable} order by id`)
        expect(remaining.rows).toEqual(allowed ? [{ id: 2 }] : [{ id: 1 }, { id: 2 }])
        if (missingParentScope) {
          const stalePredicate = buildTenantScopedPredicate(inventory.tables.get(childTable)!, inventory.tables, {
            tenantId: 'target',
            organizationIds: [],
          })
          await expect(client.query(
            `select id from public.${childTable} where ${stalePredicate.sql.replace('?', '$1')}`,
            stalePredicate.params,
          )).rejects.toMatchObject({ code: '42703' })
        }
      } finally {
        await client.query('rollback')
      }
    })
  })
}


for (const kind of ['partition', 'inheritance'] as const) {
  test(`TC-PRIVACY-012: preflight blocks both sides of ${kind}`, async () => {
    const suffix = randomUUID().replaceAll('-', '')
    const parentTable = `purge_fixture_parent_${suffix}`
    const childTable = `purge_fixture_child_${suffix}`
    const inventory = buildTenantPurgeStaticInventory({
      snapshotRoots: [],
      extraSnapshotTables: [{
        name: parentTable,
        moduleId: 'purge_fixture',
        columns: ['tenant_id'],
        nullableColumns: new Set(),
        foreignKeys: [],
      }],
      privacyDeclarations: [],
    })
    await withClient(async (client) => {
      await client.query('begin')
      try {
        await client.query(kind === 'partition' ? `
          create table public.${parentTable} (tenant_id text) partition by list (tenant_id);
          create table public.${childTable} partition of public.${parentTable} for values in ('target');
        ` : `
          create table public.${parentTable} (tenant_id text);
          create table public.${childTable} () inherits (public.${parentTable});
        `)
        const em = {
          fork: () => ({
            getConnection: () => ({
              execute: async (sql: string) => (await client.query(sql)).rows,
            }),
          }),
        }
        const live = await inspectLiveDatabaseInventory(em as never, inventory)
        for (const table of [parentTable, childTable]) {
          expect(live.liveTableSet.has(table)).toBe(false)
          expect(live.outsideInventoryTables.some((rule) => rule.table === table)).toBe(false)
          expect(live.unmappedLiveTables).toContainEqual({
            table,
            reason: 'Tenant purge does not support partitioned or inherited relations.',
          })
        }
      } finally {
        await client.query('rollback')
      }
    })
  })
}
