import { createDerivedKeyKmsService, resolveWriteDek, type KmsService } from '@open-mercato/shared/lib/encryption/kms'
import {
  isValidKmsMaintenanceProfileName,
  resolveKmsMaintenanceProfile,
} from '@open-mercato/shared/lib/encryption/kms-driver'
import type { RotationProtectionContext } from '@open-mercato/shared/lib/encryption/rotationProtection'
import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  EnterpriseKeyStore,
  createEnterpriseKeyStorePool,
  createPinnedMaintenanceEnvelopeKmsService,
  type EnterpriseEnvelopeAdapter,
  type PinnedEnvelopeKeyHandle,
} from '../../../encryption_keys/lib/index'
import { pinRotationProviders, type ExplicitKeyProvider } from './keys'
import { createVersionedVaultProvider } from './vault-provider'

const LEGACY_PROVIDER_ALIASES = new Set(['derived', 'vault'])
const logger = createLogger('enterprise').child({ component: 'rotation-providers' })

export function isLegacyRotationProvider(value: string): value is 'derived' | 'vault' {
  return LEGACY_PROVIDER_ALIASES.has(value)
}

export function rotationProviderKinds(environment: NodeJS.ProcessEnv) {
  const sourceKind = (environment.OM_ROTATION_SOURCE_PROVIDER ?? 'derived').trim()
  const targetKind = (environment.OM_ROTATION_TARGET_PROVIDER ?? environment.OM_ROTATION_KMS_PROVIDER)?.trim()
  const validName = (value: string | undefined): value is string =>
    Boolean(value && (isLegacyRotationProvider(value) || isValidKmsMaintenanceProfileName(value)))
  if (!validName(sourceKind) || !validName(targetKind)) {
    throw new Error('[internal] ROTATION_EXPLICIT_PROVIDER_REQUIRED')
  }
  if (
    environment.OM_ROTATION_TARGET_PROVIDER !== undefined
    && environment.OM_ROTATION_KMS_PROVIDER !== undefined
    && environment.OM_ROTATION_TARGET_PROVIDER.trim() !== environment.OM_ROTATION_KMS_PROVIDER.trim()
  ) {
    throw new Error('[internal] ROTATION_PROVIDER_CONFIGURATION_CONFLICT')
  }
  return { sourceKind, targetKind }
}

