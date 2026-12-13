import crypto from 'node:crypto'
import type { KmsService, TenantDek } from '@open-mercato/shared/lib/encryption/kms'
import {
  KMS_DRIVER_CONTRACT_VERSION,
  defineKmsDriver,
  type KmsDriverDefinition,
  type KmsDriverHost,
  type KmsDriverInstance,
  type KmsDriverProbeOptions,
  type KmsDriverSettingsSchema,
} from '@open-mercato/shared/lib/encryption/kms-driver'
import {
  DEK_BYTE_LENGTH,
  assertValidDekBytes,
  buildCanonicalEnvelopeContext,
  inferScopeKind,
  type CanonicalEnvelopeContext,
} from './context'
import { EnterpriseKmsError, requireEnterpriseKmsEnabled } from './errors'
import { createEnterpriseKeyStorePool, type KeyStorePoolHandle } from './pool'
import { EnterpriseKeyStore, type BindingRecord, type EnvelopeRecord } from './store'

export const DEFAULT_ENTERPRISE_DEK_CACHE_TTL_MS = 15 * 60 * 1000
export const DEFAULT_ENTERPRISE_DEK_CACHE_MAX_ENTRIES = 1_000
export const DEFAULT_OPERATION_DEADLINE_MS = 5_000

export type EnvelopeWrapInput = {
  dekBytes: Buffer
  context: CanonicalEnvelopeContext
  signal: AbortSignal
  deadlineMs: number
}

export type EnvelopeWrapResult = {
  wrappedBlob: Buffer
  kekRef: string
  wrapFormat: string
}

export type EnvelopeUnwrapInput = {
  wrappedBlob: Buffer
  kekRef: string
  wrapFormat: string
  context: CanonicalEnvelopeContext
  signal: AbortSignal
  deadlineMs: number
}

/**
 * Narrow commercial cloud KMS adapter contract.
 * Drivers implement ONLY `wrap`, `unwrap`, `probe`, and `close` (no DB queries or DEK caching);
 * the shared Enterprise runtime owns the PostgreSQL key store, CAS provisioning, context binding,
 * epoch fencing, and bounded in-memory DEK caching.
 */
export type EnterpriseEnvelopeAdapter = {
  readonly driverId: string
  readonly profileId: string
  readonly settingsRevision: string
  readonly deploymentNamespace: string
  readonly kekIdentity: string
  readonly allowedKekRefs: ReadonlyArray<string>
  /**
   * Optional provider-specific allowlist predicate for canonical KEK references the adapter itself
   * pins (for example any CryptoKeyVersion under the configured Google Cloud KMS CryptoKey), so a
   * provider-managed primary version rollover keeps provisioning without hand-editing the binding.
   */
  isKekRefAllowed?(kekRef: string): boolean
  wrap(input: EnvelopeWrapInput): Promise<EnvelopeWrapResult>
  unwrap(input: EnvelopeUnwrapInput): Promise<Buffer>
  probe(options: KmsDriverProbeOptions): Promise<void>
  close(): Promise<void> | void
}

/**
 * A second wrap bound to a resolved canonical KEK identity must land on exactly that identity;
 * otherwise the stored kekRef and the authenticated context would disagree and the envelope could
 * never be opened again.
 */
export function assertWrapMatchesContext(wrapped: EnvelopeWrapResult, context: CanonicalEnvelopeContext): void {
  if (wrapped.kekRef !== context.kekIdentity) {
    throw new EnterpriseKmsError(
      'wrap_failed',
      '[internal] Cloud KMS wrapped the DEK under a different key version than its bound context.',
    )
  }
}

export type EnterpriseEnvelopeRuntimeOptions = {
  adapter: EnterpriseEnvelopeAdapter
  store: EnterpriseKeyStore
  /** Permit first-time scope registration from authorized setup/provisioning paths. */
  allowAutoRegisterScope?: boolean
  cacheTtlMs?: number
  cacheMaxEntries?: number
  operationDeadlineMs?: number
  /** Optional hook to dispose an owned pool on close(). */
  onClose?: () => Promise<void> | void
  /** Skip checking OM_ENABLE_ENTERPRISE_MODULES only when caller already verified it. */
  env?: Record<string, string | undefined>
}

