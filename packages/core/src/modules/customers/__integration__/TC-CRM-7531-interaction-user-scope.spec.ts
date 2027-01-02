import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { setRoleAclFeatures } from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { encryptWithAesGcm, isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import { createKmsService, resolveReadDeks } from '@open-mercato/shared/lib/encryption/kms'

const INTERACTIONS = '/api/customers/interactions'
const ACTIVITIES = '/api/customers/activities'

type Scope = { token: string; tenantId?: string; organizationId?: string }
type CreatedRecord = { path: string; id: string; scope: Scope }
type UserFixture = { id: string; name: string; email: string }
type InteractionItem = {
  id: string
  authorUserId: string | null
  ownerUserId?: string | null
  authorName: string | null
  authorEmail: string | null
  title?: string | null
  subject?: string | null
  updatedAt?: string
}
type Fixtures = {
  marker: string
  actor: Scope
  home: Scope
  siblingScope: Scope
  foreignScope: Scope
  local: UserFixture
  sibling: UserFixture
  foreign: UserFixture[]
  create: (scope: Scope, path: string, input: Record<string, unknown>) => Promise<string>
}

function scopedRequest(request: APIRequestContext, scope: Scope, method: string, path: string, data?: unknown, expectedUpdatedAt?: string) {
  const cookies = [
    scope.tenantId ? `om_selected_tenant=${scope.tenantId}` : null,
    scope.organizationId ? `om_selected_org=${scope.organizationId}` : null,
  ].filter((value): value is string => value !== null)
  return apiRequest(request, method, path, { token: scope.token, data, headers: { Cookie: cookies.join('; '), ...(expectedUpdatedAt ? { [OPTIMISTIC_LOCK_HEADER_NAME]: expectedUpdatedAt } : {}) } })
}

async function withFixtures(request: APIRequestContext, run: (fixtures: Fixtures) => Promise<void>) {
  const superadminToken = await getAuthToken(request, 'superadmin')
  const actorToken = await getAuthToken(request, 'admin')
  const context = getTokenContext(actorToken)
  expectId(context.tenantId, 'actor tenant')
  expectId(context.organizationId, 'actor organization')
  const actor: Scope = { token: actorToken, ...context }
  const root: Scope = { token: superadminToken }
  const home: Scope = { token: superadminToken, ...context }
  const marker = `tc7531-${randomUUID()}`
  const records: CreatedRecord[] = []
  const create = async (scope: Scope, path: string, input: Record<string, unknown>): Promise<string> => {
    const response = await scopedRequest(request, scope, 'POST', path, input)
    const body = await readJsonSafe<{ id?: string }>(response)
    if (typeof body?.id === 'string') records.push({ path, id: body.id, scope })
    expect(response.status(), `POST ${path} should create the fixture`).toBe(201)
    return expectId(body?.id, `${path} fixture id`)
  }
  const createUser = async (scope: Scope, suffix: string): Promise<UserFixture> => {
    const name = `${marker}-${suffix}`
    const email = `${name}@example.com`
    const id = await create(scope, '/api/auth/users', {
      name, email, password: 'StrongSecret123!', tenantId: scope.tenantId, organizationId: scope.organizationId,
    })
    return { id, name, email }
  }

  try {
    const tenantId = await create(root, '/api/directory/tenants', { name: `${marker}-tenant` })
    const siblingOrganizationId = await create(root, '/api/directory/organizations', {
      name: `${marker}-sibling`, tenantId: context.tenantId,
    })
    const foreignOrganizationId = await create(root, '/api/directory/organizations', {
      name: `${marker}-foreign`, tenantId,
    })
    const local = await createUser(home, 'local')
    const siblingScope = { ...home, organizationId: siblingOrganizationId }
    const sibling = await createUser(siblingScope, 'sibling')
    const foreignScope = { token: superadminToken, tenantId, organizationId: foreignOrganizationId }
    const foreign = await createUser(foreignScope, 'foreign')
    await run({ marker, actor, home, siblingScope, foreignScope, local, sibling, foreign: [foreign], create })
  } finally {
    const errors: string[] = []
    for (const record of records.reverse()) {
      try {
        const response = await scopedRequest(request, record.scope, 'DELETE', `${record.path}?id=${encodeURIComponent(record.id)}`, { id: record.id })
        if (response.status() !== 200 && response.status() !== 404) errors.push(`${record.path}: ${response.status()}`)
      } catch {
        errors.push(`${record.path}: transport failure`)
      }
    }
    expect(errors, 'all created fixtures should be removed').toEqual([])
  }
}

async function listItems(request: APIRequestContext, scope: Scope, path: string): Promise<InteractionItem[]> {
  const response = await scopedRequest(request, scope, 'GET', path)
  expect(response.status(), `GET ${path} should succeed`).toBe(200)
  const body = await readJsonSafe<{ items: InteractionItem[] }>(response)
  expect(Array.isArray(body?.items), 'list response should expose items').toBe(true)
  return body?.items ?? []
}

test('TC-CRM-7531: encrypted list fields are readable only within the caller tenant', async ({ request }) => {
  await withFixtures(request, async ({ actor, home, foreignScope, local, foreign, marker, create }) => {
    const foreignUser = foreign[0]
    const localPerson = await create(home, '/api/customers/people', { firstName: 'Scope', lastName: marker, displayName: marker })
    const foreignPerson = await create(foreignScope, '/api/customers/people', { firstName: 'Scope', lastName: marker, displayName: marker })
    const activityBody = `${marker}-body`
    const localActivity = await create(home, ACTIVITIES, {
      entityId: localPerson, activityType: 'note', subject: marker, body: activityBody,
    })
    const foreignActivity = await create(foreignScope, ACTIVITIES, {
      entityId: foreignPerson, activityType: 'note', subject: marker, body: activityBody,
    })

    await withClient(async (client) => {
      const users = await client.query<{ email: string; name: string }>(
        'select email, name from users where id = $1 and tenant_id = $2',
        [local.id, actor.tenantId],
      )
      const activities = await client.query<{ title: string; body: string }>(
        'select title, body from customer_interactions where id = $1 and tenant_id = $2',
        [localActivity, actor.tenantId],
      )
      expect(users.rows).toHaveLength(1)
      expect(activities.rows).toHaveLength(1)
      for (const value of [...Object.values(users.rows[0]), ...Object.values(activities.rows[0])]) {
        expect(isEncryptedPayloadShape(value)).toBe(true)
      }
    })

    const usersUrl = `/api/auth/users?ids=${local.id},${foreignUser.id}`
    const response = await scopedRequest(request, actor, 'GET', usersUrl)
    expect(response.status()).toBe(200)
    const users = await readJsonSafe<{ items: UserFixture[] }>(response)
    expect(users?.items).toEqual([expect.objectContaining(local)])

    const legacyActivity = randomUUID()
    try {
      const readDeks = await resolveReadDeks(createKmsService(), actor.tenantId!)
      expect(readDeks.length, 'tenant read DEK should be available').toBeGreaterThan(0)
      const dekKey = readDeks[0]!.key
      const sealedLegacySubject = encryptWithAesGcm(marker, dekKey, {
        aad: {
          tenantId: actor.tenantId!,
          entityId: 'customers:customer_activity',
          field: 'subject',
          recordId: legacyActivity,
        },
      }).value
      const sealedLegacyBody = encryptWithAesGcm(activityBody, dekKey, {
        aad: {
          tenantId: actor.tenantId!,
          entityId: 'customers:customer_activity',
          field: 'body',
          recordId: legacyActivity,
        },
      }).value
      await withClient(async (client) => {
        const inserted = await client.query(
          `insert into customer_activities
            (id, tenant_id, organization_id, entity_id, activity_type, subject, body, created_at, updated_at)
           select $1, tenant_id, organization_id, entity_id, interaction_type, $5, $6, now(), now()
           from customer_interactions where id = $2 and tenant_id = $3 and organization_id = $4`,
          [legacyActivity, localActivity, actor.tenantId, actor.organizationId, sealedLegacySubject, sealedLegacyBody],
        )
        expect(inserted.rowCount).toBe(1)
      })
      const localItems = await listItems(request, actor, `${ACTIVITIES}?entityId=${localPerson}`)
      expect(localItems).toHaveLength(2)
      expect(localItems).toEqual(expect.arrayContaining(
        [localActivity, legacyActivity].map((id) => expect.objectContaining({ id, subject: marker, body: activityBody })),
      ))
    } finally {
      await withClient((client) => client.query(
        'delete from customer_activities where id = $1 and tenant_id = $2 and organization_id = $3',
        [legacyActivity, actor.tenantId, actor.organizationId],
      ))
    }

    const foreignItems = await listItems(request, foreignScope, `${ACTIVITIES}?entityId=${foreignPerson}`)
    expect(foreignItems).toEqual([expect.objectContaining({ id: foreignActivity, subject: marker, body: activityBody })])
    expect(await listItems(request, actor, `${ACTIVITIES}?entityId=${foreignPerson}`)).toEqual([])
    await withCredentialIsolatedRequest(async (anonymous) => {
      expect((await anonymous.get(usersUrl)).status()).toBe(401)
      expect((await anonymous.get(`${ACTIVITIES}?entityId=${localPerson}`)).status()).toBe(401)
    })
  })
})

for (const field of ['authorUserId', 'ownerUserId'] as const) {
  test(`TC-CRM-7531: canonical ${field} rejects foreign users and permits same-scope references and clearing`, async ({ request }) => {
    await withFixtures(request, async (fixtures) => {
      const { actor, home, marker, local, sibling, foreign, create } = fixtures
      const entityId = await create(home, '/api/customers/people', { firstName: 'Scope', lastName: marker, displayName: marker })
      const input = { entityId, interactionType: 'note', title: marker, authorUserId: local.id, ownerUserId: local.id }
      const interactionId = await create(home, INTERACTIONS, input)
      const path = `${INTERACTIONS}?entityId=${entityId}&limit=100`
      const before = (await listItems(request, actor, path)).find((item) => item.id === interactionId)
      expect(before, 'valid reference should be visible').toMatchObject({ authorUserId: local.id, ownerUserId: local.id })

      for (const userId of [...foreign.map((user) => user.id), randomUUID()]) {
        const rejectedCreate = await scopedRequest(request, actor, 'POST', INTERACTIONS, { ...input, [field]: userId })
        const createBody = await readJsonSafe<{ id?: string }>(rejectedCreate)
        if (createBody?.id) await scopedRequest(request, home, 'DELETE', `${INTERACTIONS}?id=${encodeURIComponent(createBody.id)}`, { id: createBody.id })
        expect(rejectedCreate.status(), `create should reject unavailable ${field}`).toBe(400)
        const rejectedUpdate = await scopedRequest(request, actor, 'PUT', INTERACTIONS, {
          id: interactionId, title: `${marker}-rejected`, [field]: userId,
        })
        expect(rejectedUpdate.status(), `update should reject unavailable ${field}`).toBe(400)
      }
      const after = (await listItems(request, actor, path)).find((item) => item.id === interactionId)
      expect(after, 'rejected updates should not change the interaction').toEqual(before)

      const siblingInteractionId = await create(home, INTERACTIONS, { ...input, [field]: sibling.id })
      expect((await listItems(request, actor, path)).find((item) => item.id === siblingInteractionId)?.[field], 'same-tenant cross-organization references remain valid').toBe(sibling.id)
      if (field === 'authorUserId') {
        const ordinaryAttempt = await scopedRequest(request, actor, 'PUT', INTERACTIONS, {
          id: interactionId, title: `${marker}-ordinary-edit`, authorUserId: sibling.id,
        })
        expect(ordinaryAttempt.status(), 'ordinary edit supplying authorUserId should succeed without changing attribution').toBe(200)
        expect((await listItems(request, actor, path)).find((item) => item.id === interactionId)).toMatchObject({
          title: `${marker}-ordinary-edit`, authorUserId: local.id,
        })
        const ordinaryClear = await scopedRequest(request, actor, 'PUT', INTERACTIONS, {
          id: interactionId, authorUserId: null,
        })
        expect(ordinaryClear.status(), 'ordinary edit clearing authorUserId should preserve attribution').toBe(200)
        expect((await listItems(request, actor, path)).find((item) => item.id === interactionId)?.authorUserId).toBe(local.id)
      }
      const updater = field === 'authorUserId' ? home : actor
      const siblingUpdate = await scopedRequest(request, updater, 'PUT', INTERACTIONS, { id: interactionId, [field]: sibling.id })
      expect(siblingUpdate.status(), 'same-tenant users from another organization remain assignable').toBe(200)
      expect((await listItems(request, actor, path)).find((item) => item.id === interactionId)?.[field]).toBe(sibling.id)
      const accepted = await scopedRequest(request, updater, 'PUT', INTERACTIONS, { id: interactionId, [field]: local.id })
      expect(accepted.status(), 'a same-scope user remains assignable').toBe(200)
      expect((await listItems(request, actor, path)).find((item) => item.id === interactionId)?.[field]).toBe(local.id)
      const cleared = await scopedRequest(request, updater, 'PUT', INTERACTIONS, { id: interactionId, [field]: null })
      expect(cleared.status(), 'an optional reference remains clearable').toBe(200)
      const current = (await listItems(request, actor, path)).find((item) => item.id === interactionId)
      expect(current?.[field]).toBeNull()
    })
  })
}

test('TC-CRM-7531: legacy activity create and update reject foreign authors', async ({ request }) => {
  await withFixtures(request, async ({ actor, home, marker, local, sibling, foreign, create }) => {
    const entityId = await create(home, '/api/customers/people', { firstName: 'Scope', lastName: marker, displayName: marker })
    const input = { entityId, activityType: 'note', subject: marker, authorUserId: local.id }
    const interactionId = await create(home, ACTIVITIES, input)
    const path = `${ACTIVITIES}?entityId=${entityId}&pageSize=100`
    const before = (await listItems(request, actor, path)).find((item) => item.id === interactionId)
    expect(before).toMatchObject({ authorUserId: local.id, authorName: local.name, authorEmail: local.email })
    for (const userId of [...foreign.map((user) => user.id), randomUUID()]) {
      const rejectedCreate = await scopedRequest(request, actor, 'POST', ACTIVITIES, { ...input, authorUserId: userId })
      const created = await readJsonSafe<{ id?: string }>(rejectedCreate)
      if (created?.id) await scopedRequest(request, home, 'DELETE', `${ACTIVITIES}?id=${encodeURIComponent(created.id)}`, { id: created.id })
      expect(rejectedCreate.status(), 'legacy create should reject an unavailable author').toBe(400)
      const rejectedUpdate = await scopedRequest(request, actor, 'PUT', ACTIVITIES, {
        id: interactionId, subject: `${marker}-rejected`, authorUserId: userId,
      })
      expect(rejectedUpdate.status(), 'legacy update should reject an unavailable author').toBe(400)
    }
    expect((await listItems(request, actor, path)).find((item) => item.id === interactionId)).toEqual(before)
    const siblingInteractionId = await create(home, ACTIVITIES, { ...input, authorUserId: sibling.id })
    expect((await listItems(request, actor, path)).find((item) => item.id === siblingInteractionId)).toMatchObject({ authorName: sibling.name, authorEmail: sibling.email })
    const ordinaryLegacyUpdate = await scopedRequest(request, actor, 'PUT', ACTIVITIES, {
      id: interactionId, subject: `${marker}-ordinary-legacy`, authorUserId: sibling.id,
    })
    expect(ordinaryLegacyUpdate.status(), 'ordinary legacy updates should succeed while preserving author attribution').toBe(200)
    expect((await listItems(request, actor, path)).find((item) => item.id === interactionId)).toMatchObject({
      subject: `${marker}-ordinary-legacy`, authorUserId: local.id, authorName: local.name,
    })
    const siblingUpdate = await scopedRequest(request, home, 'PUT', ACTIVITIES, { id: interactionId, authorUserId: sibling.id })
    expect(siblingUpdate.status(), 'privileged legacy updates should accept a same-tenant author from another organization').toBe(200)
    expect((await listItems(request, actor, path)).find((item) => item.id === interactionId)).toMatchObject({
      authorUserId: sibling.id, authorName: sibling.name,
    })
    const accepted = await scopedRequest(request, home, 'PUT', ACTIVITIES, { id: interactionId, authorUserId: local.id })
    expect(accepted.status(), 'privileged legacy updates should accept a same-scope author').toBe(200)
    expect((await listItems(request, actor, path)).find((item) => item.id === interactionId)).toMatchObject({
      authorUserId: local.id, authorName: local.name,
    })
  })
})

test('TC-CRM-7531: offboarded authors survive legacy promotion and unchanged updates without becoming assignable', async ({ request }) => {
  await withFixtures(request, async ({ actor, home, marker, local, sibling, create }) => {
    const entityId = await create(home, '/api/customers/people', { firstName: 'History', lastName: marker, displayName: marker })
    const canonicalId = await create(home, INTERACTIONS, { entityId, interactionType: 'note', title: marker, authorUserId: local.id, ownerUserId: local.id })
    const liveId = await create(home, INTERACTIONS, { entityId, interactionType: 'note', title: marker, authorUserId: sibling.id, ownerUserId: sibling.id })
    const legacyIds = [randomUUID(), randomUUID(), randomUUID()]
    try {
      await withClient(async (client) => {
        const offboarded = await client.query(
          'update users set deleted_at = now() where id = $1 and tenant_id = $2 and organization_id = $3 and deleted_at is null returning id',
          [local.id, actor.tenantId, actor.organizationId],
        )
        expect(offboarded.rowCount, 'only the owned historical author should be soft-deleted').toBe(1)
        for (const id of legacyIds) {
          await client.query(
            'insert into customer_activities (id, tenant_id, organization_id, entity_id, activity_type, subject, author_user_id, created_at, updated_at) values ($1, $2, $3, $4, $5, $6, $7, now(), now())',
            [id, actor.tenantId, actor.organizationId, entityId, 'note', marker, local.id],
          )
        }
      })
      const unchanged = await scopedRequest(request, actor, 'PUT', INTERACTIONS, { id: canonicalId, title: `${marker}-edited`, authorUserId: local.id, ownerUserId: local.id })
      expect(unchanged.status(), 'resending historical references should allow an unrelated edit').toBe(200)
      for (const field of ['authorUserId', 'ownerUserId']) {
        const rejected = await scopedRequest(request, actor, 'PUT', INTERACTIONS, { id: liveId, [field]: local.id })
        expect(rejected.status(), 'offboarded users remain unavailable for new assignments').toBe(400)
      }
      for (const [index, path] of [ACTIVITIES, INTERACTIONS].entries()) {
        const id = legacyIds[index]
        const legacyVersion = await withClient(async (client) => {
          const result = await client.query<{ updated_at: Date }>(
            'select updated_at from customer_activities where id = $1 and tenant_id = $2 and organization_id = $3',
            [id, actor.tenantId, actor.organizationId],
          )
          return result.rows[0].updated_at.toISOString()
        })
        const updated = await scopedRequest(request, actor, 'PUT', path, {
          id, authorUserId: local.id, ...(path === ACTIVITIES ? { subject: `${marker}-promoted` } : { title: `${marker}-promoted` }),
        }, legacyVersion)
        expect(updated.status(), 'first edit with the historical row version should succeed through both APIs').toBe(200)
        const stale = await scopedRequest(request, actor, 'PUT', path, {
          id, ...(path === ACTIVITIES ? { subject: 'Stale edit' } : { title: 'Stale edit' }),
        }, legacyVersion)
        expect(stale.status(), 'a second editor using the historical version should receive a conflict').toBe(409)
        expect(await readJsonSafe<{ code: string }>(stale)).toMatchObject({ code: 'optimistic_lock_conflict' })
        const item = (await listItems(request, actor, `${INTERACTIONS}?entityId=${entityId}&limit=100`)).find((row) => row.id === id)
        expect(item, 'promotion must preserve historical attribution').toMatchObject({ authorUserId: local.id, authorName: local.name, authorEmail: local.email, title: `${marker}-promoted` })
        const deleted = await scopedRequest(request, actor, 'DELETE', `${path}?id=${id}`, { id })
        expect(deleted.status(), 'promoted activities remain deletable').toBe(200)
      }
      const deleted = await scopedRequest(request, actor, 'DELETE', `${ACTIVITIES}?id=${legacyIds[2]}`, { id: legacyIds[2] })
      expect(deleted.status(), 'deleting an unpromoted activity should accept its historical author').toBe(200)
    } finally {
      await withClient(async (client) => {
        await client.query('delete from customer_interactions where id = any($1::uuid[]) and tenant_id = $2 and organization_id = $3', [legacyIds, actor.tenantId, actor.organizationId])
        await client.query('delete from customer_activities where id = any($1::uuid[]) and tenant_id = $2 and organization_id = $3', [legacyIds, actor.tenantId, actor.organizationId])
        const restored = await client.query('update users set deleted_at = null where id = $1 and tenant_id = $2 and organization_id = $3', [local.id, actor.tenantId, actor.organizationId])
        expect(restored.rowCount, 'restore the owned user for normal fixture cleanup').toBe(1)
      })
    }
  })
})

for (const entityKind of ['people', 'companies'] as const) {
  test(`TC-CRM-7531: ${entityKind} reads hide foreign profiles on poisoned canonical and historical activity rows`, async ({ request }) => {
    await withFixtures(request, async ({ actor, home, marker, local, sibling, foreign, create }) => {
      const entityId = await create(home, `/api/customers/${entityKind}`, {
        displayName: marker, ...(entityKind === 'people' ? { firstName: 'Scope', lastName: marker } : {}),
      })
      const legacyIds: string[] = []
      const poisonedIds: string[] = []
      const validId = await create(home, ACTIVITIES, { entityId, activityType: 'note', subject: `${marker}-valid`, authorUserId: local.id })
      const siblingId = await create(home, ACTIVITIES, { entityId, activityType: 'note', subject: `${marker}-sibling`, authorUserId: sibling.id })
      const offboarded = { name: `${marker}-offboarded`, email: `${marker}-offboarded@example.com` }
      const offboardedUserId = await create(home, '/api/auth/users', { ...offboarded, password: 'StrongSecret123!', tenantId: actor.tenantId, organizationId: actor.organizationId })
      const offboardedId = await create(home, ACTIVITIES, { entityId, activityType: 'note', subject: `${marker}-history`, authorUserId: offboardedUserId })

      try {
        await withClient(async (client) => {
          const offboardedUser = await client.query<{ id: string; deleted_at: Date | null }>(
            'update users set deleted_at = now() where id = $1 and tenant_id = $2 and organization_id = $3 and deleted_at is null returning id, deleted_at',
            [offboardedUserId, actor.tenantId, actor.organizationId],
          )
          expect(offboardedUser.rowCount, 'exactly the owned author fixture should be soft-deleted').toBe(1)
          expect(offboardedUser.rows[0]?.id).toBe(offboardedUserId)
          expect(offboardedUser.rows[0]?.deleted_at).toBeTruthy()
        })
        for (const user of foreign) {
          const canonicalId = await create(home, ACTIVITIES, { entityId, activityType: 'note', subject: marker, authorUserId: local.id })
          const legacyId = randomUUID()
          legacyIds.push(legacyId)
          poisonedIds.push(canonicalId, legacyId)
          await withClient(async (client) => {
            const updated = await client.query(
              'update customer_interactions set author_user_id = $1, owner_user_id = $1 where id = $2 and tenant_id = $3 and organization_id = $4',
              [user.id, canonicalId, actor.tenantId, actor.organizationId],
            )
            expect(updated.rowCount, 'only the owned canonical fixture should be poisoned').toBe(1)
            await client.query(
              'insert into customer_activities (id, tenant_id, organization_id, entity_id, activity_type, subject, author_user_id, created_at, updated_at) values ($1, $2, $3, $4, $5, $6, $7, now(), now())',
              [legacyId, actor.tenantId, actor.organizationId, entityId, 'note', marker, user.id],
            )
          })
        }
        const canonical = await listItems(request, actor, `${INTERACTIONS}?entityId=${entityId}&limit=100`)
        const activities = await listItems(request, actor, `${ACTIVITIES}?entityId=${entityId}&pageSize=100`)
        const detailResponse = await scopedRequest(request, actor, 'GET', `/api/customers/${entityKind}/${entityId}?include=activities,interactions`)
        expect(detailResponse.status(), 'entity detail should remain readable').toBe(200)
        const detail = await readJsonSafe<{ activities: InteractionItem[]; interactions: InteractionItem[] }>(detailResponse)
        for (const rows of [canonical, activities, detail?.activities ?? [], detail?.interactions ?? []]) {
          expect(rows.find((item) => item.id === validId), 'same-scope profile enrichment remains available').toMatchObject({
            authorName: local.name, authorEmail: local.email,
          })
          expect(rows.find((item) => item.id === siblingId), 'same-tenant cross-organization attribution remains readable').toMatchObject({ authorName: sibling.name, authorEmail: sibling.email })
          expect(rows.find((item) => item.id === offboardedId), 'offboarded authors retain historical attribution').toMatchObject({ authorName: offboarded.name, authorEmail: offboarded.email })
          for (const item of rows.filter((item) => poisonedIds.includes(item.id))) {
            expect(item, `foreign profile on ${item.id} should be unavailable`).toMatchObject({ authorName: null, authorEmail: null })
          }
        }
        for (const id of poisonedIds) {
          expect(activities.some((item) => item.id === id), 'compatibility list should retain every historical item').toBe(true)
          expect(detail?.activities.some((item) => item.id === id), 'entity detail should retain every historical item').toBe(true)
        }
        for (const id of poisonedIds.filter((id) => !legacyIds.includes(id))) {
          expect(canonical.some((item) => item.id === id), 'canonical list should retain poisoned canonical rows').toBe(true)
          expect(detail?.interactions.some((item) => item.id === id), 'detail interactions should retain canonical rows').toBe(true)
        }
      } finally {
        await withClient(async (client) => {
          const restoredUser = await client.query(
            'update users set deleted_at = null where id = $1 and tenant_id = $2 and organization_id = $3',
            [offboardedUserId, actor.tenantId, actor.organizationId],
          )
          expect(restoredUser.rowCount, 'the owned author fixture should remain available for API cleanup').toBe(1)
          await client.query(
            'delete from customer_activities where id = any($1::uuid[]) and tenant_id = $2 and organization_id = $3',
            [legacyIds, actor.tenantId, actor.organizationId],
          )
        })
      }
    })
  })
}

test('TC-CRM-7531: activity-only users can mutate bridged notes only in their organization', async ({ request }) => {
  await withFixtures(request, async ({ actor, home, siblingScope, marker, create }) => {
    const roleId = await create(home, '/api/auth/roles', { name: marker, tenantId: home.tenantId })
    await setRoleAclFeatures(request, actor.token, {
      roleId, features: ['customers.activities.manage'], organizations: [expectId(home.organizationId, 'home organization')],
    })
    const email = `${marker}-writer@example.com`
    const password = `Qa1!${randomUUID()}`
    await create(home, '/api/auth/users', {
      email, password, name: marker, roles: [marker], tenantId: home.tenantId, organizationId: home.organizationId,
    })
    const person = { firstName: 'Activity', lastName: marker, displayName: marker }
    const entityId = await create(home, '/api/customers/people', person)
    const siblingPerson = await create(siblingScope, '/api/customers/people', person)
    const canonical = await create(actor, INTERACTIONS, { entityId, interactionType: 'note', title: marker })
    const privateEmail = await create(actor, INTERACTIONS, {
      entityId, interactionType: 'email', title: marker, body: marker, visibility: 'private',
      status: 'planned', scheduledAt: new Date(Date.now() + 86400000).toISOString(),
    })
    const siblingNote = await create(siblingScope, ACTIVITIES, {
      entityId: siblingPerson, activityType: 'note', subject: marker,
    })

    await withCredentialIsolatedRequest(async (isolated) => {
      const writer = { token: await getAuthToken(isolated, email, password) }
      const write = (method: 'POST' | 'PUT' | 'DELETE', data: Record<string, unknown>) =>
        scopedRequest(isolated, writer, method, ACTIVITIES, data)
      for (const activityType of ['task', marker]) {
        const response = await write('POST', { entityId, activityType, subject: marker })
        expect(response.status()).toBe(400)
        expect(await readJsonSafe(response)).toMatchObject({ code: 'activity_type_unavailable' })
      }
      for (const method of ['PUT', 'DELETE'] as const) {
        const changes = method === 'PUT' ? { subject: 'Edited' } : {}
        expect((await write(method, { id: canonical, ...changes })).status()).toBe(403)
        expect((await write(method, { id: privateEmail, ...changes })).status()).toBe(404)
        expect([403, 404]).toContain((await write(method, { id: siblingNote, ...changes })).status())
      }
      const bridged = await create(writer, ACTIVITIES, { entityId, activityType: 'note', subject: marker })
      expect((await write('PUT', { id: bridged, subject: 'Edited' })).status()).toBe(200)
      expect((await write('DELETE', { id: bridged })).status()).toBe(200)
    })
  })
})
