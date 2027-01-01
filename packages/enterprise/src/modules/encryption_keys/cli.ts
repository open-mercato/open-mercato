import { parseArgs } from 'node:util'
import type { ModuleCli } from '@open-mercato/shared/modules/registry'
import { loadKmsMaintenanceManifestFromAppRoot } from '@open-mercato/shared/lib/bootstrap/dynamicLoader'
import { createDerivedKeyKmsService, HashicorpVaultKmsService } from '@open-mercato/shared/lib/encryption/kms'
import { resolveKmsMaintenanceProfile } from '@open-mercato/shared/lib/encryption/kms-driver'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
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

      if (values.discard !== undefined && (values['dry-run'] || values.resume !== undefined)) {
        const { t } = await resolveTranslations()
        throw new EnterpriseKmsError('checkpoint_conflict', t('encryption_keys.cli.discardConflict'))
      }

      const pool = createEnterpriseKeyStorePool()
      const store = new EnterpriseKeyStore(pool)
      try {
        if (values.discard) {
          const result = await discardKmsMaintenanceCheckpoint(store, values.discard)
          if (values.json) {
            process.stdout.write(`${JSON.stringify(result)}\n`)
            return
          }
          const { t } = await resolveTranslations()
          const message = t('encryption_keys.cli.discarded', {
            checkpointId: result.checkpointId,
            count: result.discardedEnvelopes,
          })
          process.stdout.write(`${message}\n`)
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
          if (values.json) {
            process.stdout.write(`${JSON.stringify(result)}\n`)
            return
          }
          const { t } = await resolveTranslations()
          const run = result.checkpointId
            ? t('encryption_keys.cli.rewrapRun', { checkpointId: result.checkpointId })
            : ''
          const message = t('encryption_keys.cli.rewrap', {
            mode: result.mode,
            kind: result.kind,
            sourceProfile: result.sourceProfile,
            targetProfile: result.targetProfile,
            status: result.status,
            scopes: result.verifiedScopes,
            baseEpoch: result.baseEpoch,
            targetEpoch: result.targetEpoch,
            run,
          })
          process.stdout.write(`${message}\n`)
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
        if (values.json) {
          process.stdout.write(`${JSON.stringify(report)}\n`)
          return
        }
        const { t } = await resolveTranslations()
        const message = t('encryption_keys.cli.status', {
          checkpointId: report.checkpoint.id,
          kind: report.checkpoint.kind,
          status: report.checkpoint.status,
          sourceProfile: report.checkpoint.sourceProfile,
          targetProfile: report.checkpoint.targetProfile,
          baseEpoch: report.checkpoint.baseEpoch,
          targetEpoch: report.checkpoint.targetEpoch,
          bindingStatus: report.bindingStatus ?? t('encryption_keys.cli.noBinding'),
          bindingEpoch: report.bindingEpoch ?? 0,
        })
        process.stdout.write(`${message}\n`)
      } finally {
        await pool.close()
      }
    },
  },
]

export default cli
