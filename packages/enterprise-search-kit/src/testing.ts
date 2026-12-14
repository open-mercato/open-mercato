import { randomUUID } from 'node:crypto'
import type { FullTextSearchDriver } from '@open-mercato/shared/lib/search/fulltext-provider'
import { scrubSearchProviderError } from './index'

export function describeFulltextProviderContract(
  name: string,
  createDriver: () => Promise<FullTextSearchDriver>,
  closeDriver: (driver: FullTextSearchDriver) => Promise<void>,
): void {
  describe(name, () => {
    it('never exposes provider credentials in errors', () => {
      const error = scrubSearchProviderError(new Error('Bearer synthetic-token'))
      expect(error.message).not.toContain('synthetic-token')
    })

    it('isolates identical IDs across tenants and enumerates through a scoped cursor', async () => {
      const driver = await createDriver()
      try {
        expect(driver.listDocumentIdsPage).toBeDefined()
        const firstTenant = randomUUID()
        const secondTenant = randomUUID()
        const firstOrg = randomUUID()
        const secondOrg = randomUUID()
        const sharedId = randomUUID()
        const secondId = randomUUID()
        const otherOrgId = randomUUID()
        const entityId = 'demo:item'
        const marker = `saffron${randomUUID().replaceAll('-', '')}`
        for (const [tenantId, organizationId, recordId] of [
          [firstTenant, firstOrg, sharedId],
          [secondTenant, firstOrg, sharedId],
          [firstTenant, firstOrg, secondId],
          [firstTenant, secondOrg, otherOrgId],
        ]) {
          await driver.index({ entityId, tenantId, organizationId, recordId, fields: { name: marker } })
        }

        const collectIds = async (tenantId: string) => {
          const seen = new Set<string>()
          const ids: string[] = []
          let cursor: string | null = null
          do {
            if (!driver.listDocumentIdsPage) throw new Error('Expected a cursor enumeration method')
            const page = await driver.listDocumentIdsPage(entityId, tenantId, {
              cursor, limit: 1, organizationId: firstOrg,
            })
            ids.push(...page.ids)
            cursor = page.nextCursor
            if (cursor !== null) {
              expect(seen.has(cursor)).toBe(false)
              seen.add(cursor)
            }
          } while (cursor !== null)
          return ids.sort()
        }

        expect(await collectIds(firstTenant)).toEqual([sharedId, secondId].sort())
        expect(await collectIds(secondTenant)).toEqual([sharedId])
        const hits = await driver.search(marker, { tenantId: firstTenant, organizationIds: [], entityTypes: [entityId] })
        expect(hits).toEqual([])
        if (driver.purge) {
          await driver.purge(entityId, firstTenant, firstOrg)
          expect(await collectIds(firstTenant)).toEqual([])
          expect(await collectIds(secondTenant)).toEqual([sharedId])
        }
      } finally {
        await closeDriver(driver)
      }
    }, 60_000)
  })
}
