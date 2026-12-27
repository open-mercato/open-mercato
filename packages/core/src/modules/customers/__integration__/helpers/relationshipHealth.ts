import { randomUUID } from 'node:crypto'
import { expect, test as base, type APIRequestContext, type APIResponse } from '@playwright/test'
import { z } from 'zod'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture, createUserFixture, deleteOrganizationIfExists, deleteUserIfExists,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { deleteGeneralEntityIfExists, expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'

export type Resource = 'people' | 'companies'
type Fields = Record<string, unknown>
type Auth = { token: string; headers?: Record<string, string> }
type Cleanup = () => Promise<unknown>

const recordSchema = z.looseObject({
  id: z.string().uuid(), relationshipHealth: z.string().nullable(), updatedAt: z.string().datetime(),
})
const listSchema = z.object({
  total: z.number(),
  items: z.array(z.looseObject({ id: z.string().uuid(), relationship_health: z.string().nullable() })),
})
const customFieldsSchema = z.record(z.string(), z.unknown())

export function selectedScope(tenantId: string, organizationId: string) {
  return { Cookie: `om_selected_tenant=${tenantId}; om_selected_org=${organizationId}` }
}

export async function expectStatus(response: APIResponse, status = 200) {
  expect(response.status(), `${response.url()} ${await response.text()}`).toBe(status)
}

export async function expectPublicResponse(response: APIResponse) {
  await expectStatus(response)
  expect(await response.text()).not.toMatch(/relationship[ _]?health[ _]?hash/i)
}

function fixtures(request: APIRequestContext, cleanup: Cleanup[]) {
  function customers(resource: Resource, auth: Auth) {
    const path = `/api/customers/${resource}`
    const kind = resource === 'people' ? 'person' : 'company'

    const { tenantId, organizationId } = getTokenContext(auth.token)
    const scope = auth.headers ?? selectedScope(tenantId, organizationId)

    function send(method: string, url: string, data?: Fields, version?: string) {
      const headers = version ? { ...scope, [OPTIMISTIC_LOCK_HEADER_NAME]: version } : scope
      return apiRequest(request, method, url, { token: auth.token, headers, data, retryTransport: false })
    }

    async function post(fields: Fields) {
      const marker = randomUUID()
      const name = resource === 'people'
        ? { firstName: 'Health', lastName: marker, displayName: `Health ${marker}` }
        : { displayName: `Health ${marker}` }
      const response = await send('POST', path, { ...name, ...fields })
      const id = (await readJsonSafe<{ id: string }>(response))?.id
      if (response.ok() && id) {
        cleanup.push(async () => {
          const deleted = await send('DELETE', `${path}?id=${id}`)
          expect([200, 404]).toContain(deleted.status())
        })
      }
      return { response, id }
    }

    async function create(fields: Fields = {}) {
      const { response, id } = await post(fields)
      await expectStatus(response, 201)
      return expectId(id, `Created ${kind} ID`)
    }

    async function update(id: string, fields: Fields, version?: string) {
      const response = await send('PUT', path, { id, ...fields }, version)
      await expectStatus(response)
      return response
    }

    async function detail(id: string) {
      const response = await send('GET', `${path}/${id}`)
      await expectPublicResponse(response)
      const body = await readJsonSafe<Fields>(response)
      const record = recordSchema.parse(body?.[kind])
      expect(record.id).toBe(id)
      return { record, customFields: customFieldsSchema.parse(body?.customFields) }
    }

    async function list(params: Record<string, string>) {
      const response = await send('GET', `${path}?${new URLSearchParams(params)}`)
      await expectPublicResponse(response)
      return listSchema.parse(await readJsonSafe(response))
    }

    async function expectHealth(id: string, native: string | null, mirror?: string | null) {
      const { record, customFields } = await detail(id)
      expect(record.relationshipHealth).toBe(native)
      if (mirror !== undefined) expect(customFields.relationship_health ?? null).toBe(mirror)
      return record
    }

    return { path, send, post, create, update, detail, list, expectHealth }
  }

  async function tenant() {
    const token = await withCredentialIsolatedRequest((login) => getAuthToken(login, 'superadmin'))
    const name = `Health ${randomUUID()}`
    const response = await apiRequest(request, 'POST', '/api/directory/tenants', { token, data: { name } })
    await expectStatus(response, 201)
    const tenantId = expectId((await readJsonSafe<{ id: string }>(response))?.id, 'Created tenant ID')
    cleanup.push(() => deleteGeneralEntityIfExists(request, token, '/api/directory/tenants', tenantId))
    const organizationId = await createOrganizationFixture(request, token, { tenantId, name })
    cleanup.push(() => deleteOrganizationIfExists(request, token, organizationId))
    return { token, tenantId, organizationId, headers: selectedScope(tenantId, organizationId) }
  }

  return { customers, tenant, onCleanup: (action: Cleanup) => cleanup.push(action) }
}

export type HealthApi = ReturnType<ReturnType<typeof fixtures>['customers']>

export const test = base.extend<{ health: ReturnType<typeof fixtures> }>({
  health: async ({ request }, run) => {
    const cleanup: Cleanup[] = []
    try {
      await run(fixtures(request, cleanup))
    } finally {
      const errors: unknown[] = []
      for (const action of cleanup.reverse()) {
        try {
          await action()
        } catch (error) {
          errors.push(error)
        }
      }
      expect(errors, 'Relationship health fixture cleanup').toEqual([])
    }
  },
})

type SelectDefinition = readonly [entityId: string, key: string, options: readonly string[]]

export function withRelationshipHealthEditor(extraDefinitions: readonly SelectDefinition[] = []) {
  const definitions = '/api/entities/definitions'
  const companyProfile = 'customers:customer_company_profile'
  const legacyOptions = ['healthy', 'monitor', 'at_risk']
  return test.extend<Record<never, never>, { editor: string }>({
    editor: [async ({}, run) => {
      await withCredentialIsolatedRequest(async (request) => {
        const root = await withCredentialIsolatedRequest((login) => getAuthToken(login, 'superadmin'))
        const { tenantId } = getTokenContext(await withCredentialIsolatedRequest((login) => getAuthToken(login, 'admin')))
        const organizationId = await createOrganizationFixture(request, root, { tenantId, name: `Health ${randomUUID()}` })
        const email = `health-${randomUUID()}@example.test`
        const password = `Fixture-${randomUUID()}!7`
        let userId: string | null = null
        const installed: Cleanup[] = []
        const headers = selectedScope(tenantId, organizationId)
        try {
          userId = await createUserFixture(request, root, { organizationId, email, password, roles: [] })
          await expectStatus(await apiRequest(request, 'PUT', '/api/auth/users/acl', {
            token: root, data: {
              userId, tenantId, organizations: [organizationId], isSuperAdmin: false,
              features: [
                'customers.*', 'audit_logs.undo_self', 'audit_logs.redo_self', 'entities.records.manage', 'entities.definitions.manage',
              ],
            },
          }))
          const token = await withCredentialIsolatedRequest((login) => getAuthToken(login, email, password))
          expect(getTokenContext(token)).toEqual({ tenantId, organizationId })
          for (const [entityId, key, options] of [
            [companyProfile, 'relationship_health', legacyOptions],
            [companyProfile, 'renewal_quarter', ['Q1', 'Q2', 'Q3', 'Q4']],
            ...extraDefinitions,
          ] as const) {
            const label = key === 'relationship_health' ? 'Relationship health' : key === 'renewal_quarter' ? 'Renewal quarter' : key
            const encrypted = entityId === companyProfile && key === 'relationship_health'
            const response = await apiRequest(request, 'POST', definitions, {
              token, headers, data: {
                entityId, key, kind: 'select', configJson: { label, options, filterable: true, listVisible: true, ...(encrypted ? { encrypted } : {}) },
              },
            })
            await expectStatus(response)
            installed.push(async () => expectStatus(await apiRequest(request, 'DELETE', definitions, {
              token, headers, data: { entityId, key },
            })))
          }
          await run(token)
        } finally {
          try {
            const results = await Promise.allSettled(installed.map((remove) => remove()))
            expect(results.filter((result) => result.status === 'rejected')).toEqual([])
          } finally {
            await deleteUserIfExists(request, root, userId)
            await deleteOrganizationIfExists(request, root, organizationId)
          }
        }
      })
    }, { scope: 'worker' }],
  })
}
