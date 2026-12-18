import { randomUUID } from 'node:crypto'
import { expect, type APIRequestContext, type APIResponse } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createUserFixture } from '@open-mercato/core/helpers/integration/authFixtures'
import { setUserAclInDb, withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

/**
 * A disposable tenant for relationship-rule specs.
 *
 * Visibility policies and hierarchy caps are tenant-wide, so every relationship spec runs in its
 * own tenant: the specs stay parallel-safe and never change what TC-ACCESS-SCOPES-001..007 see in
 * the shared tenant. The superadmin creates the tenant, its organization and a tenant administrator
 * holding `*` (written through DATABASE_URL before the first login). Grant anti-escalation never
 * treats `*` as grantable, so the administrator also holds the module wildcards it hands out in
 * access scope grants. Everything else is created by
 * that administrator through the API. User ACLs are written through DATABASE_URL before each user
 * first signs in (as in TC-CRM-8989), so no ACL cache holds an older grant.
 */

export const DEAL_ENTITY = 'customers:customer_deal'
export const PRODUCT_ENTITY = 'catalog:catalog_product'
export const DEFAULT_REPORTING_CAPS = { depthCap: 5, reachCap: 500 } as const

const TENANT_ADMIN_FEATURES = ['*', 'customers.*', 'catalog.*', 'search.*', 'access_scopes.*']

export type TenantUser = { id: string; email: string; token: string }

type Cleanup = () => Promise<void>

export class RelationshipTenant {
  readonly marker = randomUUID().slice(0, 8)
  private readonly cleanups: Cleanup[] = []
  private readonly rootCleanups: Cleanup[] = []

  private constructor(
    readonly request: APIRequestContext,
    readonly rootToken: string,
    readonly tenantId: string,
    readonly organizationId: string,
    readonly admin: TenantUser,
  ) {}

  static async create(request: APIRequestContext, label: string): Promise<RelationshipTenant> {
    const rootToken = await getAuthToken(request, 'superadmin')
    const marker = randomUUID().slice(0, 8)
    const tenantResponse = await apiRequest(request, 'POST', '/api/directory/tenants', {
      token: rootToken,
      data: { name: `QA access scopes ${label} ${marker}` },
    })
    const tenantBody = await readJsonSafe<{ id?: string }>(tenantResponse)
    expect(tenantResponse.status(), `POST /api/directory/tenants: ${JSON.stringify(tenantBody)}`).toBe(201)
    const tenantId = expectId(tenantBody?.id, 'tenant id')
    const rootCleanups: Cleanup[] = []
    rootCleanups.push(() => rootDelete(request, rootToken, '/api/directory/tenants', tenantId, tenantId, null))
    const organizationResponse = await apiRequest(request, 'POST', '/api/directory/organizations', {
      token: rootToken,
      data: { name: `QA access scopes ${label} ${marker}`, tenantId },
    })
    const organizationBody = await readJsonSafe<{ id?: string }>(organizationResponse)
    expect(organizationResponse.status(), `POST /api/directory/organizations: ${JSON.stringify(organizationBody)}`).toBe(201)
    const organizationId = expectId(organizationBody?.id, 'organization id')
    rootCleanups.unshift(() => rootDelete(request, rootToken, '/api/directory/organizations', organizationId, tenantId, organizationId))
    const email = `qa-access-scopes-admin-${marker}@example.com`
    const password = `Aa1!${randomUUID()}`
    const adminId = await createUserFixture(request, rootToken, { email, password, organizationId, roles: [] })
    rootCleanups.unshift(() => rootDelete(request, rootToken, '/api/auth/users', adminId, tenantId, organizationId))
    await setUserAclInDb({ userId: adminId, tenantId, organizations: null, features: TENANT_ADMIN_FEATURES })
    const adminToken = await getAuthToken(request, email, password)
    const tenant = new RelationshipTenant(request, rootToken, tenantId, organizationId, { id: adminId, email, token: adminToken })
    tenant.rootCleanups.push(...rootCleanups)
    return tenant
  }

  defer(step: Cleanup): void {
    this.cleanups.unshift(step)
  }

  async call(method: string, path: string, data?: unknown, token: string = this.admin.token, organizationId?: string): Promise<APIResponse> {
    return apiRequest(this.request, method, path, {
      token,
      data,
      ...(organizationId ? { headers: { Cookie: `om_selected_org=${organizationId}` } } : {}),
    })
  }

  async organization(label: string): Promise<string> {
    const response = await apiRequest(this.request, 'POST', '/api/directory/organizations', {
      token: this.rootToken,
      data: { name: `QA access scopes ${label} ${this.marker}`, tenantId: this.tenantId },
    })
    const body = await readJsonSafe<{ id?: string }>(response)
    expect(response.status(), `POST /api/directory/organizations: ${JSON.stringify(body)}`).toBe(201)
    const id = expectId(body?.id, 'organization id')
    this.rootCleanups.unshift(() => rootDelete(this.request, this.rootToken, '/api/directory/organizations', id, this.tenantId, id))
    return id
  }

  async user(label: string, features: string[], organizations: string[] | null = [this.organizationId]): Promise<TenantUser> {
    const email = `qa-access-scopes-${label}-${this.marker}@example.com`
    const password = `Aa1!${randomUUID()}`
    const id = await createUserFixture(this.request, this.admin.token, {
      email,
      password,
      organizationId: this.organizationId,
      roles: [],
    })
    this.defer(async () => {
      await this.call('DELETE', `/api/auth/users?id=${id}`)
    })
    await setUserAclInDb({ userId: id, tenantId: this.tenantId, organizations, features })
    const token = await getAuthToken(this.request, email, password)
    return { id, email, token }
  }

  async roleUser(
    label: string,
    features: string[],
    organizations: string[] | null = [this.organizationId],
  ): Promise<TenantUser & { roleId: string }> {
    const roleResponse = await this.call('POST', '/api/auth/roles', { name: `qa-access-scopes-${label}-${this.marker}` })
    const roleBody = await readJsonSafe<{ id?: string }>(roleResponse)
    expect(roleResponse.status(), `POST /api/auth/roles: ${JSON.stringify(roleBody)}`).toBe(201)
    const roleId = expectId(roleBody?.id, 'role id')
    this.defer(async () => {
      await this.call('DELETE', `/api/auth/roles?id=${roleId}`)
    })
    await withClient((client) => client.query(
      `insert into role_acls (id, role_id, tenant_id, features_json, organizations_json, is_super_admin, created_at, updated_at)
       values (gen_random_uuid(), $1, $2, $3::jsonb, $4::jsonb, false, now(), now())`,
      [roleId, this.tenantId, JSON.stringify(features), organizations === null ? null : JSON.stringify(organizations)],
    ))
    const email = `qa-access-scopes-${label}-${this.marker}@example.com`
    const password = `Aa1!${randomUUID()}`
    const id = await createUserFixture(this.request, this.rootToken, {
      email,
      password,
      organizationId: this.organizationId,
      roles: [roleId],
    })
    this.defer(() => rootDelete(this.request, this.rootToken, '/api/auth/users', id, this.tenantId, this.organizationId))
    const token = await getAuthToken(this.request, email, password)
    return { id, email, token, roleId }
  }

  async create(path: string, data: Record<string, unknown>, organizationId?: string): Promise<string> {
    const response = await this.call('POST', path, data, this.admin.token, organizationId)
    const body = await readJsonSafe<Record<string, unknown>>(response)
    expect(response.status(), `POST ${path}: ${JSON.stringify(body)}`).toBeLessThan(300)
    const id = expectId(body?.id ?? body?.dealId ?? body?.entityId, `${path} returns an id`)
    this.defer(async () => {
      await this.call('DELETE', `${path}?id=${id}`, { id }, this.admin.token, organizationId)
    })
    return id
  }

  async deal(label: string, ownerUserId: string | null, extra: Record<string, unknown> = {}, organizationId?: string): Promise<string> {
    return this.create('/api/customers/deals', {
      title: `QA relationship ${label} ${this.marker}`,
      ...(ownerUserId ? { ownerUserId } : {}),
      ...extra,
    }, organizationId)
  }

  async setPolicy(entityId: string, readPreset: string, writePreset: string | null = null): Promise<void> {
    const current = await this.call('GET', `/api/access_scopes/visibility-policies?entityId=${encodeURIComponent(entityId)}`)
    const currentBody = await readJsonSafe<{ items?: Array<{ entityId: string; updatedAt: string | null }> }>(current)
    expect(current.status(), `GET visibility policy ${entityId}`).toBe(200)
    const updatedAt = currentBody?.items?.find((item) => item.entityId === entityId)?.updatedAt ?? null
    const response = await this.call('PUT', '/api/access_scopes/visibility-policies', { entityId, readPreset, writePreset, updatedAt })
    const body = await readJsonSafe(response)
    expect(response.status(), `PUT visibility policy ${entityId}=${readPreset}/${writePreset}: ${JSON.stringify(body)}`).toBe(200)
  }

  async resetPolicy(entityId: string): Promise<void> {
    await this.setPolicy(entityId, 'open', null).catch(() => undefined)
  }

  async setCaps(depthCap: number, reachCap: number): Promise<void> {
    const current = await this.call('GET', '/api/access_scopes/reporting-caps')
    const currentBody = await readJsonSafe<{ updatedAt?: string | null }>(current)
    expect(current.status(), 'GET /api/access_scopes/reporting-caps').toBe(200)
    const response = await this.call('PUT', '/api/access_scopes/reporting-caps', {
      depthCap,
      reachCap,
      updatedAt: currentBody?.updatedAt ?? null,
    })
    const body = await readJsonSafe(response)
    expect(response.status(), `PUT /api/access_scopes/reporting-caps: ${JSON.stringify(body)}`).toBe(200)
  }

  async setManager(userId: string, managerUserId: string): Promise<APIResponse> {
    return this.call('PUT', '/api/access_scopes/reporting-lines', { userId, managerUserId })
  }

  async listIds(path: string, token: string, ids: string[], extra: Record<string, string> = {}): Promise<string[]> {
    const query = new URLSearchParams({ ids: ids.join(','), pageSize: '100', ...extra })
    const response = await apiRequest(this.request, 'GET', `${path}?${query}`, { token })
    const body = await readJsonSafe<{ items?: Array<{ id?: string }> }>(response)
    expect(response.status(), `GET ${path}: ${JSON.stringify(body)}`).toBe(200)
    return (body?.items ?? []).map((item) => String(item.id ?? '')).filter((id) => id.length > 0).sort()
  }

  async cleanup(): Promise<void> {
    for (const step of this.cleanups) await step().catch(() => undefined)
    for (const step of this.rootCleanups) await step().catch(() => undefined)
  }
}

async function rootDelete(
  request: APIRequestContext,
  rootToken: string,
  path: string,
  id: string,
  tenantId: string,
  organizationId: string | null,
): Promise<void> {
  await apiRequest(request, 'DELETE', `${path}?id=${id}`, {
    token: rootToken,
    data: { id },
    headers: { Cookie: `om_selected_tenant=${tenantId}; om_selected_org=${organizationId ?? '__all__'}` },
  }).catch(() => undefined)
}

export function sortedIds(...ids: string[]): string[] {
  return [...ids].sort()
}
