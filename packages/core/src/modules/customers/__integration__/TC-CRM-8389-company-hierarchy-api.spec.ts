import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { createPersonFixture, deleteEntityByBody } from '@open-mercato/core/modules/core/__integration__/helpers/crmFixtures'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { expectOperation, redoByLogId, redoOk, undoByToken, undoOk, undoTestsDisabled } from '@open-mercato/core/helpers/integration/undoHarness'

/**
 * TC-CRM-8389: company hierarchy (parent company) through the public API.
 * Spec: .ai/specs/2026-10-22-crm-company-hierarchy.md
 *
 * Every fixture is created here and removed in `finally`, children before parents.
 */

const COMPANIES_PATH = '/api/customers/companies'
const DEFINITIONS_PATH = '/api/entities/definitions'
const MISSING_ID = '9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d'

type HierarchyRef = { id: string; displayName: string; isActive: boolean; updatedAt: string }
type HierarchyView = {
  parent: HierarchyRef | null
  ancestors: HierarchyRef[]
  children: HierarchyRef[]
  page: number
  pageSize: number
  total: number
}

async function createCompany(
  request: APIRequestContext,
  token: string,
  displayName: string,
  extra: Record<string, unknown> = {},
): Promise<string> {
  const response = await apiRequest(request, 'POST', COMPANIES_PATH, { token, data: { displayName, ...extra } })
  expect(response.status(), `create ${displayName}`).toBe(201)
  return expectId((await readJsonSafe<{ id?: string }>(response))?.id, `${displayName} id`)
}

async function companyExists(request: APIRequestContext, token: string, id: string): Promise<boolean> {
  const response = await apiRequest(request, 'GET', `${COMPANIES_PATH}/${id}`, { token })
  return response.status() === 200
}

async function readParent(request: APIRequestContext, token: string, id: string): Promise<string | null> {
  const response = await apiRequest(request, 'GET', `${COMPANIES_PATH}/${id}`, { token })
  expect(response.status(), 'company detail').toBe(200)
  const body = await readJsonSafe<{ profile?: { parentCompanyId?: string | null } | null }>(response)
  return body?.profile?.parentCompanyId ?? null
}

async function readHierarchy(request: APIRequestContext, token: string, id: string, query = ''): Promise<HierarchyView> {
  const response = await apiRequest(request, 'GET', `${COMPANIES_PATH}/${id}/hierarchy${query}`, { token })
  expect(response.status(), `hierarchy of ${id}`).toBe(200)
  return (await readJsonSafe<HierarchyView>(response)) as HierarchyView
}

async function updateCompany(request: APIRequestContext, token: string, data: Record<string, unknown>) {
  const response = await apiRequest(request, 'PUT', COMPANIES_PATH, { token, data })
  return { response, status: response.status(), body: await readJsonSafe<Record<string, unknown>>(response) }
}

async function cleanup(request: APIRequestContext, token: string, ids: Array<string | null>) {
  for (const id of ids) {
    if (!id) continue
    await apiRequest(request, 'PUT', COMPANIES_PATH, { token, data: { id, parentCompanyId: null } }).catch(() => undefined)
  }
  for (const id of ids) await deleteEntityByBody(request, token, COMPANIES_PATH, id)
}

