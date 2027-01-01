import { randomBytes, randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  deleteMessageAccessTokenIfExists,
  readMessageAccessTokenUseCount,
  seedMessageAccessToken,
} from './helpers'

export const integrationMeta = {
  dependsOnModules: ['auth', 'directory', 'customers', 'messages'],
}

/**
 * TC-API-MSG-TOKEN-ORG-SCOPE: Authorized organization scope enforcement in GET /api/messages/token/[token]
 *
 * Verifies:
 * 1. Cross-org recipient (home Org A, role restricted to Org B) never receives object
 *    snapshots for a message in Org A (even though home `auth.orgId` is Org A), receives
 *    snapshots for an authorized message in Org B, and receives `snapshot: null` when
 *    sending an unauthorized or stale `om_selected_org` cookie (`selectionRejected`).
 * 2. Action-required (`requiresAuth: true`) tokens reject cross-org, explicitly-empty,
 *    and `selectionRejected` callers with `403` before consuming the token (`use_count = 0`),
 *    while allowing authorized recipients (`200` + `use_count = 1`).
 * 3. Org hierarchy descendant expansion authorizes a message in `orgChild` when the
 *    recipient's authorized scope covers `orgParent`.
 * 4. Multi-org recipient (granted Org A + Org B, home Org A) selecting Org B via
 *    `om_selected_org` receives `snapshot: null` for a message in Org A and receives the
 *    snapshot when selecting Org A.
 * 5. Recipient with explicitly empty organization scope (`organizations: []`, home Org A)
 *    fails closed and receives `snapshot: null` even for a message in their home Org A.
 * 6. Non-superadmin callers with mixed unrestricted (`messages.view`) + org-restricted
 *    (`customers.people.view` in Org B only) roles never receive `customers.people.view`
 *    snapshots on a tenant-wide (`organization_id = null`) message under `om_selected_org=__all__`.
 * 7. Superadmin with `__all__` or with no org cookie receives snapshots for messages in Org B
 *    and for tenant-wide (`organization_id = null`) messages, while narrowing to Org A or
 *    sending a nonexistent org cookie withholds the snapshot.
 * 8. Unauthenticated requests to a non-action token (`requiresAuth: false`) still return
 *    200 with the message payload and `snapshot: null`.
 */

const BASE_URL = process.env.BASE_URL?.trim() || 'http://localhost:3000'
const ALL_ORGS = '__all__'

type TokenResponseBody = {
  id?: string
  subject?: string
  error?: string
  requiresAuth?: boolean
  recipientUserId?: string
  objects?: Array<{
    id?: string
    entityId?: string
    snapshot?: Record<string, unknown> | null
  }>
}

type Cleanup = {
  superadminToken: string | null
  tenantId: string | null
  tokens: string[]
  messages: Array<{ id: string; organizationId: string | null; hardDeleteInDb?: boolean }>
  people: Array<{ id: string; organizationId: string }>
  userIds: string[]
  roleIds: string[]
  organizationIds: string[]
}

function createCleanup(): Cleanup {
  return {
    superadminToken: null,
    tenantId: null,
    tokens: [],
    messages: [],
    people: [],
    userIds: [],
    roleIds: [],
    organizationIds: [],
  }
}

function tenantOrgCookieHeaders(tenantId: string, organizationId: string | null): Record<string, string> {
  const orgCookie = organizationId ? `om_selected_org=${organizationId}` : `om_selected_org=${ALL_ORGS}`
  return { Cookie: `om_selected_tenant=${tenantId}; ${orgCookie}` }
}

