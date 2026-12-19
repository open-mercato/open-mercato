import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { createUserFixture, deleteUserIfExists } from '@open-mercato/core/helpers/integration/authFixtures'
import { apiRequest, getAuthToken, postForm, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { getTokenContext, getTokenScope } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  expectOperation,
  undoOk,
  runCrudUndoRoundTrip,
  skipIfUndoTestsDisabled,
} from '@open-mercato/core/helpers/integration/undoHarness'

/**
 * TC-UNDO-001 auth (#2573).
 *
 * Covers the two primary undoable auth CRUD surfaces: roles and users.
 */
test.describe('TC-UNDO-001 auth undo/redo', () => {
  test.beforeAll(() => {
    skipIfUndoTestsDisabled()
  })

  test('roles CRUD commands restore scalar state on undo/redo', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const { tenantId } = getTokenContext(token)

    await runCrudUndoRoundTrip(request, token, {
      label: 'auth.roles',
      collectionPath: '/api/auth/roles',
      field: 'name',
      createPayload: (stamp) => ({
        name: `Undo Role ${stamp}`,
        tenantId,
      }),
      updatePayload: (id, stamp) => ({
        id,
        name: `Undo Role Renamed ${stamp}`,
        tenantId,
      }),
    })
  })

  test('deleted users cannot log in until undo restores their email lookup', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const { organizationId } = getTokenContext(token)
    const email = `undo-login-${randomUUID()}@example.com`
    const password = `Qa!${randomUUID()}9`
    const id = await createUserFixture(request, token, { email, password, organizationId, roles: [] })
    try {
      const removed = await apiRequest(request, 'DELETE', `/api/auth/users?id=${id}`, { token })
      expect(removed.ok()).toBe(true)
      const operation = expectOperation(removed, 'delete login fixture')
      await withCredentialIsolatedRequest(async (isolated) => {
        const denied = await postForm(isolated, '/api/auth/login', { email, password })
        expect(denied.status()).toBe(401)
      })
      await undoOk(request, token, operation.undoToken, 'restore login fixture')
      await withCredentialIsolatedRequest(async (isolated) => {
        const restored = await getAuthToken(isolated, email, password)
        expect(getTokenScope(restored)).toEqual({ ...getTokenContext(token), userId: id })
      })
    } finally {
      await deleteUserIfExists(request, token, id)
    }
  })

  test('users CRUD commands restore scalar state on undo/redo', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const { organizationId } = getTokenContext(token)

    await runCrudUndoRoundTrip(request, token, {
      label: 'auth.users',
      collectionPath: '/api/auth/users',
      field: 'name',
      createPayload: (stamp) => ({
        email: `undo-user-${stamp}@example.com`,
        name: `Undo User ${stamp}`,
        password: 'Secret123!',
        organizationId,
      }),
      updatePayload: (id, stamp) => ({
        id,
        name: `Undo User Renamed ${stamp}`,
        organizationId,
      }),
    })
  })
})