test.describe('TC-CRM-8389: company hierarchy API', () => {
  test('creates, lists, reads and navigates a three-level group', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const stamp = Date.now()
    let rootId: string | null = null
    let middleId: string | null = null
    let leafId: string | null = null
    let siblingId: string | null = null
    try {
      rootId = await createCompany(request, token, `QA Hier Root ${stamp}`)
      middleId = await createCompany(request, token, `QA Hier Middle ${stamp}`, { parentCompanyId: rootId })
      leafId = await createCompany(request, token, `QA Hier Leaf ${stamp}`, { parentCompanyId: middleId })
      siblingId = await createCompany(request, token, `QA Hier Sibling ${stamp}`, { parentCompanyId: rootId })

      expect(await readParent(request, token, middleId)).toBe(rootId)
      expect(await readParent(request, token, rootId)).toBeNull()

      const listResponse = await apiRequest(request, 'GET', `${COMPANIES_PATH}?parentCompanyId=${rootId}&pageSize=50`, { token })
      expect(listResponse.status()).toBe(200)
      const list = await readJsonSafe<{ items?: Array<{ id: string; parent_company_id?: string | null }>; total?: number }>(listResponse)
      expect((list?.items ?? []).map((item) => item.id).sort()).toEqual([middleId, siblingId].sort())
      expect(list?.total).toBe(2)
      expect((list?.items ?? []).every((item) => item.parent_company_id === rootId)).toBe(true)

      const leafView = await readHierarchy(request, token, leafId)
      expect(leafView.ancestors.map((ref) => ref.id)).toEqual([rootId, middleId])
      expect(leafView.parent?.id).toBe(middleId)
      expect(leafView.parent?.displayName).toBe(`QA Hier Middle ${stamp}`)
      expect(leafView.total).toBe(0)

      const rootView = await readHierarchy(request, token, rootId)
      expect(rootView.parent).toBeNull()
      expect(rootView.children.map((ref) => ref.id)).toEqual([middleId, siblingId])
      expect(rootView.total).toBe(2)

      const secondPage = await readHierarchy(request, token, rootId, '?page=2&pageSize=1')
      expect(secondPage.children.map((ref) => ref.id)).toEqual([siblingId])
      expect(secondPage).toMatchObject({ page: 2, pageSize: 1, total: 2 })
    } finally {
      await cleanup(request, token, [leafId, siblingId, middleId, rootId])
    }
  })

  test('keeps the parent on unrelated edits, detaches with null and rejects invalid targets', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const stamp = Date.now()
    let parentId: string | null = null
    let childId: string | null = null
    let personId: string | null = null
    let orphanId: string | null = null
    try {
      parentId = await createCompany(request, token, `QA Hier Parent ${stamp}`)
      childId = await createCompany(request, token, `QA Hier Child ${stamp}`, { parentCompanyId: parentId })
      personId = await createPersonFixture(request, token, {
        firstName: 'Hier',
        lastName: `Person ${stamp}`,
        displayName: `Hier Person ${stamp}`,
      })

      expect((await updateCompany(request, token, { id: childId, legalName: `Child Ltd ${stamp}` })).status).toBe(200)
      expect(await readParent(request, token, childId)).toBe(parentId)

      expect((await updateCompany(request, token, { id: childId, parentCompanyId: parentId })).status).toBe(200)
      expect(await readParent(request, token, childId)).toBe(parentId)

      const selfLink = await updateCompany(request, token, { id: childId, parentCompanyId: childId })
      expect(selfLink.status).toBe(400)
      expect(selfLink.body?.fieldErrors).toMatchObject({ parentCompanyId: expect.any(String) })

      const cycle = await updateCompany(request, token, { id: parentId, parentCompanyId: childId })
      expect(cycle.status).toBe(409)
      expect(cycle.body?.code).toBe('company_hierarchy_conflict')
      expect(await readParent(request, token, parentId)).toBeNull()

      for (const target of [personId, MISSING_ID]) {
        const rejected = await updateCompany(request, token, { id: childId, parentCompanyId: target })
        expect(rejected.status, `parent ${target}`).toBe(404)
        expect(rejected.body?.fieldErrors).toMatchObject({ parentCompanyId: expect.any(String) })
      }
      const createWithMissing = await apiRequest(request, 'POST', COMPANIES_PATH, {
        token,
        data: { displayName: `QA Hier Orphan ${stamp}`, parentCompanyId: MISSING_ID },
      })
      if (createWithMissing.ok()) orphanId = (await readJsonSafe<{ id?: string }>(createWithMissing))?.id ?? null
      expect(createWithMissing.status()).toBe(404)
      expect(await readParent(request, token, childId)).toBe(parentId)

      expect((await updateCompany(request, token, { id: childId, parentCompanyId: null })).status).toBe(200)
      expect(await readParent(request, token, childId)).toBeNull()
      expect((await readHierarchy(request, token, parentId)).total).toBe(0)
    } finally {
      await deleteEntityByBody(request, token, '/api/customers/people', personId)
      await cleanup(request, token, [orphanId, childId, parentId])
    }
  })

  test('writes custom fields in the same request as a parent change', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const stamp = Date.now()
    const key = `hier_cf_${stamp}`
    let definitionCreated = false
    let firstParentId: string | null = null
    let secondParentId: string | null = null
    let childId: string | null = null
    const readCustomField = async (id: string) => {
      const response = await apiRequest(request, 'GET', `${COMPANIES_PATH}/${id}`, { token })
      return (await readJsonSafe<{ customFields?: Record<string, unknown> }>(response))?.customFields?.[key]
    }
    try {
      const definition = await apiRequest(request, 'POST', DEFINITIONS_PATH, {
        token,
        data: { entityId: 'customers:company', key, kind: 'integer', label: `Hierarchy CF ${stamp}`, formEditable: true },
      })
      expect(definition.status(), 'custom field definition').toBeLessThan(300)
      definitionCreated = true

      firstParentId = await createCompany(request, token, `QA Hier CF Parent A ${stamp}`)
      secondParentId = await createCompany(request, token, `QA Hier CF Parent B ${stamp}`)
      childId = await createCompany(request, token, `QA Hier CF Child ${stamp}`, { parentCompanyId: firstParentId, [`cf_${key}`]: 5 })
      expect(await readParent(request, token, childId)).toBe(firstParentId)
      expect(await readCustomField(childId)).toBe(5)

      const moved = await updateCompany(request, token, { id: childId, parentCompanyId: secondParentId, [`cf_${key}`]: 7 })
      expect(moved.status, JSON.stringify(moved.body)).toBe(200)
      expect(await readParent(request, token, childId)).toBe(secondParentId)
      expect(await readCustomField(childId)).toBe(7)
    } finally {
      await cleanup(request, token, [childId, secondParentId, firstParentId])
      if (definitionCreated) {
        await apiRequest(request, 'DELETE', `${DEFINITIONS_PATH}?entityId=customers:company&key=${key}`, { token }).catch(() => undefined)
      }
    }
  })

  test('refuses to delete a parent until its child companies are detached', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const stamp = Date.now()
    let parentId: string | null = null
    let childId: string | null = null
    try {
      parentId = await createCompany(request, token, `QA Hier Del Parent ${stamp}`)
      childId = await createCompany(request, token, `QA Hier Del Child ${stamp}`, { parentCompanyId: parentId })

      const blocked = await apiRequest(request, 'DELETE', COMPANIES_PATH, { token, data: { id: parentId } })
      expect(blocked.status()).toBe(422)
      const body = await readJsonSafe<{ code?: string; error?: string }>(blocked)
      expect(body?.code).toBe('COMPANY_HAS_DEPENDENTS')
      expect(body?.error ?? '').toMatch(/child compan/i)

      const childDelete = await apiRequest(request, 'DELETE', COMPANIES_PATH, { token, data: { id: childId } })
      expect(childDelete.status()).toBe(200)
      childId = null
      const parentDelete = await apiRequest(request, 'DELETE', COMPANIES_PATH, { token, data: { id: parentId } })
      expect(parentDelete.status()).toBe(200)
      parentId = null
    } finally {
      await cleanup(request, token, [childId, parentId])
    }
  })

  test('undo of a reparent restores the previous parent', async ({ request }) => {
    test.skip(undoTestsDisabled(), 'undo/redo integration tests disabled')
    const token = await getAuthToken(request, 'admin')
    const stamp = Date.now()
    let firstParentId: string | null = null
    let secondParentId: string | null = null
    let childId: string | null = null
    try {
      firstParentId = await createCompany(request, token, `QA Hier Undo A ${stamp}`)
      secondParentId = await createCompany(request, token, `QA Hier Undo B ${stamp}`)
      childId = await createCompany(request, token, `QA Hier Undo Child ${stamp}`, { parentCompanyId: firstParentId })

      const move = await updateCompany(request, token, { id: childId, parentCompanyId: secondParentId })
      expect(move.status).toBe(200)
      expect(await readParent(request, token, childId)).toBe(secondParentId)

      await undoOk(request, token, expectOperation(move.response, 'reparent').undoToken, 'reparent')
      expect(await readParent(request, token, childId)).toBe(firstParentId)
    } finally {
      await cleanup(request, token, [childId, secondParentId, firstParentId])
    }
  })

  test('refuses to redo a reparent that a newer reparent has replaced', async ({ request }) => {
    test.skip(undoTestsDisabled(), 'undo/redo integration tests disabled')
    const token = await getAuthToken(request, 'admin')
    const stamp = Date.now()
    let firstParentId: string | null = null
    let secondParentId: string | null = null
    let thirdParentId: string | null = null
    let childId: string | null = null
    try {
      firstParentId = await createCompany(request, token, `QA Hier Redo A ${stamp}`)
      secondParentId = await createCompany(request, token, `QA Hier Redo B ${stamp}`)
      thirdParentId = await createCompany(request, token, `QA Hier Redo C ${stamp}`)
      childId = await createCompany(request, token, `QA Hier Redo Moved ${stamp}`, { parentCompanyId: firstParentId })

      const move = await updateCompany(request, token, { id: childId, parentCompanyId: secondParentId })
      expect(move.status).toBe(200)
      const moveOperation = expectOperation(move.response, 'reparent')
      await undoOk(request, token, moveOperation.undoToken, 'reparent')
      expect(await readParent(request, token, childId)).toBe(firstParentId)

      const newerMove = await updateCompany(request, token, { id: childId, parentCompanyId: thirdParentId })
      expect(newerMove.status).toBe(200)

      const refused = await redoByLogId(request, token, moveOperation.logId)
      expect(refused.status()).toBe(409)
      expect((await readJsonSafe<{ code?: string }>(refused))?.code).toBe('company_hierarchy_conflict')
      expect(await readParent(request, token, childId)).toBe(thirdParentId)
    } finally {
      await cleanup(request, token, [childId, thirdParentId, secondParentId, firstParentId])
    }
  })

  test('redo of an edit that kept the parent leaves a newer reparent in place', async ({ request }) => {
    test.skip(undoTestsDisabled(), 'undo/redo integration tests disabled')
    const token = await getAuthToken(request, 'admin')
    const stamp = Date.now()
    let firstParentId: string | null = null
    let secondParentId: string | null = null
    let childId: string | null = null
    try {
      firstParentId = await createCompany(request, token, `QA Hier Keep A ${stamp}`)
      secondParentId = await createCompany(request, token, `QA Hier Keep B ${stamp}`)
      childId = await createCompany(request, token, `QA Hier Keep Child ${stamp}`, { parentCompanyId: firstParentId })

      const rename = await updateCompany(request, token, {
        id: childId,
        legalName: `QA Hier Keep Legal ${stamp}`,
        parentCompanyId: firstParentId,
      })
      expect(rename.status).toBe(200)
      const renameOperation = expectOperation(rename.response, 'rename')
      await undoOk(request, token, renameOperation.undoToken, 'rename')

      const move = await updateCompany(request, token, { id: childId, parentCompanyId: secondParentId })
      expect(move.status).toBe(200)

      await redoOk(request, token, renameOperation.logId, 'rename')
      expect(await readParent(request, token, childId)).toBe(secondParentId)
    } finally {
      await cleanup(request, token, [childId, secondParentId, firstParentId])
    }
  })

  test('undoing a parent and child delete restores the child under its parent, parent first', async ({ request }) => {
    test.skip(undoTestsDisabled(), 'undo/redo integration tests disabled')
    const token = await getAuthToken(request, 'admin')
    const stamp = Date.now()
    let parentId: string | null = null
    let childId: string | null = null
    try {
      parentId = await createCompany(request, token, `QA Hier DelUndo Parent ${stamp}`)
      childId = await createCompany(request, token, `QA Hier DelUndo Child ${stamp}`, { parentCompanyId: parentId })
      const childDelete = await apiRequest(request, 'DELETE', COMPANIES_PATH, { token, data: { id: childId } })
      expect(childDelete.status()).toBe(200)
      const parentDelete = await apiRequest(request, 'DELETE', COMPANIES_PATH, { token, data: { id: parentId } })
      expect(parentDelete.status()).toBe(200)

      await undoOk(request, token, expectOperation(parentDelete, 'parent delete').undoToken, 'parent delete')
      await undoOk(request, token, expectOperation(childDelete, 'child delete').undoToken, 'child delete')
      expect(await readParent(request, token, childId)).toBe(parentId)
    } finally {
      await cleanup(request, token, [childId, parentId])
    }
  })

  test('refuses to restore a deleted child while its parent is still deleted', async ({ request }) => {
    test.skip(undoTestsDisabled(), 'undo/redo integration tests disabled')
    const token = await getAuthToken(request, 'admin')
    const stamp = Date.now()
    let parentId: string | null = null
    let childId: string | null = null
    try {
      parentId = await createCompany(request, token, `QA Hier Orphan Parent ${stamp}`)
      childId = await createCompany(request, token, `QA Hier Orphan Child ${stamp}`, { parentCompanyId: parentId })
      const childDelete = await apiRequest(request, 'DELETE', COMPANIES_PATH, { token, data: { id: childId } })
      expect(childDelete.status()).toBe(200)
      const parentDelete = await apiRequest(request, 'DELETE', COMPANIES_PATH, { token, data: { id: parentId } })
      expect(parentDelete.status()).toBe(200)
      parentId = null

      const refused = await undoByToken(request, token, expectOperation(childDelete, 'child delete').undoToken)
      expect(refused.status()).toBe(409)
      expect((await readJsonSafe<{ code?: string }>(refused))?.code).toBe('company_hierarchy_conflict')
      expect(await companyExists(request, token, childId)).toBe(false)
      childId = null
    } finally {
      await cleanup(request, token, [childId, parentId])
    }
  })

  test('keeps the parent across repeated undo and redo of a create', async ({ request }) => {
    test.skip(undoTestsDisabled(), 'undo/redo integration tests disabled')
    const token = await getAuthToken(request, 'admin')
    const stamp = Date.now()
    let parentId: string | null = null
    let childId: string | null = null
    try {
      parentId = await createCompany(request, token, `QA Hier Redo Parent ${stamp}`)
      const created = await apiRequest(request, 'POST', COMPANIES_PATH, {
        token,
        data: { displayName: `QA Hier Redo Child ${stamp}`, parentCompanyId: parentId },
      })
      expect(created.status()).toBe(201)
      const createOperation = expectOperation(created, 'child create')
      childId = expectId((await readJsonSafe<{ id?: string }>(created))?.id, 'child id')

      await undoOk(request, token, createOperation.undoToken, 'child create')
      expect(await companyExists(request, token, childId)).toBe(false)
      const firstRedo = await redoOk(request, token, createOperation.logId, 'child create')
      expect(await readParent(request, token, childId)).toBe(parentId)

      await undoOk(request, token, firstRedo.undoToken as string, 'child create redo')
      expect(await companyExists(request, token, childId)).toBe(false)
      await redoOk(request, token, firstRedo.logId, 'child create redo')
      expect(await readParent(request, token, childId)).toBe(parentId)
    } finally {
      await cleanup(request, token, [childId, parentId])
    }
  })

  test('refuses to undo the create of a company that has gained child companies', async ({ request }) => {
    test.skip(undoTestsDisabled(), 'undo/redo integration tests disabled')
    const token = await getAuthToken(request, 'admin')
    const stamp = Date.now()
    let parentId: string | null = null
    let childId: string | null = null
    try {
      const created = await apiRequest(request, 'POST', COMPANIES_PATH, { token, data: { displayName: `QA Hier UndoCreate ${stamp}` } })
      expect(created.status()).toBe(201)
      parentId = expectId((await readJsonSafe<{ id?: string }>(created))?.id, 'parent id')
      childId = await createCompany(request, token, `QA Hier UndoCreate Child ${stamp}`, { parentCompanyId: parentId })

      const refused = await undoByToken(request, token, expectOperation(created, 'parent create').undoToken)
      expect(refused.status()).toBe(422)
      expect((await readJsonSafe<{ code?: string }>(refused))?.code).toBe('COMPANY_HAS_DEPENDENTS')
      expect(await companyExists(request, token, parentId)).toBe(true)
    } finally {
      await cleanup(request, token, [childId, parentId])
    }
  })

  test('rejects a parent that would put more than 32 levels of parent companies above a company', async ({ request }) => {
    test.slow()
    const token = await getAuthToken(request, 'admin')
    const stamp = Date.now()
    const chain: string[] = []
    try {
      for (let level = 0; level <= 32; level += 1) {
        chain.push(await createCompany(request, token, `QA Hier Depth ${level} ${stamp}`, level ? { parentCompanyId: chain[level - 1] } : {}))
      }
      const deepest = await readHierarchy(request, token, chain[32])
      expect(deepest.ancestors).toHaveLength(32)

      const tooDeep = await apiRequest(request, 'POST', COMPANIES_PATH, {
        token,
        data: { displayName: `QA Hier Depth 33 ${stamp}`, parentCompanyId: chain[32] },
      })
      expect(tooDeep.status()).toBe(400)
      expect(await readJsonSafe<{ fieldErrors?: Record<string, string> }>(tooDeep)).toMatchObject({
        fieldErrors: { parentCompanyId: expect.any(String) },
      })
    } finally {
      await cleanup(request, token, [...chain].reverse())
    }
  })

  test('answers 404 for unknown companies and 400 for invalid paging', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const missing = await apiRequest(request, 'GET', `${COMPANIES_PATH}/${MISSING_ID}/hierarchy`, { token })
    expect(missing.status()).toBe(404)
    const tooLarge = await apiRequest(request, 'GET', `${COMPANIES_PATH}/${MISSING_ID}/hierarchy?pageSize=101`, { token })
    expect(tooLarge.status()).toBe(400)
  })
})