async function createPersonInOrg(
  request: APIRequestContext,
  superadminToken: string,
  tenantId: string,
  organizationId: string,
  stamp: string,
  cleanup: Cleanup,
): Promise<string> {
  const response = await apiRequest(request, 'POST', '/api/customers/people', {
    token: superadminToken,
    headers: tenantOrgCookieHeaders(tenantId, organizationId),
    data: {
      firstName: 'TokenScope',
      lastName: stamp,
      displayName: `TokenScope ${stamp}`,
    },
  })
  expect(response.status(), `POST /api/customers/people in ${organizationId} should succeed`).toBe(201)
  const body = await readJsonSafe<{ id?: string; entityId?: string }>(response)
  const id = expectId(body?.id ?? body?.entityId, 'created person id')
  cleanup.people.push({ id, organizationId })
  return id
}

async function createMessageWithObjectSnapshot(
  request: APIRequestContext,
  superadminToken: string,
  cleanup: Cleanup,
  input: {
    tenantId: string
    organizationId: string
    recipientUserId: string
    personId: string
    subject: string
    snapshot: Record<string, unknown>
    actionRequired?: boolean
    nullOrganizationAfterCreate?: boolean
    hardDeleteInDb?: boolean
  },
): Promise<string> {
  const response = await apiRequest(request, 'POST', '/api/messages', {
    token: superadminToken,
    headers: tenantOrgCookieHeaders(input.tenantId, input.organizationId),
    data: {
      type: 'messages.defaultWithObjects',
      visibility: 'internal',
      sendViaEmail: false,
      subject: input.subject,
      body: `Body for ${input.subject}`,
      recipients: [{ userId: input.recipientUserId, type: 'to' }],
      objects: [
        {
          entityModule: 'customers',
          entityType: 'person',
          entityId: input.personId,
        },
      ],
    },
  })
  expect(response.status(), await response.text()).toBe(201)
  const body = await readJsonSafe<{ id?: string }>(response)
  const messageId = expectId(body?.id, 'created message id')
  cleanup.messages.push({
    id: messageId,
    organizationId: input.nullOrganizationAfterCreate ? null : input.organizationId,
    hardDeleteInDb: input.hardDeleteInDb || input.nullOrganizationAfterCreate,
  })

  await withClient(async (client) => {
    await client.query(
      `update message_objects set entity_snapshot = $1::jsonb, action_required = $4 where message_id = $2 and entity_id = $3`,
      [JSON.stringify(input.snapshot), messageId, input.personId, input.actionRequired === true],
    )
    if (input.nullOrganizationAfterCreate) {
      await client.query(`update messages set organization_id = null where id = $1`, [messageId])
    }
  })

  return messageId
}

async function createUserWithRoles(
  request: APIRequestContext,
  superadminToken: string,
  cleanup: Cleanup,
  input: { label: string; homeOrganizationId: string; roleIds: string[] },
): Promise<{ userId: string; token: string }> {
  const stamp = randomUUID().slice(0, 8)
  const email = `tc-msg-token-scope-${input.label}-${stamp}@example.com`
  const password = `Aa1!${randomBytes(16).toString('hex')}`
  const userId = await createUserFixture(request, superadminToken, {
    email,
    password,
    organizationId: input.homeOrganizationId,
    roles: input.roleIds,
  })
  cleanup.userIds.push(userId)
  const token = await withCredentialIsolatedRequest((isolated) => getAuthToken(isolated, email, password))
  return { userId, token }
}

async function fetchTokenEndpoint(
  rawToken: string,
  options?: { bearerToken?: string; cookie?: string },
): Promise<{ status: number; body: TokenResponseBody | null }> {
  return withCredentialIsolatedRequest(async (isolated) => {
    const headers: Record<string, string> = {}
    if (options?.bearerToken) {
      headers.Authorization = `Bearer ${options.bearerToken}`
    }
    if (options?.cookie) {
      headers.Cookie = options.cookie
    }
    const response = await isolated.get(`${BASE_URL}/api/messages/token/${encodeURIComponent(rawToken)}`, { headers })
    const body = await readJsonSafe<TokenResponseBody>(response)
    return { status: response.status(), body }
  })
}