export type PinnedEnvelopeKeyHandle = {
  deploymentNamespace: string
  logicalKeyId: string
  generation: number
  wrapperRevision: number
  profileId: string
  settingsRevision: string
  bindingEpoch: number
}

type CachedEntry = {
  dek: TenantDek
  epoch: number
}

/**
 * Runtime KmsService composing an `EnterpriseEnvelopeAdapter` with the PostgreSQL
 * `EnterpriseKeyStore`. Enforces binding epoch checks, fail-closed unwrap, out-of-transaction
 * wrapping, atomic CAS first issuance, and cache revocation on error or epoch drift.
 */
export class EnterpriseEnvelopeKmsService implements KmsService {
  readonly readKeyListingIsComplete = true
  private readonly cache = new Map<string, CachedEntry>()
  private readonly inflightReads = new Map<string, Promise<TenantDek | null>>()
  private readonly cacheTtlMs: number
  private readonly cacheMaxEntries: number
  private readonly operationDeadlineMs: number
  private readonly allowAutoRegisterScope: boolean
  private lastVerifiedEpoch: number | null = null
  private closed = false

  constructor(private readonly options: EnterpriseEnvelopeRuntimeOptions) {
    requireEnterpriseKmsEnabled(options.env)
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_ENTERPRISE_DEK_CACHE_TTL_MS
    this.cacheMaxEntries = options.cacheMaxEntries ?? DEFAULT_ENTERPRISE_DEK_CACHE_MAX_ENTRIES
    this.operationDeadlineMs = options.operationDeadlineMs ?? DEFAULT_OPERATION_DEADLINE_MS
    this.allowAutoRegisterScope = options.allowAutoRegisterScope === true
  }

  isHealthy(): boolean {
    return !this.closed
  }

  describeMode() {
    return `driver:${this.options.adapter.driverId}` as const
  }

  private ensureOpen(): void {
    if (this.closed) {
      throw new EnterpriseKmsError('closed', '[internal] Enterprise KMS envelope service is closed.')
    }
  }

  revokeAllCachedKeys(): void {
    this.cache.clear()
  }

  invalidateDek(logicalKeyId: string): void {
    this.cache.delete(logicalKeyId)
  }

  getCachedTenantDek(logicalKeyId: string): TenantDek | null {
    if (this.closed || !logicalKeyId || this.cacheTtlMs <= 0) return null
    const entry = this.cache.get(logicalKeyId)
    if (!entry) return null
    if (this.lastVerifiedEpoch !== null && entry.epoch !== this.lastVerifiedEpoch) {
      this.cache.delete(logicalKeyId)
      return null
    }
    if (Date.now() - entry.dek.fetchedAt > this.cacheTtlMs) {
      this.cache.delete(logicalKeyId)
      return null
    }
    return entry.dek
  }

  private putCache(logicalKeyId: string, dek: TenantDek, epoch: number): void {
    if (this.cacheTtlMs <= 0) return
    if (this.cache.size >= this.cacheMaxEntries && !this.cache.has(logicalKeyId)) {
      const oldest = this.cache.keys().next().value
      if (oldest !== undefined) this.cache.delete(oldest)
    }
    this.cache.set(logicalKeyId, { dek, epoch })
  }

