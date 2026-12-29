import { NextResponse } from 'next/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { VectorDriverId } from '@open-mercato/shared/modules/vector'
import type { VectorDriver } from '../../../../../vector'
import {
  sanitizeVectorStoreReasonCode,
  type VectorStoreActiveDescriptor,
  type VectorStoreRegisteredDescriptor,
  type VectorStoreResolver,
} from '../../../../../vector/provider'
import { vectorStoreSettingsOpenApi } from '../../openapi'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['search.view'] },
}

type DriverStatus = {
  id: VectorDriverId
  name: string
  configured: boolean
  implemented: boolean
  /** Runtime reachability of the store itself; `null` when the driver exposes no probe. */
  available: boolean | null
  unavailableReason: string | null
  envVars: {
    name: string
    set: boolean
    hint: string
  }[]
}

type VectorStoreConfigResponse = {
  currentDriver: VectorDriverId
  configured: boolean
  drivers: DriverStatus[]
  activeStore: VectorStoreActiveDescriptor
  registeredStores: VectorStoreRegisteredDescriptor[]
}

function tryResolveFromContainer<T>(
  container: { resolve: <R = unknown>(name: string) => R },
  name: string,
): T | null {
  try {
    return container.resolve<T>(name) ?? null
  } catch {
    return null
  }
}

async function probeLegacyDriverStatus(
  container: { resolve: <T = unknown>(name: string) => T },
  driverId: VectorDriverId,
): Promise<{ available: boolean | null; unavailableReason: string | null }> {
  try {
    const drivers = container.resolve<VectorDriver[]>('vectorDrivers')
    const driver = drivers.find((entry) => entry.id === driverId)
    if (!driver?.getStatus) return { available: null, unavailableReason: null }
    const status = await driver.getStatus()
    return {
      available: status.available,
      unavailableReason: status.available ? null : sanitizeVectorStoreReasonCode(status.reason) ?? 'store_unreachable',
    }
  } catch {
    return { available: null, unavailableReason: null }
  }
}

const unauthorized = async () => {
  const { t } = await resolveTranslations()
  return NextResponse.json({ error: t('api.errors.unauthorized', 'Unauthorized') }, { status: 401 })
}