async function runCleanup(request: APIRequestContext, cleanup: Cleanup): Promise<void> {
  for (const token of cleanup.tokens) {
    await deleteMessageAccessTokenIfExists(token, { baseUrl: BASE_URL })
  }
  if (cleanup.messages.length > 0) {
    const dbDeleteMessageIds = cleanup.messages
      .filter((entry) => entry.hardDeleteInDb || entry.organizationId === null)
      .map((entry) => entry.id)
    if (dbDeleteMessageIds.length > 0) {
      await withClient(async (client) => {
        await client.query('delete from message_objects where message_id = any($1::uuid[])', [dbDeleteMessageIds])
        await client.query('delete from message_recipients where message_id = any($1::uuid[])', [dbDeleteMessageIds])
        await client.query('delete from messages where id = any($1::uuid[])', [dbDeleteMessageIds])
      }).catch(() => undefined)
    }
    for (const msg of cleanup.messages) {
      if (!msg.hardDeleteInDb && msg.organizationId !== null && cleanup.superadminToken && cleanup.tenantId) {
        await apiRequest(request, 'DELETE', `/api/messages/${encodeURIComponent(msg.id)}`, {
          token: cleanup.superadminToken,
          headers: tenantOrgCookieHeaders(cleanup.tenantId, msg.organizationId),
        }).catch(() => undefined)
      }
    }
  }
  for (const person of cleanup.people) {
    if (cleanup.superadminToken && cleanup.tenantId) {
      await apiRequest(request, 'DELETE', `/api/customers/people?id=${encodeURIComponent(person.id)}`, {
        token: cleanup.superadminToken,
        headers: tenantOrgCookieHeaders(cleanup.tenantId, person.organizationId),
      }).catch(() => undefined)
    }
  }
  for (const userId of cleanup.userIds) {
    await deleteUserIfExists(request, cleanup.superadminToken, userId)
  }
  for (const roleId of cleanup.roleIds) {
    await deleteRoleIfExists(request, cleanup.superadminToken, roleId)
  }
  for (const orgId of [...cleanup.organizationIds].reverse()) {
    await deleteOrganizationIfExists(request, cleanup.superadminToken, orgId)
  }
}

