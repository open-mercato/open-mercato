import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { expectOperation, redoByLogId, redoOk, undoByToken, undoOk, undoTestsDisabled } from '@open-mercato/core/helpers/integration/undoHarness'
import {
  COMPANIES_PATH,
  LINKS_PATH,
  LINK_TYPES_PATH,
  cleanupRelationshipFixtures,
  createCompany,
  createLink,
  createLinkType,
  postLink,
  readErrorCode,
  readLinks,
} from './helpers/companyLinksFixtures'

/**
 * TC-CRM-REL-001, 003, 004, 005, 006, 010 and 015 (API): relationship types and company relationships.
 * Spec: .ai/specs/2026-10-26-crm-company-relationships.md
 *
 * Every fixture is created here and removed in `finally`: relationships, then types, then companies.
 */

const MISSING_ID = '9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d'

type LinkTypeListItem = { id: string; name: string; dependencyType: string; parentLabel: string | null; childLabel: string | null; usageCount: number; updatedAt: string | null }

test.describe('TC-CRM-REL: company relationships API', () => {
  test('TC-CRM-REL-001: relationship type CRUD, label rules and duplicate names', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const stamp = Date.now()
    const typeIds: Array<string | null> = []
    try {
      const missingLabels = await apiRequest(request, 'POST', LINK_TYPES_PATH, {
        token,
        data: { name: `QA Rel Franchise ${stamp}`, dependencyType: 'parent_child', parentLabel: 'Franchisor' },
      })
      expect(missingLabels.status()).toBe(400)

      const franchiseId = await createLinkType(request, token, {
        name: `QA Rel Franchise ${stamp}`,
        dependencyType: 'parent_child',
        parentLabel: 'Franchisor',
        childLabel: 'Franchisee',
      })
      typeIds.push(franchiseId)
      const partnerId = await createLinkType(request, token, {
        name: `QA Rel Partner ${stamp}`,
        dependencyType: 'equal',
        parentLabel: 'ignored',
        childLabel: 'ignored',
      })
      typeIds.push(partnerId)

      const duplicate = await apiRequest(request, 'POST', LINK_TYPES_PATH, {
        token,
        data: { name: `  qa rel PARTNER ${stamp} `, dependencyType: 'equal' },
      })
      expect(duplicate.status()).toBe(409)
      expect(await readErrorCode(duplicate)).toBe('company_link_type_duplicate_name')

      const list = await apiRequest(request, 'GET', `${LINK_TYPES_PATH}?search=${encodeURIComponent(`QA Rel Partner ${stamp}`)}`, { token })
      expect(list.status()).toBe(200)
      const items = (await readJsonSafe<{ items?: LinkTypeListItem[] }>(list))?.items ?? []
      expect(items).toHaveLength(1)
      expect(items[0]).toMatchObject({ id: partnerId, dependencyType: 'equal', parentLabel: null, childLabel: null, usageCount: 0 })

      const renamed = await apiRequest(request, 'PUT', LINK_TYPES_PATH, {
        token,
        data: { id: partnerId, name: `QA Rel Alliance ${stamp}`, parentLabel: null, childLabel: null },
      })
      expect(renamed.status()).toBe(200)

      const toParentChild = await apiRequest(request, 'PUT', LINK_TYPES_PATH, {
        token,
        data: { id: partnerId, dependencyType: 'parent_child', parentLabel: null, childLabel: null },
      })
      expect(toParentChild.status()).toBe(400)

      const removed = await apiRequest(request, 'DELETE', LINK_TYPES_PATH, { token, data: { id: partnerId } })
      expect(removed.status()).toBe(200)
      const afterDelete = await apiRequest(request, 'GET', `${LINK_TYPES_PATH}?search=${encodeURIComponent(`QA Rel Alliance ${stamp}`)}`, { token })
      expect((await readJsonSafe<{ items?: unknown[] }>(afterDelete))?.items ?? []).toHaveLength(0)
    } finally {
      await cleanupRelationshipFixtures(request, token, { companyIds: [], typeIds })
    }
  })

  test('TC-CRM-REL-003/004/005: relationships keep canonical pairs, one parent, no cycles, and read oriented', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const stamp = Date.now()
    const companyIds: Array<string | null> = []
    const typeIds: Array<string | null> = []
    try {
      const holding = await createCompany(request, token, `QA Rel Holding ${stamp}`)
      const branch = await createCompany(request, token, `QA Rel Branch ${stamp}`)
      const outlet = await createCompany(request, token, `QA Rel Outlet ${stamp}`)
      const rival = await createCompany(request, token, `QA Rel Rival ${stamp}`)
      companyIds.push(holding, branch, outlet, rival)
      const franchise = await createLinkType(request, token, {
        name: `QA Rel Franchise ${stamp}`,
        dependencyType: 'parent_child',
        parentLabel: 'Franchisor',
        childLabel: 'Franchisee',
      })
      const partner = await createLinkType(request, token, { name: `QA Rel Partner ${stamp}`, dependencyType: 'equal' })
      typeIds.push(franchise, partner)

      const holdingOverBranch = await createLink(request, token, { linkTypeId: franchise, sourceCompanyId: holding, targetCompanyId: branch })
      await createLink(request, token, { linkTypeId: franchise, sourceCompanyId: branch, targetCompanyId: outlet })
      await createLink(request, token, { linkTypeId: partner, sourceCompanyId: rival, targetCompanyId: holding })

      const reversedPartner = await postLink(request, token, { linkTypeId: partner, sourceCompanyId: holding, targetCompanyId: rival })
      expect(reversedPartner.status()).toBe(409)
      expect(await readErrorCode(reversedPartner)).toBe('company_link_duplicate')

      const self = await postLink(request, token, { linkTypeId: partner, sourceCompanyId: holding, targetCompanyId: holding })
      expect(self.status()).toBe(409)
      expect(await readErrorCode(self)).toBe('company_link_self')

      const secondParent = await postLink(request, token, { linkTypeId: franchise, sourceCompanyId: rival, targetCompanyId: branch })
      expect(secondParent.status()).toBe(409)
      expect(await readErrorCode(secondParent)).toBe('company_link_parent_exists')

      const cycle = await postLink(request, token, { linkTypeId: franchise, sourceCompanyId: outlet, targetCompanyId: holding })
      expect(cycle.status()).toBe(409)
      expect(await readErrorCode(cycle)).toBe('company_link_cycle')

      const missingCompany = await postLink(request, token, { linkTypeId: partner, sourceCompanyId: holding, targetCompanyId: MISSING_ID })
      expect(missingCompany.status()).toBe(404)

      const fromBranch = await readLinks(request, token, branch)
      expect(fromBranch.total).toBe(2)
      const branchParent = fromBranch.items.find((item) => item.relatedCompany.id === holding)
      const branchChild = fromBranch.items.find((item) => item.relatedCompany.id === outlet)
      expect(branchParent).toMatchObject({ role: 'parent', label: 'Franchisor' })
      expect(branchChild).toMatchObject({ role: 'child', label: 'Franchisee' })

      const fromHolding = await readLinks(request, token, holding)
      expect(fromHolding.items.find((item) => item.relatedCompany.id === branch)).toMatchObject({ role: 'child', label: 'Franchisee' })
      expect(fromHolding.items.find((item) => item.relatedCompany.id === rival)).toMatchObject({ role: 'peer', label: `QA Rel Partner ${stamp}` })
      const fromRival = await readLinks(request, token, rival)
      expect(fromRival.items[0]).toMatchObject({ role: 'peer', relatedCompany: { id: holding } })

      const searched = await readLinks(request, token, holding, `?search=${encodeURIComponent('rival')}`)
      expect(searched.items.map((item) => item.relatedCompany.id)).toEqual([rival])
      const filtered = await readLinks(request, token, holding, `?linkTypeId=${franchise}`)
      expect(filtered.items.map((item) => item.relatedCompany.id)).toEqual([branch])

      const generic = await apiRequest(request, 'GET', `${LINKS_PATH}?companyId=${holding}&pageSize=50`, { token })
      expect(generic.status()).toBe(200)
      expect((await readJsonSafe<{ total?: number }>(generic))?.total).toBe(2)

      const swapped = await apiRequest(request, 'PUT', LINKS_PATH, {
        token,
        data: { id: holdingOverBranch, sourceCompanyId: branch, targetCompanyId: holding },
      })
      expect(swapped.status()).toBe(200)
      const afterSwap = await readLinks(request, token, branch, `?linkTypeId=${franchise}`)
      expect(afterSwap.items.find((item) => item.relatedCompany.id === holding)).toMatchObject({ role: 'child', label: 'Franchisee' })

      const oneSide = await apiRequest(request, 'PUT', LINKS_PATH, { token, data: { id: holdingOverBranch, sourceCompanyId: holding } })
      expect(oneSide.status()).toBe(400)
      expect(await readErrorCode(oneSide)).toBe('company_link_direction_required')

      const pairChanged = await apiRequest(request, 'PUT', LINKS_PATH, {
        token,
        data: { id: holdingOverBranch, sourceCompanyId: branch, targetCompanyId: rival },
      })
      expect(pairChanged.status()).toBe(400)
      expect(await readErrorCode(pairChanged)).toBe('company_link_pair_changed')

      const toPartner = await apiRequest(request, 'PUT', LINKS_PATH, { token, data: { id: holdingOverBranch, linkTypeId: partner } })
      expect(toPartner.status()).toBe(200)
      const afterTypeChange = await readLinks(request, token, branch, `?linkTypeId=${partner}`)
      expect(afterTypeChange.items[0]).toMatchObject({ role: 'peer', relatedCompany: { id: holding } })
    } finally {
      await cleanupRelationshipFixtures(request, token, { companyIds, typeIds })
    }
  })

  test('TC-CRM-REL-006/010: in-use types and related companies cannot be removed until the relationships go', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const stamp = Date.now()
    const companyIds: Array<string | null> = []
    const typeIds: Array<string | null> = []
    try {
      const left = await createCompany(request, token, `QA Rel Left ${stamp}`)
      const right = await createCompany(request, token, `QA Rel Right ${stamp}`)
      companyIds.push(left, right)
      const typeId = await createLinkType(request, token, { name: `QA Rel InUse ${stamp}`, dependencyType: 'equal' })
      typeIds.push(typeId)
      const linkId = await createLink(request, token, { linkTypeId: typeId, sourceCompanyId: left, targetCompanyId: right })

      const list = await apiRequest(request, 'GET', `${LINK_TYPES_PATH}?search=${encodeURIComponent(`QA Rel InUse ${stamp}`)}`, { token })
      expect((await readJsonSafe<{ items?: LinkTypeListItem[] }>(list))?.items?.[0]?.usageCount).toBe(1)

      const lockedDependency = await apiRequest(request, 'PUT', LINK_TYPES_PATH, {
        token,
        data: { id: typeId, dependencyType: 'parent_child', parentLabel: 'Parent', childLabel: 'Child' },
      })
      expect(lockedDependency.status()).toBe(409)
      expect(await readErrorCode(lockedDependency)).toBe('company_link_type_dependency_type_locked')

      const typeInUse = await apiRequest(request, 'DELETE', LINK_TYPES_PATH, { token, data: { id: typeId } })
      expect(typeInUse.status()).toBe(409)
      expect(await readJsonSafe(typeInUse)).toMatchObject({ code: 'company_link_type_in_use', count: 1 })

      const companyBlocked = await apiRequest(request, 'DELETE', COMPANIES_PATH, { token, data: { id: left } })
      expect(companyBlocked.status()).toBe(422)
      expect(await readErrorCode(companyBlocked)).toBe('COMPANY_HAS_DEPENDENTS')
      const stillThere = await apiRequest(request, 'GET', `${COMPANIES_PATH}/${left}`, { token })
      expect(stillThere.status()).toBe(200)

      const unlinked = await apiRequest(request, 'DELETE', LINKS_PATH, { token, data: { id: linkId } })
      expect(unlinked.status()).toBe(200)
      expect((await readLinks(request, token, left)).total).toBe(0)

      const companyDeleted = await apiRequest(request, 'DELETE', COMPANIES_PATH, { token, data: { id: left } })
      expect(companyDeleted.status()).toBe(200)
      const typeDeleted = await apiRequest(request, 'DELETE', LINK_TYPES_PATH, { token, data: { id: typeId } })
      expect(typeDeleted.status()).toBe(200)
    } finally {
      await cleanupRelationshipFixtures(request, token, { companyIds, typeIds })
    }
  })

  test('TC-CRM-REL-003 (undo): undo and redo of a relationship, and their refusal over another user edit', async ({ request }) => {
    test.skip(undoTestsDisabled(), 'undo/redo integration tests disabled')
    const token = await getAuthToken(request, 'admin')
    const stamp = Date.now()
    const companyIds: Array<string | null> = []
    const typeIds: Array<string | null> = []
    try {
      const left = await createCompany(request, token, `QA Rel Undo Left ${stamp}`)
      const right = await createCompany(request, token, `QA Rel Undo Right ${stamp}`)
      companyIds.push(left, right)
      const franchise = await createLinkType(request, token, {
        name: `QA Rel Undo Franchise ${stamp}`,
        dependencyType: 'parent_child',
        parentLabel: 'Franchisor',
        childLabel: 'Franchisee',
      })
      typeIds.push(franchise)

      const created = await postLink(request, token, { linkTypeId: franchise, sourceCompanyId: left, targetCompanyId: right })
      expect(created.status()).toBe(201)
      await undoOk(request, token, expectOperation(created, 'link create').undoToken, 'link create')
      expect((await readLinks(request, token, left)).total).toBe(0)

      const second = await postLink(request, token, { linkTypeId: franchise, sourceCompanyId: left, targetCompanyId: right })
      expect(second.status()).toBe(201)
      const secondId = (await readJsonSafe<{ id?: string }>(second))?.id as string
      const otherToken = await getAuthToken(request, 'superadmin')
      const flip = async (actorToken: string, sourceCompanyId: string, targetCompanyId: string) => {
        const response = await apiRequest(request, 'PUT', LINKS_PATH, {
          token: actorToken,
          data: { id: secondId, sourceCompanyId, targetCompanyId },
        })
        expect(response.status()).toBe(200)
        return response
      }
      await flip(otherToken, right, left)
      const staleUndo = await undoByToken(request, token, expectOperation(second, 'second link create').undoToken)
      expect(staleUndo.status(), 'undoing a create after another user edit must be refused').toBe(409)
      expect(await readErrorCode(staleUndo)).toBe('company_link_replay_conflict')
      expect((await readLinks(request, token, left)).items[0]).toMatchObject({ role: 'parent', relatedCompany: { id: right } })

      const ownFlip = expectOperation(await flip(token, left, right), 'link flip')
      const undoneLogId = await undoOk(request, token, ownFlip.undoToken, 'link flip')
      expect((await readLinks(request, token, left)).items[0]).toMatchObject({ role: 'parent' })
      const repeated = await redoOk(request, token, undoneLogId, 'link flip')
      expect((await readLinks(request, token, left)).items[0]).toMatchObject({ role: 'child' })

      const undoneAgainLogId = await undoOk(request, token, repeated.undoToken as string, 'repeated link flip')
      await flip(otherToken, left, right)
      const staleRedo = await redoByLogId(request, token, undoneAgainLogId)
      expect(staleRedo.status(), 'repeating an update after another user edit must be refused').toBe(409)
      expect(await readErrorCode(staleRedo)).toBe('company_link_replay_conflict')

      for (const companyId of [left, right]) {
        const changelog = await apiRequest(
          request,
          'GET',
          `/api/audit_logs/audit-logs/actions?resourceKind=customers.company&resourceId=${companyId}&includeRelated=true&limit=50`,
          { token },
        )
        expect(changelog.status()).toBe(200)
        const entries = (await readJsonSafe<{ items?: Array<{ resourceId?: string | null }> }>(changelog))?.items ?? []
        expect(entries.some((entry) => entry.resourceId === secondId), 'the changelog of both companies shows the relationship').toBe(true)
      }
    } finally {
      await cleanupRelationshipFixtures(request, token, { companyIds, typeIds })
    }
  })

  test('answers 404 for unknown companies and 400 for invalid paging', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const missing = await apiRequest(request, 'GET', `${COMPANIES_PATH}/${MISSING_ID}/links`, { token })
    expect(missing.status()).toBe(404)
    const tooLarge = await apiRequest(request, 'GET', `${COMPANIES_PATH}/${MISSING_ID}/links?pageSize=101`, { token })
    expect(tooLarge.status()).toBe(400)
  })
  test('TC-CRM-REL-015: a relationship is refused when its type changed after it was displayed', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const stamp = Date.now()
    const companyIds: Array<string | null> = []
    const typeIds: Array<string | null> = []
    const readType = async (id: string) => {
      const response = await apiRequest(request, 'GET', `${LINK_TYPES_PATH}?ids=${id}`, { token })
      expect(response.status()).toBe(200)
      return (await readJsonSafe<{ items?: LinkTypeListItem[] }>(response))?.items?.[0] as LinkTypeListItem
    }
    try {
      for (const name of ['Left', 'Right']) companyIds.push(await createCompany(request, token, `QA Rel Version ${name} ${stamp}`))
      const [left, right] = companyIds as string[]
      const partner = await createLinkType(request, token, { name: `QA Rel Version Partner ${stamp}`, dependencyType: 'equal' })
      typeIds.push(partner)
      const displayed = await readType(partner)
      expect(displayed.updatedAt).toBeTruthy()

      const toDirectional = await apiRequest(request, 'PUT', LINK_TYPES_PATH, {
        token,
        data: { id: partner, dependencyType: 'parent_child', parentLabel: 'Franchisor', childLabel: 'Franchisee' },
      })
      expect(toDirectional.status()).toBe(200)
      const pair = { linkTypeId: partner, sourceCompanyId: left, targetCompanyId: right }
      const stale = await apiRequest(request, 'POST', LINKS_PATH, { token, data: { ...pair, linkTypeUpdatedAt: displayed.updatedAt } })
      expect(stale.status()).toBe(409)
      expect(await readErrorCode(stale)).toBe('company_link_type_changed')
      expect(await readLinks(request, token, left)).toMatchObject({ total: 0 })

      const current = await apiRequest(request, 'POST', LINKS_PATH, {
        token,
        data: { ...pair, linkTypeUpdatedAt: (await readType(partner)).updatedAt },
      })
      expect(current.status(), 'the listed version is the version the write compares').toBe(201)
      expect(await readLinks(request, token, left)).toMatchObject({ total: 1, items: [{ role: 'child', label: 'Franchisee' }] })

      for (const path of [LINKS_PATH, LINK_TYPES_PATH]) {
        const fractional = await apiRequest(request, 'GET', `${path}?pageSize=1.5`, { token })
        expect(fractional.status(), `fractional pageSize on ${path}`).toBe(400)
      }
    } finally {
      await cleanupRelationshipFixtures(request, token, { companyIds, typeIds })
    }
  })
})
