import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { deleteCatalogCategoryIfExists } from '@open-mercato/core/helpers/integration/catalogFixtures'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  expectOperation,
  skipIfUndoTestsDisabled,
  undoOk,
} from '@open-mercato/core/helpers/integration/undoHarness'
import {
  OPTIMISTIC_LOCK_CONFLICT_CODE,
  OPTIMISTIC_LOCK_CONFLICT_ERROR,
  OPTIMISTIC_LOCK_HEADER_NAME,
} from '@open-mercato/shared/lib/crud/optimistic-lock-headers'

const CATEGORIES_PATH = '/api/catalog/categories'

/**
 * TC-CAT-LOCK-001 (issue #15001)
 *
 * Saving, creating, reparenting, deleting, or undoing one catalog category must
 * not advance `updatedAt` on untouched categories in the same organization, so
 * concurrent editors on other categories do not get false 409 optimistic-lock
 * conflicts. True stale writes on the same modified category still return 409.
 *
 * Self-contained: creates its own categories and deletes them in finally.
 */

type CategoryManageItem = {
  id: string
  name: string
  description: string | null
  parentId: string | null
  updatedAt?: string | null
}

async function createCategory(
  request: APIRequestContext,
  token: string,
  name: string,
  parentId: string | null = null,
): Promise<string> {
  const response = await apiRequest(request, 'POST', CATEGORIES_PATH, {
    token,
    data: parentId ? { name, parentId } : { name },
  })
  expect(response.status(), `POST ${CATEGORIES_PATH} should create ${name}`).toBe(201)
  return expectId((await readJsonSafe<Record<string, unknown>>(response))?.id, 'category id')
}

async function readCategory(
  request: APIRequestContext,
  token: string,
  id: string,
): Promise<{ item: CategoryManageItem; updatedAt: string }> {
  const response = await apiRequest(
    request,
    'GET',
    `${CATEGORIES_PATH}?view=manage&ids=${encodeURIComponent(id)}&status=all&page=1&pageSize=1`,
    { token },
  )
  expect(response.status(), `GET ${CATEGORIES_PATH} for ${id} should return 200`).toBe(200)
  const body = await readJsonSafe<{ items?: CategoryManageItem[] }>(response)
  const item = body?.items?.[0]
  expect(item, `category ${id} should be returned`).toBeTruthy()
  expect(typeof item?.updatedAt, `category ${id} should expose updatedAt`).toBe('string')
  const parsed = Date.parse(item!.updatedAt!)
  expect(Number.isFinite(parsed), `updatedAt should parse as a valid date, got ${String(item?.updatedAt)}`).toBe(true)
  return { item: item!, updatedAt: new Date(parsed).toISOString() }
}

async function putCategory(
  request: APIRequestContext,
  token: string,
  data: Record<string, unknown>,
  expectedUpdatedAt?: string,
) {
  return apiRequest(request, 'PUT', CATEGORIES_PATH, {
    token,
    data,
    headers: expectedUpdatedAt ? { [OPTIMISTIC_LOCK_HEADER_NAME]: expectedUpdatedAt } : undefined,
  })
}

async function cleanup(request: APIRequestContext, token: string | null, ids: string[]): Promise<void> {
  if (!token) return
  for (const id of [...ids].reverse()) {
    await deleteCatalogCategoryIfExists(request, token, id)
  }
}