async function resolveRegisteredProfileProvider(
  profileName: string,
  tenantIds: ReadonlyArray<string>,
  environment: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<ExplicitKeyProvider & { close: () => Promise<void> }> {
  const resolved = await resolveKmsMaintenanceProfile(profileName, { env: environment })
  const controller = new AbortController()
  const onAbort = () => controller.abort()
  signal?.addEventListener('abort', onAbort, { once: true })
  const deadlineMs = 10_000
  const host = {
    signal: controller.signal,
    deadlineMs,
    logger: logger.child({ profile: profileName, driver: resolved.driverId }),
    debug: false,
  }
  const identity = `profile:${resolved.profileName}@${resolved.driverId}:${resolved.settingsRevision}`

  // Enterprise envelope drivers use a pinned maintenance handle so cross-provider rotation
  // verification does not fail with binding_mismatch against the currently active serving binding.
  const maybeEnterpriseDef = resolved.definition as {
    edition?: string
    createAdapter?: (
      settings: unknown,
      hostArg: typeof host,
    ) => Promise<EnterpriseEnvelopeAdapter> | EnterpriseEnvelopeAdapter
  }
  if (maybeEnterpriseDef.edition === 'enterprise' && typeof maybeEnterpriseDef.createAdapter === 'function') {
    const adapter = await maybeEnterpriseDef.createAdapter(resolved.settings, host)
    const pool = createEnterpriseKeyStorePool({ env: environment })
    const store = new EnterpriseKeyStore(pool)
    try {
      const envelopes = await store.listAllEnvelopes(adapter.deploymentNamespace)
      const matching = envelopes.filter(
        (env) =>
          env.driverId === adapter.driverId
          && env.profileId === adapter.profileId
          && env.settingsRevision === adapter.settingsRevision
          && env.status !== 'discarded',
      )
      const rankStatus = (status: string): number => (status === 'active' ? 3 : status === 'staged' ? 2 : 1)
      const handles = new Map<string, PinnedEnvelopeKeyHandle>()
      for (const logicalKeyId of tenantIds) {
        const candidates = matching
          .filter((env) => env.logicalKeyId === logicalKeyId)
          .sort((a, b) => {
            const statusDiff = rankStatus(b.status) - rankStatus(a.status)
            if (statusDiff !== 0) return statusDiff
            if (b.generation !== a.generation) return b.generation - a.generation
            return b.wrapperRevision - a.wrapperRevision
          })
        const chosen = candidates[0]
        if (chosen) {
          handles.set(logicalKeyId, {
            deploymentNamespace: chosen.deploymentNamespace,
            logicalKeyId: chosen.logicalKeyId,
            generation: chosen.generation,
            wrapperRevision: chosen.wrapperRevision,
            profileId: chosen.profileId,
            settingsRevision: chosen.settingsRevision,
            bindingEpoch: chosen.bindingEpoch,
          })
        }
      }
      const pinnedService = createPinnedMaintenanceEnvelopeKmsService({
        adapter,
        store,
        handles,
        allowFencedBinding: true,
        env: environment,
      })
      return {
        identity,
        service: pinnedService,
        async close() {
          signal?.removeEventListener('abort', onAbort)
          await Promise.allSettled([adapter.close?.(), pool.close()])
        },
      }
    } catch (error) {
      signal?.removeEventListener('abort', onAbort)
      await Promise.allSettled([adapter.close?.(), pool.close()])
      throw error
    }
  }

  const instance = await resolved.definition.create(resolved.settings, host)
  const isolatedService: KmsService = {
    readKeyListingIsComplete: true,
    isHealthy: () => instance.service.isHealthy(),
    getTenantDek: (tenantId) => resolveWriteDek(instance.service, tenantId, { createIfMissing: false }),
    createTenantDek: async () => {
      throw new Error('[internal] ROTATION_KEY_PROVISIONING_FORBIDDEN')
    },
    invalidateDek: (tenantId) => instance.service.invalidateDek?.(tenantId),
  }
  return {
    identity,
    service: isolatedService,
    async close() {
      signal?.removeEventListener('abort', onAbort)
      await instance.close()
    },
  }
}

export async function resolveRotationProviders(
  context: RotationProtectionContext,
  tenantIds: string[],
  environment: NodeJS.ProcessEnv,
  signal?: AbortSignal,
) {
  const { sourceKind, targetKind } = rotationProviderKinds(environment)
  const closers: Array<() => Promise<void>> = []
  const vault = async (role: 'SOURCE' | 'TARGET'): Promise<ExplicitKeyProvider> => {
    const prefix = `OM_ROTATION_${role}_VAULT_`
    const target = role === 'TARGET'
    const select = (suffix: string, legacy?: string, fallback?: string) => {
      const value = environment[prefix + suffix] ?? (target && legacy ? environment[legacy] : undefined) ?? fallback
      if (!value?.trim()) throw new Error(`[internal] ROTATION_CONFIGURATION_REQUIRED:${prefix}${suffix}`)
      return value.trim()
    }
    return createVersionedVaultProvider(tenantIds, {
      address: select('ADDR', 'VAULT_ADDR'), token: select('TOKEN', 'VAULT_TOKEN'),
      keyPath: select('KV_PATH', 'VAULT_KV_PATH', target ? 'secret/data' : undefined),
      versionsFile: select('VERSIONS_FILE'), target, signal,
    })
  }
  try {
    let source: ExplicitKeyProvider
    if (sourceKind === 'derived') {
      if (!context.previousKey) throw new Error('[internal] ROTATION_SOURCE_KEY_REQUIRED')
      source = { identity: 'derived:previous-root', service: createDerivedKeyKmsService(context.previousKey) }
    } else if (sourceKind === 'vault') {
      if (context.previousKey) throw new Error('[internal] ROTATION_SOURCE_CONFIGURATION_CONFLICT')
      source = await vault('SOURCE')
    } else {
      if (context.previousKey) throw new Error('[internal] ROTATION_SOURCE_CONFIGURATION_CONFLICT')
      const profile = await resolveRegisteredProfileProvider(sourceKind, tenantIds, environment, signal)
      closers.push(profile.close)
      source = profile
    }

    let target: ExplicitKeyProvider
    if (targetKind === 'vault') {
      target = await vault('TARGET')
    } else if (targetKind === 'derived') {
      const root = (environment.TENANT_DATA_ENCRYPTION_FALLBACK_KEY ?? environment.TENANT_DATA_ENCRYPTION_KEY ?? '').trim().replace(/(?:^['"]|['"]$)/g, '')
      if (!root) throw new Error('[internal] ROTATION_TARGET_KEY_REQUIRED')
      target = { identity: 'derived:configured-root', service: createDerivedKeyKmsService(root) }
    } else {
      const profile = await resolveRegisteredProfileProvider(targetKind, tenantIds, environment, signal)
      closers.push(profile.close)
      target = profile
    }

    const pinned = await pinRotationProviders(tenantIds, source, target, signal)
    return {
      ...pinned,
      signal,
      async close() {
        await Promise.allSettled(closers.map((fn) => fn()))
      },
    }
  } catch (error) {
    await Promise.allSettled(closers.map((fn) => fn()))
    throw error
  }
}
