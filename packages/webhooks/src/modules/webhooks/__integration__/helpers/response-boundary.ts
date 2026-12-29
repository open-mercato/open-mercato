import { randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { expect, test as base, type Page } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import { apiRequestWithSelectedOrg, createOrganizationFixture, createUserFixture } from '@open-mercato/core/helpers/integration/authFixtures'
import { deleteUserAclInDb, setUserAclInDb, withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import type { WebhookDetailResponse } from './fixtures'

export const managerFeatures = ['webhooks.view', 'webhooks.manage', 'webhooks.test']

type Scope = { tenantId: string; organizationId: string }
type Actor = Scope & { userId: string; token: string }
type Endpoint = Scope & { id: string; name: string; url: string }

type Boundary = {
  tenantId: string
  responseBody: string
  responseTrace: string
  received: string[]
  organization: (foreignTenant?: boolean) => Promise<Scope>
  actor: (scope: Scope, features: string[], organizations?: string[] | null) => Promise<Actor>
  endpoint: (actor: Actor, scope?: Scope) => Promise<Endpoint>
  detail: (actor: Actor, endpoint: Endpoint) => Promise<WebhookDetailResponse>
  authenticate: (page: Page, actor: Actor, locale?: string) => Promise<void>
}

export const test = base.extend<{ boundary: Boundary }>({
  boundary: async ({ request, baseURL }, runFixture) => {
    const adminToken = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenContext(adminToken)
    const stamp = randomUUID()
    const responseTrace = `synthetic-response-${stamp}`
    const responseBody = JSON.stringify({ fixture: responseTrace })
    const received: string[] = []
    const scopes: Scope[] = []
    const tenants: string[] = []
    const users: Array<Scope & { userId: string }> = []
    const endpoints: Array<Endpoint & { ownerToken: string }> = []
    const attempts = new Map<string, number>()
    const receiver = createServer((incoming, response) => {
      incoming.resume()
      incoming.on('end', () => {
        const path = incoming.url ?? ''
        received.push(path)
        const attempt = attempts.get(path) ?? 0
        attempts.set(path, attempt + 1)
        response.writeHead(attempt === 0 ? 400 : 200, {
          'content-type': 'application/json',
          'x-response-fixture': responseTrace,
        }).end(responseBody)
      })
    })
    await new Promise<void>((resolve, reject) => {
      receiver.once('error', reject)
      receiver.listen(0, '127.0.0.1', resolve)
    })
    const { port } = receiver.address() as AddressInfo

    try {
      await runFixture({
        tenantId,
        responseBody,
        responseTrace,
        received,
        organization: async (foreignTenant = false) => {
          const targetTenantId = foreignTenant ? randomUUID() : tenantId
          if (foreignTenant) {
            await withClient((client) => client.query(
              'insert into tenants (id, name, is_active, created_at, updated_at) values ($1, $2, true, now(), now())',
              [targetTenantId, `Webhook boundary ${stamp}`],
            ))
            tenants.push(targetTenantId)
          }
          const organizationId = await createOrganizationFixture(request, adminToken, {
            tenantId: targetTenantId,
            name: `Webhook boundary ${stamp} ${scopes.length}`,
          })
          const scope = { tenantId: targetTenantId, organizationId }
          scopes.push(scope)
          return scope
        },
        actor: async (scope, features, organizations = null) => {
          const email = `webhook-boundary-${randomUUID()}@example.com`
          const password = `Valid1!${randomBytes(20).toString('hex')}`
          const userId = await createUserFixture(request, adminToken, {
            email, password, organizationId: scope.organizationId, roles: [],
          })
          users.push({ ...scope, userId })
          await setUserAclInDb({ userId, tenantId: scope.tenantId, features, organizations })
          const token = await getAuthToken(request, email, password)
          return { ...scope, userId, token }
        },
        endpoint: async (actor, scope = actor) => {
          const name = `Webhook boundary ${stamp} ${endpoints.length}`
          const url = `http://127.0.0.1:${port}/${randomUUID()}`
          const created = await apiRequestWithSelectedOrg(request, 'POST', '/api/webhooks', {
            token: actor.token,
            selectedOrgId: scope.organizationId,
            data: {
              name,
              url,
              description: 'Synthetic boundary fixture',
              subscribedEvents: ['catalog.product.updated'],
              httpMethod: 'PATCH',
              maxRetries: 2,
              timeoutMs: 4000,
              rateLimitPerMinute: 12,
              autoDisableThreshold: 0,
              strategyConfig: { fixture: stamp },
              customHeaders: { Authorization: `Bearer synthetic-${stamp}`, 'x-fixture': stamp },
            },
          })
          expect(created.status()).toBe(201)
          const body = await readJsonSafe<{ id: string }>(created)
          if (!body?.id) throw new Error('[internal] Webhook fixture ID missing')
          const endpoint = { ...scope, id: body.id, name, url }
          endpoints.push({ ...endpoint, ownerToken: actor.token })
          return endpoint
        },
        detail: async (actor, endpoint) => {
          const result = await apiRequestWithSelectedOrg(request, 'GET', `/api/webhooks/${endpoint.id}`, {
            token: actor.token, selectedOrgId: '__all__',
          })
          expect(result.status()).toBe(200)
          const body = await readJsonSafe<WebhookDetailResponse>(result)
          if (!body) throw new Error('[internal] Webhook detail missing')
          return body
        },
        authenticate: async (page, actor, locale = 'en') => {
          await setAuthSessionCookies(page, actor.token, { locale })
          await page.context().addCookies([{
            name: 'om_selected_org', value: '__all__', url: baseURL ?? process.env.BASE_URL!,
          }])
        },
      })
    } finally {
      const failures: unknown[] = []
      const cleanup = async (operation: () => Promise<unknown>) => {
        try { await operation() } catch (error) { failures.push(error) }
      }
      for (const endpoint of endpoints) {
        await cleanup(async () => {
          const removed = await apiRequestWithSelectedOrg(request, 'DELETE', `/api/webhooks/${endpoint.id}`, {
            token: endpoint.ownerToken, selectedOrgId: endpoint.organizationId,
          })
          expect(removed.status()).toBe(200)
        })
        await cleanup(() => withClient(async (client) => {
          await client.query('delete from webhook_deliveries where webhook_id = $1 and tenant_id = $2 and organization_id = $3',
            [endpoint.id, endpoint.tenantId, endpoint.organizationId])
          await client.query('delete from webhooks where id = $1 and tenant_id = $2 and organization_id = $3',
            [endpoint.id, endpoint.tenantId, endpoint.organizationId])
        }))
      }
      for (const user of users) {
        await cleanup(async () => {
          const removed = await apiRequest(request, 'DELETE', `/api/auth/users?id=${user.userId}`, {
            token: adminToken,
            headers: { Cookie: `om_selected_tenant=${user.tenantId}; om_selected_org=${user.organizationId}` },
          })
          expect(removed.status()).toBe(200)
        })
        await cleanup(() => deleteUserAclInDb(user.userId))
      }
      for (const scope of scopes) {
        await cleanup(() => withClient((client) => client.query(
          'delete from organizations where id = $1 and tenant_id = $2', [scope.organizationId, scope.tenantId],
        )))
      }
      for (const createdTenantId of tenants) {
        await cleanup(() => withClient((client) => client.query('delete from tenants where id = $1', [createdTenantId])))
      }
      await cleanup(() => new Promise<void>((resolve, reject) => {
        receiver.close((error) => error ? reject(error) : resolve())
        receiver.closeAllConnections()
      }))
      if (failures.length) throw new AggregateError(failures, '[internal] Webhook boundary fixture cleanup failed')
    }
  },
})
