import { randomUUID } from 'node:crypto'
import { expect, test as base, type APIRequestContext, type APIResponse } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture, createRoleFixture, createUserFixture, setRoleAclFeatures, setUserAclVisibility,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'
import { expectOperation } from '@open-mercato/core/helpers/integration/undoHarness'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import {
  contactPointCreateResponseSchema, contactPointDeleteResponseSchema, contactPointListResponseSchema,
  contactPointReconcileResponseSchema, contactPointTypeOptionsResponseSchema, contactPointUpdateResponseSchema,
} from '../../lib/contactPoints/responseSchemas'

export { expect }
export type ParentKind = 'person' | 'company'
type Query = Record<string, string | number>
type Fields = Record<string, unknown>
export const contactPath = '/api/customers/contact-points'
export const parentPath = (kind: ParentKind) => `/api/customers/${kind === 'person' ? 'people' : 'companies'}`
export const email = (label = 'destination') => `${label}-${randomUUID()}@example.test`
export const versionHeaders = (version?: string): Record<string, string> =>
  version === undefined ? {} : { [OPTIMISTIC_LOCK_HEADER_NAME]: version }

function queryPath(path: string, query: Query) {
  return `${path}?${new URLSearchParams(Object.entries(query).map(([key, value]) => [key, String(value)]))}`
}

export async function legacyOnly(entityId: string) {
  await withClient((db) => db.query('delete from customer_contact_points where entity_id = $1', [entityId]))
}

export async function clearEmail(entityId: string) {
  await withClient((db) => db.query('update customer_entities set primary_email = null, primary_email_hash = null where id = $1', [entityId]))
}

export async function copyEmail(entityId: string, donorId: string) {
  const count = await withClient(async (db) => (await db.query(
    `update customer_entities target set primary_email = donor.primary_email, primary_email_hash = donor.primary_email_hash
       from customer_entities donor where target.id = $1 and donor.id = $2
       and target.organization_id = donor.organization_id and target.tenant_id = donor.tenant_id`,
    [entityId, donorId],
  )).rowCount)
  expect(count).toBe(1)
}

export async function statusBody(response: APIResponse, status: number): Promise<unknown> {
  const body = await response.text()
  expect(response.status(), `${response.url()} returned ${response.status()}: ${body.slice(0, 1000)}`).toBe(status)
  return JSON.parse(body) as unknown
}

export class ContactFixtures {
  readonly scope: ReturnType<typeof getTokenContext>

  constructor(
    readonly request: APIRequestContext,
    readonly token: string,
    readonly superToken: string,
    private readonly cleanup: Array<() => Promise<unknown>>,
    private readonly selectedOrgId?: string,
    private readonly tenantForSelection?: string,
  ) {
    this.scope = getTokenContext(token)
  }

  as(token: string, selectedOrgId?: string) {
    const tenantForSelection = token === this.superToken ? this.tenantForSelection ?? this.scope.tenantId : undefined
    return new ContactFixtures(this.request, token, this.superToken, this.cleanup, selectedOrgId, tenantForSelection)
  }

  defer(clean: () => Promise<unknown>) { this.cleanup.push(clean) }

  call(method: string, path: string, data?: unknown, headers?: Record<string, string>) {
    return apiRequest(this.request, method, path, {
      token: this.token, data, retryTransport: method === 'GET',
      headers: {
        ...(this.selectedOrgId && { Cookie: [
          `om_selected_org=${this.selectedOrgId}`,
          ...(this.tenantForSelection ? [`om_selected_tenant=${this.tenantForSelection}`] : []),
        ].join('; ') }),
        ...headers,
      },
    })
  }

  private cleanupRecord(path: string, id: string) {
    this.defer(async () => {
      const response = await this.call('DELETE', queryPath(path, { id }))
      expect([200, 204, 404], `Cleanup ${path}: ${await response.text()}`).toContain(response.status())
    })
  }

  async organization(parentId?: string, tenantId = this.scope.tenantId) {
    const id = await createOrganizationFixture(this.request, this.superToken, { name: `Contact QA ${randomUUID()}`, parentId, tenantId })
    this.as(this.superToken).cleanupRecord('/api/directory/organizations', id)
    return id
  }

