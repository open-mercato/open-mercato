import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { createRoleFixture, createUserFixture, deleteRoleIfExists, deleteUserIfExists, setRoleAclFeatures } from '@open-mercato/core/helpers/integration/authFixtures'
import { createCompanyFixture, createPersonFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { createCustomerRoleFixture, customerTestPassword, deleteCustomerRoleFixture } from '@open-mercato/core/helpers/integration/customerAccountsFixtures'
import { createOrganizationInDb, deleteOrganizationInDb, withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const invitationEndpoint = '/api/customer_accounts/admin/users-invite'
export const acceptanceEndpoint = '/api/customer_accounts/invitations/accept'

export type InvitationActorMode = 'manager' | 'second-manager' | 'viewer'

export async function createInvitationCompanyFixture(
  request: APIRequestContext,
  options?: { actorModes?: ReadonlyArray<InvitationActorMode> },
) {
  const actorModes = options?.actorModes ?? (['manager', 'second-manager', 'viewer'] as const)
  const suffix = randomUUID()
  const bootstrap = await getAuthToken(request, 'superadmin')
  const { tenantId } = getTokenContext(bootstrap)
  const organizationId = await createOrganizationInDb({ name: `Invitation browser ${suffix}`, tenantId })
  const slug = `invite-${suffix}`
  const password = customerTestPassword()
  const actors: Array<{ id: string; email: string; token: string; roleId: string }> = []
  const actorIds: string[] = []
  const staffRoleIds: string[] = []
  const invitationIds: string[] = []
  let companyId: string | null = null
  let personId: string | null = null
  let customerRoleId: string | null = null
  let alternateOrganizationId: string | null = null
  let alternateTenantId: string | null = null

  const cleanup = async () => {
    await withClient(async (client) => {
      await client.query('delete from customer_user_invitations where organization_id = $1 and tenant_id = $2', [organizationId, tenantId])
      const users = await client.query<{ id: string }>('select id from customer_users where organization_id = $1 and tenant_id = $2', [organizationId, tenantId])
      const userIds = users.rows.map((row) => row.id)
      if (userIds.length > 0) {
        for (const table of ['customer_user_sessions', 'customer_user_roles', 'customer_user_acls', 'customer_user_email_verifications', 'customer_user_password_resets']) {
          await client.query(`delete from ${table} where user_id = any($1::uuid[])`, [userIds])
        }
        await client.query('delete from customer_users where id = any($1::uuid[])', [userIds])
      }
      if (companyId) {
        await client.query('update customer_entities set tenant_id = $2, organization_id = $3, kind = $4 where id = $1', [companyId, tenantId, organizationId, 'company'])
      }
    }).catch(() => {})
    const token = actors[0]?.token ?? bootstrap
    await Promise.all([
      deleteEntityIfExists(request, token, '/api/customers/people', personId).catch(() => {}),
      deleteCustomerRoleFixture(request, token, customerRoleId).catch(() => {}),
    ])
    await deleteEntityIfExists(request, token, '/api/customers/companies', companyId).catch(() => {})
    await Promise.all(actorIds.map((id) => deleteUserIfExists(request, bootstrap, id).catch(() => {})))
    await Promise.all(staffRoleIds.map((roleId) => deleteRoleIfExists(request, bootstrap, roleId).catch(() => {})))
    await deleteOrganizationInDb(alternateOrganizationId).catch(() => {})
    if (alternateTenantId) {
      await withClient(async (client) => { await client.query('delete from tenants where id = $1', [alternateTenantId]) }).catch(() => {})
    }
    await deleteOrganizationInDb(organizationId).catch(() => {})
  }

  try {
    await withClient(async (client) => { await client.query('update organizations set slug = $2 where id = $1', [organizationId, slug]) })
    const actorResults = await Promise.allSettled(actorModes.map(async (mode) => {
      const name = `Invitation ${mode} ${suffix}`
      const roleId = await createRoleFixture(request, bootstrap, { name })
      staffRoleIds.push(roleId)
      const features = mode === 'viewer'
        ? ['customers.people.view', 'customers.companies.view', 'customer_accounts.view']
        : ['customers.people.view', 'customers.people.manage', 'customers.companies.view', 'customers.companies.manage', 'customers.activities.view', 'customers.activities.manage', 'customer_accounts.view', 'customer_accounts.manage', 'customer_accounts.invite', 'customer_accounts.roles.manage', 'dictionaries.view', 'auth.users.view']
      await setRoleAclFeatures(request, bootstrap, { roleId, features, organizations: [organizationId] })
      const email = `invite-${mode}-${suffix}@test.local`
      const id = await createUserFixture(request, bootstrap, { email, password, organizationId, roles: [name], name })
      actorIds.push(id)
      const token = await withCredentialIsolatedRequest((login) => getAuthToken(login, email, password))
      return { id, email, roleId, token }
    }))
    for (const result of actorResults) {
      if (result.status === 'rejected') throw result.reason
      actors.push(result.value)
    }
    const token = actors[0].token
    const email = `invite-recipient-${suffix}@test.local`
    const companyName = `Invitation company ${suffix}`
    const personName = `Invitation person ${suffix}`
    companyId = await createCompanyFixture(request, token, companyName)
    const role = await createCustomerRoleFixture(request, token, { name: `Invitation buyer ${suffix}`, customerAssignable: true, features: ['portal.account.manage'] })
    customerRoleId = role.id
    personId = await createPersonFixture(request, token, { firstName: 'Invitation', lastName: suffix, displayName: personName, primaryEmail: email, companyEntityId: companyId })

    return {
      tenantId, organizationId, slug, password, actors, token, email, companyId, companyName, personId, personName, role,
      invitationIds,
      cleanup,
      async recordInvitation(id: unknown) {
        const invitationId = expectId(id, 'A genuine invitation must have an ID')
        invitationIds.push(invitationId)
        return invitationId
      },
      async invite(options: { customerEntityId?: string | null; personEntityId?: string | null } = {}) {
        const response = await apiRequest(request, 'POST', invitationEndpoint, {
          token,
          data: { email, roleIds: [role.id], displayName: personName, ...options },
        })
        expect(response.status()).toBe(201)
        const body = await readJsonSafe<{ invitation: { id: string } }>(response)
        const id = expectId(body?.invitation.id, 'Invitation creation must return its ID')
        invitationIds.push(id)
        return id
      },
      async staleCompany(mode: 'organization' | 'tenant' | 'kind') {
        let targetTenant = tenantId
        if (mode === 'tenant') {
          alternateTenantId = randomUUID()
          targetTenant = alternateTenantId
          await withClient(async (client) => {
            await client.query('insert into tenants (id, name, is_active, created_at, updated_at) values ($1, $2, true, now(), now())', [targetTenant, `Invitation foreign tenant ${suffix}`])
          })
        }
        if (mode !== 'kind') alternateOrganizationId = await createOrganizationInDb({ name: `Invitation foreign organization ${suffix}`, tenantId: targetTenant })
        await withClient(async (client) => {
          await client.query('update customer_entities set tenant_id = $2, organization_id = $3, kind = $4 where id = $1', [companyId, targetTenant, alternateOrganizationId ?? organizationId, mode === 'kind' ? 'person' : 'company'])
        })
      },
      async restoreCompany() {
        await withClient(async (client) => {
          await client.query('update customer_entities set tenant_id = $2, organization_id = $3, kind = $4 where id = $1', [companyId, tenantId, organizationId, 'company'])
        })
      },
    }
  } catch (error) {
    await cleanup()
    throw error
  }
}

export type InvitationCompanyFixture = Awaited<ReturnType<typeof createInvitationCompanyFixture>>

export async function capturedInvitationLink(email: string): Promise<string> {
  let found: string | undefined
  await expect.poll(async () => {
    const file = process.env.OM_TEST_EMAIL_CAPTURE_PATH?.trim() || join(process.cwd(), '.ai', 'qa', 'email-capture.jsonl')
    const entries = (await readFile(file, 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line) as { to?: string; links?: string[] })
    found = entries.filter((entry) => entry.to === email).flatMap((entry) => entry.links ?? []).find((link) => {
      const url = new URL(link)
      return url.pathname.endsWith('/invite') && url.searchParams.has('token')
    })
    return Boolean(found)
  }, { message: 'A genuine invitation link must arrive in captured mail', timeout: 10_000 }).toBe(true)
  if (!found) throw new Error('[internal] Captured invitation link is missing')
  return found
}

export async function invitationSnapshot(id: string) {
  return withClient(async (client) => {
    const result = await client.query<Record<string, unknown>>('select * from customer_user_invitations where id = $1', [id])
    expect(result.rows).toHaveLength(1)
    return result.rows[0]
  })
}

export async function accountSnapshot(fixture: InvitationCompanyFixture) {
  return withClient(async (client) => {
    const users = await client.query<Record<string, unknown>>('select * from customer_users where tenant_id = $1 and organization_id = $2 order by id', [fixture.tenantId, fixture.organizationId])
    const sessions = await client.query<Record<string, unknown>>('select sessions.* from customer_user_sessions sessions join customer_users users on users.id = sessions.user_id where users.tenant_id = $1 and users.organization_id = $2 order by sessions.id', [fixture.tenantId, fixture.organizationId])
    return { users: users.rows, sessions: sessions.rows }
  })
}

export function expectRecordPreserved(actual: unknown, expected: unknown) {
  expect(JSON.stringify(actual) === JSON.stringify(expected), 'Every stored field must remain unchanged').toBe(true)
}
