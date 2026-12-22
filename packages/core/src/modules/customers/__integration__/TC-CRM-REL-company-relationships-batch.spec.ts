import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  cleanupRelationshipFixtures,
  createCompany,
  createLink,
  createLinkType,
  readLinks,
} from './helpers/companyLinksFixtures'

/**
 * TC-CRM-REL-011: the per-company read covers the complete set past one read batch (250 rows).
 * Spec: .ai/specs/2026-10-26-crm-company-relationships.md (decision D6: 260 relationships instead of 1,001;
 * the 2,000-relationship cap is covered by command unit tests and, with two competing writes on
 * PostgreSQL, by commands/__tests__/companyLinks.concurrency.integration.test.ts).
 *
 * Every fixture is created here and removed in `finally`.
 */

const RELATED = 260
const READ_BATCH = 250

test('TC-CRM-REL-011: search, type filter, totals and pages span more than one read batch', async ({ request }) => {
  test.setTimeout(600_000)
  const token = await getAuthToken(request, 'admin')
  const stamp = Date.now()
  const companyIds: Array<string | null> = []
  const typeIds: Array<string | null> = []
  try {
    const hub = await createCompany(request, token, `QA Rel Hub ${stamp}`)
    companyIds.push(hub)
    const partner = await createLinkType(request, token, { name: `QA Rel Batch Partner ${stamp}`, dependencyType: 'equal' })
    const supplier = await createLinkType(request, token, { name: `QA Rel Batch Supplier ${stamp}`, dependencyType: 'equal' })
    typeIds.push(partner, supplier)

    for (let index = 0; index < RELATED; index += 1) {
      const name = `QA Rel Spoke ${String(index).padStart(3, '0')} ${stamp}`
      const related = await createCompany(request, token, name)
      companyIds.push(related)
      await createLink(request, token, {
        linkTypeId: index % 2 === 0 ? partner : supplier,
        sourceCompanyId: hub,
        targetCompanyId: related,
      })
    }

    const firstPage = await readLinks(request, token, hub, '?pageSize=100')
    expect(firstPage.total).toBe(RELATED)
    expect(firstPage.total).toBeGreaterThan(READ_BATCH)
    expect(firstPage.totalPages).toBe(3)

    const lastPage = await readLinks(request, token, hub, '?pageSize=100&page=3')
    expect(lastPage.items).toHaveLength(RELATED - 200)
    expect(lastPage.items[lastPage.items.length - 1]?.relatedCompany.displayName).toBe(`QA Rel Spoke 259 ${stamp}`)

    expect(firstPage.items.slice(0, 2).map((item) => item.linkType.id), 'the related company name is the first sort key').toEqual([partner, supplier])

    const descending = await readLinks(request, token, hub, '?pageSize=1&sort=name-desc')
    expect(descending.items[0]?.relatedCompany.displayName).toBe(`QA Rel Spoke 259 ${stamp}`)
    expect(descending.items[0]?.linkType.id).toBe(supplier)

    const exact = await readLinks(request, token, hub, `?search=${encodeURIComponent(`Spoke 259 ${stamp}`)}`)
    expect(exact.total).toBe(1)
    expect(exact.items[0]?.relatedCompany.displayName).toBe(`QA Rel Spoke 259 ${stamp}`)

    const partners = await readLinks(request, token, hub, `?linkTypeId=${partner}&pageSize=100`)
    expect(partners.total).toBe(RELATED / 2)
    const suppliers = await readLinks(request, token, hub, `?linkTypeId=${supplier}&pageSize=100&page=2`)
    expect(suppliers.total).toBe(RELATED / 2)
    expect(suppliers.items).toHaveLength(RELATED / 2 - 100)
  } finally {
    await cleanupRelationshipFixtures(request, token, { companyIds, typeIds })
  }
})