  private async verifyActiveBinding(): Promise<BindingRecord> {
    const binding = await this.options.store.getBinding()
    if (!binding) {
      this.revokeAllCachedKeys()
      throw new EnterpriseKmsError(
        'binding_missing',
        '[internal] Deployment KMS binding is not initialized in PostgreSQL.',
      )
    }
    if (binding.status === 'fenced') {
      this.revokeAllCachedKeys()
      throw new EnterpriseKmsError(
        'maintenance_fenced',
        '[internal] Deployment KMS binding is fenced for maintenance.',
      )
    }
    if (
      binding.status !== 'active'
      || binding.driverId !== this.options.adapter.driverId
      || binding.deploymentNamespace !== this.options.adapter.deploymentNamespace
      || (binding.profileId && binding.profileId !== this.options.adapter.profileId)
    ) {
      this.revokeAllCachedKeys()
      throw new EnterpriseKmsError(
        'binding_mismatch',
        '[internal] Deployment KMS binding does not match the active driver, profile, or namespace.',
      )
    }
    if (this.lastVerifiedEpoch !== null && binding.epoch !== this.lastVerifiedEpoch) {
      this.revokeAllCachedKeys()
    }
    this.lastVerifiedEpoch = binding.epoch
    return binding
  }

  private assertKekAllowed(kekRef: string, binding: BindingRecord): void {
    if (this.options.adapter.isKekRefAllowed?.(kekRef)) return
    const allowed = new Set([...this.options.adapter.allowedKekRefs, ...binding.allowedKekRefs])
    if (allowed.size > 0 && !allowed.has(kekRef)) {
      throw new EnterpriseKmsError(
        'kek_not_allowed',
        '[internal] Stored DEK envelope references a KEK outside the configured allowlist.',
      )
    }
  }

  private async unwrapEnvelopeRecord(envelope: EnvelopeRecord, binding: BindingRecord): Promise<TenantDek> {
    const { adapter } = this.options
    if (
      envelope.deploymentNamespace !== adapter.deploymentNamespace
      || envelope.driverId !== adapter.driverId
    ) {
      throw new EnterpriseKmsError(
        'context_mismatch',
        '[internal] Stored DEK envelope does not match the active deployment namespace or driver.',
      )
    }
    this.assertKekAllowed(envelope.kekRef, binding)
    const context = buildCanonicalEnvelopeContext({
      deploymentNamespace: envelope.deploymentNamespace,
      scopeKind: envelope.scopeKind,
      logicalKeyId: envelope.logicalKeyId,
      generation: envelope.generation,
      driverId: envelope.driverId,
      kekIdentity: envelope.kekRef,
    })
    if (envelope.contextDigest !== context.digestHex) {
      throw new EnterpriseKmsError(
        'context_mismatch',
        '[internal] Stored DEK envelope context digest does not match the requested scope.',
      )
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.operationDeadlineMs)
    let dekBytes: Buffer
    try {
      dekBytes = await adapter.unwrap({
        wrappedBlob: envelope.wrappedDekBlob,
        kekRef: envelope.kekRef,
        wrapFormat: envelope.wrapFormat,
        context,
        signal: controller.signal,
        deadlineMs: this.operationDeadlineMs,
      })
    } catch (error) {
      this.invalidateDek(envelope.logicalKeyId)
      if (error instanceof EnterpriseKmsError) throw error
      throw new EnterpriseKmsError('unwrap_failed', '[internal] Cloud KMS adapter failed to unwrap DEK envelope.', {
        cause: error,
      })
    } finally {
      clearTimeout(timer)
    }
    try {
      assertValidDekBytes(dekBytes)
      return {
        tenantId: envelope.logicalKeyId,
        key: dekBytes.toString('base64'),
        fetchedAt: Date.now(),
      }
    } finally {
      if (Buffer.isBuffer(dekBytes)) dekBytes.fill(0)
    }
  }

  private async fetchAndUnwrap(logicalKeyId: string): Promise<TenantDek | null> {
    const binding = await this.verifyActiveBinding()
    const lookup = await this.options.store.getActiveEnvelope(this.options.adapter.deploymentNamespace, logicalKeyId)
    if (!lookup) {
      if (this.allowAutoRegisterScope) return null
      throw new EnterpriseKmsError(
        'scope_not_registered',
        '[internal] Encryption scope is not registered in the Enterprise scope registry.',
      )
    }
    if (lookup.scope.status === 'never_issued' && lookup.envelope === null) {
      return null
    }
    if (!lookup.envelope) {
      throw new EnterpriseKmsError(
        'envelope_missing',
        '[internal] Established encryption scope is missing its active DEK envelope.',
      )
    }
    const dek = await this.unwrapEnvelopeRecord(lookup.envelope, binding)
    this.putCache(logicalKeyId, dek, binding.epoch)
    return dek
  }

