import { expect, test } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import {
  apiRequest,
  getAuthToken,
  postForm,
  withCredentialIsolatedRequest,
} from '@open-mercato/core/helpers/integration/api'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'

test.describe('TC-DIR-026: Selected-organization feature scope enforcement (#13872)', () => {
  test('blocks cross-org user password/delete edits when org B is selected with a broad non-admin role', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenContext(adminToken)
    expect(tenantId).toBeTruthy()
    const stamp = randomUUID().slice(0, 8)
    const cleanups: Array<() => Promise<unknown>> = []

    try {
      const orgA = await createOrganizationFixture(request, adminToken, { tenantId: tenantId as string, name: `QA 13872 A ${stamp}` })
      cleanups.push(() => deleteOrganizationIfExists(request, adminToken, orgA))
      const orgB = await createOrganizationFixture(request, adminToken, { tenantId: tenantId as string, name: `QA 13872 B ${stamp}` })
      cleanups.push(() => deleteOrganizationIfExists(request, adminToken, orgB))

      const broadRoleId = await createRoleFixture(request, adminToken, { tenantId: tenantId as string, name: `qa-13872-broad-${stamp}` })
      cleanups.push(() => deleteRoleIfExists(request, adminToken, broadRoleId))
      await setRoleAclFeatures(request, adminToken, {
        roleId: broadRoleId,
        features: ['directory.organizations.view'],
        organizations: null,
      })

      const usersBOnlyRoleId = await createRoleFixture(request, adminToken, { tenantId: tenantId as string, name: `qa-13872-users-b-${stamp}` })
      cleanups.push(() => deleteRoleIfExists(request, adminToken, usersBOnlyRoleId))
      await setRoleAclFeatures(request, adminToken, {
        roleId: usersBOnlyRoleId,
        features: ['auth.users.list', 'auth.users.edit', 'auth.users.delete'],
        organizations: [orgB],
      })

      const actorEmail = `qa-13872-actor-${stamp}@example.test`
      const actorPass = `Actor1!${randomUUID()}`
      const actorId = await createUserFixture(request, adminToken, {
        email: actorEmail,
        password: actorPass,
        organizationId: orgB,
        roles: [broadRoleId, usersBOnlyRoleId],
        name: 'Split Role Actor',
      })
      cleanups.push(() => deleteUserIfExists(request, adminToken, actorId))

      const controlEmail = `qa-13872-control-${stamp}@example.test`
      const controlPass = `Control1!${randomUUID()}`
      const controlId = await createUserFixture(request, adminToken, {
        email: controlEmail,
        password: controlPass,
        organizationId: orgB,
        roles: [usersBOnlyRoleId],
        name: 'B-Only Control Actor',
      })
      cleanups.push(() => deleteUserIfExists(request, adminToken, controlId))

      const targetAEmail = `qa-13872-target-a-${stamp}@example.test`
      const targetAPass = `TargetA1!${randomUUID()}`
      const hijackedPass = `Hijack1!${randomUUID()}`
      const targetAId = await createUserFixture(request, adminToken, {
        email: targetAEmail,
        password: targetAPass,
        organizationId: orgA,
        roles: [broadRoleId],
        name: 'Target Org A',
      })
      cleanups.push(() => deleteUserIfExists(request, adminToken, targetAId))

      const targetBEmail = `qa-13872-target-b-${stamp}@example.test`
      const targetBPass = `TargetB1!${randomUUID()}`
      const targetBId = await createUserFixture(request, adminToken, {
        email: targetBEmail,
        password: targetBPass,
        organizationId: orgB,
        roles: [broadRoleId],
        name: 'Target Org B',
      })
      cleanups.push(() => deleteUserIfExists(request, adminToken, targetBId))

      const actorToken = await getAuthToken(request, actorEmail, actorPass)
      const controlToken = await getAuthToken(request, controlEmail, controlPass)

      await withCredentialIsolatedRequest(async (iso) => {
        // Main exploit: org B selected, actor holds broad role (null orgs) + auth.users.edit only in org B.
        const exploitPut = await apiRequest(iso, 'PUT', '/api/auth/users', {
          token: actorToken,
          headers: { cookie: `om_selected_org=${orgB}` },
          data: { id: targetAId, password: hijackedPass },
        })
        expect(exploitPut.status()).toBe(403)

        const exploitDelete = await apiRequest(iso, 'DELETE', `/api/auth/users?id=${targetAId}`, {
          token: actorToken,
          headers: { cookie: `om_selected_org=${orgB}` },
        })
        expect(exploitDelete.status()).toBe(403)

        // Control: org A selected -> 403.
        const orgASelectedPut = await apiRequest(iso, 'PUT', '/api/auth/users', {
          token: actorToken,
          headers: { cookie: `om_selected_org=${orgA}` },
          data: { id: targetAId, password: hijackedPass },
        })
        expect(orgASelectedPut.status()).toBe(403)

        // Control: user with only B role (no broad role) -> 403.
        const controlPut = await apiRequest(iso, 'PUT', '/api/auth/users', {
          token: controlToken,
          headers: { cookie: `om_selected_org=${orgB}` },
          data: { id: targetAId, password: hijackedPass },
        })
        expect(controlPut.status()).toBe(403)

        // Verify target A's original password still works and hijacked password fails.
        const oldLogin = await postForm(iso, '/api/auth/login', { email: targetAEmail, password: targetAPass })
        expect(oldLogin.status()).toBe(200)
        const newLogin = await postForm(iso, '/api/auth/login', { email: targetAEmail, password: hijackedPass })
        expect(newLogin.status()).toBe(401)

        // Positive control: actor can edit Target B in org B.
        const allowedPut = await apiRequest(iso, 'PUT', '/api/auth/users', {
          token: actorToken,
          headers: { cookie: `om_selected_org=${orgB}` },
          data: { id: targetBId, name: 'Target Org B Updated' },
        })
        expect(allowedPut.status()).toBe(200)
      })
    } finally {
      for (const cleanup of cleanups.reverse()) await cleanup()
    }
  })

  test('blocks org rename/reparent escalation via parentId and childIds and clears permission cache immediately on hierarchy move', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenContext(adminToken)
    expect(tenantId).toBeTruthy()
    const stamp = randomUUID().slice(0, 8)
    const cleanups: Array<() => Promise<unknown>> = []

    const loadOrg = async (id: string) => {
      const response = await apiRequest(request, 'GET', `/api/directory/organizations?view=manage&ids=${id}`, { token: adminToken })
      expect(response.status()).toBe(200)
      const body = await readJsonSafe<{ items?: Array<{ id: string; name: string; parentId: string | null }> }>(response)
      return body?.items?.find((item) => item.id === id) ?? null
    }

    try {
      const orgAName = `QA 13872 OrgA ${stamp}`
      const orgA = await createOrganizationFixture(request, adminToken, { tenantId: tenantId as string, name: orgAName })
      cleanups.push(() => deleteOrganizationIfExists(request, adminToken, orgA))
      const orgB = await createOrganizationFixture(request, adminToken, { tenantId: tenantId as string, name: `QA 13872 OrgB ${stamp}` })
      cleanups.push(() => deleteOrganizationIfExists(request, adminToken, orgB))
      const orgC = await createOrganizationFixture(request, adminToken, { tenantId: tenantId as string, name: `QA 13872 OrgC ${stamp}` })
      cleanups.push(() => deleteOrganizationIfExists(request, adminToken, orgC))

      const broadRoleId = await createRoleFixture(request, adminToken, { tenantId: tenantId as string, name: `qa-13872-org-broad-${stamp}` })
      cleanups.push(() => deleteRoleIfExists(request, adminToken, broadRoleId))
      await setRoleAclFeatures(request, adminToken, {
        roleId: broadRoleId,
        features: ['directory.organizations.view'],
        organizations: null,
      })

      const orgManagerBRoleId = await createRoleFixture(request, adminToken, { tenantId: tenantId as string, name: `qa-13872-org-mgr-b-${stamp}` })
      cleanups.push(() => deleteRoleIfExists(request, adminToken, orgManagerBRoleId))
      await setRoleAclFeatures(request, adminToken, {
        roleId: orgManagerBRoleId,
        features: ['directory.organizations.view', 'directory.organizations.manage'],
        organizations: [orgB],
      })

      const actorEmail = `qa-13872-orgmgr-${stamp}@example.test`
      const actorPass = `OrgMgr1!${randomUUID()}`
      const actorId = await createUserFixture(request, adminToken, {
        email: actorEmail,
        password: actorPass,
        organizationId: orgB,
        roles: [broadRoleId, orgManagerBRoleId],
        name: 'Scoped Org Manager',
      })
      cleanups.push(() => deleteUserIfExists(request, adminToken, actorId))

      const actorToken = await getAuthToken(request, actorEmail, actorPass)

      await withCredentialIsolatedRequest(async (iso) => {
        const headers = { cookie: `om_selected_org=${orgB}` }

        // Rename Org A -> denied
        const renameA = await apiRequest(iso, 'PUT', '/api/directory/organizations', {
          token: actorToken,
          headers,
          data: { id: orgA, name: 'Hijacked Org A' },
        })
        expect([403, 404]).toContain(renameA.status())

        // Move Org A under Org B via parentId -> denied
        const reparentA = await apiRequest(iso, 'PUT', '/api/directory/organizations', {
          token: actorToken,
          headers,
          data: { id: orgA, parentId: orgB },
        })
        expect([403, 404]).toContain(reparentA.status())

        // Move Org A under Org B via childIds on Org B -> denied
        const adoptViaPut = await apiRequest(iso, 'PUT', '/api/directory/organizations', {
          token: actorToken,
          headers,
          data: { id: orgB, childIds: [orgA] },
        })
        expect([403, 404]).toContain(adoptViaPut.status())

        // Move Org A under a new child of Org B via POST childIds -> denied
        const adoptViaPost = await apiRequest(iso, 'POST', '/api/directory/organizations', {
          token: actorToken,
          headers,
          data: { tenantId, name: `QA 13872 Trap ${stamp}`, parentId: orgB, childIds: [orgA] },
        })
        expect([403, 404]).toContain(adoptViaPost.status())

        // Create a root org when only managing org B -> denied
        const rogueRoot = await apiRequest(iso, 'POST', '/api/directory/organizations', {
          token: actorToken,
          headers,
          data: { tenantId, name: `QA 13872 Root ${stamp}`, parentId: null },
        })
        expect([403, 404]).toContain(rogueRoot.status())

        expect(await loadOrg(orgA)).toMatchObject({ id: orgA, name: orgAName, parentId: null })

        // Warm actor permission cache on Org C (currently sibling root -> denied).
        const beforeMove = await apiRequest(iso, 'PUT', '/api/directory/organizations', {
          token: actorToken,
          headers: { cookie: `om_selected_org=${orgC}` },
          data: { id: orgC, name: `QA 13872 OrgC Denied ${stamp}` },
        })
        expect([403, 404]).toContain(beforeMove.status())

        // Superadmin moves Org C under Org B -> permission cache must clear immediately.
        const moveUnderB = await apiRequest(iso, 'PUT', '/api/directory/organizations', {
          token: adminToken,
          data: { id: orgC, parentId: orgB },
        })
        expect(moveUnderB.status()).toBe(200)

        const afterMove = await apiRequest(iso, 'PUT', '/api/directory/organizations', {
          token: actorToken,
          headers: { cookie: `om_selected_org=${orgC}` },
          data: { id: orgC, name: `QA 13872 OrgC Inherited ${stamp}` },
        })
        expect(afterMove.status()).toBe(200)

        // Superadmin moves Org C back to root -> inherited permission must be revoked immediately.
        const moveBackRoot = await apiRequest(iso, 'PUT', '/api/directory/organizations', {
          token: adminToken,
          data: { id: orgC, parentId: null },
        })
        expect(moveBackRoot.status()).toBe(200)

        const afterRevoke = await apiRequest(iso, 'PUT', '/api/directory/organizations', {
          token: actorToken,
          headers: { cookie: `om_selected_org=${orgC}` },
          data: { id: orgC, name: `QA 13872 OrgC StaleCache ${stamp}` },
        })
        expect([403, 404]).toContain(afterRevoke.status())
      })
    } finally {
      for (const cleanup of cleanups.reverse()) await cleanup()
    }
  })

  test('blocks cross-org API key deletion when org B is selected with a broad non-admin role', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenContext(adminToken)
    expect(tenantId).toBeTruthy()
    const stamp = randomUUID().slice(0, 8)
    const cleanups: Array<() => Promise<unknown>> = []

    try {
      const orgA = await createOrganizationFixture(request, adminToken, { tenantId: tenantId as string, name: `QA 13872 KeyOrgA ${stamp}` })
      cleanups.push(() => deleteOrganizationIfExists(request, adminToken, orgA))
      const orgB = await createOrganizationFixture(request, adminToken, { tenantId: tenantId as string, name: `QA 13872 KeyOrgB ${stamp}` })
      cleanups.push(() => deleteOrganizationIfExists(request, adminToken, orgB))

      const broadRoleId = await createRoleFixture(request, adminToken, { tenantId: tenantId as string, name: `qa-13872-key-broad-${stamp}` })
      cleanups.push(() => deleteRoleIfExists(request, adminToken, broadRoleId))
      await setRoleAclFeatures(request, adminToken, {
        roleId: broadRoleId,
        features: ['directory.organizations.view'],
        organizations: null,
      })

      const keysBRoleId = await createRoleFixture(request, adminToken, { tenantId: tenantId as string, name: `qa-13872-keys-b-${stamp}` })
      cleanups.push(() => deleteRoleIfExists(request, adminToken, keysBRoleId))
      await setRoleAclFeatures(request, adminToken, {
        roleId: keysBRoleId,
        features: ['api_keys.view', 'api_keys.delete'],
        organizations: [orgB],
      })

      const actorEmail = `qa-13872-keyactor-${stamp}@example.test`
      const actorPass = `KeyActor1!${randomUUID()}`
      const actorId = await createUserFixture(request, adminToken, {
        email: actorEmail,
        password: actorPass,
        organizationId: orgB,
        roles: [broadRoleId, keysBRoleId],
        name: 'Scoped API Key Manager',
      })
      cleanups.push(() => deleteUserIfExists(request, adminToken, actorId))

      const keysARoleId = await createRoleFixture(request, adminToken, { tenantId: tenantId as string, name: `qa-13872-keys-a-${stamp}` })
      cleanups.push(() => deleteRoleIfExists(request, adminToken, keysARoleId))
      await setRoleAclFeatures(request, adminToken, {
        roleId: keysARoleId,
        features: ['api_keys.view', 'api_keys.create', 'api_keys.delete', 'directory.organizations.view'],
        organizations: [orgA],
      })

      const orgACreatorEmail = `qa-13872-keycreator-${stamp}@example.test`
      const orgACreatorPass = `KeyCreator1!${randomUUID()}`
      const orgACreatorId = await createUserFixture(request, adminToken, {
        email: orgACreatorEmail,
        password: orgACreatorPass,
        organizationId: orgA,
        roles: [keysARoleId],
        name: 'Org A API Key Creator',
      })
      cleanups.push(() => deleteUserIfExists(request, adminToken, orgACreatorId))

      const orgACreatorToken = await getAuthToken(request, orgACreatorEmail, orgACreatorPass)
      const keyName = `QA 13872 Key A ${stamp}`
      const createKeyRes = await apiRequest(request, 'POST', '/api/api_keys/keys', {
        token: orgACreatorToken,
        headers: { cookie: `om_selected_org=${orgA}` },
        data: { name: keyName, organizationId: orgA, roles: [] },
      })
      expect([200, 201]).toContain(createKeyRes.status())
      const keyBody = await readJsonSafe<{ id?: string }>(createKeyRes)
      const orgAKeyId = keyBody?.id
      expect(orgAKeyId).toBeTruthy()
      cleanups.push(() =>
        apiRequest(request, 'DELETE', `/api/api_keys/keys?id=${orgAKeyId}`, {
          token: adminToken,
          headers: { cookie: `om_selected_org=${orgA}` },
        }).catch(() => undefined),
      )

      const actorToken = await getAuthToken(request, actorEmail, actorPass)

      await withCredentialIsolatedRequest(async (iso) => {
        const deleteRes = await apiRequest(iso, 'DELETE', `/api/api_keys/keys?id=${orgAKeyId}`, {
          token: actorToken,
          headers: { cookie: `om_selected_org=${orgB}` },
        })
        expect([403, 404]).toContain(deleteRes.status())

        const keysCheck = await apiRequest(iso, 'GET', `/api/api_keys/keys?search=${encodeURIComponent(keyName)}`, {
          token: adminToken,
          headers: { cookie: `om_selected_org=${orgA}` },
        })
        expect(keysCheck.status()).toBe(200)
        const keysCheckBody = await readJsonSafe<{ items?: Array<{ id: string }> }>(keysCheck)
        expect(keysCheckBody?.items?.some((item) => item.id === orgAKeyId)).toBe(true)
      })
    } finally {
      for (const cleanup of cleanups.reverse()) await cleanup()
    }
  })
})