test.describe('TC-CAT-LOCK-001: category writes preserve updatedAt on untouched categories', () => {
  test('saving, creating, reparenting, and deleting other categories does not trigger false 409 on an untouched category', async ({ request }) => {
    const stamp = randomUUID().slice(0, 8)
    const created: string[] = []
    let token: string | null = null

    try {
      token = await getAuthToken(request)
      const furnitureId = await createCategory(request, token, `QA Lock Furniture ${stamp}`)
      created.push(furnitureId)
      const lightingId = await createCategory(request, token, `QA Lock Lighting ${stamp}`)
      created.push(lightingId)

      const furnitureInitial = await readCategory(request, token, furnitureId)
      const lightingInitial = await readCategory(request, token, lightingId)

      // Tab 2 saves Furniture description while Tab 1 keeps Lighting open at lightingInitial.updatedAt
      const furnitureEdit = await putCategory(
        request,
        token,
        { id: furnitureId, name: `QA Lock Furniture ${stamp}`, description: 'Tables and chairs' },
        furnitureInitial.updatedAt,
      )
      expect(furnitureEdit.status(), 'editing Furniture with its current token should succeed').toBe(200)

      // Lighting's updatedAt must remain unchanged and Tab 1's save must succeed without 409
      const lightingAfterFurnitureEdit = await readCategory(request, token, lightingId)
      expect(lightingAfterFurnitureEdit.updatedAt, 'untouched Lighting updatedAt must not change').toBe(
        lightingInitial.updatedAt,
      )

      const lightingEdit = await putCategory(
        request,
        token,
        { id: lightingId, name: `QA Lock Lighting ${stamp}`, description: 'Lamps and bulbs' },
        lightingInitial.updatedAt,
      )
      expect(lightingEdit.status(), 'saving untouched Lighting with its original token should succeed').toBe(200)
      const lightingAfterSave = await readCategory(request, token, lightingId)
      expect(lightingAfterSave.item.description).toBe('Lamps and bulbs')
      expect(lightingAfterSave.updatedAt, 'Lighting updatedAt should advance after its own edit').not.toBe(
        lightingInitial.updatedAt,
      )

      // True conflict on the SAME edited category (Furniture with stale initial token) must still 409
      const staleFurnitureEdit = await putCategory(
        request,
        token,
        { id: furnitureId, name: `QA Lock Furniture ${stamp}`, description: 'Stale overwrite attempt' },
        furnitureInitial.updatedAt,
      )
      expect(staleFurnitureEdit.status(), 'stale edit on the modified category must still return 409').toBe(409)
      const conflictBody = await readJsonSafe<Record<string, unknown>>(staleFurnitureEdit)
      expect(conflictBody).toMatchObject({
        error: OPTIMISTIC_LOCK_CONFLICT_ERROR,
        code: OPTIMISTIC_LOCK_CONFLICT_CODE,
      })

      // Creating a new root category + child and reparenting on another branch must leave Lighting untouched
      const decorId = await createCategory(request, token, `QA Lock Decor ${stamp}`)
      created.push(decorId)
      const chairsId = await createCategory(request, token, `QA Lock Chairs ${stamp}`, furnitureId)
      created.push(chairsId)

      const reparent = await putCategory(request, token, { id: chairsId, parentId: decorId })
      expect(reparent.status(), 'reparenting Chairs to Decor should succeed').toBe(200)

      const deleteChairs = await apiRequest(
        request,
        'DELETE',
        `${CATEGORIES_PATH}?id=${encodeURIComponent(chairsId)}`,
        { token, data: { id: chairsId } },
      )
      expect(deleteChairs.status(), 'deleting Chairs should succeed').toBe(200)

      const lightingAfterOtherOps = await readCategory(request, token, lightingId)
      expect(
        lightingAfterOtherOps.updatedAt,
        'create, reparent, and delete on other branches must not bump Lighting updatedAt',
      ).toBe(lightingAfterSave.updatedAt)

      const lightingSecondEdit = await putCategory(
        request,
        token,
        { id: lightingId, name: `QA Lock Lighting ${stamp}`, description: 'Lamps, bulbs, sconces' },
        lightingAfterSave.updatedAt,
      )
      expect(lightingSecondEdit.status(), 'saving Lighting after unrelated create/reparent/delete should succeed').toBe(200)
    } finally {
      await cleanup(request, token, created)
    }
  })

  test('undoing an update on one category does not trigger false 409 on an untouched category', async ({ request }) => {
    skipIfUndoTestsDisabled()
    const stamp = randomUUID().slice(0, 8)
    const created: string[] = []
    let token: string | null = null

    try {
      token = await getAuthToken(request)
      const furnitureId = await createCategory(request, token, `QA Undo Furniture ${stamp}`)
      created.push(furnitureId)
      const lightingId = await createCategory(request, token, `QA Undo Lighting ${stamp}`)
      created.push(lightingId)

      const lightingBefore = await readCategory(request, token, lightingId)
      const furnitureEdit = await putCategory(request, token, {
        id: furnitureId,
        name: `QA Undo Furniture ${stamp}`,
        description: 'Temporary edit',
      })
      expect(furnitureEdit.status(), 'updating Furniture should succeed').toBe(200)
      const editOp = expectOperation(furnitureEdit, 'catalog.categories.update')

      await undoOk(request, token, editOp.undoToken, 'undoing Furniture update')

      const lightingAfterUndo = await readCategory(request, token, lightingId)
      expect(lightingAfterUndo.updatedAt, 'undo on Furniture must not bump Lighting updatedAt').toBe(
        lightingBefore.updatedAt,
      )

      const lightingEdit = await putCategory(
        request,
        token,
        { id: lightingId, name: `QA Undo Lighting ${stamp}`, description: 'Saved after sibling undo' },
        lightingBefore.updatedAt,
      )
      expect(lightingEdit.status(), 'saving Lighting with pre-undo token should succeed').toBe(200)
    } finally {
      await cleanup(request, token, created)
    }
  })
})
