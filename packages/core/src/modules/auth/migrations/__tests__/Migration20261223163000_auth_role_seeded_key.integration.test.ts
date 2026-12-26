/** @jest-environment node */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from '@jest/globals'
import { randomUUID } from 'node:crypto'
import { MikroORM, type EntityManager, type PostgreSqlDriver } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import type { Module } from '@open-mercato/shared/modules/registry'
import { Role, RoleAcl, User, UserAcl, UserRole } from '@open-mercato/core/modules/auth/data/entities'
import {
  ensureRoles,
  syncCustomRoleAcls,
  syncDefaultRoleAcls,
} from '@open-mercato/core/modules/auth/lib/setup-app'
import {
  applyNewModuleDefaultRoleFeatures,
  type DefaultRoleFeaturesLedgerStore,
} from '@open-mercato/core/modules/auth/lib/moduleRoleFeatureLedger'
import { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { Organization, Tenant } from '@open-mercato/core/modules/directory/data/entities'
import { Migration20261223163000_auth_role_seeded_key } from '../Migration20261223163000_auth_role_seeded_key'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

describeWithPostgres('Migration20261223163000_auth_role_seeded_key upgrade provenance regression (#13885)', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM<PostgreSqlDriver> | undefined

  function connection() {
    if (!orm) throw new Error('[internal] migration test ORM is not initialized')
    return orm.em.getConnection()
  }

  async function runMigration(direction: 'up' | 'down'): Promise<void> {
    const migration = Object.create(
      Migration20261223163000_auth_role_seeded_key.prototype,
    ) as Migration20261223163000_auth_role_seeded_key
    const statements: string[] = []
    Object.defineProperty(migration, 'addSql', {
      value: (sql: string) => statements.push(sql),
    })
    migration[direction]()
    for (const statement of statements) {
      await connection().execute(statement)
    }
  }

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16-alpine')
      .withEnvironment({
        POSTGRES_DB: 'auth_seeded_key_migration_test',
        POSTGRES_USER: 'auth_test',
        POSTGRES_PASSWORD: 'auth_test',
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start()
    orm = await MikroORM.init({
      entities: [User, Role, UserRole, UserAcl, RoleAcl, Tenant, Organization],
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'auth_seeded_key_migration_test',
      user: 'auth_test',
      password: 'auth_test',
    })
    await orm.schema.create()
  }, 120_000)

  beforeEach(async () => {
    await connection().execute('truncate table "user_roles", "role_acls", "user_acls", "users", "roles", "organizations", "tenants" cascade')
    // Restore the exact pre-migration schema where `roles` does NOT yet have `seeded_key`.
    await connection().execute('drop index if exists "roles_tenant_seeded_key_unique"')
    await connection().execute('alter table "roles" drop column if exists "seeded_key"')
  })

  afterEach(async () => {
    await connection().execute('truncate table "user_roles", "role_acls", "user_acls", "users", "roles", "organizations", "tenants" cascade')
  })

  afterAll(async () => {
    try {
      await orm?.close(true)
    } finally {
      await postgres?.stop()
    }
  }, 30_000)

  it('never adopts a replacement custom employee role across migration and both automatic sync paths', async () => {
    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const superadminRoleId = randomUUID()
    const adminRoleId = randomUUID()
    const renamedOriginalEmployeeRoleId = randomUUID()
    const customEmployeeRoleId = randomUUID()
    const customOwnerRoleId = randomUUID()
    const customEmployeeHolderId = randomUUID()
    const customOwnerHolderId = randomUUID()
    const now = new Date('2026-12-01T00:00:00.000Z').toISOString()

    // Seed pre-upgrade state:
    // - tenant + org
    // - bootstrap superadmin and admin roles
    // - original employee role that was renamed to `legacy-employee` (keeps its pre-existing ACL)
    // - replacement custom role named `employee` created before upgrade and assigned to a holder
    // - custom role named `owner` created before upgrade and assigned to a holder
    await connection().execute(
      'insert into "tenants" ("id", "name", "is_active", "created_at", "updated_at") values (?, ?, true, ?, ?)',
      [tenantId, 'Legacy Upgrade Tenant', now, now],
    )
    await connection().execute(
      'insert into "organizations" ("id", "name", "tenant_id", "is_active", "depth", "ancestor_ids", "child_ids", "descendant_ids", "created_at", "updated_at") values (?, ?, ?, true, 0, \'[]\'::jsonb, \'[]\'::jsonb, \'[]\'::jsonb, ?, ?)',
      [organizationId, 'Legacy Org', tenantId, now, now],
    )
    await connection().execute(
      'insert into "roles" ("id", "name", "tenant_id", "min_active_holders", "created_at", "updated_at") values (?, ?, ?, ?, ?, ?)',
      [superadminRoleId, 'superadmin', tenantId, 0, now, now],
    )
    await connection().execute(
      'insert into "roles" ("id", "name", "tenant_id", "min_active_holders", "created_at", "updated_at") values (?, ?, ?, ?, ?, ?)',
      [adminRoleId, 'admin', tenantId, 1, now, now],
    )
    await connection().execute(
      'insert into "roles" ("id", "name", "tenant_id", "min_active_holders", "created_at", "updated_at") values (?, ?, ?, ?, ?, ?)',
      [renamedOriginalEmployeeRoleId, 'legacy-employee', tenantId, 0, now, now],
    )
    await connection().execute(
      'insert into "roles" ("id", "name", "tenant_id", "min_active_holders", "created_at", "updated_at") values (?, ?, ?, ?, ?, ?)',
      [customEmployeeRoleId, 'employee', tenantId, 0, now, now],
    )
    await connection().execute(
      'insert into "roles" ("id", "name", "tenant_id", "min_active_holders", "created_at", "updated_at") values (?, ?, ?, ?, ?, ?)',
      [customOwnerRoleId, 'owner', tenantId, 0, now, now],
    )

    // Pre-existing ACL on the renamed original employee role must survive migration untouched.
    await connection().execute(
      'insert into "role_acls" ("id", "role_id", "tenant_id", "features_json", "is_super_admin", "created_at", "updated_at") values (?, ?, ?, ?::jsonb, false, ?, ?)',
      [randomUUID(), renamedOriginalEmployeeRoleId, tenantId, JSON.stringify(['customers.people.view']), now, now],
    )

    // Holders assigned to the custom replacement `employee` and `owner` roles.
    await connection().execute(
      'insert into "users" ("id", "tenant_id", "organization_id", "email", "email_hash", "is_confirmed", "kind", "created_at", "updated_at") values (?, ?, ?, ?, ?, true, \'human\', ?, ?)',
      [customEmployeeHolderId, tenantId, organizationId, 'holder-employee@example.test', 'hash-emp', now, now],
    )
    await connection().execute(
      'insert into "users" ("id", "tenant_id", "organization_id", "email", "email_hash", "is_confirmed", "kind", "created_at", "updated_at") values (?, ?, ?, ?, ?, true, \'human\', ?, ?)',
      [customOwnerHolderId, tenantId, organizationId, 'holder-owner@example.test', 'hash-owner', now, now],
    )
    await connection().execute(
      'insert into "user_roles" ("id", "user_id", "role_id", "created_at") values (?, ?, ?, ?)',
      [randomUUID(), customEmployeeHolderId, customEmployeeRoleId, now],
    )
    await connection().execute(
      'insert into "user_roles" ("id", "user_id", "role_id", "created_at") values (?, ?, ?, ?)',
      [randomUUID(), customOwnerHolderId, customOwnerRoleId, now],
    )

    // Execute the upgrade migration (and confirm idempotent repeat execution).
    await runMigration('up')
    await runMigration('up')

    const migratedRoles = await connection().execute<{
      id: string
      name: string
      seeded_key: string | null
    }>(
      'select "id", "name", "seeded_key" from "roles" where "tenant_id" = ? order by "name"',
      [tenantId],
    )
    const seededKeyById = new Map(migratedRoles.map((row) => [row.id, row.seeded_key]))
    expect(seededKeyById.get(superadminRoleId)).toBe('superadmin')
    expect(seededKeyById.get(adminRoleId)).toBe('admin')
    expect(seededKeyById.get(renamedOriginalEmployeeRoleId)).toBeNull()
    expect(seededKeyById.get(customEmployeeRoleId)).toBeNull()
    expect(seededKeyById.get(customOwnerRoleId)).toBeNull()

    // Partial unique index rejects duplicate active `(tenant_id, seeded_key)` while permitting multiple NULLs.
    await expect(
      connection().execute(
        'insert into "roles" ("id", "name", "tenant_id", "seeded_key", "min_active_holders", "created_at", "updated_at") values (?, ?, ?, ?, 0, ?, ?)',
        [randomUUID(), 'admin-duplicate', tenantId, 'admin', now, now],
      ),
    ).rejects.toMatchObject({ code: '23505', constraint: 'roles_tenant_seeded_key_unique' })

    const testModules = [
      {
        id: 'catalog',
        setup: {
          defaultRoleFeatures: {
            superadmin: ['*'],
            admin: ['catalog.*'],
            employee: ['catalog.products.view', 'catalog.products.manage'],
            owner: ['warranty_claims.*'],
          },
        },
      },
      {
        id: 'sales',
        setup: {
          defaultRoleFeatures: {
            admin: ['sales.*'],
            employee: ['sales.orders.view'],
          },
        },
      },
    ] as unknown as Module[]

    // `ensureRoles` must NOT adopt the pre-existing custom `employee` or `owner` rows.
    await ensureRoles(orm!.em.fork() as EntityManager, {
      tenantId,
      roleNames: ['superadmin', 'admin', 'employee', 'owner'],
    })

    // Sync path 1: `syncDefaultRoleAcls` + `syncCustomRoleAcls` (`mercato auth sync-role-acls`).
    const emSync = orm!.em.fork() as EntityManager
    await syncDefaultRoleAcls(emSync, tenantId, testModules)
    await syncCustomRoleAcls(emSync, tenantId, testModules)

    // Sync path 2: post-migration `applyNewModuleDefaultRoleFeatures` (`moduleRoleFeatureLedger`).
    let storedLedger: unknown = {}
    const ledgerStore: DefaultRoleFeaturesLedgerStore = {
      getRecord: async () => ({ value: storedLedger, source: 'tenant' }),
      setValue: async (_moduleId, _name, value) => {
        storedLedger = value
      },
    }
    const ledgerGrants = await applyNewModuleDefaultRoleFeatures(
      orm!.em.fork() as EntityManager,
      tenantId,
      testModules,
      ledgerStore,
    )
    expect(ledgerGrants.some((grant) => grant.roleName === 'employee' || grant.roleName === 'owner')).toBe(false)

    // Verify post-sync ACL rows in PostgreSQL.
    const acls = await connection().execute<{
      role_id: string
      features_json: string[] | null
      is_super_admin: boolean
    }>(
      'select "role_id", "features_json", "is_super_admin" from "role_acls" where "tenant_id" = ? and "deleted_at" is null',
      [tenantId],
    )
    const aclByRoleId = new Map(acls.map((row) => [row.role_id, row]))

    // Positive controls: backfilled `superadmin` and `admin` received their module defaults.
    expect(aclByRoleId.get(superadminRoleId)?.is_super_admin).toBe(true)
    expect(aclByRoleId.get(adminRoleId)?.features_json).toEqual(
      expect.arrayContaining(['catalog.*', 'sales.*']),
    )

    // Security invariants: custom replacement `employee` and custom `owner` received ZERO automatic grants.
    expect(aclByRoleId.has(customEmployeeRoleId)).toBe(false)
    expect(aclByRoleId.has(customOwnerRoleId)).toBe(false)

    // Renamed original employee preserved its pre-existing ACL without losing permissions or gaining new ones.
    expect(aclByRoleId.get(renamedOriginalEmployeeRoleId)?.features_json).toEqual(['customers.people.view'])

    // Verify effective RBAC permissions for the custom `employee` holder: zero employee default features.
    const rbac = new RbacService(orm!.em.fork() as EntityManager)
    const customHolderAcl = await rbac.loadAcl(customEmployeeHolderId, { tenantId, organizationId })
    expect(customHolderAcl.features).toEqual([])
    expect(customHolderAcl.isSuperAdmin).toBe(false)

    // Verify documented operator primary-key opt-in binds ONLY the verified role UUID (here the renamed
    // original employee role) and grants automatic defaults to it while keeping the custom `employee` untouched.
    await connection().execute(
      'update "roles" set "seeded_key" = ?, "updated_at" = now() where "id" = ? and "deleted_at" is null and "seeded_key" is null',
      ['employee', renamedOriginalEmployeeRoleId],
    )
    await syncDefaultRoleAcls(orm!.em.fork() as EntityManager, tenantId, testModules)

    const aclsAfterOperatorBind = await connection().execute<{
      role_id: string
      features_json: string[] | null
    }>(
      'select "role_id", "features_json" from "role_acls" where "tenant_id" = ? and "deleted_at" is null',
      [tenantId],
    )
    const aclAfterBindByRoleId = new Map(aclsAfterOperatorBind.map((row) => [row.role_id, row.features_json ?? []]))
    expect(aclAfterBindByRoleId.get(renamedOriginalEmployeeRoleId)).toEqual(
      expect.arrayContaining(['customers.people.view', 'catalog.products.view', 'catalog.products.manage', 'sales.orders.view']),
    )
    expect(aclAfterBindByRoleId.has(customEmployeeRoleId)).toBe(false)

    // Verify rollback (`down`) cleanly removes the index and column without dropping any role rows.
    await runMigration('down')
    const remainingRoles = await connection().execute<{ count: number }>(
      'select count(*)::int as count from "roles" where "tenant_id" = ?',
      [tenantId],
    )
    expect(remainingRoles[0]?.count).toBe(5)
    const remainingColumns = await connection().execute<{ column_name: string }>(
      "select column_name from information_schema.columns where table_schema = current_schema() and table_name = 'roles' and column_name = 'seeded_key'",
    )
    expect(remainingColumns).toEqual([])
  }, 60_000)
})