  async getTenantDek(logicalKeyId: string): Promise<TenantDek | null> {
    this.ensureOpen()
    if (!logicalKeyId) return null
    const cached = this.getCachedTenantDek(logicalKeyId)
    if (cached) return cached
    const pending = this.inflightReads.get(logicalKeyId)
    if (pending) return pending
    const promise = this.fetchAndUnwrap(logicalKeyId)
    this.inflightReads.set(logicalKeyId, promise)
    try {
      return await promise
    } finally {
      if (this.inflightReads.get(logicalKeyId) === promise) this.inflightReads.delete(logicalKeyId)
    }
  }

  async provisionNewScopeDek(logicalKeyId: string): Promise<TenantDek> {
    const dek = await this.provisionDek(logicalKeyId, true)
    if (dek) return dek
    throw new EnterpriseKmsError('envelope_missing', '[internal] New scope DEK provisioning did not return an envelope.')
  }

  createTenantDek(logicalKeyId: string): Promise<TenantDek | null> {
    return this.provisionDek(logicalKeyId, this.allowAutoRegisterScope)
  }

  private async provisionDek(logicalKeyId: string, registerNewScope: boolean): Promise<TenantDek | null> {
    this.ensureOpen()
    if (!logicalKeyId) {
      throw new EnterpriseKmsError('invalid_dek', '[internal] A non-empty logical key id is required.')
    }
    const binding = await this.verifyActiveBinding()
    const scopeKind = inferScopeKind(logicalKeyId)
    let scope = await this.options.store.getScope(this.options.adapter.deploymentNamespace, scopeKind, logicalKeyId)
    if (!scope) {
      if (!registerNewScope) {
        throw new EnterpriseKmsError(
          'scope_not_registered',
          '[internal] Only an authoritative never_issued scope may provision a DEK.',
        )
      }
      scope = await this.options.store.registerScopeForServingBinding({
        deploymentNamespace: this.options.adapter.deploymentNamespace,
        scopeKind,
        logicalKeyId,
        expectedEpoch: binding.epoch,
      })
    }
    if (scope.status === 'active') {
      const existing = await this.fetchAndUnwrap(logicalKeyId)
      if (!existing) {
        throw new EnterpriseKmsError('envelope_missing', '[internal] Active scope is missing its DEK envelope.')
      }
      return existing
    }
    if (scope.status !== 'never_issued') {
      throw new EnterpriseKmsError('scope_not_provisionable', '[internal] Scope cannot provision a new DEK.')
    }

    // Wrap OUTSIDE any SQL transaction so cloud RPC latency never holds a DB connection or row lock.
    const candidateDekBytes = crypto.randomBytes(DEK_BYTE_LENGTH)
    const initialContext = buildCanonicalEnvelopeContext({
      deploymentNamespace: this.options.adapter.deploymentNamespace,
      scopeKind,
      logicalKeyId,
      generation: 1,
      driverId: this.options.adapter.driverId,
      kekIdentity: this.options.adapter.kekIdentity,
    })

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.operationDeadlineMs)
    let wrapped: EnvelopeWrapResult
    try {
      wrapped = await this.options.adapter.wrap({
        dekBytes: candidateDekBytes,
        context: initialContext,
        signal: controller.signal,
        deadlineMs: this.operationDeadlineMs,
      })
    } catch (error) {
      if (error instanceof EnterpriseKmsError) throw error
      throw new EnterpriseKmsError('wrap_failed', '[internal] Cloud KMS adapter failed to wrap candidate DEK.', {
        cause: error,
      })
    } finally {
      clearTimeout(timer)
    }

