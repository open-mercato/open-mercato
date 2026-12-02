import type { APIRequestContext } from '@playwright/test'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createUserFixture } from '@open-mercato/core/helpers/integration/authFixtures'
import { customerTestPassword } from '@open-mercato/core/helpers/integration/customerAccountsFixtures'
import {
  createOrganizationInDb,
  deleteOrganizationInDb,
  deleteUserAclInDb,
  setUserAclInDb,
  withClient,
} from '@open-mercato/core/helpers/integration/dbFixtures'

export const FREE_MAIL_DOMAINS_PATH = '/api/customers/settings/free-mail-domains'

export type FreeMailDomainsBody = {
  defaults: string[]
  additional: string[]
  excluded: string[]
  effective: string[]
  updatedAt: string | null
}

export type FreeMailSandbox = {
  organizationIds: string[]
  users: Array<{ id: string; tenantId: string; organizationId: string }>
}

export function createFreeMailSandbox(): FreeMailSandbox {
  return { organizationIds: [], users: [] }
}

export async function createSandboxOrganization(
  sandbox: FreeMailSandbox,
  input: { name: string; tenantId: string },
): Promise<string> {
  const organizationId = await createOrganizationInDb(input)
  sandbox.organizationIds.push(organizationId)
  return organizationId
}

export async function createSandboxUserToken(
  request: APIRequestContext,
  sandbox: FreeMailSandbox,
  input: { rootToken: string; tenantId: string; organizationId: string; email: string; features: string[] },
): Promise<string> {
  const password = customerTestPassword()
  const userId = await createUserFixture(request, input.rootToken, {
    email: input.email,
    password,
    organizationId: input.organizationId,
    roles: [],
  })
  sandbox.users.push({ id: userId, tenantId: input.tenantId, organizationId: input.organizationId })
  await setUserAclInDb({
    userId,
    tenantId: input.tenantId,
    organizations: [input.organizationId],
    features: input.features,
  })
  return getAuthToken(request, input.email, password)
}

export async function disposeFreeMailSandbox(
  request: APIRequestContext,
  sandbox: FreeMailSandbox,
  rootToken: string | null,
): Promise<void> {
  for (const user of [...sandbox.users].reverse()) {
    if (rootToken) {
      await apiRequest(request, 'DELETE', `/api/auth/users?id=${encodeURIComponent(user.id)}`, {
        token: rootToken,
        headers: { Cookie: `om_selected_tenant=${user.tenantId}; om_selected_org=${user.organizationId}` },
      }).catch(() => undefined)
    }
    await deleteUserAclInDb(user.id).catch(() => undefined)
  }
  if (sandbox.organizationIds.length > 0) {
    await withClient(async (client) => {
      await client.query('delete from customer_settings where organization_id = any($1::uuid[])', [sandbox.organizationIds])
    }).catch(() => undefined)
  }
  for (const organizationId of [...sandbox.organizationIds].reverse()) {
    await deleteOrganizationInDb(organizationId).catch(() => undefined)
  }
}

export async function countCustomerSettingsRows(organizationId: string): Promise<number> {
  return withClient(async (client) => {
    const result = await client.query<{ count: string }>(
      'select count(*)::text as count from customer_settings where organization_id = $1',
      [organizationId],
    )
    return Number(result.rows[0]?.count ?? 0)
  })
}

export function freeMailDomainsRequest(
  request: APIRequestContext,
  method: 'GET' | 'PUT',
  token: string,
  options: { data?: unknown; lockToken?: string | null } = {},
) {
  const headers: Record<string, string> = {}
  if (options.lockToken) headers[OPTIMISTIC_LOCK_HEADER_NAME] = options.lockToken
  return apiRequest(request, method, FREE_MAIL_DOMAINS_PATH, { token, data: options.data, headers })
}
