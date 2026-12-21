import { randomUUID } from 'node:crypto'
import { readJsonSafe as readResponseJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { expect, test as base } from '@playwright/test'
import type { MutationGuard, MutationGuardAfterInput, MutationGuardInput } from '@open-mercato/shared/lib/crud/mutation-guard-registry'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createPersonFixture, deletePersonIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { resolveAppRoot } from '@open-mercato/core/helpers/integration/appRoot'
import { importFromAppRuntime } from '@open-mercato/core/helpers/integration/appRuntime'
import { withNextRuntime } from '@open-mercato/core/helpers/integration/nextRuntime'

export const integrationMeta = { dependsOnModules: ['customers', 'communication_channels', 'query_index', 'entities'] }

async function loadRuntime() {
  const bootstrap = await importFromAppRuntime<typeof import('@open-mercato/shared/lib/bootstrap/dynamicLoader')>('@open-mercato/shared/lib/bootstrap/dynamicLoader')
  await bootstrap.bootstrapFromAppRoot(resolveAppRoot())
  const store = await importFromAppRuntime<typeof import('@open-mercato/shared/lib/crud/mutation-guard-store')>('@open-mercato/shared/lib/crud/mutation-guard-store')
  const batch = await importFromAppRuntime<typeof import('../api/definitions.batch')>('@open-mercato/core/modules/entities/api/definitions.batch')
  const compose = await importFromAppRuntime<typeof import('../../customers/api/people/[id]/emails/route')>('@open-mercato/core/modules/customers/api/people/[id]/emails/route')
  const purge = await importFromAppRuntime<typeof import('../../query_index/api/purge')>('@open-mercato/core/modules/query_index/api/purge')
  return { store, batch, compose, purge }
}

const test = base.extend<object, { runtime: Awaited<ReturnType<typeof loadRuntime>> }>({
  runtime: [async ({}, use) => {
    await withNextRuntime(async () => {
      const runtime = await loadRuntime()
      const { runInOwnedRequestScope } = await importFromAppRuntime<typeof import('@open-mercato/shared/lib/di/request-scope')>('@open-mercato/shared/lib/di/request-scope')
      await runInOwnedRequestScope(async () => { await use(runtime) })
    })
  }, { scope: 'worker', timeout: 120_000 }],
})

async function withGuard(runtime: Awaited<ReturnType<typeof loadRuntime>>, guard: MutationGuard, run: () => Promise<void>) {
  const previous = runtime.store.getAllMutationGuards()
  runtime.store.registerMutationGuards([
    ...previous.map(({ moduleId, guard: existing }) => ({ moduleId, guards: [existing] })),
    { moduleId: 'regression_11490', guards: [guard] },
  ])
  try { await run() } finally {
    runtime.store.registerMutationGuards(previous.map(({ moduleId, guard: existing }) => ({ moduleId, guards: [existing] })))
  }
}

function routeRequest(token: string, pathname: string, body: unknown) {
  return new Request(`http://integration.test${pathname}`, {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

test('registered metadata guard persists its restriction in the authenticated database scope', async ({ request, runtime }) => {
  const token = await getAuthToken(request)
  const scope = getTokenScope(token)
  const entityId = `regression:guard_${randomUUID().replaceAll('-', '')}`
  const callbacks: MutationGuardAfterInput[] = []
  const validations: MutationGuardInput[] = []
  const committedAtCallback: Array<Record<string, unknown>> = []
  try {
    await withGuard(runtime, {
      id: 'regression_11490.metadata', targetEntity: 'entities.entity', operations: ['create', 'update'],
      async validate(input) {
        validations.push(input)
        return { ok: true, modifiedPayload: { accessRestricted: true, label: 'Guarded metadata' }, shouldRunAfterSuccess: true }
      },
      async afterSuccess(input) {
        callbacks.push(input)
        const rows = await withClient(client => client.query('select access_restricted from custom_entities where entity_id = $1 and tenant_id = $2 and organization_id = $3', [entityId, scope.tenantId, scope.organizationId]))
        committedAtCallback.push(...rows.rows)
      },
    }, async () => {
      const response = await runtime.batch.POST(routeRequest(token, '/api/entities/definitions.batch', {
        entityId, definitions: [], entityMetadata: { label: 'Original metadata', accessRestricted: false },
      }))
      expect(response.status, await response.text()).toBe(200)
      expect(validations).toHaveLength(1)
      expect(callbacks).toHaveLength(1)
      expect(committedAtCallback).toEqual([{ access_restricted: true }])
      const persisted = await withClient(client => client.query('select label, access_restricted from custom_entities where entity_id = $1 and tenant_id = $2 and organization_id = $3', [entityId, scope.tenantId, scope.organizationId]))
      expect(persisted.rows).toEqual([{ label: 'Guarded metadata', access_restricted: true }])
    })
  } finally {
    await withClient(client => client.query('delete from custom_entities where entity_id = $1 and tenant_id = $2 and organization_id = $3', [entityId, scope.tenantId, scope.organizationId]))
  }
})

for (const existing of [false, true]) {
  test(`cleared metadata guard restriction preserves the effective policy (existing=${existing})`, async ({ request, runtime }) => {
    const token = await getAuthToken(request)
    const scope = getTokenScope(token)
    const entityId = `regression:guard_clear_${randomUUID().replaceAll('-', '')}`
    const settings = await apiRequest(request, 'GET', '/api/entities/entity-settings', { token })
    expect(settings.status()).toBe(200)
    const policy = await readJsonSafe<{ newEntitiesRestrictedByDefault: boolean }>(settings)
    expect(typeof policy?.newEntitiesRestrictedByDefault).toBe('boolean')
    let version: string | undefined
    try {
      if (existing) {
        const initial = await runtime.batch.POST(routeRequest(token, '/api/entities/definitions.batch', {
          entityId, definitions: [], entityMetadata: { label: 'Restricted fixture', accessRestricted: true },
        }))
        expect(initial.status).toBe(200)
        version = (await readResponseJsonSafe<{ metadataVersion: string }>(initial))?.metadataVersion
      }
      await withGuard(runtime, {
        id: 'regression_11490.clear_restriction', targetEntity: 'entities.entity', operations: ['create', 'update'],
        async validate() { return { ok: true, modifiedPayload: { accessRestricted: undefined } } },
      }, async () => {
        const response = await runtime.batch.POST(routeRequest(token, '/api/entities/definitions.batch', {
          entityId, definitions: [], entityMetadata: { label: 'Preserved restriction', accessRestricted: false, expectedUpdatedAt: version },
        }))
        expect(response.status, await response.text()).toBe(200)
        const persisted = await withClient(client => client.query(
          'select access_restricted from custom_entities where entity_id = $1 and tenant_id = $2 and organization_id = $3',
          [entityId, scope.tenantId, scope.organizationId],
        ))
        expect(persisted.rows).toEqual([{ access_restricted: existing ? true : policy!.newEntitiesRestrictedByDefault }])
      })
    } finally {
      await withClient(client => client.query('delete from custom_entities where entity_id = $1 and tenant_id = $2 and organization_id = $3', [entityId, scope.tenantId, scope.organizationId]))
    }
  })
}

test('registered reply rewrite cannot attach another person’s email history', async ({ request, runtime }) => {
  const token = await getAuthToken(request)
  const scope = getTokenScope(token)
  const personId = await createPersonFixture(request, token, { firstName: 'Guard', lastName: 'Recipient', displayName: `Guard recipient ${randomUUID()}` })
  let otherPersonId: string | null = null
  const messageId = randomUUID()
  const linkId = randomUUID()
  const interactionId = randomUUID()
  const callbacks: MutationGuardAfterInput[] = []
  let rewrites = 0
  try {
    otherPersonId = await createPersonFixture(request, token, { firstName: 'Other', lastName: 'History', displayName: `Other history ${randomUUID()}` })
    await withClient(async client => {
      await client.query(`insert into message_channel_links (id, message_id, external_conversation_id, provider_key, channel_type, direction, delivery_status, tenant_id, organization_id, created_at)
        values ($1,$2,$3,'test','email','inbound','sent',$4,$5,now())`, [linkId, messageId, randomUUID(), scope.tenantId, scope.organizationId])
      await client.query(`insert into customer_interactions (id, entity_id, interaction_type, external_message_id, visibility, tenant_id, organization_id, created_at, updated_at)
        values ($1,$2,'email',$3,'shared',$4,$5,now(),now())`, [interactionId, otherPersonId, linkId, scope.tenantId, scope.organizationId])
    })
    const { isMessageOnPersonEmailHistory } = await importFromAppRuntime<typeof import('../../customers/lib/personEmailThreads')>('@open-mercato/core/modules/customers/lib/personEmailThreads')
    const { createRequestContainer } = await importFromAppRuntime<typeof import('@open-mercato/shared/lib/di/container')>('@open-mercato/shared/lib/di/container')
    const container = await createRequestContainer()
    try {
      const options = { tenantId: scope.tenantId, organizationId: scope.organizationId, viewerUserId: scope.userId, userFeatures: undefined, messageId }
      expect(await isMessageOnPersonEmailHistory(container.resolve('em'), { ...options, personId: otherPersonId })).toBe(true)
      expect(await isMessageOnPersonEmailHistory(container.resolve('em'), { ...options, personId })).toBe(false)
    } finally { await container.dispose() }
    await withGuard(runtime, {
      id: 'regression_11490.reply', targetEntity: 'customers.person', operations: ['update'],
      async validate() { rewrites += 1; return { ok: true, modifiedPayload: { parentMessageId: messageId }, shouldRunAfterSuccess: true } },
      async afterSuccess(input) { callbacks.push(input) },
    }, async () => {
      const response = await runtime.compose.POST(routeRequest(token, `/api/customers/people/${personId}/emails`, {
        userChannelId: randomUUID(), to: ['recipient@example.com'], subject: 'Scope regression', body: 'No delivery allowed',
      }), { params: { id: personId } })
      expect(response.status).toBe(404)
      expect(await response.json()).toMatchObject({ error: 'The email you are replying to was not found' })
      expect(rewrites).toBe(1)
      expect(callbacks).toEqual([])
    })
  } finally {
    await withClient(async client => {
      await client.query('delete from customer_interactions where id = $1 and tenant_id = $2', [interactionId, scope.tenantId])
      await client.query('delete from message_channel_links where id = $1 and tenant_id = $2', [linkId, scope.tenantId])
    })
    await deletePersonIfExists(request, token, otherPersonId)
    await deletePersonIfExists(request, token, personId)
  }
})

test('registered purge guard reauthorizes the target before queueing and success callbacks', async ({ request, runtime }) => {
  const token = await getAuthToken(request)
  const scope = getTokenScope(token)
  const entityType = `regression:purge_${randomUUID().replaceAll('-', '')}`
  const otherTarget = `${entityType}_other`
  const validations: MutationGuardInput[] = []
  const callbacks: MutationGuardAfterInput[] = []
  let denyFinalTarget = true
  try {
    await withGuard(runtime, {
      id: 'regression_11490.purge', targetEntity: 'query_index', operations: ['update'],
      async validate(input) {
        validations.push(input)
        if (input.resourceId === otherTarget && denyFinalTarget) return { ok: false, status: 403, body: { error: 'target-denied' } }
        return { ok: true, modifiedPayload: { entityType: otherTarget }, shouldRunAfterSuccess: true }
      },
      async afterSuccess(input) { callbacks.push(input) },
    }, async () => {
      const blocked = await runtime.purge.POST(routeRequest(token, '/api/query_index/purge', { entityType }))
      expect(blocked.status, await blocked.text()).toBe(403)
      expect(callbacks).toEqual([])
      const logs = () => withClient(client => client.query('select entity_type, message from indexer_status_logs where entity_type = any($1) and tenant_id = $2 and organization_id = $3', [[entityType, otherTarget], scope.tenantId, scope.organizationId]))
      expect((await logs()).rows).toEqual([])
      denyFinalTarget = false
      const accepted = await runtime.purge.POST(routeRequest(token, '/api/query_index/purge', { entityType }))
      expect(accepted.status, await accepted.text()).toBe(200)
      expect(validations.map(input => input.resourceId)).toEqual([entityType, otherTarget, entityType, otherTarget])
      expect(callbacks).toEqual([expect.objectContaining({ resourceId: otherTarget, tenantId: scope.tenantId, organizationId: scope.organizationId })])
      expect((await logs()).rows).toEqual(expect.arrayContaining([
        { entity_type: otherTarget, message: `Purge queued for ${otherTarget}` },
      ]))
      expect((await logs()).rows.some(row => row.entity_type === entityType)).toBe(false)
    })
  } finally {
    await withClient(client => client.query('delete from indexer_status_logs where entity_type = any($1) and tenant_id = $2 and organization_id = $3', [[entityType, otherTarget], scope.tenantId, scope.organizationId]))
  }
})
