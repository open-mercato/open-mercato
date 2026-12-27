import { expect, test, type APIRequestContext } from '@playwright/test'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { parse as parseDotenv } from 'dotenv'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { EntityManager } from '@mikro-orm/postgresql'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { resolveAppRoot } from '@open-mercato/core/helpers/integration/appRoot'
import { importFromAppRuntime } from '@open-mercato/core/helpers/integration/appRuntime'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { withNextRuntime } from '@open-mercato/core/helpers/integration/nextRuntime'
import {
  deleteGeneralEntityIfExists,
  expectId,
  getTokenContext,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

const MERCATO_CLI_TIMEOUT_MS = 90_000

function findRepoRoot(startDir: string): string {
  let current = startDir
  while (true) {
    const candidate = path.join(current, 'package.json')
    if (fs.existsSync(candidate)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(candidate, 'utf8'))
        if (pkg && (pkg.workspaces || pkg.name === 'open-mercato')) return current
      } catch {
        // continue walking up
      }
    }
    const parent = path.dirname(current)
    if (parent === current) {
      throw new Error(`Could not locate Open Mercato repo root above ${startDir}`)
    }
    current = parent
  }
}

function resolveMercatoCwd(): string {
  const appRoot = process.env.OM_TEST_APP_ROOT?.trim()
  if (appRoot) return path.resolve(appRoot)
  try {
    return findRepoRoot(__dirname)
  } catch {
    return process.cwd()
  }
}

const mercatoCwd = resolveMercatoCwd()
const mercatoEnv = (() => {
  const envPath = path.join(mercatoCwd, '.env')
  if (!fs.existsSync(envPath)) return {}
  return parseDotenv(fs.readFileSync(envPath, 'utf8'))
})()

function runMercatoCapture(args: string[]): { status: number | null; output: string } {
  const result = spawnSync('yarn', ['mercato', ...args], {
    cwd: mercatoCwd,
    encoding: 'utf8',
    env: {
      ...mercatoEnv,
      ...process.env,
      FORCE_COLOR: '0',
      NODE_NO_WARNINGS: '1',
    },
    timeout: MERCATO_CLI_TIMEOUT_MS,
  })
  return {
    status: result.status,
    output: `${result.stdout ?? ''}${result.stderr ?? ''}`,
  }
}

async function checkFeature(request: APIRequestContext, token: string, feature: string): Promise<boolean> {
  const response = await apiRequest(request, 'POST', '/api/auth/feature-check', {
    token,
    data: { features: [feature] },
  })
  expect(response.status(), `feature-check for ${feature} should return 200`).toBe(200)
  const body = await readJsonSafe<{ ok?: boolean }>(response)
  return Boolean(body?.ok)
}

/**
 * TC-AUTH-RESERVED-ROLE-SYNC-13885 [P0]
 *
 * Regression coverage for https://github.com/open-mercato/open-mercato/issues/13885:
 * 1. A user with role-management features (`auth.roles.manage`, `auth.users.edit`, etc.)
 *    but without `auth.acl.manage` cannot create or rename custom roles to any role name
 *    declared by enabled modules (`owner`, `manager`, `employee`, `operator`, `supervisor`).
 * 2. Even if an unseeded role with a module-declared name (`owner`, `manager`) already
 *    exists in `roles` (`seeded_key IS NULL`), neither `mercato auth sync-role-acls` nor
 *    post-migration `applyNewModuleDefaultRoleFeatures` (`moduleRoleFeatureLedger`) writes
 *    features into it, while genuinely seeded roles (`seeded_key IS NOT NULL`) continue to
 *    receive their declared default features.
 * 3. Controls: direct `PUT /api/auth/roles/acl` stays 403 without `auth.acl.manage`;
 *    creating, renaming, and self-assigning a non-reserved custom role continues to work
 *    without granting out-of-scope module features.
 */