  async user(features: string[], organizationId = this.scope.organizationId, visibility?: string[] | null, tenantId = this.scope.tenantId) {
    const admin = this.as(this.superToken)
    const roleId = await createRoleFixture(this.request, this.superToken, { name: `contact-qa-${randomUUID()}`, tenantId })
    admin.cleanupRecord('/api/auth/roles', roleId)
    await setRoleAclFeatures(this.request, this.superToken, { roleId, features, organizations: visibility })
    const credentials = { email: email('qa'), password: `Qa1!${randomUUID()}`, roles: [roleId], organizationId, isConfirmed: true }
    const id = await createUserFixture(this.request, this.superToken, credentials)
    admin.cleanupRecord('/api/auth/users', id)
    if (visibility !== undefined) {
      const acl = { userId: id, organizations: visibility, features }
      if (tenantId === this.scope.tenantId) {
        await setUserAclVisibility(this.request, this.superToken, acl)
      } else {
        expect(await statusBody(await admin.call('PUT', '/api/auth/users/acl', { ...acl, tenantId }), 200)).toMatchObject({ ok: true })
      }
    }
    const token = await withCredentialIsolatedRequest((req) => getAuthToken(req, credentials.email, credentials.password))
    return { id, email: credentials.email, password: credentials.password, token }
  }

  async createParent(kind: ParentKind, fields: Fields = {}, organizationId?: string) {
    const actor = organizationId ? this.as(this.superToken, organizationId) : this
    const name = `Contact QA ${randomUUID()}`
    const response = await actor.call('POST', parentPath(kind), {
      ...(kind === 'person' && { firstName: 'Contact', lastName: name }),
      displayName: name, ...fields,
    })
    expect(response.status(), await response.text()).toBe(201)
    const id = expectId((await response.json()).id, 'Parent create id')
    actor.cleanupRecord(parentPath(kind), id)
    return { id, response }
  }

  async parent(kind: ParentKind, fields: Fields = {}, organizationId?: string) {
    return (await this.createParent(kind, fields, organizationId)).id
  }

  profile(kind: ParentKind, id: string, fields: Fields) {
    return this.call('PUT', parentPath(kind), { id, ...fields })
  }

  async list(entityId: string, query: Query = {}) {
    const res = await this.call('GET', queryPath(contactPath, { entityId, ...query }))
    return contactPointListResponseSchema.parse(await statusBody(res, 200))
  }

  async options(entityId: string, query: Query = {}) {
    const res = await this.call('GET', queryPath(contactPath + '/type-options', { entityId, ...query }))
    return contactPointTypeOptionsResponseSchema.parse(await statusBody(res, 200))
  }

  async add(entityId: string, value: string, fields: Fields = {}) {
    const res = await this.call('POST', contactPath, { entityId, kind: 'email', value, ...fields })
    const body = contactPointCreateResponseSchema.parse(await statusBody(res, 201))
    return { ...body, operation: expectOperation(res, 'contact point create') }
  }

  async edit(id: string, fields: Fields, version?: string) {
    const res = await this.call('PUT', contactPath, { id, ...fields }, versionHeaders(version))
    const body = contactPointUpdateResponseSchema.parse(await statusBody(res, 200))
    return { ...body, operation: expectOperation(res, 'contact point update') }
  }

  async remove(id: string, entityUpdatedAt?: string, version?: string) {
    const path = queryPath(contactPath, entityUpdatedAt ? { id, entityUpdatedAt } : { id })
    const res = await this.call('DELETE', path, undefined, versionHeaders(version))
    const body = contactPointDeleteResponseSchema.parse(await statusBody(res, 200))
    return { ...body, operation: expectOperation(res, 'contact point delete') }
  }

  async reconcile(entityId: string, kinds: ('email' | 'phone')[]) {
    const res = await this.call('POST', contactPath + '/reconcile', { entityId, kinds })
    const result = contactPointReconcileResponseSchema.parse(await statusBody(res, 200))
    expect(res.headers()['x-om-operation']).toBeUndefined()
    return result
  }
}

export const test = base.extend<{ cp: ContactFixtures }>({
  cp: async ({ request }, provide) => {
    const token = await withCredentialIsolatedRequest((req) => getAuthToken(req, 'admin'))
    const superToken = await withCredentialIsolatedRequest((req) => getAuthToken(req, 'superadmin'))
    const cleanup: Array<() => Promise<unknown>> = []
    try {
      await provide(new ContactFixtures(request, token, superToken, cleanup))
    } finally {
      const errors: unknown[] = []
      for (const clean of cleanup.reverse()) {
        try { await clean() } catch (error) { errors.push(error) }
      }
      if (errors.length) throw new AggregateError(errors, '[internal] Contact point fixture cleanup failed')
    }
  },
})
