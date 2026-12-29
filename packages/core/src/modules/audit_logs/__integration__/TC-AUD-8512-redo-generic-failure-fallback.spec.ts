import { expect, test, type Page } from '@playwright/test'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import { createPersonFixture, deletePersonIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { createMinimalRoleUser, type ScopedActor } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import { expectOperation } from '@open-mercato/core/helpers/integration/undoHarness'

export const integrationMeta = { dependsOnModules: ['customers'] }

const UNREGISTERED_COMMAND_ID = 'audit_logs.qa.unregistered_redo_8512'
const AUDIT_LOGS_PATH = '/backend/audit-logs'

type LogState = { commandId: string; executionState: string }

async function readLogState(logId: string): Promise<LogState | null> {
  return withClient(async (client) => {
    const { rows } = await client.query<{ command_id: string; execution_state: string }>(
      'select command_id, execution_state from action_logs where id = $1',
      [logId],
    )
    const row = rows[0]
    return row ? { commandId: row.command_id, executionState: row.execution_state } : null
  })
}

async function setOwnedUndoneCommandId(logId: string, actorUserId: string, commandId: string): Promise<number> {
  return withClient(async (client) => {
    const { rowCount } = await client.query(
      'update action_logs set command_id = $1 where id = $2 and actor_user_id = $3',
      [commandId, logId, actorUserId],
    )
    return rowCount ?? 0
  })
}

async function clickRedoAndExpectBanner(
  page: Page,
  redoName: RegExp,
  expectedBanner: string,
  beforeClick: () => Promise<void>,
) {
  await page.goto(AUDIT_LOGS_PATH)
  const redoButton = page.getByRole('button', { name: redoName })
  await expect(redoButton).toHaveCount(1, { timeout: 30_000 })
  await expect(redoButton).toBeEnabled()
  await beforeClick()
  const redoResponse = page.waitForResponse((response) =>
    new URL(response.url()).pathname === '/api/audit_logs/audit-logs/actions/redo'
    && response.request().method() === 'POST',
  )
  await redoButton.click()
  expect((await redoResponse).status()).toBe(400)
  await expect(page.getByText(expectedBanner, { exact: true })).toBeVisible()
  await expect(redoButton).toBeVisible()
}

/**
 * TC-AUD-8512: The redo route's generic failure fallback is translated in the browser
 * Covers:
 *   - POST /api/customers/people, PUT /api/customers/people
 *   - POST /api/audit_logs/audit-logs/actions/undo (Undo row action on /backend/audit-logs)
 *   - POST /api/audit_logs/audit-logs/actions/redo (Redo row action on /backend/audit-logs)
 *
 * A dedicated actor creates and updates a person, then undoes the update from the Audit Logs
 * page. Only that actor's undone log row has its command id swapped for an unregistered one in
 * the disposable test database, so Redo reaches the command bus and fails with an unexpected
 * error. The banner must show the server's translated generic fallback (not the client-side
 * "Unable to redo action" fallback) in English and Polish, and the log must stay undone.
 */
test.describe('TC-AUD-8512: translated generic redo failure in the browser', () => {
  test('Redo of an unregistered command shows the translated generic error and keeps the action undone', async ({
    page,
    request,
  }) => {
    test.slow()
    let actor: ScopedActor | null = null
    let personId: string | null = null
    let logId: string | null = null
    let originalCommandId: string | null = null

    try {
      actor = await createMinimalRoleUser(request, {
        features: [
          'customers.people.view',
          'customers.people.manage',
          'audit_logs.view_self',
          'audit_logs.undo_self',
          'audit_logs.redo_self',
        ],
        label: 'aud-8512-redo-fallback',
      })
      const suffix = `${Date.now()}`
      personId = await createPersonFixture(request, actor.token, {
        firstName: 'Redo',
        lastName: `Fallback ${suffix}`,
        displayName: `Redo Fallback ${suffix}`,
      })
      const updateResponse = await apiRequest(request, 'PUT', '/api/customers/people', {
        token: actor.token,
        data: { id: personId, firstName: `Redone ${suffix}` },
      })
      expect(updateResponse.ok(), `person update status ${updateResponse.status()}`).toBeTruthy()
      const updateOperation = expectOperation(updateResponse, 'customers person update')
      logId = updateOperation.logId

      await actor.openSession(page, { locale: 'en' })
      await page.goto(AUDIT_LOGS_PATH)
      const undoButton = page.getByRole('button', { name: /^Undo this action:/ })
      await expect(undoButton).toHaveCount(1, { timeout: 30_000 })
      await undoButton.click()
      await expect(page.getByRole('button', { name: /^Redo this action:/ })).toHaveCount(1)
      await expect.poll(async () => (await readLogState(logId!))?.executionState).toBe('undone')

      originalCommandId = (await readLogState(logId))?.commandId ?? null
      expect(originalCommandId, 'stored command id of the undone log').toBeTruthy()

      await clickRedoAndExpectBanner(page, /^Redo this action:/, 'Redo failed', async () => {
        expect(await setOwnedUndoneCommandId(logId!, actor!.userId, UNREGISTERED_COMMAND_ID)).toBe(1)
      })
      expect(await readLogState(logId)).toEqual({ commandId: UNREGISTERED_COMMAND_ID, executionState: 'undone' })

      // Restoring the command id lets the next page load show the Redo button again before
      // swapping it to an unregistered id right before clicking in Polish.
      expect(await setOwnedUndoneCommandId(logId, actor.userId, originalCommandId!)).toBe(1)
      await actor.openSession(page, { locale: 'pl' })
      await clickRedoAndExpectBanner(page, /^Ponów:/, 'Nie udało się przywrócić operacji', async () => {
        expect(await setOwnedUndoneCommandId(logId!, actor!.userId, UNREGISTERED_COMMAND_ID)).toBe(1)
      })
      expect(await readLogState(logId)).toEqual({ commandId: UNREGISTERED_COMMAND_ID, executionState: 'undone' })

      // On reload, an unregistered command fails closed and hides the Redo button.
      await page.goto(AUDIT_LOGS_PATH)
      await expect(page.getByRole('button', { name: /^Ponów:/ })).toHaveCount(0)
    } finally {
      if (logId && originalCommandId && actor) {
        await setOwnedUndoneCommandId(logId, actor.userId, originalCommandId)
      }
      if (actor) {
        await deletePersonIfExists(request, actor.token, personId)
        await actor.cleanup()
      }
    }
  })
})