test.describe('TC-AUTH-RESERVED-ROLE-SYNC-13885: reserved module role names and seeded-role sync binding', () => {
  test.slow()

  test('blocks creating or renaming custom roles to enabled-module role names while preserving controls', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const adminToken = await getAuthToken(request, 'admin')
    const { organizationId, tenantId } = getTokenContext(adminToken)
    const stamp = `${Date.now()}-${randomUUID().slice(0, 8)}`
    const actorEmail = `qa-13885-role-mgr-${stamp}@example.com`
    const password = `RoleMgr!${randomUUID().slice(0, 10)}Aa1`

    let managerRoleId: string | null = null
    let actorUserId: string | null = null
    let customRoleId: string | null = null

    try {
      managerRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa-13885-mgr-${stamp}`,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: managerRoleId,
        features: ['auth.users.list', 'auth.users.edit', 'auth.roles.list', 'auth.roles.manage'],
      })

      actorUserId = await createUserFixture(request, superadminToken, {
        email: actorEmail,
        password,
        organizationId,
        roles: [managerRoleId],
        name: 'QA 13885 Role Manager',
      })

      const actorToken = await getAuthToken(request, actorEmail, password)

      // Step 1: Actor does not hold warranty_claims or communication_channels features.
      expect(await checkFeature(request, actorToken, 'warranty_claims.claim.delete')).toBe(false)
      expect(await checkFeature(request, actorToken, 'communication_channels.manage')).toBe(false)

      // Step 2 (control): Direct role ACL grant is forbidden without auth.acl.manage.
      const directAclRes = await apiRequest(request, 'PUT', '/api/auth/roles/acl', {
        token: actorToken,
        data: { roleId: managerRoleId, tenantId, features: ['warranty_claims.*'] },
      })
      expect(directAclRes.status(), 'direct role ACL edit without auth.acl.manage must stay 403').toBe(403)

      // Step 3: Creating roles matching any enabled-module defaultRoleFeatures key is refused.
      for (const reservedName of ['owner', 'Owner', '  OWNER  ', 'manager', 'Manager', 'employee', 'operator', 'supervisor']) {
        const createRes = await apiRequest(request, 'POST', '/api/auth/roles', {
          token: actorToken,
          data: { name: reservedName },
        })
        expect(createRes.status(), `POST /api/auth/roles must refuse reserved name ${JSON.stringify(reservedName)}`).toBe(400)
        const body = await readJsonSafe<{ error?: string; fieldErrors?: { name?: string } }>(createRes)
        expect(body?.error).toBe('Role name is reserved')
        expect(body?.fieldErrors?.name).toBe('Role name is reserved')
      }

      // Control: Creating a non-reserved custom role still succeeds.
      const createCustomRes = await apiRequest(request, 'POST', '/api/auth/roles', {
        token: actorToken,
        data: { name: `qa-13885-custom-${stamp}` },
      })
      expect(createCustomRes.status(), 'creating a non-reserved custom role should succeed').toBe(201)
      customRoleId = expectId((await readJsonSafe<{ id?: string }>(createCustomRes))?.id, 'custom role id')

      // Exploit variant: Renaming that custom role to any enabled-module reserved name is also refused.
      for (const reservedName of ['owner', 'MANAGER', '  employee  ', 'operator', 'supervisor']) {
        const renameRes = await apiRequest(request, 'PUT', '/api/auth/roles', {
          token: actorToken,
          data: { id: customRoleId, name: reservedName },
        })
        expect(renameRes.status(), `PUT /api/auth/roles must refuse rename to ${JSON.stringify(reservedName)}`).toBe(400)
        const body = await readJsonSafe<{ error?: string }>(renameRes)
        expect(body?.error).toBe('Role name is reserved')
      }

      // Control: Renaming to a non-reserved name and assigning to self still work without escalating privileges.
      const renameOkRes = await apiRequest(request, 'PUT', '/api/auth/roles', {
        token: actorToken,
        data: { id: customRoleId, name: `qa-13885-custom-renamed-${stamp}` },
      })
      expect(renameOkRes.status(), 'renaming to a non-reserved name should succeed').toBe(200)

      const assignSelfRes = await apiRequest(request, 'PUT', '/api/auth/users', {
        token: actorToken,
        data: { id: actorUserId, roles: [managerRoleId, customRoleId] },
      })
      expect(assignSelfRes.status(), 'assigning an empty custom role to self should succeed').toBe(200)

      const freshActorToken = await getAuthToken(request, actorEmail, password)
      expect(await checkFeature(request, freshActorToken, 'warranty_claims.claim.delete')).toBe(false)
      expect(await checkFeature(request, freshActorToken, 'communication_channels.manage')).toBe(false)
    } finally {
      await deleteUserIfExists(request, superadminToken, actorUserId)
      await deleteRoleIfExists(request, superadminToken, customRoleId)
      await deleteRoleIfExists(request, superadminToken, managerRoleId)
    }
  })

  test('sync-role-acls and moduleRoleFeatureLedger never grant module features to unseeded roles matching declared names', async ({
    request,
  }) => {
    test.setTimeout(180_000)
    const superadminToken = await getAuthToken(request, 'superadmin')
    const stamp = `${Date.now()}-${randomUUID().slice(0, 8)}`
    const actorEmail = `qa-13885-unseeded-${stamp}@example.com`
    const password = `SyncTest!${randomUUID().slice(0, 10)}Aa1`

    let tenantId: string | null = null
    let organizationId: string | null = null
    let actorUserId: string | null = null
    let unseededOwnerRoleId: string | null = null
    let unseededManagerRoleId: string | null = null
    const seededRoleIds: string[] = []

    try {
      const tenantRes = await apiRequest(request, 'POST', '/api/directory/tenants', {
        token: superadminToken,
        data: { name: `TC-13885 Tenant ${stamp}` },
      })
      expect(tenantRes.status()).toBe(201)
      tenantId = expectId((await readJsonSafe<{ id?: string }>(tenantRes))?.id, 'tenant id')

      organizationId = await createOrganizationFixture(request, superadminToken, {
        name: `TC-13885 Org ${stamp}`,
        tenantId,
      })

      // Seed the tenant's legitimate bootstrap roles (`superadmin`, `admin`, `employee` with seeded_key set).
      const seedOut = runMercatoCapture(['auth', 'seed-roles', '--tenant', tenantId])
      expect(seedOut.status, `seed-roles failed:\n${seedOut.output}`).toBe(0)

      const seededRoles = await withClient(async (client) => {
        const res = await client.query<{ id: string; name: string; seeded_key: string | null }>(
          'SELECT id, name, seeded_key FROM roles WHERE tenant_id = $1 AND deleted_at IS NULL',
          [tenantId],
        )
        return res.rows
      })
      for (const row of seededRoles) {
        seededRoleIds.push(row.id)
      }
      const seededEmployee = seededRoles.find((row) => row.name === 'employee')
      const seededAdmin = seededRoles.find((row) => row.name === 'admin')
      expect(seededEmployee?.seeded_key).toBe('employee')
      expect(seededAdmin?.seeded_key).toBe('admin')

      // Simulate pre-existing unseeded custom roles named `owner` and `manager` (`seeded_key IS NULL`),
      // as could exist from before the patch or before a module was enabled.
      const inserted = await withClient(async (client) => {
        const ownerRes = await client.query<{ id: string }>(
          `INSERT INTO roles (name, tenant_id, min_active_holders, seeded_key, created_at, updated_at)
           VALUES ('owner', $1, 0, NULL, now(), now()) RETURNING id`,
          [tenantId],
        )
        const managerRes = await client.query<{ id: string }>(
          `INSERT INTO roles (name, tenant_id, min_active_holders, seeded_key, created_at, updated_at)
           VALUES ('manager', $1, 0, NULL, now(), now()) RETURNING id`,
          [tenantId],
        )
        return { ownerId: ownerRes.rows[0].id, managerId: managerRes.rows[0].id }
      })
      unseededOwnerRoleId = inserted.ownerId
      unseededManagerRoleId = inserted.managerId

      actorUserId = await createUserFixture(request, superadminToken, {
        email: actorEmail,
        password,
        organizationId,
        roles: [unseededOwnerRoleId, unseededManagerRoleId],
        name: 'QA 13885 Unseeded Role Holder',
      })

      // 1. Run `mercato auth sync-role-acls --tenant <tenantId>`.
      const syncOut = runMercatoCapture(['auth', 'sync-role-acls', '--tenant', tenantId])
      expect(syncOut.status, `sync-role-acls failed:\n${syncOut.output}`).toBe(0)
      expect(syncOut.output).toContain(`Synced role ACLs for tenant ${tenantId}`)

      // Seeded admin/employee received their default features (control), while unseeded owner/manager did NOT.
      const aclsAfterCliSync = await withClient(async (client) => {
        const res = await client.query<{ role_id: string; features_json: string[] | null }>(
          'SELECT role_id, features_json FROM role_acls WHERE tenant_id = $1 AND deleted_at IS NULL',
          [tenantId],
        )
        return new Map(res.rows.map((row) => [row.role_id, row.features_json ?? []]))
      })
      expect(aclsAfterCliSync.get(seededAdmin!.id)).toContain('auth.*')
      expect(aclsAfterCliSync.get(seededEmployee!.id)?.length ?? 0).toBeGreaterThan(0)
      expect(aclsAfterCliSync.has(unseededOwnerRoleId), 'sync-role-acls must not create an ACL for unseeded owner').toBe(false)
      expect(aclsAfterCliSync.has(unseededManagerRoleId), 'sync-role-acls must not create an ACL for unseeded manager').toBe(false)

      // Re-login and confirm the user still lacks warranty_claims and communication_channels features.
      const userTokenAfterCli = await getAuthToken(request, actorEmail, password)
      expect(await checkFeature(request, userTokenAfterCli, 'warranty_claims.claim.delete')).toBe(false)
      expect(await checkFeature(request, userTokenAfterCli, 'communication_channels.manage')).toBe(false)

      // 2. Clear seeded employee's ACL so `moduleRoleFeatureLedger` has a live grant to
      // apply as a positive control, then run `applyNewModuleDefaultRoleFeatures` against
      // this tenant with an empty tenant ledger.
      const clearEmployeeAclRes = await apiRequest(request, 'PUT', '/api/auth/roles/acl', {
        token: superadminToken,
        data: { roleId: seededEmployee!.id, tenantId, features: [], isSuperAdmin: false },
      })
      expect(clearEmployeeAclRes.status(), 'clearing seeded employee ACL should succeed').toBe(200)

      const ledgerGrants = await withNextRuntime(async () => {
        const { bootstrapFromAppRoot } = await importFromAppRuntime<typeof import('@open-mercato/shared/lib/bootstrap/dynamicLoader')>(
          '@open-mercato/shared/lib/bootstrap/dynamicLoader',
        )
        const { modules } = await bootstrapFromAppRoot(resolveAppRoot())
        const { createRequestContainer } = await importFromAppRuntime<typeof import('@open-mercato/shared/lib/di/container')>(
          '@open-mercato/shared/lib/di/container',
        )
        const { applyNewModuleDefaultRoleFeatures } = await importFromAppRuntime<
          typeof import('@open-mercato/core/modules/auth/lib/moduleRoleFeatureLedger')
        >('@open-mercato/core/modules/auth/lib/moduleRoleFeatureLedger')
        const container = await createRequestContainer()
        try {
          const em = container.resolve<EntityManager>('em').fork()
          let storedLedger: unknown = {}
          const ephemeralStore = {
            getRecord: async () => ({ value: storedLedger, source: 'tenant' }),
            setValue: async (_m: string, _n: string, value: unknown) => {
              storedLedger = value
            },
          }
          return await applyNewModuleDefaultRoleFeatures(em, tenantId!, modules, ephemeralStore)
        } finally {
          if (typeof container.dispose === 'function') await container.dispose()
        }
      })

      expect(
        ledgerGrants.some((grant) => grant.roleName === 'employee' && grant.features.length > 0),
        'moduleRoleFeatureLedger must still grant default features to genuinely seeded roles',
      ).toBe(true)
      expect(ledgerGrants.some((grant) => grant.roleName === 'owner' || grant.roleName === 'manager')).toBe(false)

      const aclsAfterLedger = await withClient(async (client) => {
        const res = await client.query<{ role_id: string }>(
          'SELECT role_id FROM role_acls WHERE tenant_id = $1 AND role_id = ANY($2::uuid[]) AND deleted_at IS NULL',
          [tenantId, [unseededOwnerRoleId, unseededManagerRoleId]],
        )
        return res.rows
      })
      expect(aclsAfterLedger, 'moduleRoleFeatureLedger must not create ACL rows for unseeded roles').toEqual([])

      const userTokenAfterLedger = await getAuthToken(request, actorEmail, password)
      expect(await checkFeature(request, userTokenAfterLedger, 'warranty_claims.claim.delete')).toBe(false)
      expect(await checkFeature(request, userTokenAfterLedger, 'communication_channels.manage')).toBe(false)
    } finally {
      await deleteUserIfExists(request, superadminToken, actorUserId)
      await deleteRoleIfExists(request, superadminToken, unseededOwnerRoleId)
      await deleteRoleIfExists(request, superadminToken, unseededManagerRoleId)
      for (const roleId of seededRoleIds) {
        await deleteRoleIfExists(request, superadminToken, roleId)
      }
      await deleteOrganizationIfExists(request, superadminToken, organizationId)
      await deleteGeneralEntityIfExists(request, superadminToken, '/api/directory/tenants', tenantId)
    }
  })
})
