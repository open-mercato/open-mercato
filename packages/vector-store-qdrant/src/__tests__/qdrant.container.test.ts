import { randomBytes } from 'node:crypto'
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers'
import { buildVectorStoreConformanceCases } from '@open-mercato/search/vector/provider'
import type { VectorDriver } from '@open-mercato/search/vector/types'
import { createQdrantVectorDriver } from '../index'

const runContainerSuite =
  process.env.OM_SEARCH_QDRANT_CONTAINER_TEST === '1' || Boolean(process.env.OM_SEARCH_QDRANT_TEST_URL)
const describeQdrant = runContainerSuite ? describe : describe.skip

describeQdrant('@open-mercato/vector-store-qdrant real Qdrant container conformance', () => {
  let container: StartedTestContainer | null = null
  let qdrantUrl = process.env.OM_SEARCH_QDRANT_TEST_URL ?? ''
  const collection = `om_conf_${randomBytes(6).toString('hex')}`
  const dimension = 8

  const suite = buildVectorStoreConformanceCases({
    name: 'open-mercato/qdrant',
    dimension,
    supportsRemoveOrphans: true,
    createDriver: async () => {
      if (!qdrantUrl) {
        container = await new GenericContainer('qdrant/qdrant:v1.13.4')
          .withExposedPorts(6333)
          .withWaitStrategy(Wait.forHttp('/readyz', 6333).forStatusCode(200))
          .start()
        qdrantUrl = `http://${container.getHost()}:${container.getMappedPort(6333)}`
      }
      const driver = createQdrantVectorDriver({
        url: qdrantUrl,
        collection,
        dimension,
        distance: 'Cosine',
        timeoutMs: 10_000,
        healthCacheTtlMs: 0,
      })
      return driver as unknown as VectorDriver
    },
    destroyDriver: async (driver) => {
      await driver.close?.()
      if (qdrantUrl && !container) {
        await fetch(`${qdrantUrl.replace(/\/+$/, '')}/collections/${encodeURIComponent(collection)}`, {
          method: 'DELETE',
        }).catch(() => undefined)
      }
      if (container) {
        await container.stop()
        container = null
      }
    },
    createUnreachableDriver: () =>
      createQdrantVectorDriver({
        url: 'http://127.0.0.1:1',
        collection: 'unreachable_collection',
        dimension,
        distance: 'Cosine',
        timeoutMs: 1_500,
        healthCacheTtlMs: 0,
      }) as unknown as VectorDriver,
  })

  beforeAll(async () => {
    await suite.setup()
  }, 120_000)

  afterAll(async () => {
    await suite.teardown()
  }, 60_000)

  for (const testCase of suite.cases) {
    it(testCase.name, async () => {
      await testCase.run()
    }, 30_000)
  }
})
