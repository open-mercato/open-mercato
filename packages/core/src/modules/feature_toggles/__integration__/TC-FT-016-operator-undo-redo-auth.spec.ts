import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  expectOperation,
  redoByLogId,
  redoOk,
  skipIfUndoTestsDisabled,
  undoByToken,
  undoOk,
} from '@open-mercato/core/helpers/integration/undoHarness'
import {
  GLOBAL_PATH,
  cleanupToggle,
  expectToggleAbsent,
  readToggle,
  uniqueUndoIdentifier,
} from './undoTestHelpers'

export const integrationMeta = { dependsOnModules: ['feature_toggles', 'query_index', 'audit_logs'] }

async function settleAuditClock(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 50))
}

/**
 * TC-FT-016: Regression coverage for issue #13903.
 *
 * Verifies that a tenant admin gets 403 when attempting to undo or redo global
 * feature toggle commands (`feature_toggles.global.create`, `update`, `delete`),
 * while superadmin undo/redo continues to work.
 */
test.describe('TC-FT-016: Operator undo/redo authorization for global feature toggles (#13903)', () => {
  test.beforeAll(skipIfUndoTestsDisabled)

  test('blocks tenant admin from undoing or redoing global toggle create/update/delete (403) while superadmin controls work', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const adminToken = await getAuthToken(request, 'admin')
    const identifier = uniqueUndoIdentifier('op_auth')
    let toggleId: string | null = null

    try {
      // 1. Create global toggle as superadmin.
      const createRes = await apiRequest(request, 'POST', GLOBAL_PATH, {
        token: superadminToken,
        data: {
          identifier,
          name: 'Global Auth Test',
          description: 'Initial',
          category: 'security',
          type: 'boolean',
          defaultValue: false,
        },
      })
      expect(createRes.status()).toBe(201)
      toggleId = expectId((await readJsonSafe<{ id?: string }>(createRes))?.id, 'global toggle id')
      const createOp = expectOperation(createRes, 'feature_toggles.global.create')

      const adminUndoCreate = await undoByToken(request, adminToken, createOp.undoToken)
      expect(adminUndoCreate.status(), 'tenant admin undo of global toggle create must return 403').toBe(403)
      await readToggle(request, superadminToken, toggleId)

      const undoneCreateLogId = await undoOk(request, superadminToken, createOp.undoToken, 'superadmin undo global toggle create')
      await expectToggleAbsent(request, superadminToken, toggleId, identifier)

      const adminRedoCreate = await redoByLogId(request, adminToken, undoneCreateLogId)
      expect(adminRedoCreate.status(), 'tenant admin redo of global toggle create must return 403').toBe(403)

      await redoOk(request, superadminToken, undoneCreateLogId, 'superadmin redo global toggle create')
      await readToggle(request, superadminToken, toggleId)
      await settleAuditClock()

      // 2. Update global toggle as superadmin.
      const updateRes = await apiRequest(request, 'PUT', GLOBAL_PATH, {
        token: superadminToken,
        data: { id: toggleId, name: 'Global Auth Updated', defaultValue: true },
      })
      expect(updateRes.status()).toBe(200)
      const updateOp = expectOperation(updateRes, 'feature_toggles.global.update')

      const adminUndoUpdate = await undoByToken(request, adminToken, updateOp.undoToken)
      expect(adminUndoUpdate.status(), 'tenant admin undo of global toggle update must return 403').toBe(403)
      expect((await readToggle(request, superadminToken, toggleId)).name).toBe('Global Auth Updated')

      const undoneUpdateLogId = await undoOk(request, superadminToken, updateOp.undoToken, 'superadmin undo global toggle update')
      expect((await readToggle(request, superadminToken, toggleId)).name).toBe('Global Auth Test')

      const adminRedoUpdate = await redoByLogId(request, adminToken, undoneUpdateLogId)
      expect(adminRedoUpdate.status(), 'tenant admin redo of global toggle update must return 403').toBe(403)

      await redoOk(request, superadminToken, undoneUpdateLogId, 'superadmin redo global toggle update')
      expect((await readToggle(request, superadminToken, toggleId)).name).toBe('Global Auth Updated')
      await settleAuditClock()

      // 3. Delete global toggle as superadmin.
      const deleteRes = await apiRequest(request, 'DELETE', `${GLOBAL_PATH}?id=${encodeURIComponent(toggleId)}`, {
        token: superadminToken,
      })
      expect(deleteRes.status()).toBe(200)
      const deleteOp = expectOperation(deleteRes, 'feature_toggles.global.delete')

      const adminUndoDelete = await undoByToken(request, adminToken, deleteOp.undoToken)
      expect(adminUndoDelete.status(), 'tenant admin undo of global toggle delete must return 403').toBe(403)
      await expectToggleAbsent(request, superadminToken, toggleId, identifier)

      const undoneDeleteLogId = await undoOk(request, superadminToken, deleteOp.undoToken, 'superadmin undo global toggle delete')
      await readToggle(request, superadminToken, toggleId)

      const adminRedoDelete = await redoByLogId(request, adminToken, undoneDeleteLogId)
      expect(adminRedoDelete.status(), 'tenant admin redo of global toggle delete must return 403').toBe(403)

      await redoOk(request, superadminToken, undoneDeleteLogId, 'superadmin redo global toggle delete')
      await expectToggleAbsent(request, superadminToken, toggleId, identifier)
      toggleId = null
    } finally {
      await cleanupToggle(request, superadminToken, adminToken, toggleId)
    }
  })
})
