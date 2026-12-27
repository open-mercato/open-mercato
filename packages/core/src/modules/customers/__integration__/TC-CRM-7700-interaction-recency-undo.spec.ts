import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { deleteGeneralEntityIfExists, expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createInteractionFixture, expectInteractionRecency } from '@open-mercato/core/helpers/integration/interactionFixtures'
import { expectOperation, redoOk, skipIfUndoTestsDisabled, undoOk } from '@open-mercato/core/helpers/integration/undoHarness'

export const integrationMeta = { dependsOnModules: ['audit_logs'] }

const interactions = '/api/customers/interactions'
const first = '2025-01-01T10:00:00.000Z'
const second = '2025-01-02T10:00:00.000Z'

type Cleanup = () => Promise<void>

async function createParent(request: APIRequestContext, token: string, cleanup: Cleanup[], collection: 'people' | 'deals') {
  const path = `/api/customers/${collection}`
  const name = randomUUID()
  const data = collection === 'deals'
    ? { title: `Recency undo ${name}` }
    : { firstName: 'Recency', lastName: name, displayName: `Recency undo ${name}` }
  const response = await apiRequest(request, 'POST', path, { token, data })
  expect(response.status(), `POST ${path}`).toBe(201)
  const id = expectId((await readJsonSafe<{ id: string }>(response))?.id, `New ${collection} id`)
  cleanup.push(() => deleteGeneralEntityIfExists(request, token, path, id))
  return id
}

async function createInteraction(
  request: APIRequestContext,
  token: string,
  cleanup: Cleanup[],
  input: Parameters<typeof createInteractionFixture>[2],
) {
  const id = await createInteractionFixture(request, token, input)
  cleanup.push(() => deleteGeneralEntityIfExists(request, token, interactions, id))
  return id
}

test.describe('TC-CRM-7700: last contacted after undo and redo', () => {
  test.beforeEach(() => {
    skipIfUndoTestsDisabled()
  })

  test('delete, undo and redo move the date between the latest and the next visible call', async ({ request }) => {
    const cleanup: Cleanup[] = []
    try {
      const token = await getAuthToken(request, 'admin')
      const person = await createParent(request, token, cleanup, 'people')
      const deal = await createParent(request, token, cleanup, 'deals')
      const other = await createParent(request, token, cleanup, 'deals')
      const call = { interactionType: 'call', status: 'done', entityId: person }
      await createInteraction(request, token, cleanup, { ...call, dealId: other, occurredAt: first })
      const latest = await createInteraction(request, token, cleanup, { ...call, dealId: deal, occurredAt: second })
      const check = async (present: boolean) => {
        await expectInteractionRecency(request, { token }, 'people', { [person]: present ? second : first })
        await expectInteractionRecency(request, { token }, 'deals', { [deal]: present ? second : null, [other]: first })
      }
      await check(true)
      const deleted = await apiRequest(request, 'DELETE', `${interactions}?id=${latest}`, { token })
      expect(deleted.status()).toBe(200)
      const operation = expectOperation(deleted, 'customers.interactions.delete')
      await check(false)
      await undoOk(request, token, operation.undoToken, 'restore the latest call')
      await check(true)
      await redoOk(request, token, operation.logId, 'delete the latest call again')
      await check(false)
    } finally {
      for (const remove of cleanup.reverse()) await remove()
    }
  })

  test('undoing and redoing a completion removes and restores the date', async ({ request }) => {
    const cleanup: Cleanup[] = []
    try {
      const token = await getAuthToken(request, 'admin')
      const person = await createParent(request, token, cleanup, 'people')
      const deal = await createParent(request, token, cleanup, 'deals')
      const planned = await createInteraction(request, token, cleanup, {
        entityId: person, dealId: deal, interactionType: 'meeting', status: 'planned', occurredAt: null,
      })
      const check = async (expected: string | null) => {
        await expectInteractionRecency(request, { token }, 'people', { [person]: expected })
        await expectInteractionRecency(request, { token }, 'deals', { [deal]: expected })
      }
      await check(null)
      const completed = await apiRequest(request, 'POST', `${interactions}/complete`, {
        token, data: { id: planned, occurredAt: first },
      })
      expect(completed.status()).toBe(200)
      const operation = expectOperation(completed, 'customers.interactions.complete')
      await check(first)
      await undoOk(request, token, operation.undoToken, 'reopen the meeting')
      await check(null)
      await redoOk(request, token, operation.logId, 'complete the meeting again')
      await check(first)
    } finally {
      for (const remove of cleanup.reverse()) await remove()
    }
  })
})
