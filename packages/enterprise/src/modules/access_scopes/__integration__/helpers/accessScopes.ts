import { randomUUID } from 'node:crypto'
import { expect, type APIRequestContext, type APIResponse } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const ALL_ORGANIZATIONS = '__all__'
export const EFFECTIVE_ORGANIZATION_HEADER = 'x-om-effective-organization'
export const ORGANIZATION_ADJUSTED_HEADER = 'x-om-organization-adjusted'

export type Selection = { cookie?: string; header?: string; apiKey?: string }

export type ScopedUser = { id: string; email: string; password: string; token: string }

export type GrantInput = {
  subjectKind: 'role_assignment' | 'role' | 'user'
  subjectId: string
  roleId?: string | null
  featurePatterns?: string[] | null
  organizationIds?: string[] | null
  includeDescendants?: boolean
  replacesGeneral?: boolean
  restrictions?: Record<string, string[]>
}

type CreatedRecord = { path: string; id: string; organizationId: string }

function buildHeaders(token: string | null, selection: Selection): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (selection.apiKey) headers['x-api-key'] = selection.apiKey
  else if (token) headers.Authorization = `Bearer ${token}`
  if (selection.cookie) headers.Cookie = `om_selected_org=${selection.cookie}`
  if (selection.header) headers[EFFECTIVE_ORGANIZATION_HEADER] = selection.header
  return headers
}

export async function scopedRequest(
  request: APIRequestContext,
  method: string,
  path: string,
  token: string | null,
  selection: Selection = {},
  data?: unknown,
): Promise<APIResponse> {
  return request.fetch(path, { method, headers: buildHeaders(token, selection), data, timeout: 30_000 })
}

export async function listIds(
  request: APIRequestContext,
  path: string,
  token: string | null,
  ids: string[],
  selection: Selection = {},
): Promise<{ status: number; ids: string[]; adjusted: boolean }> {
  const query = new URLSearchParams({ ids: ids.join(','), pageSize: '100' })
  const response = await scopedRequest(request, 'GET', `${path}?${query}`, token, selection)
  const body = await readJsonSafe<{ items?: Array<{ id?: string }> }>(response)
  const found = (body?.items ?? []).map((item) => item.id).filter((id): id is string => typeof id === 'string')
  return {
    status: response.status(),
    ids: found.sort(),
    adjusted: response.headers()[ORGANIZATION_ADJUSTED_HEADER] === '1',
  }
}

export async function readErrorCode(response: APIResponse): Promise<string | null> {
  const body = await readJsonSafe<{ code?: unknown }>(response)
  return typeof body?.code === 'string' ? body.code : null
}

export class AccessScopeFixtures {
  readonly marker = randomUUID().slice(0, 8)
  private readonly organizations: string[] = []
  private readonly roles: string[] = []
  private readonly users: string[] = []
  private readonly records: CreatedRecord[] = []
  private readonly grants: string[] = []
  private readonly apiKeys: string[] = []

  private constructor(
    readonly request: APIRequestContext,
    readonly adminToken: string,
    readonly superadminToken: string,
    readonly tenantId: string,
    readonly homeOrganizationId: string,
  ) {}

  static async create(request: APIRequestContext): Promise<AccessScopeFixtures> {
    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const { tenantId, organizationId } = getTokenContext(adminToken)
    expect(tenantId, 'admin token carries a tenant').toBeTruthy()
    expect(organizationId, 'admin token carries a home organization').toBeTruthy()
    return new AccessScopeFixtures(request, adminToken, superadminToken, tenantId, organizationId)
  }

  async organization(label: string): Promise<string> {
    const id = await createOrganizationFixture(this.request, this.superadminToken, {
      name: `QA Access Scopes ${label} ${this.marker}`,
      tenantId: this.tenantId,
    })
    this.organizations.push(id)
    return id
  }

  async role(label: string, features: string[], organizations: string[] | null): Promise<string> {
    const id = await createRoleFixture(this.request, this.adminToken, {
      name: `qa-access-scopes-${label}-${this.marker}`,
      tenantId: this.tenantId,
    })
    this.roles.push(id)
    await setRoleAclFeatures(this.request, this.adminToken, { roleId: id, features, organizations })
    return id
  }

  async user(label: string, roleIds: string[]): Promise<ScopedUser> {
    const email = `qa-access-scopes-${label}-${this.marker}@example.com`
    const password = `Aa1!${randomUUID()}`
    const id = await createUserFixture(this.request, this.adminToken, {
      email,
      password,
      organizationId: this.homeOrganizationId,
      roles: roleIds,
    })
    this.users.push(id)
    const token = await getAuthToken(this.request, email, password)
    return { id, email, password, token }
  }

