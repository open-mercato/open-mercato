import { loadKmsMaintenanceManifestFromAppRoot } from '@open-mercato/shared/lib/bootstrap/dynamicLoader'
import { resolveKmsMaintenanceProfile } from '@open-mercato/shared/lib/encryption/kms-driver'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { buildBackupKmsCustodyInventory, verifyRestoredKmsCustody } from './backup-custody'
import type { EnterpriseEnvelopeAdapter, EnterpriseEnvelopeKmsDriverDefinition } from './envelope-runtime'
import type { KeyStoreSqlClient } from './pool'
import { EnterpriseKeyStore } from './store'
import { EnterpriseKmsError } from './errors'
import type { BackupKmsCustodyProvider } from '../../../lib/backup-kms-custody'

const logger = createLogger('enterprise').child({ component: 'backups.kms-custody' })

function readKeyStore(connection: KeyStoreSqlClient) {
  return new EnterpriseKeyStore({
    query: connection.query.bind(connection),
    async withTransaction() {
      throw new EnterpriseKmsError('custody_unverified', '[internal] The backup custody provider is read-only.')
    },
    async close() {},
  })
}

async function resolveRegisteredAdapter(reference: { driverId: string; profileId: string; settingsRevision: string }) {
  const profile = await resolveKmsMaintenanceProfile(reference.profileId)
  const definition = profile.definition as Partial<EnterpriseEnvelopeKmsDriverDefinition>
  if (
    profile.driverId !== reference.driverId || profile.settingsRevision !== reference.settingsRevision
    || typeof definition.createAdapter !== 'function'
  ) {
    throw new EnterpriseKmsError('custody_unverified', '[internal] The source KMS profile does not match the retained wrapper.')
  }
  const adapter = await definition.createAdapter(profile.settings, {
    signal: AbortSignal.timeout(10_000),
    deadlineMs: 10_000,
    logger,
    debug: false,
  })
  if (adapter.driverId !== reference.driverId || adapter.settingsRevision !== reference.settingsRevision) {
    await adapter.close()
    throw new EnterpriseKmsError('custody_unverified', '[internal] The source KMS profile does not match the retained wrapper.')
  }
  return adapter
}

export const backupKmsCustodyProvider: BackupKmsCustodyProvider = {
  capture(connection) {
    return buildBackupKmsCustodyInventory(readKeyStore(connection))
  },

  async verify(connection, expected) {
    const adapters = new Map<string, EnterpriseEnvelopeAdapter>()
    try {
      await loadKmsMaintenanceManifestFromAppRoot()
      const { status, verifiedScopes, verifiedEnvelopes } = await verifyRestoredKmsCustody({
        store: readKeyStore(connection),
        expectedCustody: expected,
        async resolveAdapter(reference) {
          const key = JSON.stringify([reference.driverId, reference.profileId, reference.settingsRevision])
          const existing = adapters.get(key)
          if (existing) return existing
          const adapter = await resolveRegisteredAdapter(reference)
          adapters.set(key, adapter)
          return adapter
        },
      })
      return { status, verifiedScopes, verifiedEnvelopes }
    } finally {
      await Promise.allSettled([...adapters.values()].map(async (adapter) => { await adapter.close() }))
    }
  },
}
