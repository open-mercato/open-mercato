import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { request as playwrightRequest, expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createOrganizationFixture, deleteOrganizationIfExists, createRoleFixture, createUserFixture, deleteRoleIfExists, deleteUserIfExists, setRoleAclFeatures } from '@open-mercato/core/helpers/integration/authFixtures'
import { createDealFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { getTokenScope } from '@open-mercato/core/helpers/integration/generalFixtures'
import { isolatedAppInstanceUnavailableReason } from '@open-mercato/core/helpers/integration/appInstance'
import { resolveAppRoot } from '@open-mercato/core/helpers/integration/appRoot'

export const integrationMeta = { dependsOnModules: ['record_locks', 'customers'] }

const unavailableReason = isolatedAppInstanceUnavailableReason()
test.skip(Boolean(unavailableReason), unavailableReason ?? '')

test('recipient ACL/scope/target SQL remains bounded for one and eight real recipients', async ({ request: sharedRequest }, testInfo) => {
  const adminToken = await getAuthToken(sharedRequest, 'admin')
  const superToken = await getAuthToken(sharedRequest, 'superadmin')
  const { tenantId, userId: adminId } = getTokenScope(adminToken)
  const suffix = randomUUID()
  const organizationId = await createOrganizationFixture(sharedRequest, superToken, { tenantId, name: 'QA recipient budget ' + suffix })
  const request = await playwrightRequest.newContext({ extraHTTPHeaders: { Cookie: `om_selected_org=${organizationId}` } })
  const personIds = Array.from({ length: 502 }, () => randomUUID())
  const shareIds = personIds.map(() => randomUUID())
  const interactionId = randomUUID()
  const users: string[] = []
  let roleId: string | null = null
  let dealId: string | null = null
  let hiddenId: string | null = null
  try {
    roleId = await createRoleFixture(request, superToken, { tenantId, name: 'RAF-GOVERNED-lock-budget-' + suffix })
    await setRoleAclFeatures(request, superToken, { roleId, organizations: [organizationId], features: ['record_locks.view', 'customers.deals.view', 'customers.interactions.view'] })
    for (let index = 0; index < 8; index += 1) {
      users.push(await createUserFixture(request, superToken, {
        email: 'qa-lock-budget-' + suffix + '-' + index + '@example.test',
        password: 'QaBudget!9-' + suffix, organizationId, roles: [roleId],
      }))
    }
    dealId = await createDealFixture(request, adminToken, { title: 'QA recipient budget ' + suffix })
    hiddenId = await createDealFixture(request, adminToken, { title: 'QA hidden recipient budget ' + suffix, ownerUserId: adminId })
    await withClient(async (client) => {
      await client.query(`insert into customer_entities (id, tenant_id, organization_id, kind, display_name, is_active, created_at, updated_at)
        select value::uuid, $2::uuid, $3::uuid, 'person', 'QA bounded shares', true, now(), now()
        from jsonb_array_elements_text($1::jsonb)`, [JSON.stringify(personIds), tenantId, organizationId])
      await client.query(`insert into customer_email_conversation_shares (id, person_entity_id, owner_user_id, shared_by_user_id, tenant_id, organization_id, created_at, updated_at)
        select id::uuid, person::uuid, owner::uuid, owner::uuid, $2::uuid, $3::uuid, '2026-01-01'::timestamptz + ordinal * interval '1 second', now()
        from jsonb_to_recordset($1::jsonb) as fixture(id text, person text, owner text, ordinal int)`, [
          JSON.stringify(personIds.map((id, index) => ({ id: shareIds[index], person: id, owner: index === 501 ? adminId : users[0], ordinal: index }))), tenantId, organizationId,
        ])
      await client.query(`insert into customer_interactions (id, entity_id, tenant_id, organization_id, interaction_type, visibility, author_user_id, created_at, updated_at)
        values ($1,$2,$3,$4,'email','private',$5,now(),now())`, [interactionId, personIds[501], tenantId, organizationId, adminId])
    })
    const appRoot = resolveAppRoot()
    const probe = path.resolve('packages/enterprise/src/modules/record_locks/__integration__/helpers/recipientReadProbe.ts')
    const stdout = execFileSync(process.execPath, ['--import', 'tsx', probe], {
      cwd: process.cwd(), timeout: 90_000, encoding: 'utf8',
      env: { ...process.env, AUTO_SPAWN_WORKERS: 'false', OM_AUTO_SPAWN_WORKERS: 'false',
        OM_ENABLE_TEST_RECORD_ACCESS_FIXTURE: '1',
        OM_LOCK_RECIPIENT_PROBE: JSON.stringify({ appRoot, tenantId, organizationId, resourceKind: 'customers.deal', resourceId: dealId, hiddenResourceId: hiddenId, interactionId, userIds: users }) },
    })
    await testInfo.attach('recipient-statement-counts', { body: stdout, contentType: 'text/plain' })
    const line = stdout.split('\n').find((entry) => entry.startsWith('LOCK_PROBE='))
    expect(line, 'Actual owned runtime SQL probe must return evidence').toBeTruthy()
    type Measurement = { statements: number; allowed: number; shareQueries: number; decisions: string[]; byTable: Record<string, number> }
    const result = JSON.parse(line!.slice('LOCK_PROBE='.length)) as {
      absent: { single: Measurement; multiple: Measurement }
      registered: { single: Measurement; multiple: Measurement }
      interaction: { single: Measurement; multiple: Measurement; afterRevocation: Measurement }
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
    expect(result.interaction.single.allowed).toBe(1)
    expect(result.interaction.multiple.allowed).toBe(1)
    expect(result.interaction.multiple.statements).toBe(result.interaction.single.statements)
    expect(result.interaction.afterRevocation.allowed).toBe(0)
    expect(result.interaction.multiple.byTable.customer_interactions).toBe(1)
    expect(result.interaction.multiple.shareQueries).toBe(1)
    const resolvedAppRoot = path.resolve(appRoot)
    const resolvedCwd = path.resolve(process.cwd())
    const expectedRoot = resolvedAppRoot === resolvedCwd || resolvedAppRoot.startsWith(resolvedCwd + path.sep)
      ? resolvedCwd
      : resolvedAppRoot
    expect(result.sources.every((source) => path.resolve(source).startsWith(expectedRoot + path.sep))).toBe(true)
    const denial = await apiRequest(request, 'POST', '/api/record_locks/validate', {
      token: adminToken, data: { resourceKind: 'unregistered.target', resourceId: dealId },
    })
    expect(denial.status()).toBe(404)
  } finally {
    await withClient(async (client) => {
      await client.query('delete from customer_interactions where id=$1 and tenant_id=$2 and organization_id=$3', [interactionId, tenantId, organizationId])
      await client.query('delete from customer_email_conversation_shares where id=any($1::uuid[]) and tenant_id=$2 and organization_id=$3', [shareIds, tenantId, organizationId])
      await client.query('delete from customer_entities where id=any($1::uuid[]) and tenant_id=$2 and organization_id=$3', [personIds, tenantId, organizationId])
    })
    await deleteEntityIfExists(request, adminToken, '/api/customers/deals', dealId)
    await deleteEntityIfExists(request, adminToken, '/api/customers/deals', hiddenId)
    for (const userId of users.reverse()) await deleteUserIfExists(request, superToken, userId)
    await deleteRoleIfExists(request, superToken, roleId)
    await request.dispose()
    await deleteOrganizationIfExists(sharedRequest, superToken, organizationId)
  }
})
