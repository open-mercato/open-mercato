import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import {
  defineVectorStoreProvider,
  defineVectorStoreProviderRegistration,
  getActiveVectorStoreResolver,
  initializeVectorStoreProviders,
  resetVectorStoreProvidersForTests,
} from '../index'
import { z } from 'zod'

function walkTsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === '__tests__' || entry === 'node_modules' || entry === 'dist') continue
    const full = path.join(dir, entry)
    const st = statSync(full)
    if (st.isDirectory()) walkTsFiles(full, out)
    else if (/\.(ts|tsx)$/.test(entry)) out.push(full)
  }
  return out
}

describe('vector store provider client boundary and multi-process selection parity', () => {
  afterEach(async () => {
    await resetVectorStoreProvidersForTests()
  })

  it.each(['builder', 'dev-build'])('includes both vector provider manifests before installation in %s', (stage) => {
    const dockerfile = readFileSync(path.resolve(__dirname, '../../../../../../Dockerfile'), 'utf8')
    const instructions = dockerfile.split('\nFROM ').find((block) => block.split('\n')[0].endsWith(' AS ' + stage))
    expect(instructions).toContain('RUN yarn install --immutable')
    const beforeInstall = instructions?.split('RUN yarn install --immutable')[0]
    for (const provider of ['pgvector', 'qdrant']) {
      const workspace = 'packages/vector-store-' + provider
      expect(beforeInstall).toContain('COPY ' + workspace + '/package.json ./' + workspace + '/')
    }
  })

  it('keeps vector store provider packages and server runtime out of search client components', () => {
    const frontendDir = path.resolve(__dirname, '../../../modules/search/frontend')
    const clientFiles = walkTsFiles(frontendDir)
    expect(clientFiles.length).toBeGreaterThan(0)

    const forbiddenImports = [
      '@open-mercato/vector-store-pgvector',
      '@open-mercato/vector-store-qdrant',
      "from 'pg'",
      'from "pg"',
      'vector/provider/runtime',
      'vector/drivers/',
    ]

    for (const file of clientFiles) {
      const content = readFileSync(file, 'utf8')
      for (const pattern of forbiddenImports) {
        expect(content).not.toContain(pattern)
      }
    }
  })

  it('resolves identical provider identity across repeated process bootstrap simulations (web/worker/cli)', async () => {
    const registration = defineVectorStoreProviderRegistration({
      packageMetadata: {
        name: '@open-mercato/vector-store-qdrant',
        version: '0.11.0',
        openMercato: {
          vectorStoreProvider: {
            contractVersion: 1,
            id: 'open-mercato/qdrant',
            edition: 'oss',
            driverId: 'qdrant',
            label: 'Qdrant',
          },
        },
      },
      settings: () => ({ url: 'http://127.0.0.1:6333', collection: 'shared_ns' }),
      load: async () =>
        defineVectorStoreProvider({
          contractVersion: 1,
          id: 'open-mercato/qdrant',
          driverId: 'qdrant',
          label: 'Qdrant',
          edition: 'oss',
          packageVersion: '0.11.0',
          qualified: true,
          capabilities: {
            indexDocFilter: false,
            accessTerms: false,
            list: true,
            count: true,
            purge: true,
            removeOrphans: true,
            tableDimension: true,
            deleteForPrivacy: true,
          },
          settingsSchema: z.object({ url: z.string(), collection: z.string() }),
          create: () => ({
            contractVersion: 1,
            id: 'open-mercato/qdrant',
            driverId: 'qdrant',
            label: 'Qdrant',
            edition: 'oss',
            packageVersion: '0.11.0',
            capabilities: {
              indexDocFilter: false,
              accessTerms: false,
              list: true,
              count: true,
              purge: true,
              removeOrphans: true,
              tableDimension: true,
              deleteForPrivacy: true,
            },
            driver: {
              id: 'qdrant',
              ensureReady: async () => undefined,
              upsert: async () => undefined,
              delete: async () => undefined,
              getChecksum: async () => null,
              query: async () => [],
            },
            getHealth: async () => ({ status: 'ready', reasonCode: null }),
            close: async () => undefined,
          }),
        }),
    })

    const env = { VECTOR_STORE_PROVIDER: 'open-mercato/qdrant' }
    const observed: Array<{ role: string; id: string; driverId: string; status: string }> = []

    for (const role of ['web', 'worker', 'cli']) {
      await resetVectorStoreProvidersForTests()
      await initializeVectorStoreProviders([registration], { env })
      const resolver = getActiveVectorStoreResolver({ env })
      expect(resolver).not.toBeNull()
      const descriptor = await resolver!.getActiveStoreDescriptor()
      observed.push({
        role,
        id: descriptor.id,
        driverId: resolver!.getDefaultBinding().driverId,
        status: descriptor.status,
      })
    }

    expect(observed).toEqual([
      { role: 'web', id: 'open-mercato/qdrant', driverId: 'qdrant', status: 'ready' },
      { role: 'worker', id: 'open-mercato/qdrant', driverId: 'qdrant', status: 'ready' },
      { role: 'cli', id: 'open-mercato/qdrant', driverId: 'qdrant', status: 'ready' },
    ])
  })
})
