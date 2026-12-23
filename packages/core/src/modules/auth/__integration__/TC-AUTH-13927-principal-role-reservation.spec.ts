import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { deleteRoleIfExists } from '@open-mercato/core/helpers/integration/authFixtures'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createMinimalRoleUser } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import {
  buildMinimalDefinitionPayload,
  createWorkflowDefinitionFixture,
  deleteWorkflowDefinitionIfExists,
} from '@open-mercato/core/helpers/integration/workflowsFixtures'

export const integrationMeta = {
  description: 'Verify execution-principal role prefixes are reserved and cannot be pre-created, renamed to, or assigned to human users (#13927)',
  dependsOnModules: ['auth', 'workflows'],
}

test.describe('TC-AUTH-13927: execution-principal role prefix reservation', () => {
  test('refuses pre-creating, renaming to, or assigning principal:/agent: roles while preserving workflow provisioning and ACL controls', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const stamp = randomUUID().slice(0, 8)
    const roleManager = await createMinimalRoleUser(request, {
      label: `rm-13927-${stamp}`,
      features: [
        'auth.roles.list',
        'auth.roles.manage',
        'auth.users.list',
        'auth.users.edit',
        'workflows.definitions.view',
      ],
    })

    let definitionId: string | null = null
    let customRoleId: string | null = null

    try {
      const definitionPayload = buildMinimalDefinitionPayload(Date.now(), `-13927-${stamp}`)
      definitionId = await createWorkflowDefinitionFixture(request, adminToken, definitionPayload)

      const workflowRoleName = `principal:workflow:${definitionId}`
      const reservedNames = [
        workflowRoleName,
        workflowRoleName.toUpperCase(),
        `  ${workflowRoleName}  `,
        `agent:support@${roleManager.homeOrgId}`,
        'AGENT:legacy',
      ]

      // (a) Creating a role with reserved principal: or agent: prefix is refused (HTTP 400).
      for (const reservedName of reservedNames) {
        const createReserved = await apiRequest(request, 'POST', '/api/auth/roles', {
          token: roleManager.token,
          data: { name: reservedName },
        })
        expect(
          createReserved.status(),
          `POST /api/auth/roles must refuse reserved role name "${reservedName}"`,
        ).toBe(400)
        const createBody = await readJsonSafe<{ error?: string }>(createReserved)
        expect(createBody?.error).toBe('Role name is reserved')
      }

      // (a) Renaming an existing custom role to a reserved principal: or agent: prefix is refused.
      const customRoleName = `qa-13927-custom-${stamp}`
      const createCustom = await apiRequest(request, 'POST', '/api/auth/roles', {
        token: roleManager.token,
        data: { name: customRoleName },
      })
      expect(createCustom.status(), 'POST /api/auth/roles should allow ordinary role names').toBe(201)
      customRoleId = expectId((await readJsonSafe<{ id?: string }>(createCustom))?.id, 'Custom role id')

      for (const targetName of [workflowRoleName, `agent:support@${roleManager.homeOrgId}`]) {
        const renameRes = await apiRequest(request, 'PUT', '/api/auth/roles', {
          token: roleManager.token,
          data: { id: customRoleId, name: targetName },
        })
        expect(
          renameRes.status(),
          `PUT /api/auth/roles must refuse renaming to reserved name "${targetName}"`,
        ).toBe(400)
        const renameBody = await readJsonSafe<{ error?: string }>(renameRes)
        expect(renameBody?.error).toBe('Role name is reserved')
      }

      const verifyCustom = await apiRequest(
        request,
        'GET',
        `/api/auth/roles?id=${encodeURIComponent(customRoleId)}`,
        { token: roleManager.token },
      )
      expect(verifyCustom.status()).toBe(200)
      expect(await readJsonSafe(verifyCustom)).toMatchObject({
        items: [expect.objectContaining({ id: customRoleId, name: customRoleName })],
      })

      // (d) Control 1: role manager without auth.acl.manage cannot grant features via PUT /api/auth/roles/acl.
      const directGrant = await apiRequest(request, 'PUT', '/api/auth/roles/acl', {
        token: roleManager.token,
        data: {
          roleId: customRoleId,
          features: ['workflows.definitions.delete'],
        },
      })
      expect(directGrant.status(), 'Direct ACL grant without auth.acl.manage must be 403').toBe(403)

      // (d) Control 2: assigning the empty custom role to self grants no extra features.
      const selfAssignEmpty = await apiRequest(request, 'PUT', '/api/auth/users', {
        token: roleManager.token,
        data: {
          id: roleManager.userId,
          roles: [roleManager.roleId, customRoleId],
        },
      })
      expect(selfAssignEmpty.status(), 'Assigning own empty custom role should succeed').toBe(200)

      const featureCheckBefore = await apiRequest(request, 'POST', '/api/auth/feature-check', {
        token: roleManager.token,
        data: { features: ['workflows.definitions.delete'] },
      })
      expect(featureCheckBefore.status()).toBe(200)
      const featureCheckBeforeBody = await readJsonSafe<{ ok?: boolean; granted?: string[] }>(featureCheckBefore)
      expect(featureCheckBeforeBody?.ok).toBe(false)
      expect(featureCheckBeforeBody?.granted ?? []).not.toContain('workflows.definitions.delete')

      // (c) Valid workflow principal provisioning still works when an admin grants features.
      const grantWorkflow = await apiRequest(
        request,
        'PUT',
        `/api/workflows/definitions/${encodeURIComponent(definitionId)}`,
        {
          token: adminToken,
          data: { grantedFeatures: ['workflows.definitions.delete'] },
        },
      )
      expect(grantWorkflow.status(), 'Admin saving workflow with grantedFeatures should succeed').toBe(200)

      // Role manager still does not hold the workflow's granted feature.
      const featureCheckAfter = await apiRequest(request, 'POST', '/api/auth/feature-check', {
        token: roleManager.token,
        data: { features: ['workflows.definitions.delete'] },
      })
      expect(featureCheckAfter.status()).toBe(200)
      const featureCheckAfterBody = await readJsonSafe<{ ok?: boolean; granted?: string[] }>(featureCheckAfter)
      expect(featureCheckAfterBody?.ok).toBe(false)

      // Defense in depth: even when the workflow principal role holds a feature the role manager
      // already has, assigning the principal:* role to a human user is refused.
      const narrowWorkflow = await apiRequest(
        request,
        'PUT',
        `/api/workflows/definitions/${encodeURIComponent(definitionId)}`,
        {
          token: adminToken,
          data: { grantedFeatures: ['workflows.definitions.view'] },
        },
      )
      expect(narrowWorkflow.status(), 'Admin narrowing workflow grantedFeatures should succeed').toBe(200)

      const assignPrincipalToHuman = await apiRequest(request, 'PUT', '/api/auth/users', {
        token: roleManager.token,
        data: {
          id: roleManager.userId,
          roles: [roleManager.roleId, workflowRoleName],
        },
      })
      expect(
        assignPrincipalToHuman.status(),
        'Assigning a principal:* role to a human user must be refused',
      ).toBe(400)
    } finally {
      // Remove the extra custom role from the user before deleting the custom role.
      await apiRequest(request, 'PUT', '/api/auth/users', {
        token: superadminToken,
        data: {
          id: roleManager.userId,
          roles: [roleManager.roleId],
        },
      }).catch(() => undefined)
      await deleteRoleIfExists(request, superadminToken, customRoleId)
      await deleteWorkflowDefinitionIfExists(request, adminToken, definitionId)
      await roleManager.cleanup()
    }
  })
})
