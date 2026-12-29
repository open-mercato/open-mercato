import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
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
      assert.ok(!error.message.includes('synthetic-token'))
    })

    it('isolates identical IDs across tenants and enumerates through a scoped cursor', { timeout: 60_000 }, async () => {
      const driver = await createDriver()
      try {
        assert.ok(driver.listDocumentIdsPage)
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
              assert.equal(seen.has(cursor), false)
              seen.add(cursor)
            }
          } while (cursor !== null)
          return ids.sort((a, b) => a.localeCompare(b))
        }

        assert.deepEqual(await collectIds(firstTenant), [sharedId, secondId].sort((a, b) => a.localeCompare(b)))
        assert.deepEqual(await collectIds(secondTenant), [sharedId])
        const hits = await driver.search(marker, { tenantId: firstTenant, organizationIds: [], entityTypes: [entityId] })
        assert.deepEqual(hits, [])
        if (driver.purge) {
          await driver.purge(entityId, firstTenant, firstOrg)
          assert.deepEqual(await collectIds(firstTenant), [])
          assert.deepEqual(await collectIds(secondTenant), [sharedId])
        }
      } finally {
        await closeDriver(driver)
      }
    })
  })
}