    const finalContext = wrapped.kekRef === this.options.adapter.kekIdentity
      ? initialContext
      : buildCanonicalEnvelopeContext({
          deploymentNamespace: this.options.adapter.deploymentNamespace,
          scopeKind,
          logicalKeyId,
          generation: 1,
          driverId: this.options.adapter.driverId,
          kekIdentity: wrapped.kekRef,
        })

    // Re-wrap if the cloud KMS resolved a different canonical key identity (e.g. primary version)
    let finalWrap = wrapped
    if (finalContext.digestHex !== initialContext.digestHex) {
      const reController = new AbortController()
      const reTimer = setTimeout(() => reController.abort(), this.operationDeadlineMs)
      try {
        finalWrap = await this.options.adapter.wrap({
          dekBytes: candidateDekBytes,
          context: finalContext,
          signal: reController.signal,
          deadlineMs: this.operationDeadlineMs,
        })
      } catch (error) {
        candidateDekBytes.fill(0)
        if (error instanceof EnterpriseKmsError) throw error
        throw new EnterpriseKmsError('wrap_failed', '[internal] Cloud KMS adapter failed to wrap candidate DEK.', {
          cause: error,
        })
      } finally {
        clearTimeout(reTimer)
      }
      try {
        assertWrapMatchesContext(finalWrap, finalContext)
      } catch (error) {
        candidateDekBytes.fill(0)
        throw error
      }
    }

    this.assertKekAllowed(finalWrap.kekRef, binding)

    let published: { won: boolean; envelope: EnvelopeRecord }
    try {
      published = await this.options.store.publishInitialEnvelope({
        scopeId: scope.id,
        deploymentNamespace: this.options.adapter.deploymentNamespace,
        scopeKind,
        logicalKeyId,
        driverId: this.options.adapter.driverId,
        profileId: this.options.adapter.profileId,
        settingsRevision: this.options.adapter.settingsRevision,
        kekRef: finalWrap.kekRef,
        wrapFormat: finalWrap.wrapFormat,
        contextDigest: finalContext.digestHex,
        wrappedDekBlob: finalWrap.wrappedBlob,
        expectedEpoch: binding.epoch,
      })
    } catch (error) {
      candidateDekBytes.fill(0)
      // Uncertain commit: re-read committed winner before failing
      const reread = await this.options.store.getActiveEnvelope(
        this.options.adapter.deploymentNamespace,
        logicalKeyId,
      ).catch(() => null)
      if (reread?.envelope) {
        const winningDek = await this.unwrapEnvelopeRecord(reread.envelope, binding)
        this.putCache(logicalKeyId, winningDek, binding.epoch)
        return winningDek
      }
      throw error
    }

    if (published.won) {
      const dek: TenantDek = {
        tenantId: logicalKeyId,
        key: candidateDekBytes.toString('base64'),
        fetchedAt: Date.now(),
      }
      candidateDekBytes.fill(0)
      this.putCache(logicalKeyId, dek, binding.epoch)
      return dek
    }
    candidateDekBytes.fill(0)

    // Lost CAS race: discard unpublished candidate and unwrap the persisted winner!
    const winningDek = await this.unwrapEnvelopeRecord(published.envelope, binding)
    this.putCache(logicalKeyId, winningDek, binding.epoch)
    return winningDek
  }

  async probe(options: KmsDriverProbeOptions): Promise<void> {
    this.ensureOpen()
    try {
      await this.verifyActiveBinding()
      await this.options.adapter.probe(options)
    } catch (error) {
      this.revokeAllCachedKeys()
      if (error instanceof EnterpriseKmsError) throw error
      throw new EnterpriseKmsError('unavailable', '[internal] Enterprise KMS readiness probe failed.', { cause: error })
    }
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.cache.clear()
    this.inflightReads.clear()
    await this.options.adapter.close()
    await this.options.onClose?.()
  }
}

/**
 * Create a single-handle, cache-free `KmsService` pinned to an exact `(namespace, scope, generation,
 * wrapperRevision, profile, settingsRevision, bindingEpoch)` for maintenance verification, rewrap,
 * protected rotation, and isolated restore. Never reads, joins, or populates serving caches and
 * never provisions keys.
 */