export async function GET(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth?.sub) return await unauthorized()

  const databaseUrlSet = Boolean(process.env.DATABASE_URL?.trim())
  const qdrantUrlSet = Boolean(process.env.QDRANT_URL?.trim())
  const qdrantApiKeySet = Boolean(process.env.QDRANT_API_KEY?.trim())
  const chromaUrlSet = Boolean(process.env.CHROMA_URL?.trim())

  const container = await createRequestContainer()
  try {
    const resolver = tryResolveFromContainer<VectorStoreResolver>(container, 'vectorStoreResolver')

    let activeStore: VectorStoreActiveDescriptor
    let registeredStores: VectorStoreRegisteredDescriptor[]
    let currentDriver: VectorDriverId = 'pgvector'

    if (resolver) {
      const binding = resolver.getDefaultBinding()
      currentDriver = binding.driverId
      activeStore = await resolver.getActiveStoreDescriptor()
      registeredStores = await resolver.listRegisteredStores()
    } else {
      const pgvectorStatus = databaseUrlSet
        ? await probeLegacyDriverStatus(container, 'pgvector')
        : { available: false, unavailableReason: 'not_configured' }
      const status = pgvectorStatus.available === false
        ? 'unavailable' as const
        : databaseUrlSet
          ? 'ready' as const
          : 'unavailable' as const
      const reasonCode = status === 'ready' ? null : (pgvectorStatus.unavailableReason ?? 'not_configured')
      const capabilities = {
        indexDocFilter: true,
        accessTerms: true,
        list: true,
        count: true,
        purge: true,
        removeOrphans: true,
        tableDimension: true,
        deleteForPrivacy: true,
      }
      activeStore = {
        id: 'open-mercato/pgvector',
        label: 'PostgreSQL (pgvector)',
        status,
        reasonCode,
        capabilities,
      }
      registeredStores = [
        {
          id: 'open-mercato/pgvector',
          label: 'PostgreSQL (pgvector)',
          driverId: 'pgvector',
          packageName: '@open-mercato/vector-store-pgvector',
          configured: databaseUrlSet,
          qualified: true,
          status,
          reasonCode,
          capabilities,
          envVars: [
            {
              name: 'DATABASE_URL',
              set: databaseUrlSet,
              hint: 'PostgreSQL connection string with pgvector extension',
              required: true,
            },
          ],
        },
      ]
    }

    const byDriverId = new Map<VectorDriverId, VectorStoreRegisteredDescriptor>()
    for (const store of registeredStores) {
      if (!byDriverId.has(store.driverId)) {
        byDriverId.set(store.driverId, store)
      }
    }

    const pgEntry = byDriverId.get('pgvector')
    const qdrantEntry = byDriverId.get('qdrant')
    const chromaEntry = byDriverId.get('chromadb')

    const toDriverAvailability = (entry?: VectorStoreRegisteredDescriptor) => {
      if (!entry) return { available: null, unavailableReason: null }
      if (entry.status === 'ready') return { available: true, unavailableReason: null }
      if (entry.status === 'unavailable') {
        return {
          available: false,
          unavailableReason: entry.reasonCode ?? 'store_unreachable',
        }
      }
      return { available: null, unavailableReason: null }
    }

    const pgAvail = toDriverAvailability(pgEntry)
    const qdrantAvail = toDriverAvailability(qdrantEntry)
    const chromaAvail = toDriverAvailability(chromaEntry)

    const drivers: DriverStatus[] = [
      {
        id: 'pgvector',
        name: pgEntry?.label ?? 'PostgreSQL (pgvector)',
        configured: pgEntry?.configured ?? databaseUrlSet,
        implemented: true,
        available: pgAvail.available,
        unavailableReason: pgAvail.unavailableReason,
        envVars: (pgEntry?.envVars?.length
          ? pgEntry.envVars.map(({ name, set, hint }) => ({ name, set, hint }))
          : [
              {
                name: 'DATABASE_URL',
                set: databaseUrlSet,
                hint: 'PostgreSQL connection string with pgvector extension',
              },
            ]),
      },
      {
        id: 'qdrant',
        name: qdrantEntry?.label ?? 'Qdrant',
        configured: qdrantEntry?.configured ?? qdrantUrlSet,
        implemented: Boolean(qdrantEntry?.qualified || qdrantEntry),
        available: qdrantAvail.available,
        unavailableReason: qdrantAvail.unavailableReason,
        envVars: (qdrantEntry?.envVars?.length
          ? qdrantEntry.envVars.map(({ name, set, hint }) => ({ name, set, hint }))
          : [
              {
                name: 'QDRANT_URL',
                set: qdrantUrlSet,
                hint: 'URL of your Qdrant server (e.g., http://localhost:6333)',
              },
              {
                name: 'QDRANT_API_KEY',
                set: qdrantApiKeySet,
                hint: 'API key for Qdrant authentication (optional for local)',
              },
            ]),
      },
      {
        id: 'chromadb',
        name: chromaEntry?.label ?? 'ChromaDB',
        configured: chromaEntry?.configured ?? chromaUrlSet,
        implemented: Boolean(chromaEntry?.qualified),
        available: chromaAvail.available,
        unavailableReason: chromaAvail.unavailableReason,
        envVars: (chromaEntry?.envVars?.length
          ? chromaEntry.envVars.map(({ name, set, hint }) => ({ name, set, hint }))
          : [
              {
                name: 'CHROMA_URL',
                set: chromaUrlSet,
                hint: 'URL of your ChromaDB server (e.g., http://localhost:8000)',
              },
            ]),
      },
    ]

    const activeDriverEntry = drivers.find((entry) => entry.id === currentDriver)
    const configured = activeDriverEntry?.configured ?? (activeStore.status === 'ready')

    const response: VectorStoreConfigResponse = {
      currentDriver,
      configured,
      drivers,
      activeStore,
      registeredStores,
    }

    return NextResponse.json(response)
  } finally {
    const disposable = container as { dispose?: () => Promise<unknown> }
    if (typeof disposable.dispose === 'function') await disposable.dispose()
  }
}

export const openApi = vectorStoreSettingsOpenApi
