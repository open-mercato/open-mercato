import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createRoleFixture, createUserFixture, deleteRoleIfExists, deleteUserIfExists, setRoleAclFeatures } from '@open-mercato/core/helpers/integration/authFixtures'
import { createDealFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { getTokenScope } from '@open-mercato/core/helpers/integration/generalFixtures'
import { resolveAppRoot } from '@open-mercato/core/helpers/integration/appRoot'

export const integrationMeta = { dependsOnModules: ['record_locks', 'customers'] }

test('recipient ACL/scope/target SQL remains bounded for one and eight real recipients', async ({ request }, testInfo) => {
  test.setTimeout(180_000)
  const adminToken = await getAuthToken(request, 'admin')
  const superToken = await getAuthToken(request, 'superadmin')
  const { tenantId, organizationId, userId: adminId } = getTokenScope(adminToken)
  const suffix = randomUUID()
  const users: string[] = []
  let roleId: string | null = null
  let dealId: string | null = null
  let hiddenId: string | null = null
  try {
    roleId = await createRoleFixture(request, superToken, { tenantId, name: 'RAF-GOVERNED-lock-budget-' + suffix })
    await setRoleAclFeatures(request, superToken, { roleId, organizations: [organizationId], features: ['record_locks.view', 'customers.deals.view'] })
    for (let index = 0; index < 8; index += 1) {
      users.push(await createUserFixture(request, superToken, {
        email: 'qa-lock-budget-' + suffix + '-' + index + '@example.test',
        password: 'QaBudget!9-' + suffix, organizationId, roles: [roleId],
      }))
    }
    dealId = await createDealFixture(request, adminToken, { title: 'QA recipient budget ' + suffix })
    hiddenId = await createDealFixture(request, adminToken, { title: 'QA hidden recipient budget ' + suffix, ownerUserId: adminId })
    const probe = path.resolve('packages/enterprise/src/modules/record_locks/__integration__/helpers/recipientReadProbe.ts')
    const stdout = execFileSync(process.execPath, ['--import', 'tsx', probe], {
      cwd: process.cwd(), timeout: 90_000, encoding: 'utf8',
      env: { ...process.env, AUTO_SPAWN_WORKERS: 'false', OM_AUTO_SPAWN_WORKERS: 'false',
        OM_ENABLE_TEST_RECORD_ACCESS_FIXTURE: '1',
        OM_LOCK_RECIPIENT_PROBE: JSON.stringify({ appRoot: resolveAppRoot(), tenantId, organizationId, resourceKind: 'customers.deal', resourceId: dealId, hiddenResourceId: hiddenId, userIds: users }) },
    })
    await testInfo.attach('recipient-statement-counts', { body: stdout, contentType: 'text/plain' })
    const line = stdout.split('\n').find((entry) => entry.startsWith('LOCK_PROBE='))
    expect(line, 'Actual owned runtime SQL probe must return evidence').toBeTruthy()
    type Measurement = { statements: number; allowed: number; decisions: string[]; byTable: Record<string, number> }
    const result = JSON.parse(line!.slice('LOCK_PROBE='.length)) as {
      absent: { single: Measurement; multiple: Measurement }
      registered: { single: Measurement; multiple: Measurement }
      denied: Measurement
      sources: string[]
    }
    for (const stage of [result.absent, result.registered]) {
      expect(stage.single.allowed).toBe(1)
      expect(stage.multiple.allowed).toBe(8)
      expect(stage.single.statements).toBeGreaterThan(0)
    }
    expect(result.absent.multiple.statements).toBe(result.absent.single.statements)
    expect(result.registered.single.decisions).toEqual(['terms'])
    expect(result.registered.multiple.decisions).toEqual(Array(8).fill('terms'))
    expect(result.denied.allowed).toBe(0)
    expect(result.denied.decisions).toEqual(Array(8).fill('terms'))
    const overhead = result.registered.single.statements - result.absent.single.statements
    expect(overhead).toBeGreaterThan(0)
    expect(result.registered.multiple.statements - result.absent.multiple.statements).toBe(8 * overhead)
    for (const table of ['users', 'user_acls', 'organizations', 'role_acls']) {
      expect(result.registered.multiple.byTable[table]).toBe(result.registered.single.byTable[table])
    }
    expect(result.sources.every((source) => source.startsWith(process.cwd() + path.sep))).toBe(true)
    const denial = await apiRequest(request, 'POST', '/api/record_locks/validate', {
      token: adminToken, data: { resourceKind: 'unregistered.target', resourceId: dealId },
    })
    expect(denial.status()).toBe(404)
  } finally {
    await deleteEntityIfExists(request, adminToken, '/api/customers/deals', dealId)
    await deleteEntityIfExists(request, adminToken, '/api/customers/deals', hiddenId)
    for (const userId of users.reverse()) await deleteUserIfExists(request, superToken, userId)
    await deleteRoleIfExists(request, superToken, roleId)
  }
})