export function createPinnedMaintenanceEnvelopeKmsService(options: {
  adapter: EnterpriseEnvelopeAdapter
  store: EnterpriseKeyStore
  handles: ReadonlyMap<string, PinnedEnvelopeKeyHandle>
  expectedBindingEpoch?: number
  allowFencedBinding?: boolean
  operationDeadlineMs?: number
  env?: Record<string, string | undefined>
}): KmsService {
  requireEnterpriseKmsEnabled(options.env)
  const deadlineMs = options.operationDeadlineMs ?? DEFAULT_OPERATION_DEADLINE_MS

  return {
    readKeyListingIsComplete: true,
    isHealthy: () => true,
    async getTenantDek(logicalKeyId: string): Promise<TenantDek | null> {
      const handle = options.handles.get(logicalKeyId)
      if (!handle) {
        throw new EnterpriseKmsError(
          'scope_not_registered',
          '[internal] Requested scope is not part of the pinned maintenance handle inventory.',
        )
      }
      const binding = await options.store.getBinding()
      if (!binding) {
        throw new EnterpriseKmsError('binding_missing', '[internal] Maintenance binding check found no binding.')
      }
      if (!options.allowFencedBinding && binding.status === 'fenced') {
        throw new EnterpriseKmsError('maintenance_fenced', '[internal] Binding is fenced.')
      }
      if (options.expectedBindingEpoch !== undefined && binding.epoch !== options.expectedBindingEpoch) {
        throw new EnterpriseKmsError('epoch_mismatch', '[internal] Binding epoch drifted during maintenance.')
      }
      const envelope = await options.store.getPinnedEnvelope({
        deploymentNamespace: handle.deploymentNamespace,
        logicalKeyId: handle.logicalKeyId,
        generation: handle.generation,
        wrapperRevision: handle.wrapperRevision,
      })
      if (!envelope) {
        throw new EnterpriseKmsError('envelope_missing', '[internal] Pinned DEK envelope record was not found.')
      }
      if (
        envelope.profileId !== handle.profileId
        || envelope.settingsRevision !== handle.settingsRevision
        || envelope.bindingEpoch !== handle.bindingEpoch
        || envelope.driverId !== options.adapter.driverId
      ) {
        throw new EnterpriseKmsError(
          'context_mismatch',
          '[internal] Pinned envelope metadata does not match the expected profile, revision, or epoch.',
        )
      }
      const context = buildCanonicalEnvelopeContext({
        deploymentNamespace: envelope.deploymentNamespace,
        scopeKind: envelope.scopeKind,
        logicalKeyId: envelope.logicalKeyId,
        generation: envelope.generation,
        driverId: envelope.driverId,
        kekIdentity: envelope.kekRef,
      })
      if (envelope.contextDigest !== context.digestHex) {
        throw new EnterpriseKmsError('context_mismatch', '[internal] Pinned envelope context digest mismatch.')
      }
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), deadlineMs)
      try {
        const bytes = await options.adapter.unwrap({
          wrappedBlob: envelope.wrappedDekBlob,
          kekRef: envelope.kekRef,
          wrapFormat: envelope.wrapFormat,
          context,
          signal: controller.signal,
          deadlineMs,
        })
        assertValidDekBytes(bytes)
        return { tenantId: logicalKeyId, key: bytes.toString('base64'), fetchedAt: Date.now() }
      } finally {
        clearTimeout(timer)
      }
    },
    async createTenantDek(): Promise<TenantDek | null> {
      throw new EnterpriseKmsError(
        'scope_not_provisionable',
        '[internal] Maintenance verification KMS service is read-only and never provisions keys.',
      )
    },
    invalidateDek(): void {
      // No cache to invalidate; every lookup unwraps fresh from the pinned envelope.
    },
  }
}

