import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createRoleFixture, createUserFixture, deleteRoleIfExists, deleteUserIfExists, setRoleAclFeatures } from '@open-mercato/core/helpers/integration/authFixtures'
import { createPersonFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'
import { resolveAppRoot } from '@open-mercato/core/helpers/integration/appRoot'

export const integrationMeta = { dependsOnModules: ['record_locks', 'customers'] }

test('recipient ACL/scope/target SQL remains bounded for one and eight real recipients', async ({ request }, testInfo) => {
  test.setTimeout(180_000)
  const adminToken = await getAuthToken(request, 'admin')
  const superToken = await getAuthToken(request, 'superadmin')
  const { tenantId, organizationId } = getTokenContext(adminToken)
  const suffix = randomUUID()
  const users: string[] = []
  let roleId: string | null = null
  let personId: string | null = null
  try {
    roleId = await createRoleFixture(request, superToken, { tenantId, name: 'QA-lock-budget-' + suffix })
    await setRoleAclFeatures(request, superToken, { roleId, organizations: [organizationId], features: ['record_locks.view', 'customers.people.view'] })
    for (let index = 0; index < 8; index += 1) {
      users.push(await createUserFixture(request, superToken, {
        email: 'qa-lock-budget-' + suffix + '-' + index + '@example.test',
        password: 'QaBudget!9-' + suffix, organizationId, roles: [roleId],
      }))
    }
    personId = await createPersonFixture(request, adminToken, { displayName: 'QA recipient budget ' + suffix })
    const probe = path.resolve('packages/enterprise/src/modules/record_locks/__integration__/helpers/recipientReadProbe.ts')
    const stdout = execFileSync(process.execPath, ['--import', 'tsx', probe], {
      cwd: process.cwd(), timeout: 90_000, encoding: 'utf8',
      env: { ...process.env, AUTO_SPAWN_WORKERS: 'false', OM_AUTO_SPAWN_WORKERS: 'false',
        OM_LOCK_RECIPIENT_PROBE: JSON.stringify({ appRoot: resolveAppRoot(), tenantId, organizationId, resourceKind: 'customers.person', resourceId: personId, userIds: users }) },
    })
    await testInfo.attach('recipient-statement-counts', { body: stdout, contentType: 'text/plain' })
    const line = stdout.split('\n').find((entry) => entry.startsWith('LOCK_PROBE='))
    expect(line, 'Actual owned runtime SQL probe must return evidence').toBeTruthy()
    const result = JSON.parse(line!.slice('LOCK_PROBE='.length)) as {
      absent: { single: { statements: number; allowed: number }; multiple: { statements: number; allowed: number } }
      registered: { single: { statements: number; allowed: number }; multiple: { statements: number; allowed: number } }
      sources: string[]
    }
    for (const stage of [result.absent, result.registered]) {
      expect(stage.single.allowed).toBe(1)
      expect(stage.multiple.allowed).toBe(8)
      expect(stage.single.statements).toBeGreaterThan(0)
      expect(stage.multiple.statements).toBe(stage.single.statements)
    }
    expect(result.sources.every((source) => source.startsWith(process.cwd() + path.sep))).toBe(true)
    const denial = await apiRequest(request, 'POST', '/api/record_locks/validate', {
      token: adminToken, data: { resourceKind: 'unregistered.target', resourceId: personId },
    })
    expect(denial.status()).toBe(404)
  } finally {
    await deleteEntityIfExists(request, adminToken, '/api/customers/people', personId)
    for (const userId of users.reverse()) await deleteUserIfExists(request, superToken, userId)
    await deleteRoleIfExists(request, superToken, roleId)
  }
})
