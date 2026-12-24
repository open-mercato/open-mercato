import { expect, test } from '@playwright/test'
import { execFileSync, spawnSync } from 'node:child_process'
import { parse as parseDotenv } from 'dotenv'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
<<<<<<< HEAD
import { getTokenScope, readJsonSafe } from '@open-mercato/core/modules/core/__integration__/helpers/generalFixtures'
=======
import {
  deleteGeneralEntityIfExists,
  expectId,
  getTokenScope,
  readJsonSafe,
} from '@open-mercato/core/modules/core/__integration__/helpers/generalFixtures'
import { deleteRoleIfExists } from '@open-mercato/core/modules/core/__integration__/helpers/authFixtures'
import { matchFeature } from '@open-mercato/shared/lib/auth/featureMatch'
>>>>>>> 7d781c4ca5 (fix(auth): reserve module-declared role names and bind role sync to seeded roles (#13885) (#14187))

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

function findRepoRoot(startDir: string): string {
  let current = startDir
  while (true) {
    const candidate = path.join(current, 'package.json')
    if (fs.existsSync(candidate)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(candidate, 'utf8'))
        if (pkg && (pkg.workspaces || pkg.name === 'open-mercato')) return current
      } catch {
        // ignore JSON parse failures and keep walking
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
const mercatoEnv = readMercatoEnvFile(mercatoCwd)

const MERCATO_CLI_TIMEOUT_MS = 90_000

function readMercatoEnvFile(appRoot: string): Record<string, string> {
  const envPath = path.join(appRoot, '.env')
  if (!fs.existsSync(envPath)) return {}
  return parseDotenv(fs.readFileSync(envPath, 'utf8'))
}

function buildMercatoCommandEnv(): NodeJS.ProcessEnv {
  return {
    ...mercatoEnv,
    ...process.env,
    FORCE_COLOR: '0',
    NODE_NO_WARNINGS: '1',
  }
}

function runMercato(args: string[]): string {
  return execFileSync('yarn', ['mercato', ...args], {
    cwd: mercatoCwd,
    encoding: 'utf8',
    env: buildMercatoCommandEnv(),
    timeout: MERCATO_CLI_TIMEOUT_MS,
  })
}

function runMercatoCapture(args: string[]): { status: number | null; output: string } {
  const result = spawnSync('yarn', ['mercato', ...args], {
    cwd: mercatoCwd,
    encoding: 'utf8',
    env: buildMercatoCommandEnv(),
    timeout: MERCATO_CLI_TIMEOUT_MS,
  })
  return {
    status: result.status,
    output: `${result.stdout ?? ''}${result.stderr ?? ''}`,
  }
}

type RoleAclResponse = {
  isSuperAdmin?: boolean
  features?: string[]
  organizations?: string[] | null
}

test.describe('TC-AUTH-033: auth sync-role-acls CLI', () => {
  test.slow()

  test('restores default feature ACLs for the admin role after the admin ACL is cleared', async ({ request }) => {
    test.setTimeout(120_000)
    const superadminToken = await getAuthToken(request, 'superadmin')
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId } = getTokenScope(adminToken)
    expect(tenantId).toBeTruthy()

    const rolesResponse = await apiRequest(request, 'GET', '/api/auth/roles?pageSize=100&search=admin', {
      token: superadminToken,
    })
    expect(rolesResponse.status()).toBe(200)
    const rolesBody = await readJsonSafe<{
      items?: Array<{ id?: string; name?: string; tenantId?: string | null }>
    }>(rolesResponse)
    const adminRole = (rolesBody?.items ?? []).find((r) => r.name === 'admin' && r.tenantId === tenantId)
    expect(adminRole?.id, 'admin role not found for this tenant').toBeTruthy()
    const adminRoleId = adminRole!.id!

    const aclPath = `/api/auth/roles/acl?roleId=${encodeURIComponent(adminRoleId)}&tenantId=${encodeURIComponent(tenantId)}`
    const beforeResponse = await apiRequest(request, 'GET', aclPath, { token: superadminToken })
    expect(beforeResponse.status()).toBe(200)
    const beforeBody = await readJsonSafe<RoleAclResponse>(beforeResponse)
    const originalFeatures = Array.isArray(beforeBody?.features) ? beforeBody!.features! : []
    const originalIsSuperAdmin = !!beforeBody?.isSuperAdmin
    const originalOrganizations = beforeBody?.organizations ?? null
    expect(originalFeatures.length, 'admin ACL must have features before clearing').toBeGreaterThan(0)

    try {
      const clearResponse = await apiRequest(request, 'PUT', '/api/auth/roles/acl', {
        token: superadminToken,
        data: { roleId: adminRoleId, tenantId, features: [], isSuperAdmin: originalIsSuperAdmin },
      })
      expect(clearResponse.status(), 'clearing admin ACL must succeed').toBe(200)

      const clearedResponse = await apiRequest(request, 'GET', aclPath, { token: superadminToken })
      const clearedBody = await readJsonSafe<RoleAclResponse>(clearedResponse)
      expect(clearedBody?.features ?? [], 'admin ACL features must be empty before sync').toEqual([])

      const output = runMercato(['auth', 'sync-role-acls', '--tenant', tenantId])
      expect(output).toContain(`Synced role ACLs for tenant ${tenantId}`)

      const restoredResponse = await apiRequest(request, 'GET', aclPath, { token: superadminToken })
      expect(restoredResponse.status()).toBe(200)
      const restoredBody = await readJsonSafe<RoleAclResponse>(restoredResponse)
      const restoredFeatures = Array.isArray(restoredBody?.features) ? restoredBody!.features! : []
      expect(
        restoredFeatures.length,
        'sync-role-acls must restore admin features from defaultRoleFeatures',
      ).toBeGreaterThan(0)
      expect(restoredFeatures, 'restored admin features must include auth.*').toContain('auth.*')
    } finally {
      await apiRequest(request, 'PUT', '/api/auth/roles/acl', {
        token: superadminToken,
        data: {
          roleId: adminRoleId,
          tenantId,
          features: originalFeatures,
          isSuperAdmin: originalIsSuperAdmin,
          organizations: originalOrganizations,
        },
      }).catch(() => null)
    }
  })

  /**
   * The CLI runs in its own process and writes role_acls directly. The app
   * keeps per-user ACL entries in the shared cache, so without invalidation a
   * denied request stays denied after the sync until the entry expires.
   */
  test('makes the restored grant effective for the running app without a cache purge', async ({ request }) => {
    test.setTimeout(150_000)
    const repairedFeature = 'customers.companies.view'
    const gatedPath = '/api/customers/companies?pageSize=1'
    const superadminToken = await getAuthToken(request, 'superadmin')
    const employeeToken = await getAuthToken(request, 'employee')
    const { tenantId } = getTokenScope(employeeToken)
    expect(tenantId).toBeTruthy()

    const rolesResponse = await apiRequest(request, 'GET', '/api/auth/roles?pageSize=100&search=employee', {
      token: superadminToken,
    })
    expect(rolesResponse.status()).toBe(200)
    const rolesBody = await readJsonSafe<{
      items?: Array<{ id?: string; name?: string; tenantId?: string | null }>
    }>(rolesResponse)
    const employeeRole = (rolesBody?.items ?? []).find((r) => r.name === 'employee' && r.tenantId === tenantId)
    expect(employeeRole?.id, 'employee role not found for this tenant').toBeTruthy()
    const employeeRoleId = employeeRole!.id!

    const aclPath = `/api/auth/roles/acl?roleId=${encodeURIComponent(employeeRoleId)}&tenantId=${encodeURIComponent(tenantId)}`
    const beforeResponse = await apiRequest(request, 'GET', aclPath, { token: superadminToken })
    expect(beforeResponse.status()).toBe(200)
    const beforeBody = await readJsonSafe<RoleAclResponse>(beforeResponse)
    const originalFeatures = Array.isArray(beforeBody?.features) ? beforeBody!.features! : []
    const originalIsSuperAdmin = !!beforeBody?.isSuperAdmin
    const originalOrganizations = beforeBody?.organizations ?? null
    expect(originalFeatures, `employee defaults must grant ${repairedFeature}`).toContain(repairedFeature)

    try {
      const revokeResponse = await apiRequest(request, 'PUT', '/api/auth/roles/acl', {
        token: superadminToken,
        data: {
          roleId: employeeRoleId,
          tenantId,
          features: originalFeatures.filter((feature) => feature !== repairedFeature),
          isSuperAdmin: originalIsSuperAdmin,
          organizations: originalOrganizations,
        },
      })
      expect(revokeResponse.status(), 'revoking the employee grant must succeed').toBe(200)

      // Warm the shared cache with the denied ACL: two calls, so the second one
      // is answered from the cached entry.
      const deniedResponse = await apiRequest(request, 'GET', gatedPath, { token: employeeToken })
      expect(deniedResponse.status(), 'employee must be denied after the revoke').toBe(403)
      const cachedDeniedResponse = await apiRequest(request, 'GET', gatedPath, { token: employeeToken })
      expect(cachedDeniedResponse.status()).toBe(403)

      const output = runMercato(['auth', 'sync-role-acls', '--tenant', tenantId])
      expect(output).toContain(`Synced role ACLs for tenant ${tenantId}`)

      const restoredAclResponse = await apiRequest(request, 'GET', aclPath, { token: superadminToken })
      const restoredAcl = await readJsonSafe<RoleAclResponse>(restoredAclResponse)
      expect(restoredAcl?.features ?? [], 'sync-role-acls must restore the employee default').toContain(repairedFeature)

      const grantedResponse = await apiRequest(request, 'GET', gatedPath, { token: employeeToken })
      expect(
        grantedResponse.status(),
        'the running app must see the restored grant right after the CLI sync, without a cache purge',
      ).toBe(200)
    } finally {
      await apiRequest(request, 'PUT', '/api/auth/roles/acl', {
        token: superadminToken,
        data: {
          roleId: employeeRoleId,
          tenantId,
          features: originalFeatures,
          isSuperAdmin: originalIsSuperAdmin,
          organizations: originalOrganizations,
        },
      }).catch(() => null)
    }
  })

  test('is idempotent — second run adds no new ACL changes and exits cleanly', async ({ request }) => {
    test.setTimeout(120_000)
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId } = getTokenScope(adminToken)

    const first = runMercato(['auth', 'sync-role-acls', '--tenant', tenantId])
    const second = runMercato(['auth', 'sync-role-acls', '--tenant', tenantId])

    expect(first).toContain(`Synced role ACLs for tenant ${tenantId}`)
    expect(second).toContain(`Synced role ACLs for tenant ${tenantId}`)
  })

  test('fails cleanly with an invalid --tenant value', async () => {
    const { output } = runMercatoCapture(['auth', 'sync-role-acls', '--tenant', '   '])
    expect(output).toContain('Invalid --tenant value')
  })

  test('fails when --tenant points at a non-existent tenant id', async () => {
    const missingTenantId = '00000000-0000-0000-0000-000000000000'
    const { output } = runMercatoCapture(['auth', 'sync-role-acls', '--tenant', missingTenantId])
    expect(output).toContain(`Tenant not found: ${missingTenantId}`)
    expect(output).not.toContain(`Synced role ACLs for tenant ${missingTenantId}`)
  })
<<<<<<< HEAD
=======

  /**
   * Creates its own two tenants, so the `--if-changed` run cannot be skipped by a
   * fingerprint stored earlier: new roles change the provisioning watermark. The
   * cold run syncs both tenants through the two-worker pool; a targeted retry then
   * repairs one tenant and leaves the other one untouched.
   */
  test('syncs self-created tenants on a cold --if-changed --concurrency 2 run and keeps a --tenant retry scoped', async ({ request }) => {
    test.setTimeout(300_000)
    const employeeDefault = 'customers.people.view'
    const superadminToken = await getAuthToken(request, 'superadmin')
    const stamp = Date.now()
    const tenantIds: string[] = []
    const employeeRoleIds: string[] = []
    const seededRoleIdsToDelete: string[] = []

    const readRoleFeatures = async (roleId: string, tenantId: string): Promise<string[]> => {
      const response = await apiRequest(
        request,
        'GET',
        `/api/auth/roles/acl?roleId=${encodeURIComponent(roleId)}&tenantId=${encodeURIComponent(tenantId)}`,
        { token: superadminToken },
      )
      expect(response.status()).toBe(200)
      const body = await readJsonSafe<RoleAclResponse>(response)
      return Array.isArray(body?.features) ? body!.features! : []
    }

    const clearRoleFeatures = async (roleId: string, tenantId: string): Promise<void> => {
      const response = await apiRequest(request, 'PUT', '/api/auth/roles/acl', {
        token: superadminToken,
        data: { roleId, tenantId, features: [], isSuperAdmin: false },
      })
      expect(response.status(), 'clearing the employee ACL must succeed').toBe(200)
    }

    try {
      const baseline = runMercatoCapture(['auth', 'sync-role-acls', '--if-changed'])
      expect(baseline.status, `baseline --if-changed failed:\n${baseline.output}`).toBe(0)

      for (const suffix of ['a', 'b']) {
        const tenantResponse = await apiRequest(request, 'POST', '/api/directory/tenants', {
          token: superadminToken,
          data: { name: `TC-AUTH-033 ${suffix} ${stamp}` },
        })
        expect(tenantResponse.status(), 'POST /api/directory/tenants should return 201').toBe(201)
        const tenantId = expectId((await readJsonSafe<{ id?: string }>(tenantResponse))?.id, 'tenant id')
        tenantIds.push(tenantId)
        const seedResult = runMercatoCapture(['auth', 'seed-roles', '--tenant', tenantId])
        expect(seedResult.status, `seed-roles failed for ${tenantId}:\n${seedResult.output}`).toBe(0)
        const seededRolesResponse = await apiRequest(
          request,
          'GET',
          `/api/auth/roles?pageSize=100&tenantId=${encodeURIComponent(tenantId)}`,
          { token: superadminToken },
        )
        expect(seededRolesResponse.status()).toBe(200)
        const seededRoles = (await readJsonSafe<{ items?: Array<{ id?: string; name?: string; tenantId?: string | null }> }>(seededRolesResponse))?.items ?? []
        for (const role of seededRoles) {
          if (role.id && role.tenantId === tenantId) seededRoleIdsToDelete.push(role.id)
        }
        const employeeRole = seededRoles.find((role) => role.name === 'employee' && role.tenantId === tenantId)
        employeeRoleIds.push(expectId(employeeRole?.id, `seeded employee role id for ${tenantId}`))
      }
      const [tenantA, tenantB] = tenantIds
      const [roleA, roleB] = employeeRoleIds

      const cold = runMercatoCapture(['auth', 'sync-role-acls', '--if-changed', '--concurrency', '2'])
      expect(cold.status, `cold --if-changed --concurrency 2 failed:\n${cold.output}`).toBe(0)
      expect(cold.output).not.toContain('Role ACLs already up to date')
      expect(cold.output).toContain(`Synced role ACLs for tenant ${tenantA}`)
      expect(cold.output).toContain(`Synced role ACLs for tenant ${tenantB}`)
      expect(await readRoleFeatures(roleA, tenantA)).toContain(employeeDefault)
      expect(await readRoleFeatures(roleB, tenantB)).toContain(employeeDefault)

      const steady = runMercatoCapture(['auth', 'sync-role-acls', '--if-changed'])
      expect(steady.status, `steady-state --if-changed failed:\n${steady.output}`).toBe(0)
      expect(steady.output).toContain('Role ACLs already up to date for current module defaults')
      expect(steady.output).not.toContain(`Synced role ACLs for tenant ${tenantA}`)

      await clearRoleFeatures(roleA, tenantA)
      await clearRoleFeatures(roleB, tenantB)

      const targeted = runMercatoCapture(['auth', 'sync-role-acls', '--tenant', tenantA, '--if-changed'])
      expect(targeted.status, `targeted --tenant --if-changed failed:\n${targeted.output}`).toBe(0)
      expect(targeted.output).toContain(`Synced role ACLs for tenant ${tenantA}`)
      expect(targeted.output).not.toContain(`Synced role ACLs for tenant ${tenantB}`)
      expect(await readRoleFeatures(roleA, tenantA)).toContain(employeeDefault)
      expect(await readRoleFeatures(roleB, tenantB), 'a --tenant retry must not touch another tenant').toEqual([])
    } finally {
      for (const roleId of seededRoleIdsToDelete) {
        await deleteRoleIfExists(request, superadminToken, roleId)
      }
      for (const tenantId of tenantIds) {
        await deleteGeneralEntityIfExists(request, superadminToken, '/api/directory/tenants', tenantId)
      }
    }
  })

  test('rejects an invalid --concurrency value cleanly', async () => {
    const { status, output } = runMercatoCapture(['auth', 'sync-role-acls', '--concurrency', '0'])
    expect(status).toBe(1)
    expect(output).toContain('Invalid --concurrency value: 0')
  })
>>>>>>> 7d781c4ca5 (fix(auth): reserve module-declared role names and bind role sync to seeded roles (#13885) (#14187))
})