export type DefineEnterpriseEnvelopeDriverInput<TSettings> = {
  id: string
  settingsSchema: KmsDriverSettingsSchema<TSettings>
  createAdapter(settings: TSettings, host: KmsDriverHost): Promise<EnterpriseEnvelopeAdapter> | EnterpriseEnvelopeAdapter
  resolveKeyStorePool?(settings: TSettings): KeyStorePoolHandle | undefined
  allowAutoRegisterScope?: boolean | ((settings: TSettings) => boolean)
}

export type EnterpriseEnvelopeKmsDriverDefinition<TSettings = unknown> = KmsDriverDefinition<TSettings> & {
  readonly createAdapter: DefineEnterpriseEnvelopeDriverInput<TSettings>['createAdapter']
}

/**
 * Compose a narrow commercial cloud KMS envelope adapter (`wrap`/`unwrap`/`probe`/`close`) into
 * a full OSS-contract `KmsDriverDefinition` (`edition: 'enterprise'`) backed by the Enterprise
 * PostgreSQL key store. Enforces `OM_ENABLE_ENTERPRISE_MODULES` on both host and direct calls.
 */
export function defineEnterpriseEnvelopeKmsDriver<TSettings>(
  input: DefineEnterpriseEnvelopeDriverInput<TSettings>,
): EnterpriseEnvelopeKmsDriverDefinition<TSettings> {
  const base = defineKmsDriver<TSettings>({
    contractVersion: KMS_DRIVER_CONTRACT_VERSION,
    id: input.id,
    edition: 'enterprise',
    settingsSchema: input.settingsSchema,
    async create(settings: TSettings, host: KmsDriverHost): Promise<KmsDriverInstance> {
      requireEnterpriseKmsEnabled()
      const adapter = await input.createAdapter(settings, host)
      const providedPool = input.resolveKeyStorePool?.(settings)
      const pool = providedPool ?? createEnterpriseKeyStorePool()
      const ownsPool = !providedPool
      const store = new EnterpriseKeyStore(pool)
      const service = new EnterpriseEnvelopeKmsService({
        adapter,
        store,
        allowAutoRegisterScope: typeof input.allowAutoRegisterScope === 'function'
          ? input.allowAutoRegisterScope(settings) === true
          : input.allowAutoRegisterScope === true,
        onClose: ownsPool ? () => pool.close() : undefined,
      })
      return {
        service,
        probe: (options) => service.probe(options),
        close: () => service.close(),
      }
    },
    async createMaintenanceHandle(settings: TSettings, { tenantIds, host, env }): Promise<KmsDriverInstance> {
      requireEnterpriseKmsEnabled(env)
      const adapter = await input.createAdapter(settings, host)
      const providedPool = input.resolveKeyStorePool?.(settings)
      const pool = providedPool ?? createEnterpriseKeyStorePool({ env })
      const ownsPool = !providedPool
      const store = new EnterpriseKeyStore(pool)
      try {
        const envelopes = await store.listAllEnvelopes(adapter.deploymentNamespace)
        const matching = envelopes.filter(
          (envelope) =>
            envelope.driverId === adapter.driverId
            && envelope.profileId === adapter.profileId
            && envelope.settingsRevision === adapter.settingsRevision
            && envelope.status !== 'discarded',
        )
        const rankStatus = (status: string): number => (status === 'active' ? 3 : status === 'staged' ? 2 : 1)
        const handles = new Map<string, PinnedEnvelopeKeyHandle>()
        for (const logicalKeyId of tenantIds) {
          const candidates = matching
            .filter((envelope) => envelope.logicalKeyId === logicalKeyId)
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
          env,
        })
        return {
          service: pinnedService,
          probe: (options) => adapter.probe(options),
          async close() {
            await Promise.allSettled([adapter.close?.(), ownsPool ? pool.close() : Promise.resolve()])
          },
        }
      } catch (error) {
        await Promise.allSettled([adapter.close?.(), ownsPool ? pool.close() : Promise.resolve()])
        throw error
      }
    },
  })

  return Object.freeze({
    ...base,
    createAdapter: input.createAdapter,
  })
}
