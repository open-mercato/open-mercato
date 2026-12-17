/** @jest-environment node */
/**
 * Disposable live Meilisearch verification for `clearIndex(tenantId)` acknowledgement.
 *
 * Gated on `OM_MEILISEARCH_TEST_HOST` (with optional `OM_MEILISEARCH_TEST_API_KEY`)
 * so offline unit runs skip cleanly while disposable Meilisearch runs prove:
 * 1. `clearIndex(targetTenant)` does not return until the server-side `deleteAllDocuments`
 *    task is complete (0 hits and 0 documents immediately on return, with zero polling).
 * 2. Independent control tenant index remains untouched.
 * 3. Repeated calls and missing-index calls are idempotent.
 * 4. Auth/transport errors propagate cleanly for durable purge retry.
 */
import { randomUUID } from 'node:crypto'
import { Meilisearch } from 'meilisearch'
import { createMeilisearchDriver } from '../fulltext/drivers/meilisearch'
import { FullTextSearchStrategy } from '../strategies/fulltext.strategy'

const meilisearchTestHost = process.env.OM_MEILISEARCH_TEST_HOST?.trim()
const meilisearchTestApiKey = process.env.OM_MEILISEARCH_TEST_API_KEY ?? ''
const describeMeilisearch = meilisearchTestHost ? describe : describe.skip

describeMeilisearch('Meilisearch driver clearIndex live acknowledgement', () => {
  const indexPrefix = `om_test_${randomUUID().slice(0, 8)}`
  const targetTenant = randomUUID()
  const controlTenant = randomUUID()
  const missingTenant = randomUUID()
  const targetMarker = `purge-target-${randomUUID().slice(0, 8)}`
  const controlMarker = `purge-control-${randomUUID().slice(0, 8)}`

  let adminClient: Meilisearch

  async function waitForIndexTasks(indexUid: string): Promise<void> {
    const tasks = await adminClient.tasks.getTasks({ indexUids: [indexUid] })
    for (const task of tasks.results) {
      if (task.status === 'enqueued' || task.status === 'processing') {
        const finished = await adminClient.tasks.waitForTask(task.uid, { timeout: 15_000 })
        if (finished.status !== 'succeeded') {
          throw new Error(`Setup task ${finished.uid} on ${indexUid} ended with ${finished.status}`)
        }
      }
    }
  }

  beforeAll(() => {
    adminClient = new Meilisearch({
      host: meilisearchTestHost!,
      apiKey: meilisearchTestApiKey,
      timeout: 15_000,
    })
  })

  afterAll(async () => {
    for (const tenantId of [targetTenant, controlTenant, missingTenant]) {
      const indexUid = `${indexPrefix}_${tenantId.replace(/[^a-zA-Z0-9_-]/g, '_')}`
      try {
        const enqueued = await adminClient.deleteIndex(indexUid)
        await adminClient.tasks.waitForTask(enqueued.taskUid, { timeout: 15_000 })
      } catch {
        // Ignore cleanup errors for indexes that were never created
      }
    }
  })

  it('completes server-side deletion before returning, preserves control tenant, and stays idempotent', async () => {
    const driver = createMeilisearchDriver({
      host: meilisearchTestHost!,
      apiKey: meilisearchTestApiKey,
      indexPrefix,
      timeoutMs: 15_000,
    })
    const strategy = new FullTextSearchStrategy(driver)

    const targetIndexUid = `${indexPrefix}_${targetTenant.replace(/[^a-zA-Z0-9_-]/g, '_')}`
    const controlIndexUid = `${indexPrefix}_${controlTenant.replace(/[^a-zA-Z0-9_-]/g, '_')}`

    // Seed multiple documents into target tenant and control tenant
    const targetDocs = Array.from({ length: 25 }, (_, i) => ({
      recordId: `target-rec-${i}`,
      entityId: 'customers:customer_person_profile' as const,
      tenantId: targetTenant,
      organizationId: 'org-target',
      fields: {
        display_name: `${targetMarker} Person ${i}`,
        email: `target-${i}@example.test`,
      },
      presenter: { title: `${targetMarker} Person ${i}` },
    }))
    const controlDoc = {
      recordId: 'control-rec-1',
      entityId: 'customers:customer_person_profile' as const,
      tenantId: controlTenant,
      organizationId: 'org-control',
      fields: {
        display_name: `${controlMarker} Control Person`,
        email: 'control@example.test',
      },
      presenter: { title: `${controlMarker} Control Person` },
    }

    await driver.bulkIndex!(targetDocs)
    await driver.index(controlDoc)

    await waitForIndexTasks(targetIndexUid)
    await waitForIndexTasks(controlIndexUid)

    // Pre-condition: both tenants have searchable documents
    const targetHitsBefore = await driver.search(targetMarker, { tenantId: targetTenant })
    const controlHitsBefore = await driver.search(controlMarker, { tenantId: controlTenant })
    expect(targetHitsBefore.length).toBeGreaterThan(0)
    expect(controlHitsBefore).toHaveLength(1)

    // Clear ONLY target tenant through FullTextSearchStrategy
    await strategy.clearIndex(targetTenant)

    // Assert server-side completion IMMEDIATELY upon return (no polling / no sleep)
    const targetStatsAfter = await driver.getIndexStats!(targetTenant)
    expect(targetStatsAfter).not.toBeNull()
    expect(targetStatsAfter!.numberOfDocuments).toBe(0)
    expect(targetStatsAfter!.isIndexing).toBe(false)

    const targetHitsAfter = await driver.search(targetMarker, { tenantId: targetTenant })
    expect(targetHitsAfter).toHaveLength(0)

    const latestDeletionTasks = await adminClient.tasks.getTasks({
      indexUids: [targetIndexUid],
      types: ['documentDeletion'],
      limit: 1,
    })
    expect(latestDeletionTasks.results[0]?.status).toBe('succeeded')

    // Assert independent control tenant is completely untouched
    const controlStatsAfter = await driver.getIndexStats!(controlTenant)
    expect(controlStatsAfter?.numberOfDocuments).toBe(1)
    const controlHitsAfter = await driver.search(controlMarker, { tenantId: controlTenant })
    expect(controlHitsAfter).toHaveLength(1)
    expect(controlHitsAfter[0]?.recordId).toBe('control-rec-1')

    // Idempotence: repeated clear on empty index and clear on never-created tenant index
    await expect(strategy.clearIndex(targetTenant)).resolves.toBeUndefined()
    await expect(strategy.clearIndex(missingTenant)).resolves.toBeUndefined()
  }, 30_000)

  it('propagates authentication and unreachable-host errors instead of silently succeeding', async () => {
    const badKeyDriver = createMeilisearchDriver({
      host: meilisearchTestHost!,
      apiKey: 'definitely-invalid-master-key',
      indexPrefix,
      timeoutMs: 5_000,
    })
    await expect(badKeyDriver.clearIndex!(targetTenant)).rejects.toThrow()

    const unreachableDriver = createMeilisearchDriver({
      host: 'http://127.0.0.1:1',
      apiKey: meilisearchTestApiKey,
      indexPrefix,
      timeoutMs: 2_000,
    })
    await expect(unreachableDriver.clearIndex!(targetTenant)).rejects.toThrow()
  }, 20_000)
})
