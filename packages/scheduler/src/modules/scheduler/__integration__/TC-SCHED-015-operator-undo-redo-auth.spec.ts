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
  SCHEDULER_JOBS_PATH,
  SCHEDULER_TEST_COMMAND,
  deleteScheduleJob,
  getScheduleJobById,
  uniqueScheduleName,
} from './helpers/scheduler'

export const integrationMeta = { dependsOnModules: ['scheduler', 'audit_logs'] }

async function settleAuditClock(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 50))
}

/**
 * TC-SCHED-015: Regression coverage for issue #13903.
 *
 * Verifies that a tenant admin gets 403 when trying to undo or redo system-scoped
 * scheduler jobs (`scheduler.jobs.create`, `scheduler.jobs.update`, `scheduler.jobs.delete`),
 * while superadmin undo/redo and tenant-scoped schedule undo/redo continue to work.
 */
test.describe('TC-SCHED-015: Operator undo/redo authorization for system-scoped schedules (#13903)', () => {
  test.beforeAll(skipIfUndoTestsDisabled)

  test('blocks tenant admin from undoing or redoing system-scoped create/update/delete (403) while operator and tenant controls work', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const adminToken = await getAuthToken(request, 'admin')
    const sysName = uniqueScheduleName('TC-SCHED-015 System')
    const tenantName = uniqueScheduleName('TC-SCHED-015 Tenant')
    let sysJobId: string | null = null
    let tenantJobId: string | null = null

    try {
      // 1. Superadmin creates a system-scoped job (with default tenant org selected).
      const createRes = await apiRequest(request, 'POST', SCHEDULER_JOBS_PATH, {
        token: superadminToken,
        data: {
          name: sysName,
          description: 'System job for #13903 regression test',
          scopeType: 'system',
          scheduleType: 'cron',
          scheduleValue: '0 0 * * *',
          timezone: 'UTC',
          targetType: 'command',
          targetCommand: SCHEDULER_TEST_COMMAND,
          isEnabled: true,
          sourceType: 'user',
        },
      })
      expect(createRes.status()).toBe(201)
      const createOp = expectOperation(createRes, 'scheduler.jobs.create (system)')
      sysJobId = expectId((await readJsonSafe<{ id?: string }>(createRes))?.id, 'system job id')

      // Tenant admin cannot undo system job create (403).
      const adminUndoCreate = await undoByToken(request, adminToken, createOp.undoToken)
      expect(adminUndoCreate.status(), 'tenant admin undo of system job create must return 403').toBe(403)
      expect(await getScheduleJobById(request, superadminToken, sysJobId)).toBeTruthy()

      // Superadmin undoes create (200); tenant admin cannot redo it (403); superadmin redoes (200).
      const undoneCreateLogId = await undoOk(request, superadminToken, createOp.undoToken, 'superadmin undo system job create')
      expect(await getScheduleJobById(request, superadminToken, sysJobId)).toBeNull()

      const adminRedoCreate = await redoByLogId(request, adminToken, undoneCreateLogId)
      expect(adminRedoCreate.status(), 'tenant admin redo of system job create must return 403').toBe(403)

      await redoOk(request, superadminToken, undoneCreateLogId, 'superadmin redo system job create')
      expect(await getScheduleJobById(request, superadminToken, sysJobId)).toBeTruthy()
      await settleAuditClock()

      // 2. Superadmin updates the system-scoped job.
      const renamedSysName = `${sysName} Updated`
      const updateRes = await apiRequest(request, 'PUT', SCHEDULER_JOBS_PATH, {
        token: superadminToken,
        data: { id: sysJobId, name: renamedSysName },
      })
      expect(updateRes.status()).toBe(200)
      const updateOp = expectOperation(updateRes, 'scheduler.jobs.update (system)')

      const adminUndoUpdate = await undoByToken(request, adminToken, updateOp.undoToken)
      expect(adminUndoUpdate.status(), 'tenant admin undo of system job update must return 403').toBe(403)
      expect((await getScheduleJobById(request, superadminToken, sysJobId))?.name).toBe(renamedSysName)

      const undoneUpdateLogId = await undoOk(request, superadminToken, updateOp.undoToken, 'superadmin undo system job update')
      expect((await getScheduleJobById(request, superadminToken, sysJobId))?.name).toBe(sysName)

      const adminRedoUpdate = await redoByLogId(request, adminToken, undoneUpdateLogId)
      expect(adminRedoUpdate.status(), 'tenant admin redo of system job update must return 403').toBe(403)

      await redoOk(request, superadminToken, undoneUpdateLogId, 'superadmin redo system job update')
      expect((await getScheduleJobById(request, superadminToken, sysJobId))?.name).toBe(renamedSysName)
      await settleAuditClock()

      // 3. Superadmin deletes the system-scoped job.
      const deleteRes = await apiRequest(request, 'DELETE', SCHEDULER_JOBS_PATH, {
        token: superadminToken,
        data: { id: sysJobId },
      })
      expect(deleteRes.status()).toBe(200)
      const deleteOp = expectOperation(deleteRes, 'scheduler.jobs.delete (system)')

      const adminUndoDelete = await undoByToken(request, adminToken, deleteOp.undoToken)
      expect(adminUndoDelete.status(), 'tenant admin undo of system job delete must return 403').toBe(403)
      expect(await getScheduleJobById(request, superadminToken, sysJobId)).toBeNull()

      const undoneDeleteLogId = await undoOk(request, superadminToken, deleteOp.undoToken, 'superadmin undo system job delete')
      expect(await getScheduleJobById(request, superadminToken, sysJobId)).toBeTruthy()

      const adminRedoDelete = await redoByLogId(request, adminToken, undoneDeleteLogId)
      expect(adminRedoDelete.status(), 'tenant admin redo of system job delete must return 403').toBe(403)

      await redoOk(request, superadminToken, undoneDeleteLogId, 'superadmin redo system job delete')
      expect(await getScheduleJobById(request, superadminToken, sysJobId)).toBeNull()
      sysJobId = null

      // 4. Control: tenant admin can still undo and redo a tenant-scoped schedule.
      const tenantCreate = await apiRequest(request, 'POST', SCHEDULER_JOBS_PATH, {
        token: adminToken,
        data: {
          name: tenantName,
          description: 'Tenant job control',
          scopeType: 'tenant',
          scheduleType: 'cron',
          scheduleValue: '0 0 * * *',
          timezone: 'UTC',
          targetType: 'command',
          targetCommand: SCHEDULER_TEST_COMMAND,
          isEnabled: true,
          sourceType: 'user',
        },
      })
      expect(tenantCreate.status()).toBe(201)
      tenantJobId = expectId((await readJsonSafe<{ id?: string }>(tenantCreate))?.id, 'tenant job id')
      await settleAuditClock()

      const tenantUpdate = await apiRequest(request, 'PUT', SCHEDULER_JOBS_PATH, {
        token: adminToken,
        data: { id: tenantJobId, name: `${tenantName} Updated` },
      })
      expect(tenantUpdate.status()).toBe(200)
      const tenantUpdateOp = expectOperation(tenantUpdate, 'scheduler.jobs.update (tenant)')

      const undoneTenantLogId = await undoOk(request, adminToken, tenantUpdateOp.undoToken, 'tenant admin undo own schedule')
      expect((await getScheduleJobById(request, adminToken, tenantJobId))?.name).toBe(tenantName)

      await redoOk(request, adminToken, undoneTenantLogId, 'tenant admin redo own schedule')
      expect((await getScheduleJobById(request, adminToken, tenantJobId))?.name).toBe(`${tenantName} Updated`)
    } finally {
      await deleteScheduleJob(request, superadminToken, sysJobId)
      await deleteScheduleJob(request, adminToken, tenantJobId)
    }
  })
})
