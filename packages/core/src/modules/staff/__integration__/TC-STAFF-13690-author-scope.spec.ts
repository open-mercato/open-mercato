import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { expectId, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

type Scope = {
  token: string
  tenantId?: string
  organizationId?: string
  userId?: string
}

type CreatedRecord = {
  path: string
  id: string
  scope: Scope
}

type UserFixture = {
  id: string
  name: string
  email: string
}

type ResourceConfig = {
  kind: 'activity' | 'comment'
  path: string
  authorField: 'authorUserId' | 'author_user_id'
  buildCreate: (entityId: string, text: string, authorUserId?: string) => Record<string, unknown>
  buildUpdate: (id: string, text: string, authorUserId?: string) => Record<string, unknown>
}

const RESOURCES: readonly ResourceConfig[] = [
  {
    kind: 'activity',
    path: '/api/staff/activities',
    authorField: 'authorUserId',
    buildCreate: (entityId, text, authorUserId) => ({
      entityId,
      activityType: 'note',
      subject: text,
      body: text,
      ...(authorUserId !== undefined ? { authorUserId } : {}),
    }),
    buildUpdate: (id, text, authorUserId) => ({
      id,
      subject: text,
      body: text,
      ...(authorUserId !== undefined ? { authorUserId } : {}),
    }),
  },
  {
    kind: 'comment',
    path: '/api/staff/comments',
    authorField: 'author_user_id',
    buildCreate: (entityId, text, authorUserId) => ({
      entityId,
      body: text,
      ...(authorUserId !== undefined ? { authorUserId } : {}),
    }),
    buildUpdate: (id, text, authorUserId) => ({
      id,
      body: text,
      ...(authorUserId !== undefined ? { authorUserId } : {}),
    }),
  },
]

function scopedRequest(
  request: APIRequestContext,
  scope: Scope,
  method: string,
  path: string,
  data?: unknown,
) {
  const cookies = [
    scope.tenantId ? `om_selected_tenant=${scope.tenantId}` : null,
    scope.organizationId ? `om_selected_org=${scope.organizationId}` : null,
  ].filter((value): value is string => value !== null)

  return apiRequest(request, method, path, {
    token: scope.token,
    data,
    ...(cookies.length ? { headers: { Cookie: cookies.join('; ') } } : {}),
  })
}

async function listRecords(
  request: APIRequestContext,
  scope: Scope,
  path: string,
  memberId: string,
): Promise<Array<Record<string, unknown>>> {
  const response = await scopedRequest(
    request,
    scope,
    'GET',
    `${path}?entityId=${encodeURIComponent(memberId)}&pageSize=100`,
  )
  expect(response.status(), `GET ${path} should return 200`).toBe(200)
  const payload = await readJsonSafe<{ items?: Array<Record<string, unknown>> }>(response)
  expect(Array.isArray(payload?.items), `GET ${path} should return an items array`).toBe(true)
  return payload?.items ?? []
}

type AuthorScopeFixtures = {
  marker: string
  actor: Scope
  home: Scope
  memberId: string
  localUser: UserFixture
  siblingUser: UserFixture
  foreignUser: UserFixture
  offboardedUser: UserFixture
  trackRecord: (scope: Scope, path: string, id: string) => void
}

async function withFixtures(
  request: APIRequestContext,
  run: (fixtures: AuthorScopeFixtures) => Promise<void>,
) {
  const superadminToken = await getAuthToken(request, 'superadmin')
  const actorToken = await getAuthToken(request, 'admin')
  const actorScope = getTokenScope(actorToken)
  const homeTenantId = expectId(actorScope.tenantId, 'actor tenant id')
  const homeOrganizationId = expectId(actorScope.organizationId, 'actor organization id')
  const actorUserId = expectId(actorScope.userId, 'actor user id')

  const root: Scope = { token: superadminToken }
  const home: Scope = {
    token: superadminToken,
    tenantId: homeTenantId,
    organizationId: homeOrganizationId,
  }
  const actor: Scope = {
    token: actorToken,
    tenantId: homeTenantId,
    organizationId: homeOrganizationId,
    userId: actorUserId,
  }

  const marker = `tc13690-${randomUUID()}`
  const records: CreatedRecord[] = []
  const trackRecord = (scope: Scope, path: string, id: string) => {
    records.push({ path, id, scope })
  }

  const createFixture = async (
    scope: Scope,
    path: string,
    input: Record<string, unknown>,
  ): Promise<string> => {
    const response = await scopedRequest(request, scope, 'POST', path, input)
    const body = await readJsonSafe<{ id?: string }>(response)
    if (typeof body?.id === 'string') trackRecord(scope, path, body.id)
    expect(response.status(), `POST ${path} should create fixture`).toBe(201)
    return expectId(body?.id, `${path} fixture id`)
  }

  const createUser = async (scope: Scope, suffix: string): Promise<UserFixture> => {
    const name = `${marker}-${suffix}`
    const email = `${name}@example.com`
    const id = await createFixture(scope, '/api/auth/users', {
      name,
      email,
      password: 'StrongSecret123!',
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
    })
    return { id, name, email }
  }

  try {
    const foreignTenantId = await createFixture(root, '/api/directory/tenants', {
      name: `${marker}-tenant`,
    })
    const siblingOrganizationId = await createFixture(root, '/api/directory/organizations', {
      name: `${marker}-sibling`,
      tenantId: homeTenantId,
    })
    const foreignOrganizationId = await createFixture(root, '/api/directory/organizations', {
      name: `${marker}-foreign`,
      tenantId: foreignTenantId,
    })

    const siblingScope: Scope = {
      token: superadminToken,
      tenantId: homeTenantId,
      organizationId: siblingOrganizationId,
    }
    const foreignScope: Scope = {
      token: superadminToken,
      tenantId: foreignTenantId,
      organizationId: foreignOrganizationId,
    }

    const localUser = await createUser(home, 'local')
    const siblingUser = await createUser(siblingScope, 'sibling')
    const foreignUser = await createUser(foreignScope, 'foreign')
    const offboardedUser = await createUser(home, 'offboarded')

    const memberId = await createFixture(home, '/api/staff/team-members', {
      displayName: `${marker}-member`,
    })

    await run({
      marker,
      actor,
      home,
      memberId,
      localUser,
      siblingUser,
      foreignUser,
      offboardedUser,
      trackRecord,
    })
  } finally {
    const cleanupErrors: string[] = []
    for (const record of [...records].reverse()) {
      try {
        const response = await scopedRequest(
          request,
          record.scope,
          'DELETE',
          `${record.path}?id=${encodeURIComponent(record.id)}`,
          { id: record.id },
        )
        if (response.status() !== 200 && response.status() !== 404) {
          cleanupErrors.push(`${record.path} (${record.id}): ${response.status()}`)
        }
      } catch {
        cleanupErrors.push(`${record.path} (${record.id}): transport failure`)
      }
    }
    expect(cleanupErrors, 'all created fixtures should be cleaned up').toEqual([])
  }
}

test.describe('TC-STAFF-13690: Staff activity & comment authorUserId tenant scope', () => {
  for (const resource of RESOURCES) {
    test(`enforces authorUserId tenant scope on ${resource.kind} create and update`, async ({ request }) => {
      await withFixtures(request, async (fixtures) => {
        const {
          marker,
          actor,
          home,
          memberId,
          localUser,
          siblingUser,
          foreignUser,
          offboardedUser,
          trackRecord,
        } = fixtures

        // 1. Super-admin create accepts same-tenant users (same org and sibling org)
        const localCreateText = `${marker}-local-initial`
        const localCreateRes = await scopedRequest(
          request,
          home,
          'POST',
          resource.path,
          resource.buildCreate(memberId, localCreateText, localUser.id),
        )
        const localCreateBody = await readJsonSafe<{ id?: string; authorUserId?: string | null }>(localCreateRes)
        if (typeof localCreateBody?.id === 'string') trackRecord(home, resource.path, localCreateBody.id)
        expect(localCreateRes.status(), `${resource.kind} create with same-org author should return 201`).toBe(201)
        const localRecordId = expectId(localCreateBody?.id, `${resource.kind} local record id`)
        expect(localCreateBody?.authorUserId).toBe(localUser.id)

        const siblingCreateText = `${marker}-sibling-initial`
        const siblingCreateRes = await scopedRequest(
          request,
          home,
          'POST',
          resource.path,
          resource.buildCreate(memberId, siblingCreateText, siblingUser.id),
        )
        const siblingCreateBody = await readJsonSafe<{ id?: string; authorUserId?: string | null }>(siblingCreateRes)
        if (typeof siblingCreateBody?.id === 'string') trackRecord(home, resource.path, siblingCreateBody.id)
        expect(
          siblingCreateRes.status(),
          `${resource.kind} create with same-tenant sibling-org author should return 201`,
        ).toBe(201)
        const siblingRecordId = expectId(siblingCreateBody?.id, `${resource.kind} sibling record id`)
        expect(siblingCreateBody?.authorUserId).toBe(siblingUser.id)

        // 2. Create a record attributed to a user who will then be soft-deleted
        const historicalCreateText = `${marker}-historical-initial`
        const historicalCreateRes = await scopedRequest(
          request,
          home,
          'POST',
          resource.path,
          resource.buildCreate(memberId, historicalCreateText, offboardedUser.id),
        )
        const historicalCreateBody = await readJsonSafe<{ id?: string; authorUserId?: string | null }>(historicalCreateRes)
        if (typeof historicalCreateBody?.id === 'string') trackRecord(home, resource.path, historicalCreateBody.id)
        expect(historicalCreateRes.status(), `${resource.kind} create with live author before offboarding should return 201`).toBe(201)
        const historicalRecordId = expectId(historicalCreateBody?.id, `${resource.kind} historical record id`)
        expect(historicalCreateBody?.authorUserId).toBe(offboardedUser.id)

        const offboardRes = await scopedRequest(
          request,
          home,
          'DELETE',
          `/api/auth/users?id=${encodeURIComponent(offboardedUser.id)}`,
          { id: offboardedUser.id },
        )
        expect(offboardRes.status(), 'soft-deleting offboarded fixture user should return 200').toBe(200)

        const initialItems = await listRecords(request, actor, resource.path, memberId)
        expect(initialItems.find((item) => item.id === localRecordId)?.[resource.authorField]).toBe(localUser.id)
        expect(initialItems.find((item) => item.id === siblingRecordId)?.[resource.authorField]).toBe(siblingUser.id)
        expect(initialItems.find((item) => item.id === historicalRecordId)?.[resource.authorField]).toBe(offboardedUser.id)

        // 3. Super-admin create rejects out-of-scope, soft-deleted, and nonexistent authors with 400 and persists nothing
        const rejectedTargets = [
          { label: 'foreign-tenant user', id: foreignUser.id },
          { label: 'soft-deleted user', id: offboardedUser.id },
          { label: 'nonexistent user', id: randomUUID() },
        ]
        for (const target of rejectedTargets) {
          const rejectedText = `${marker}-rejected-create-${target.label}`
          const rejectedCreateRes = await scopedRequest(
            request,
            home,
            'POST',
            resource.path,
            resource.buildCreate(memberId, rejectedText, target.id),
          )
          const rejectedCreateBody = await readJsonSafe<{ id?: string; error?: string }>(rejectedCreateRes)
          if (typeof rejectedCreateBody?.id === 'string') trackRecord(home, resource.path, rejectedCreateBody.id)
          expect(
            rejectedCreateRes.status(),
            `${resource.kind} create with ${target.label} should return 400`,
          ).toBe(400)
          expect(typeof rejectedCreateBody?.error === 'string' && rejectedCreateBody.error.length > 0).toBe(true)
        }

        const itemsAfterRejectedCreates = await listRecords(request, actor, resource.path, memberId)
        expect(
          itemsAfterRejectedCreates.length,
          `rejected ${resource.kind} creates must not persist new records`,
        ).toBe(initialItems.length)

        // 4. Non-super-admin create keeps ignoring supplied authorUserId and attributes to the caller
        const nonSuperAdminText = `${marker}-non-superadmin-create`
        const nonSuperAdminRes = await scopedRequest(
          request,
          actor,
          'POST',
          resource.path,
          resource.buildCreate(memberId, nonSuperAdminText, foreignUser.id),
        )
        const nonSuperAdminBody = await readJsonSafe<{ id?: string; authorUserId?: string | null }>(nonSuperAdminRes)
        if (typeof nonSuperAdminBody?.id === 'string') trackRecord(home, resource.path, nonSuperAdminBody.id)
        expect(
          nonSuperAdminRes.status(),
          `non-super-admin ${resource.kind} create should ignore supplied authorUserId and return 201`,
        ).toBe(201)
        const nonSuperAdminRecordId = expectId(nonSuperAdminBody?.id, `${resource.kind} non-super-admin record id`)
        expect(nonSuperAdminBody?.authorUserId).toBe(actor.userId)
        const nonSuperAdminListed = (await listRecords(request, actor, resource.path, memberId)).find(
          (item) => item.id === nonSuperAdminRecordId,
        )
        expect(nonSuperAdminListed?.[resource.authorField]).toBe(actor.userId)

        // 5. Update rejects out-of-scope, soft-deleted, and nonexistent authors with 400 and leaves record unchanged
        const beforeRejectedUpdate = (await listRecords(request, actor, resource.path, memberId)).find(
          (item) => item.id === localRecordId,
        )
        expect(beforeRejectedUpdate, 'local record should exist before rejected update checks').toBeTruthy()

        for (const caller of [
          { label: 'super-admin', scope: home },
          { label: 'non-super-admin', scope: actor },
        ]) {
          for (const target of rejectedTargets) {
            const rejectedUpdateRes = await scopedRequest(
              request,
              caller.scope,
              'PUT',
              resource.path,
              resource.buildUpdate(localRecordId, `${marker}-mutated-${caller.label}`, target.id),
            )
            const rejectedUpdateBody = await readJsonSafe<{ error?: string }>(rejectedUpdateRes)
            expect(
              rejectedUpdateRes.status(),
              `${caller.label} ${resource.kind} update with ${target.label} should return 400`,
            ).toBe(400)
            expect(typeof rejectedUpdateBody?.error === 'string' && rejectedUpdateBody.error.length > 0).toBe(true)
          }
        }

        const afterRejectedUpdate = (await listRecords(request, actor, resource.path, memberId)).find(
          (item) => item.id === localRecordId,
        )
        expect(afterRejectedUpdate?.[resource.authorField], 'rejected update must not change authorUserId').toBe(
          localUser.id,
        )
        expect(afterRejectedUpdate?.body, 'rejected update must not change body').toBe(localCreateText)
        if (resource.kind === 'activity') {
          expect(afterRejectedUpdate?.subject, 'rejected activity update must not change subject').toBe(localCreateText)
        }

        // 6. Update accepts same-tenant reassignment (sibling org and home org)
        const reassignedSiblingText = `${marker}-reassigned-sibling`
        const siblingUpdateRes = await scopedRequest(
          request,
          home,
          'PUT',
          resource.path,
          resource.buildUpdate(localRecordId, reassignedSiblingText, siblingUser.id),
        )
        expect(
          siblingUpdateRes.status(),
          `${resource.kind} update to same-tenant sibling-org author should return 200`,
        ).toBe(200)
        const afterSiblingUpdate = (await listRecords(request, actor, resource.path, memberId)).find(
          (item) => item.id === localRecordId,
        )
        expect(afterSiblingUpdate?.[resource.authorField]).toBe(siblingUser.id)
        expect(afterSiblingUpdate?.body).toBe(reassignedSiblingText)

        const reassignedLocalText = `${marker}-reassigned-local`
        const localUpdateRes = await scopedRequest(
          request,
          home,
          'PUT',
          resource.path,
          resource.buildUpdate(localRecordId, reassignedLocalText, localUser.id),
        )
        expect(
          localUpdateRes.status(),
          `${resource.kind} update back to same-org author should return 200`,
        ).toBe(200)
        const afterLocalUpdate = (await listRecords(request, actor, resource.path, memberId)).find(
          (item) => item.id === localRecordId,
        )
        expect(afterLocalUpdate?.[resource.authorField]).toBe(localUser.id)
        expect(afterLocalUpdate?.body).toBe(reassignedLocalText)

        // 7. Update preserves unchanged historical (soft-deleted) author when authorUserId is omitted or unchanged
        const historicalEditOmittedText = `${marker}-historical-edit-omitted`
        const omittedAuthorRes = await scopedRequest(
          request,
          home,
          'PUT',
          resource.path,
          resource.buildUpdate(historicalRecordId, historicalEditOmittedText),
        )
        expect(
          omittedAuthorRes.status(),
          `${resource.kind} update omitting unchanged soft-deleted author should return 200`,
        ).toBe(200)

        const historicalEditSameText = `${marker}-historical-edit-same`
        const sameAuthorRes = await scopedRequest(
          request,
          home,
          'PUT',
          resource.path,
          resource.buildUpdate(historicalRecordId, historicalEditSameText, offboardedUser.id),
        )
        expect(
          sameAuthorRes.status(),
          `${resource.kind} update resending unchanged soft-deleted author should return 200`,
        ).toBe(200)
        const afterHistoricalUpdate = (await listRecords(request, actor, resource.path, memberId)).find(
          (item) => item.id === historicalRecordId,
        )
        expect(afterHistoricalUpdate?.[resource.authorField]).toBe(offboardedUser.id)
        expect(afterHistoricalUpdate?.body).toBe(historicalEditSameText)
      })
    })
  }
})
