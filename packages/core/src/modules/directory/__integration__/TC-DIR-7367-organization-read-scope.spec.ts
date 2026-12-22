import { expect, test } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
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

type TreeNode = {
  id: string
  parentId: string | null
  depth: number
  children?: TreeNode[]
}

function flattenTreeIds(nodes: TreeNode[]): string[] {
  const ids: string[] = []
  const walk = (list: TreeNode[]) => {
    for (const node of list) {
      ids.push(node.id)
      if (Array.isArray(node.children) && node.children.length > 0) walk(node.children)
    }
  }
  walk(nodes)
  return ids
}

test.describe('TC-DIR-7367: Organization read scope across tree, options, and manage views (#7367)', () => {
  test('restricts tree, options, and manage responses to the caller allowed organization scope', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenContext(adminToken)
    expect(tenantId).toBeTruthy()
    const stamp = randomUUID()
    const organizationIds: string[] = []
    let roleId: string | null = null
    let userId: string | null = null
    let childRoleId: string | null = null
    let childUserId: string | null = null
    const features = ['directory.organizations.view']

    const createOrg = async (label: string, parentId?: string) => {
      const id = await createOrganizationFixture(request, adminToken, {
        name: `QA #7367 ${label} ${stamp}`,
        tenantId: tenantId as string,
        parentId,
      })
      organizationIds.push(id)
      return id
    }

    try {
      const parentId = await createOrg('Parent')
      const childId = await createOrg('Child', parentId)
      const siblingId = await createOrg('Sibling')
      const email = `qa-7367-${stamp}@example.com`
      const password = `Scope-${randomUUID()}-A1!`

      roleId = await createRoleFixture(request, adminToken, {
        name: `qa-7367-${stamp}`,
        tenantId: tenantId as string,
      })
      const setScope = (organizations: string[] | null) =>
        setRoleAclFeatures(request, adminToken, {
          roleId: roleId as string,
          features,
          organizations,
        })

      await setScope([parentId])
      userId = await createUserFixture(request, adminToken, {
        email,
        password,
        organizationId: parentId,
        roles: [roleId],
        name: 'Scoped directory reader',
      })
      const actorToken = await getAuthToken(request, email, password)

      // 1. Restricted to [Parent]: Parent + descendant Child are visible; Sibling is omitted.
      const treeRes = await apiRequest(request, 'GET', '/api/directory/organizations?view=tree', { token: actorToken })
      expect(treeRes.status()).toBe(200)
      const treeBody = await readJsonSafe<{ items?: TreeNode[] }>(treeRes)
      const treeIds = flattenTreeIds(treeBody?.items ?? [])
      expect(treeIds).toContain(parentId)
      expect(treeIds).toContain(childId)
      expect(treeIds).not.toContain(siblingId)

      const optionsRes = await apiRequest(request, 'GET', '/api/directory/organizations?view=options', { token: actorToken })
      expect(optionsRes.status()).toBe(200)
      const optionsBody = await readJsonSafe<{ items?: Array<{ id: string }> }>(optionsRes)
      const optionIds = (optionsBody?.items ?? []).map((item) => item.id)
      expect(optionIds).toContain(parentId)
      expect(optionIds).toContain(childId)
      expect(optionIds).not.toContain(siblingId)

      const siblingOptionsRes = await apiRequest(
        request,
        'GET',
        `/api/directory/organizations?view=options&ids=${encodeURIComponent(siblingId)}`,
        { token: actorToken },
      )
      expect(siblingOptionsRes.status()).toBe(200)
      const siblingOptionsBody = await readJsonSafe<{ items?: Array<{ id: string }> }>(siblingOptionsRes)
      expect(siblingOptionsBody?.items ?? []).toEqual([])

      const childOptionsRes = await apiRequest(
        request,
        'GET',
        `/api/directory/organizations?view=options&ids=${encodeURIComponent(childId)}`,
        { token: actorToken },
      )
      expect(childOptionsRes.status()).toBe(200)
      const childOptionsBody = await readJsonSafe<{ items?: Array<{ id: string; parentId: string | null; depth: number }> }>(childOptionsRes)
      expect(childOptionsBody?.items ?? []).toEqual([
        expect.objectContaining({ id: childId, parentId, depth: 1 }),
      ])

      const manageRes = await apiRequest(
        request,
        'GET',
        '/api/directory/organizations?view=manage&page=1&pageSize=100',
        { token: actorToken },
      )
      expect(manageRes.status()).toBe(200)
      const manageBody = await readJsonSafe<{ items?: Array<{ id: string }>; total?: number }>(manageRes)
      const manageIds = (manageBody?.items ?? []).map((item) => item.id)
      expect(manageIds).toContain(parentId)
      expect(manageIds).toContain(childId)
      expect(manageIds).not.toContain(siblingId)
      expect(manageBody?.total).toBe(2)

      // 2. Separate user homed in Child and restricted to [Child]: unauthorized Parent is not leaked.
      childRoleId = await createRoleFixture(request, adminToken, {
        name: `qa-7367-child-${stamp}`,
        tenantId: tenantId as string,
      })
      await setRoleAclFeatures(request, adminToken, {
        roleId: childRoleId,
        features,
        organizations: [childId],
      })
      const childEmail = `qa-7367-child-${stamp}@example.com`
      const childPassword = `Scope-${randomUUID()}-A1!`
      childUserId = await createUserFixture(request, adminToken, {
        email: childEmail,
        password: childPassword,
        organizationId: childId,
        roles: [childRoleId],
        name: 'Scoped child directory reader',
      })
      const childToken = await getAuthToken(request, childEmail, childPassword)
      const childTreeRes = await apiRequest(request, 'GET', '/api/directory/organizations?view=tree', { token: childToken })
      expect(childTreeRes.status()).toBe(200)
      const childTreeBody = await readJsonSafe<{ items?: TreeNode[] }>(childTreeRes)
      expect(childTreeBody?.items ?? []).toEqual([
        expect.objectContaining({ id: childId, parentId: null, depth: 0 }),
      ])
      const childParentOptsRes = await apiRequest(
        request,
        'GET',
        `/api/directory/organizations?view=options&ids=${encodeURIComponent(parentId)}`,
        { token: childToken },
      )
      expect(childParentOptsRes.status()).toBe(200)
      const childParentOptsBody = await readJsonSafe<{ items?: Array<{ id: string }> }>(childParentOptsRes)
      expect(childParentOptsBody?.items ?? []).toEqual([])

      // 3. Deny-all ([]): rejected by feature org scope (or empty if handler executes).
      await setScope([])
      for (const view of ['tree', 'options', 'manage'] as const) {
        const deniedRes = await apiRequest(
          request,
          'GET',
          `/api/directory/organizations?view=${view}`,
          { token: actorToken },
        )
        expect([200, 403]).toContain(deniedRes.status())
        if (deniedRes.status() === 200) {
          const deniedBody = await readJsonSafe<{ items?: unknown[]; total?: number }>(deniedRes)
          expect(deniedBody?.items ?? []).toEqual([])
          if (view === 'manage') expect(deniedBody?.total).toBe(0)
        }
      }

      // 4. Unrestricted (null): all tenant organizations are visible again.
      await setScope(null)
      const unrestrictedRes = await apiRequest(request, 'GET', '/api/directory/organizations?view=tree', { token: actorToken })
      expect(unrestrictedRes.status()).toBe(200)
      const unrestrictedBody = await readJsonSafe<{ items?: TreeNode[] }>(unrestrictedRes)
      const unrestrictedIds = flattenTreeIds(unrestrictedBody?.items ?? [])
      expect(unrestrictedIds).toEqual(expect.arrayContaining([parentId, childId, siblingId]))
    } finally {
      await deleteUserIfExists(request, adminToken, childUserId)
      await deleteRoleIfExists(request, adminToken, childRoleId)
      await deleteUserIfExists(request, adminToken, userId)
      await deleteRoleIfExists(request, adminToken, roleId)
      for (const id of organizationIds.reverse()) await deleteOrganizationIfExists(request, adminToken, id)
    }
  })
})
