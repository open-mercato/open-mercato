import { expect, test } from '@playwright/test'
import { createMinimalRoleUser } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createCompanyFixture,
  createDealFixture,
  createPersonFixture,
  deleteEntityIfExists,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/crmFixtures'
import {
  expectOperation,
  runCrudUndoRoundTrip,
  skipIfUndoTestsDisabled,
  undoByToken,
  undoOk,
} from '@open-mercato/core/helpers/integration/undoHarness'

/**
 * TC-UNDO-001 customers.companies (#2572).
 *
 * Covers create→undo (I3/I5), update→undo→redo (I1/I6), and delete→undo (I2)
 * through the public API and real undo/redo endpoints.
 */
test.describe('TC-UNDO-001 customers.companies undo/redo', () => {
  test.beforeAll(() => {
    skipIfUndoTestsDisabled()
  })

  test('companies CRUD commands restore scalar state on undo/redo', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')

    await runCrudUndoRoundTrip(request, token, {
      label: 'customers.companies',
      collectionPath: '/api/customers/companies',
      readPath: (id) => `/api/customers/companies/${encodeURIComponent(id)}`,
      field: 'displayName',
      createPayload: (stamp) => ({
        displayName: `Undo Company ${stamp}`,
        primaryEmail: `company-${stamp}@example.com`,
      }),
      updatePayload: (id, stamp) => ({
        id,
        displayName: `Undo Company Renamed ${stamp}`,
        primaryEmail: `company-renamed-${stamp}@example.com`,
      }),
    })
  })

  test('undoing a rename cannot replace a different editor’s later name', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const stamp = Date.now()
    const editor = await createMinimalRoleUser(request, {
      features: ['customers.companies.view', 'customers.companies.manage'],
      label: 'crm-company-undo-editor',
    })
    let id: string | null = null
    try {
      id = await createCompanyFixture(request, token, `Initial name ${stamp}`)
      const rename = await apiRequest(request, 'PUT', '/api/customers/companies', {
        token, data: { id, displayName: `First name ${stamp}` },
      })
      const operation = expectOperation(rename, 'first rename')
      const latest = `Second name ${stamp}`
      const edit = await apiRequest(request, 'PUT', '/api/customers/companies', {
        token: editor.token, data: { id, displayName: latest },
      })
      expect(edit.status(), await edit.text()).toBe(200)
      const undo = await undoByToken(request, token, operation.undoToken)
      expect(undo.status(), await undo.text()).toBe(409)
      const company = await apiRequest(request, 'GET', `/api/customers/companies/${id}`, { token })
      expect(await readJsonSafe(company)).toMatchObject({ company: { displayName: latest } })
    } finally {
      await deleteEntityIfExists(request, token, '/api/customers/companies', id)
      await editor.cleanup()
    }
  })

  test('undoing a rename keeps a later deal link and a transferred employee', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const stamp = `${Date.now()}-${test.info().workerIndex}`
    const originalName = `Former employer ${stamp}`
    let formerId: string | null = null
    let currentId: string | null = null
    let personId: string | null = null
    let dealId: string | null = null
    try {
      formerId = await createCompanyFixture(request, token, originalName)
      currentId = await createCompanyFixture(request, token, `New employer ${stamp}`)
      personId = await createPersonFixture(request, token, {
        firstName: 'Transferred', lastName: stamp, displayName: `Transferred ${stamp}`, companyEntityId: formerId,
      })
      const rename = await apiRequest(request, 'PUT', '/api/customers/companies', {
        token, data: { id: formerId, displayName: `Renamed ${stamp}` },
      })
      expect(rename.status(), await rename.text()).toBe(200)
      const operation = expectOperation(rename, 'company rename')
      dealId = await createDealFixture(request, token, { title: `Added later ${stamp}`, companyIds: [formerId] })
      const transfer = await apiRequest(request, 'PUT', '/api/customers/people', {
        token, data: { id: personId, companyEntityId: currentId },
      })
      expect(transfer.status(), await transfer.text()).toBe(200)
      await undoOk(request, token, operation.undoToken, 'company rename')

      const company = await apiRequest(request, 'GET', `/api/customers/companies/${formerId}`, { token })
      expect(await readJsonSafe(company)).toMatchObject({ company: { displayName: originalName } })
      const deal = await apiRequest(request, 'GET', `/api/customers/deals/${dealId}?include=people,companies`, { token })
      expect(await readJsonSafe(deal)).toMatchObject({ linkedCompanyIds: [formerId] })
      const person = await apiRequest(request, 'GET', `/api/customers/people/${personId}`, { token })
      expect(await readJsonSafe(person)).toMatchObject({ profile: { companyEntityId: currentId } })
      const links = await apiRequest(request, 'GET', `/api/customers/people/${personId}/companies`, { token })
      expect((await readJsonSafe<{ items: unknown[] }>(links))?.items)
        .toContainEqual(expect.objectContaining({ companyId: currentId, isPrimary: true }))
    } finally {
      await deleteEntityIfExists(request, token, '/api/customers/deals', dealId)
      await deleteEntityIfExists(request, token, '/api/customers/people', personId)
      await deleteEntityIfExists(request, token, '/api/customers/companies', currentId)
      await deleteEntityIfExists(request, token, '/api/customers/companies', formerId)
    }
  })
})
