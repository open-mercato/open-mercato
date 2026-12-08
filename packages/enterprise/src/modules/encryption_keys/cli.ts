import { parseArgs } from 'node:util'
import type { ModuleCli } from '@open-mercato/shared/modules/registry'
import { loadKmsMaintenanceManifestFromAppRoot } from '@open-mercato/shared/lib/bootstrap/dynamicLoader'
import { createDerivedKeyKmsService, HashicorpVaultKmsService } from '@open-mercato/shared/lib/encryption/kms'
import { resolveKmsMaintenanceProfile } from '@open-mercato/shared/lib/encryption/kms-driver'
import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  EnterpriseKeyStore,
  EnterpriseKmsError,
  assertAdoptionCoversTenantInventory,
  createEnterpriseKeyStorePool,
  discardKmsMaintenanceCheckpoint,
  getKmsMaintenanceStatus,
  requireEnterpriseKmsEnabled,
  runKmsRewrap,
  type EnterpriseEnvelopeAdapter,
  type EnterpriseEnvelopeKmsDriverDefinition,
  type RewrapSource,
} from './lib'

const logger = createLogger('enterprise').child({ component: 'encryption_keys.cli' })

function isEnvelopeDriver(value: unknown): value is EnterpriseEnvelopeKmsDriverDefinition {
  return typeof value === 'object' && value !== null && typeof (value as { createAdapter?: unknown }).createAdapter === 'function'
}

async function resolveEnvelopeAdapter(profileName: string): Promise<EnterpriseEnvelopeAdapter> {
  const resolved = await resolveKmsMaintenanceProfile(profileName)
  if (!isEnvelopeDriver(resolved.definition)) {
    throw new EnterpriseKmsError(
      'binding_mismatch',
      `[internal] Maintenance profile "${profileName}" driver (${resolved.driverId}) does not expose an Enterprise envelope adapter.`,
    )
  }
  return resolved.definition.createAdapter(resolved.settings, {
    signal: new AbortController().signal,
    deadlineMs: 10_000,
    logger: logger.child({ profile: profileName, driver: resolved.driverId }),
    debug: false,
  })
}

const cli: ModuleCli[] = [
  {
    command: 'rewrap',
    async run(rest) {
      requireEnterpriseKmsEnabled()
      const { values } = parseArgs({
        args: rest,
        strict: true,
        options: {
          'source-profile': { type: 'string' },
          'target-profile': { type: 'string' },
          'dry-run': { type: 'boolean', default: false },
          resume: { type: 'string' },
          discard: { type: 'string' },
          'ack-offline-fence': { type: 'boolean', default: false },
          scopes: { type: 'string' },
          'recovery-ref': { type: 'string' },
          json: { type: 'boolean', default: false },
        },
      })

      const pool = createEnterpriseKeyStorePool()
      const store = new EnterpriseKeyStore(pool)
      try {
        if (values.discard) {
          const result = await discardKmsMaintenanceCheckpoint(store, values.discard)
          process.stdout.write(
            values.json
              ? `${JSON.stringify(result)}\n`
              : `Discarded checkpoint ${result.checkpointId} (${result.discardedEnvelopes} staged envelopes removed).\n`,
          )
          return
        }

        const sourceProfile = values['source-profile']?.trim()
        const targetProfile = values['target-profile']?.trim()
        if (!sourceProfile || !targetProfile) {
          throw new EnterpriseKmsError(
            'checkpoint_conflict',
            '[internal] Both --source-profile and --target-profile are required for encryption_keys rewrap.',
          )
        }

        await loadKmsMaintenanceManifestFromAppRoot()
        const targetAdapter = await resolveEnvelopeAdapter(targetProfile)
        let source: RewrapSource
        let sourceAdapterToClose: EnterpriseEnvelopeAdapter | null = null

        if (sourceProfile === 'vault' || sourceProfile === 'derived') {
          const scopeIds = (values.scopes ?? '')
            .split(',')
            .map((entry) => entry.trim())
            .filter(Boolean)
          await assertAdoptionCoversTenantInventory(pool, scopeIds)
          if (sourceProfile === 'derived') {
            const secret = (process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY ?? process.env.TENANT_DATA_ENCRYPTION_KEY ?? '').trim()
            if (!secret) {
              throw new EnterpriseKmsError('custody_unverified', '[internal] Derived source secret is not set in environment.')
            }
            source = {
              kind: 'legacy-kms',
              profileName: 'derived',
              driverId: 'legacy/derived',
              service: createDerivedKeyKmsService(secret),
              scopeIds,
            }
          } else {
            source = {
              kind: 'legacy-kms',
              profileName: 'vault',
              driverId: 'open-mercato/vault',
              service: new HashicorpVaultKmsService(),
              scopeIds,
            }
          }
        } else {
          sourceAdapterToClose = await resolveEnvelopeAdapter(sourceProfile)
          source = {
            kind: 'envelope-adapter',
            profileName: sourceProfile,
            adapter: sourceAdapterToClose,
          }
        }

        try {
          const result = await runKmsRewrap({
            store,
            source,
            targetProfileName: targetProfile,
            targetAdapter,
            dryRun: values['dry-run'],
            ackOfflineFence: values['ack-offline-fence'],
            resumeCheckpointId: values.resume,
            recoveryArtifactRef: values['recovery-ref'] ?? null,
          })
          process.stdout.write(
            values.json
              ? `${JSON.stringify(result)}\n`
              : `[encryption_keys] ${result.mode} ${result.kind} (${result.sourceProfile} -> ${result.targetProfile}): ${result.status}, scopes=${result.verifiedScopes}, epoch=${result.baseEpoch}->${result.targetEpoch}${result.checkpointId ? `, run=${result.checkpointId}` : ''}\n`,
          )
        } finally {
          await Promise.allSettled([
            Promise.resolve(targetAdapter.close()),
            sourceAdapterToClose ? Promise.resolve(sourceAdapterToClose.close()) : Promise.resolve(),
          ])
        }
      } finally {
        await pool.close()
      }
    },
  },
  {
    command: 'status',
    async run(rest) {
      requireEnterpriseKmsEnabled()
      const { values, positionals } = parseArgs({
        args: rest,
        strict: true,
        allowPositionals: true,
        options: {
          json: { type: 'boolean', default: false },
        },
      })
      const runId = positionals[0]?.trim()
      if (!runId) {
        throw new EnterpriseKmsError('checkpoint_conflict', '[internal] Usage: mercato encryption_keys status <run-id>')
      }
      const pool = createEnterpriseKeyStorePool()
      const store = new EnterpriseKeyStore(pool)
      try {
        const report = await getKmsMaintenanceStatus(store, runId)
        process.stdout.write(
          values.json
            ? `${JSON.stringify(report)}\n`
            : `Run ${report.checkpoint.id}: kind=${report.checkpoint.kind}, status=${report.checkpoint.status}, ${report.checkpoint.sourceProfile} -> ${report.checkpoint.targetProfile}, epoch=${report.checkpoint.baseEpoch}->${report.checkpoint.targetEpoch}, binding=${report.bindingStatus ?? 'none'}@${report.bindingEpoch ?? 0}\n`,
        )
      } finally {
        await pool.close()
      }
    },
  },
]

export default cli