  async record(path: string, organizationId: string, data: Record<string, unknown>): Promise<string> {
    const response = await scopedRequest(this.request, 'POST', path, this.adminToken, { cookie: organizationId }, data)
    const body = await readJsonSafe<Record<string, unknown>>(response)
    expect(response.ok(), `POST ${path} in ${organizationId} returned ${response.status()}`).toBeTruthy()
    const id = expectId(body?.id ?? body?.dealId ?? body?.entityId ?? body?.personId, `${path} returns an id`)
    this.records.push({ path, id, organizationId })
    return id
  }

  async deal(organizationId: string, label: string): Promise<string> {
    return this.record('/api/customers/deals', organizationId, { title: `QA access scopes ${label} ${this.marker}` })
  }

  async person(organizationId: string, label: string): Promise<string> {
    return this.record('/api/customers/people', organizationId, {
      firstName: 'Quinn',
      lastName: `${label} ${this.marker}`,
      displayName: `Quinn ${label} ${this.marker}`,
    })
  }

  async assignmentSubject(userId: string, roleId: string, token: string = this.adminToken): Promise<{ subjectId: string; roleId: string }> {
    const response = await apiRequest(this.request, 'GET', `/api/access_scopes/subjects?userId=${userId}`, { token })
    expect(response.status(), 'GET /api/access_scopes/subjects').toBe(200)
    const body = await readJsonSafe<{ items?: Array<{ kind: string; id: string; roleId: string }> }>(response)
    const assignment = (body?.items ?? []).find((item) => item.kind === 'role_assignment' && item.roleId === roleId)
    expectId(assignment?.id, 'role assignment subject is listed')
    return { subjectId: userId, roleId }
  }

  async postGrant(input: GrantInput, token: string = this.adminToken): Promise<APIResponse> {
    const response = await apiRequest(this.request, 'POST', '/api/access_scopes/grants', { token, data: input })
    if (response.status() === 201) {
      const body = await readJsonSafe<{ id?: string }>(response)
      if (body?.id) this.grants.push(body.id)
    }
    return response
  }

  async grant(input: GrantInput, token: string = this.adminToken): Promise<{ id: string; updatedAt: string }> {
    const response = await apiRequest(this.request, 'POST', '/api/access_scopes/grants', { token, data: input })
    const body = await readJsonSafe<{ id?: string; updatedAt?: string; error?: string }>(response)
    expect(response.status(), `POST /api/access_scopes/grants: ${JSON.stringify(body)}`).toBe(201)
    const id = expectId(body?.id, 'grant creation returns an id')
    this.grants.push(id)
    return { id, updatedAt: String(body?.updatedAt ?? '') }
  }

  async updateGrant(id: string, patch: Omit<Partial<GrantInput>, 'subjectKind' | 'subjectId'>): Promise<void> {
    const response = await apiRequest(this.request, 'PUT', '/api/access_scopes/grants', {
      token: this.adminToken,
      data: { id, ...patch },
    })
    const body = await readJsonSafe(response)
    expect(response.status(), `PUT /api/access_scopes/grants: ${JSON.stringify(body)}`).toBe(200)
  }

  async apiKey(roleIds: string[]): Promise<{ id: string; secret: string }> {
    const response = await apiRequest(this.request, 'POST', '/api/api_keys/keys', {
      token: this.adminToken,
      data: { name: `qa-access-scopes-${this.marker}`, roles: roleIds, organizationId: this.homeOrganizationId },
    })
    const body = await readJsonSafe<{ id?: string; secret?: string }>(response)
    expect(response.ok(), `POST /api/api_keys/keys returned ${response.status()}`).toBeTruthy()
    const id = expectId(body?.id, 'API key creation returns an id')
    this.apiKeys.push(id)
    return { id, secret: String(body?.secret ?? '') }
  }

  async cleanup(): Promise<void> {
    for (const id of this.grants.reverse()) {
      await apiRequest(this.request, 'DELETE', `/api/access_scopes/grants?id=${id}`, { token: this.adminToken }).catch(() => undefined)
    }
    for (const id of this.apiKeys) {
      await apiRequest(this.request, 'DELETE', `/api/api_keys/keys?id=${id}`, { token: this.adminToken }).catch(() => undefined)
    }
    for (const record of this.records.reverse()) {
      await scopedRequest(
        this.request,
        'DELETE',
        `${record.path}?id=${record.id}`,
        this.adminToken,
        { cookie: record.organizationId },
        { id: record.id },
      ).catch(() => undefined)
    }
    for (const id of this.users) await deleteUserIfExists(this.request, this.adminToken, id)
    for (const id of this.roles) await deleteRoleIfExists(this.request, this.adminToken, id)
    for (const id of this.organizations) await deleteOrganizationIfExists(this.request, this.superadminToken, id)
  }
}
