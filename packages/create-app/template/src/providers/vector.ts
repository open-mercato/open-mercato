import pgvectorPackageMetadata from '@open-mercato/vector-store-pgvector/package.json'
import qdrantPackageMetadata from '@open-mercato/vector-store-qdrant/package.json'
import { defineVectorStoreProviderRegistration } from '@open-mercato/search/vector/provider'

// Vector-store providers that persist and query search embeddings.
// Registration is static and side-effect free: each package is listed explicitly
// so bundlers and standalone server traces include it while provider code loads
// lazily only when selected via `VECTOR_STORE_PROVIDER`.
//
// Default selection when `VECTOR_STORE_PROVIDER` is unset: `open-mercato/pgvector`.
// Keep this file server-only and run `yarn generate` after adding, moving, or removing it.
export const vectorProviders = [
  defineVectorStoreProviderRegistration({
    packageMetadata: pgvectorPackageMetadata,
    load: () =>
      import('@open-mercato/vector-store-pgvector').then(
        ({ vectorStoreProvider }) => vectorStoreProvider,
      ),
    settings: () => ({}),
    describeConfigFields: (env = process.env) => [
      {
        name: 'DATABASE_URL',
        set: Boolean(env.DATABASE_URL?.trim()),
        hint: 'PostgreSQL connection string with the pgvector extension installed',
        required: true,
      },
      {
        name: 'SEARCH_PGVECTOR_SCHEMA',
        set: Boolean(env.SEARCH_PGVECTOR_SCHEMA?.trim()),
        hint: 'Optional schema for vector_search storage (defaults to public)',
        required: false,
      },
      {
        name: 'SEARCH_PGVECTOR_DIMENSION',
        set: Boolean(env.SEARCH_PGVECTOR_DIMENSION?.trim()),
        hint: 'Optional expected embedding vector dimension (defaults to 1536)',
        required: false,
      },
    ],
  }),
  defineVectorStoreProviderRegistration({
    packageMetadata: qdrantPackageMetadata,
    load: () =>
      import('@open-mercato/vector-store-qdrant').then(
        ({ vectorStoreProvider }) => vectorStoreProvider,
      ),
    settings: () => {
      const settings: Record<string, unknown> = {}
      const url = process.env.QDRANT_URL?.trim()
      const apiKey = process.env.QDRANT_API_KEY?.trim()
      const collection = process.env.QDRANT_COLLECTION?.trim()
      const rawDimension = process.env.QDRANT_DIMENSION?.trim()
      const rawDistance = process.env.QDRANT_DISTANCE?.trim()
      if (url) settings.url = url
      if (apiKey) settings.apiKey = apiKey
      if (collection) settings.collection = collection
      if (rawDimension) {
        const parsed = Number(rawDimension)
        if (Number.isFinite(parsed)) settings.dimension = parsed
      }
      if (rawDistance) settings.distance = rawDistance
      return settings
    },
    describeConfigFields: (env = process.env) => [
      {
        name: 'QDRANT_URL',
        set: Boolean(env.QDRANT_URL?.trim()),
        hint: 'Qdrant HTTP/HTTPS server URL (for example http://localhost:6333)',
        required: true,
      },
      {
        name: 'QDRANT_API_KEY',
        set: Boolean(env.QDRANT_API_KEY?.trim()),
        hint: 'Optional API key for authenticated Qdrant clusters',
        required: false,
      },
      {
        name: 'QDRANT_COLLECTION',
        set: Boolean(env.QDRANT_COLLECTION?.trim()),
        hint: 'Optional collection name (defaults to open_mercato_vectors)',
        required: false,
      },
      {
        name: 'QDRANT_DIMENSION',
        set: Boolean(env.QDRANT_DIMENSION?.trim()),
        hint: 'Optional collection vector dimension (defaults to 1536)',
        required: false,
      },
    ],
  }),
]