test.describe('TC-API-MSG-TOKEN-ORG-SCOPE: Message token authorized org scope', () => {
  test('enforces authorized organization scope for object snapshots and action-required tokens while preserving public non-action token access', async ({
    request,
  }) => {
    const cleanup = createCleanup()
    const stamp = randomUUID().slice(0, 8)

    try {
      const superadminToken = await getAuthToken(request, 'superadmin')
      const superadminScope = getTokenScope(superadminToken)
      const tenantId = superadminScope.tenantId

      cleanup.superadminToken = superadminToken
      cleanup.tenantId = tenantId

      const orgA = await createOrganizationFixture(request, superadminToken, {
        name: `MsgTokenScope Org A ${stamp}`,
        tenantId,
      })
      cleanup.organizationIds.push(orgA)

      const orgB = await createOrganizationFixture(request, superadminToken, {
        name: `MsgTokenScope Org B ${stamp}`,
        tenantId,
      })
      cleanup.organizationIds.push(orgB)

      const orgBChild = await createOrganizationFixture(request, superadminToken, {
        name: `MsgTokenScope Org B Child ${stamp}`,
        tenantId,
        parentId: orgB,
      })
      cleanup.organizationIds.push(orgBChild)

      const roleOrgBOnly = await createRoleFixture(request, superadminToken, {
        name: `msg_tok_orgb_${stamp}`,
        tenantId,
      })
      cleanup.roleIds.push(roleOrgBOnly)
      await setRoleAclFeatures(request, superadminToken, {
        roleId: roleOrgBOnly,
        features: ['messages.view', 'customers.people.view'],
        organizations: [orgB],
      })

      const roleBothOrgs = await createRoleFixture(request, superadminToken, {
        name: `msg_tok_both_${stamp}`,
        tenantId,
      })
      cleanup.roleIds.push(roleBothOrgs)
      await setRoleAclFeatures(request, superadminToken, {
        roleId: roleBothOrgs,
        features: ['messages.view', 'customers.people.view'],
        organizations: [orgA, orgB],
      })

      const roleEmptyScope = await createRoleFixture(request, superadminToken, {
        name: `msg_tok_empty_${stamp}`,
        tenantId,
      })
      cleanup.roleIds.push(roleEmptyScope)
      await setRoleAclFeatures(request, superadminToken, {
        roleId: roleEmptyScope,
        features: ['messages.view', 'customers.people.view'],
        organizations: [],
      })

      const roleAllOrgsMessagesOnly = await createRoleFixture(request, superadminToken, {
        name: `msg_tok_all_msg_${stamp}`,
        tenantId,
      })
      cleanup.roleIds.push(roleAllOrgsMessagesOnly)
      await setRoleAclFeatures(request, superadminToken, {
        roleId: roleAllOrgsMessagesOnly,
        features: ['messages.view'],
        organizations: null,
      })

      const crossOrgUser = await createUserWithRoles(request, superadminToken, cleanup, {
        label: 'cross-org',
        homeOrganizationId: orgA,
        roleIds: [roleOrgBOnly],
      })
      const multiOrgUser = await createUserWithRoles(request, superadminToken, cleanup, {
        label: 'multi-org',
        homeOrganizationId: orgA,
        roleIds: [roleBothOrgs],
      })
      const emptyScopeUser = await createUserWithRoles(request, superadminToken, cleanup, {
        label: 'empty-scope',
        homeOrganizationId: orgA,
        roleIds: [roleEmptyScope],
      })
      const mixedTenantWideUser = await createUserWithRoles(request, superadminToken, cleanup, {
        label: 'mixed-tenant-wide',
        homeOrganizationId: orgA,
        roleIds: [roleAllOrgsMessagesOnly, roleOrgBOnly],
      })

      const personA = await createPersonInOrg(request, superadminToken, tenantId, orgA, `A-${stamp}`, cleanup)
      const personB = await createPersonInOrg(request, superadminToken, tenantId, orgB, `B-${stamp}`, cleanup)
      const personBChild = await createPersonInOrg(request, superadminToken, tenantId, orgBChild, `BC-${stamp}`, cleanup)

      const snapshotA = { label: `org-a-confidential-${stamp}` }
      const snapshotB = { label: `org-b-confidential-${stamp}` }
      const snapshotBChild = { label: `org-b-child-confidential-${stamp}` }
      const snapshotNullOrg = { label: `tenant-wide-confidential-${stamp}` }
      const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000)

      // 1. Cross-org recipient (home Org A, role restricted to Org B + descendant Org B Child)
      const msgCrossOrgA = await createMessageWithObjectSnapshot(request, superadminToken, cleanup, {
        tenantId,
        organizationId: orgA,
        recipientUserId: crossOrgUser.userId,
        personId: personA,
        subject: `Cross-org Org A ${stamp}`,
        snapshot: snapshotA,
      })
      const msgCrossOrgB = await createMessageWithObjectSnapshot(request, superadminToken, cleanup, {
        tenantId,
        organizationId: orgB,
        recipientUserId: crossOrgUser.userId,
        personId: personB,
        subject: `Cross-org Org B ${stamp}`,
        snapshot: snapshotB,
      })
      const msgCrossOrgBChild = await createMessageWithObjectSnapshot(request, superadminToken, cleanup, {
        tenantId,
        organizationId: orgBChild,
        recipientUserId: crossOrgUser.userId,
        personId: personBChild,
        subject: `Cross-org Org B Child ${stamp}`,
        snapshot: snapshotBChild,
      })

      const tokenCrossOrgA = `tc-msg-scope-cross-a-${stamp}-${randomUUID().slice(0, 8)}`
      const tokenCrossOrgB = `tc-msg-scope-cross-b-${stamp}-${randomUUID().slice(0, 8)}`
      const tokenCrossOrgBChild = `tc-msg-scope-cross-bc-${stamp}-${randomUUID().slice(0, 8)}`
      cleanup.tokens.push(tokenCrossOrgA, tokenCrossOrgB, tokenCrossOrgBChild)
      await seedMessageAccessToken({
        messageId: msgCrossOrgA,
        recipientUserId: crossOrgUser.userId,
        token: tokenCrossOrgA,
        expiresAt,
        baseUrl: BASE_URL,
      })
      await seedMessageAccessToken({
        messageId: msgCrossOrgB,
        recipientUserId: crossOrgUser.userId,
        token: tokenCrossOrgB,
        expiresAt,
        baseUrl: BASE_URL,
      })
      await seedMessageAccessToken({
        messageId: msgCrossOrgBChild,
        recipientUserId: crossOrgUser.userId,
        token: tokenCrossOrgBChild,
        expiresAt,
        baseUrl: BASE_URL,
      })

      // Unauthenticated public non-action token access still returns 200 with snapshot: null
      const unauthResult = await fetchTokenEndpoint(tokenCrossOrgA)
      expect(unauthResult.status).toBe(200)
      expect(unauthResult.body?.id).toBe(msgCrossOrgA)
      expect(unauthResult.body?.requiresAuth).toBe(false)
      expect(unauthResult.body?.objects?.[0]?.snapshot).toBeNull()

      // Cross-org caller accessing Org A message (even though home auth.orgId === orgA) -> snapshot withheld
      const crossOrgAResult = await fetchTokenEndpoint(tokenCrossOrgA, {
        bearerToken: crossOrgUser.token,
      })
      expect(crossOrgAResult.status).toBe(200)
      expect(crossOrgAResult.body?.objects?.[0]?.snapshot).toBeNull()

      // Cross-org caller accessing authorized Org B message -> snapshot returned
      const crossOrgBResult = await fetchTokenEndpoint(tokenCrossOrgB, {
        bearerToken: crossOrgUser.token,
      })
      expect(crossOrgBResult.status).toBe(200)
      expect(crossOrgBResult.body?.objects?.[0]?.snapshot).toEqual(snapshotB)

      // Parent -> child descendant organization expansion authorizes Org B Child message
      const crossOrgBChildResult = await fetchTokenEndpoint(tokenCrossOrgBChild, {
        bearerToken: crossOrgUser.token,
        cookie: `om_selected_org=${orgB}`,
      })
      expect(crossOrgBChildResult.status).toBe(200)
      expect(crossOrgBChildResult.body?.objects?.[0]?.snapshot).toEqual(snapshotBChild)

      // Cross-org caller with unauthorized om_selected_org=orgA -> selectionRejected -> snapshot withheld
      const crossOrgBRejected = await fetchTokenEndpoint(tokenCrossOrgB, {
        bearerToken: crossOrgUser.token,
        cookie: `om_selected_org=${orgA}`,
      })
      expect(crossOrgBRejected.status).toBe(200)
      expect(crossOrgBRejected.body?.objects?.[0]?.snapshot).toBeNull()

      // Cross-org caller with nonexistent om_selected_org -> selectionRejected -> snapshot withheld
      const crossOrgBStale = await fetchTokenEndpoint(tokenCrossOrgB, {
        bearerToken: crossOrgUser.token,
        cookie: `om_selected_org=${randomUUID()}`,
      })
      expect(crossOrgBStale.status).toBe(200)
      expect(crossOrgBStale.body?.objects?.[0]?.snapshot).toBeNull()

      // 2. Action-required (`requiresAuth: true`) tokens enforce authorized org scope BEFORE token consumption
      const msgActionOrgA = await createMessageWithObjectSnapshot(request, superadminToken, cleanup, {
        tenantId,
        organizationId: orgA,
        recipientUserId: crossOrgUser.userId,
        personId: personA,
        subject: `Action Org A ${stamp}`,
        snapshot: snapshotA,
        actionRequired: true,
      })
      const msgActionOrgB = await createMessageWithObjectSnapshot(request, superadminToken, cleanup, {
        tenantId,
        organizationId: orgB,
        recipientUserId: crossOrgUser.userId,
        personId: personB,
        subject: `Action Org B ${stamp}`,
        snapshot: snapshotB,
        actionRequired: true,
      })
      const tokenActionOrgA = `tc-msg-scope-act-a-${stamp}-${randomUUID().slice(0, 8)}`
      const tokenActionOrgB = `tc-msg-scope-act-b-${stamp}-${randomUUID().slice(0, 8)}`
      cleanup.tokens.push(tokenActionOrgA, tokenActionOrgB)
      await seedMessageAccessToken({
        messageId: msgActionOrgA,
        recipientUserId: crossOrgUser.userId,
        token: tokenActionOrgA,
        expiresAt,
        baseUrl: BASE_URL,
      })
      await seedMessageAccessToken({
        messageId: msgActionOrgB,
        recipientUserId: crossOrgUser.userId,
        token: tokenActionOrgB,
        expiresAt,
        baseUrl: BASE_URL,
      })

      // Cross-org caller (home Org A, role Org B) denied 403 on action-required Org A token without consuming it
      const actionCrossOrgDenied = await fetchTokenEndpoint(tokenActionOrgA, {
        bearerToken: crossOrgUser.token,
      })
      expect(actionCrossOrgDenied.status).toBe(403)
      expect(actionCrossOrgDenied.body).toEqual({ error: 'Forbidden', requiresAuth: true })
      expect(await readMessageAccessTokenUseCount(tokenActionOrgA, { baseUrl: BASE_URL })).toBe(0)

      // Rejected selection denied 403 on action-required Org B token without consuming it
      const actionRejectedDenied = await fetchTokenEndpoint(tokenActionOrgB, {
        bearerToken: crossOrgUser.token,
        cookie: `om_selected_org=${orgA}`,
      })
      expect(actionRejectedDenied.status).toBe(403)
      expect(actionRejectedDenied.body).toEqual({ error: 'Forbidden', requiresAuth: true })
      expect(await readMessageAccessTokenUseCount(tokenActionOrgB, { baseUrl: BASE_URL })).toBe(0)

      // Authorized caller on action-required Org B token succeeds (200) with snapshot and consumes token
      const actionAuthorized = await fetchTokenEndpoint(tokenActionOrgB, {
        bearerToken: crossOrgUser.token,
        cookie: `om_selected_org=${orgB}`,
      })
      expect(actionAuthorized.status).toBe(200)
      expect(actionAuthorized.body?.requiresAuth).toBe(true)
      expect(actionAuthorized.body?.objects?.[0]?.snapshot).toEqual(snapshotB)
      expect(await readMessageAccessTokenUseCount(tokenActionOrgB, { baseUrl: BASE_URL })).toBe(1)

      // 3. Multi-org recipient (Org A + Org B, home Org A) respects active om_selected_org selection
      const msgMultiOrgA = await createMessageWithObjectSnapshot(request, superadminToken, cleanup, {
        tenantId,
        organizationId: orgA,
        recipientUserId: multiOrgUser.userId,
        personId: personA,
        subject: `Multi-org Org A ${stamp}`,
        snapshot: snapshotA,
      })
      const tokenMultiOrgA = `tc-msg-scope-multi-a-${stamp}-${randomUUID().slice(0, 8)}`
      cleanup.tokens.push(tokenMultiOrgA)
      await seedMessageAccessToken({
        messageId: msgMultiOrgA,
        recipientUserId: multiOrgUser.userId,
        token: tokenMultiOrgA,
        expiresAt,
        baseUrl: BASE_URL,
      })

      // Selecting Org B narrows filterIds to [Org B], withholding Org A snapshot despite home orgId === orgA
      const multiOrgScopedToB = await fetchTokenEndpoint(tokenMultiOrgA, {
        bearerToken: multiOrgUser.token,
        cookie: `om_selected_org=${orgB}`,
      })
      expect(multiOrgScopedToB.status).toBe(200)
      expect(multiOrgScopedToB.body?.objects?.[0]?.snapshot).toBeNull()

      // Selecting Org A authorizes the Org A snapshot
      const multiOrgScopedToA = await fetchTokenEndpoint(tokenMultiOrgA, {
        bearerToken: multiOrgUser.token,
        cookie: `om_selected_org=${orgA}`,
      })
      expect(multiOrgScopedToA.status).toBe(200)
      expect(multiOrgScopedToA.body?.objects?.[0]?.snapshot).toEqual(snapshotA)

      // 4. Explicitly empty organization scope (`organizations: []`, home Org A) fails closed
      const msgEmptyScopeA = await createMessageWithObjectSnapshot(request, superadminToken, cleanup, {
        tenantId,
        organizationId: orgA,
        recipientUserId: emptyScopeUser.userId,
        personId: personA,
        subject: `Empty-scope Org A ${stamp}`,
        snapshot: snapshotA,
      })
      const tokenEmptyScopeA = `tc-msg-scope-empty-a-${stamp}-${randomUUID().slice(0, 8)}`
      cleanup.tokens.push(tokenEmptyScopeA)
      await seedMessageAccessToken({
        messageId: msgEmptyScopeA,
        recipientUserId: emptyScopeUser.userId,
        token: tokenEmptyScopeA,
        expiresAt,
        baseUrl: BASE_URL,
      })

      const emptyScopeResult = await fetchTokenEndpoint(tokenEmptyScopeA, {
        bearerToken: emptyScopeUser.token,
      })
      expect(emptyScopeResult.status).toBe(200)
      expect(emptyScopeResult.body?.objects?.[0]?.snapshot).toBeNull()

      // 5. Non-superadmin tenant-wide (`organization_id = null`) isolation:
      //    org-restricted `customers.people.view` in Org B must NOT leak into a null-org message
      const msgMixedNullOrg = await createMessageWithObjectSnapshot(request, superadminToken, cleanup, {
        tenantId,
        organizationId: orgA,
        recipientUserId: mixedTenantWideUser.userId,
        personId: personA,
        subject: `Mixed tenant-wide null org ${stamp}`,
        snapshot: snapshotNullOrg,
        nullOrganizationAfterCreate: true,
      })
      const tokenMixedNullOrg = `tc-msg-scope-mixed-null-${stamp}-${randomUUID().slice(0, 8)}`
      cleanup.tokens.push(tokenMixedNullOrg)
      await seedMessageAccessToken({
        messageId: msgMixedNullOrg,
        recipientUserId: mixedTenantWideUser.userId,
        token: tokenMixedNullOrg,
        expiresAt,
        baseUrl: BASE_URL,
      })

      const mixedNullOrgResult = await fetchTokenEndpoint(tokenMixedNullOrg, {
        bearerToken: mixedTenantWideUser.token,
        cookie: `om_selected_org=${ALL_ORGS}`,
      })
      expect(mixedNullOrgResult.status).toBe(200)
      expect(mixedNullOrgResult.body?.objects?.[0]?.snapshot).toBeNull()

      // 6. Superadmin all-orgs (`__all__` and no org cookie) access for Org B and null-org messages,
      //    plus narrowed and rejected org selection
      const msgSuperadminOrgB = await createMessageWithObjectSnapshot(request, superadminToken, cleanup, {
        tenantId,
        organizationId: orgB,
        recipientUserId: superadminScope.userId,
        personId: personB,
        subject: `Superadmin Org B ${stamp}`,
        snapshot: snapshotB,
        hardDeleteInDb: true,
      })
      const msgSuperadminNullOrg = await createMessageWithObjectSnapshot(request, superadminToken, cleanup, {
        tenantId,
        organizationId: orgA,
        recipientUserId: superadminScope.userId,
        personId: personA,
        subject: `Superadmin Null Org ${stamp}`,
        snapshot: snapshotNullOrg,
        nullOrganizationAfterCreate: true,
      })

      const tokenSuperadminOrgB = `tc-msg-scope-sa-b-${stamp}-${randomUUID().slice(0, 8)}`
      const tokenSuperadminNullOrg = `tc-msg-scope-sa-null-${stamp}-${randomUUID().slice(0, 8)}`
      cleanup.tokens.push(tokenSuperadminOrgB, tokenSuperadminNullOrg)
      await seedMessageAccessToken({
        messageId: msgSuperadminOrgB,
        recipientUserId: superadminScope.userId,
        token: tokenSuperadminOrgB,
        expiresAt,
        baseUrl: BASE_URL,
      })
      await seedMessageAccessToken({
        messageId: msgSuperadminNullOrg,
        recipientUserId: superadminScope.userId,
        token: tokenSuperadminNullOrg,
        expiresAt,
        baseUrl: BASE_URL,
      })

      const superadminNoCookieB = await fetchTokenEndpoint(tokenSuperadminOrgB, {
        bearerToken: superadminToken,
      })
      expect(superadminNoCookieB.status).toBe(200)
      expect(superadminNoCookieB.body?.objects?.[0]?.snapshot).toEqual(snapshotB)

      const superadminNoCookieNull = await fetchTokenEndpoint(tokenSuperadminNullOrg, {
        bearerToken: superadminToken,
      })
      expect(superadminNoCookieNull.status).toBe(200)
      expect(superadminNoCookieNull.body?.objects?.[0]?.snapshot).toEqual(snapshotNullOrg)

      const superadminAllOrgsB = await fetchTokenEndpoint(tokenSuperadminOrgB, {
        bearerToken: superadminToken,
        cookie: `om_selected_tenant=${tenantId}; om_selected_org=${ALL_ORGS}`,
      })
      expect(superadminAllOrgsB.status).toBe(200)
      expect(superadminAllOrgsB.body?.objects?.[0]?.snapshot).toEqual(snapshotB)

      const superadminAllOrgsNull = await fetchTokenEndpoint(tokenSuperadminNullOrg, {
        bearerToken: superadminToken,
        cookie: `om_selected_tenant=${tenantId}; om_selected_org=${ALL_ORGS}`,
      })
      expect(superadminAllOrgsNull.status).toBe(200)
      expect(superadminAllOrgsNull.body?.objects?.[0]?.snapshot).toEqual(snapshotNullOrg)

      const superadminNarrowedOrgA = await fetchTokenEndpoint(tokenSuperadminOrgB, {
        bearerToken: superadminToken,
        cookie: `om_selected_tenant=${tenantId}; om_selected_org=${orgA}`,
      })
      expect(superadminNarrowedOrgA.status).toBe(200)
      expect(superadminNarrowedOrgA.body?.objects?.[0]?.snapshot).toBeNull()

      const superadminNullOrgNarrowed = await fetchTokenEndpoint(tokenSuperadminNullOrg, {
        bearerToken: superadminToken,
        cookie: `om_selected_tenant=${tenantId}; om_selected_org=${orgA}`,
      })
      expect(superadminNullOrgNarrowed.status).toBe(200)
      expect(superadminNullOrgNarrowed.body?.objects?.[0]?.snapshot).toBeNull()

      const superadminRejected = await fetchTokenEndpoint(tokenSuperadminOrgB, {
        bearerToken: superadminToken,
        cookie: `om_selected_tenant=${tenantId}; om_selected_org=${randomUUID()}`,
      })
      expect(superadminRejected.status).toBe(200)
      expect(superadminRejected.body?.objects?.[0]?.snapshot).toBeNull()
    } finally {
      await runCleanup(request, cleanup)
    }
  })
})
