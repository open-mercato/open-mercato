import crypto from 'node:crypto'
import type {
  EnterpriseKmsBindingStatus,
  EnterpriseKmsCheckpointKind,
  EnterpriseKmsCheckpointStatus,
  EnterpriseKmsEnvelopeStatus,
  EnterpriseKmsScopeKind,
  EnterpriseKmsScopeStatus,
} from '../data/entities'
import { EnterpriseKmsError } from './errors'
import type { KeyStorePoolHandle, KeyStoreSqlClient } from './pool'

export type BindingRecord = {
  id: string
  status: EnterpriseKmsBindingStatus
  deploymentNamespace: string
  driverId: string | null
  edition: 'oss' | 'enterprise'
  profileId: string | null
  settingsRevision: string | null
  allowedKekRefs: string[]
  epoch: number
  maintenanceFenceReason: string | null
  maintenanceCheckpointId: string | null
  createdAt: Date
  updatedAt: Date
}

export type ScopeRecord = {
  id: string
  deploymentNamespace: string
  scopeKind: EnterpriseKmsScopeKind
  logicalKeyId: string
  status: EnterpriseKmsScopeStatus
  activeGeneration: number | null
  activeWrapperRevision: number | null
  createdAt: Date
  updatedAt: Date
}

export type EnvelopeRecord = {
  id: string
  scopeId: string
  deploymentNamespace: string
  scopeKind: EnterpriseKmsScopeKind
  logicalKeyId: string
  generation: number
  wrapperRevision: number
  driverId: string
  profileId: string
  settingsRevision: string
  kekRef: string
  wrapFormat: string
  contextDigest: string
  wrappedDekBlob: Buffer
  status: EnterpriseKmsEnvelopeStatus
  bindingEpoch: number
  activatedAt: Date | null
  createdAt: Date
  updatedAt: Date
}

export type MaintenanceCheckpointRecord = {
  id: string
  kind: EnterpriseKmsCheckpointKind
  status: EnterpriseKmsCheckpointStatus
  sourceProfile: string
  sourceDriverId: string
  targetProfile: string
  targetDriverId: string
  deploymentNamespace: string
  baseEpoch: number
  targetEpoch: number
  scopeInventory: string[]
  recoveryArtifactRef: string | null
  ciphertextRewritten: boolean
  summary: Record<string, unknown> | null
  createdAt: Date
  updatedAt: Date
}

function toStringArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string')
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value)
      return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : []
    } catch {
      return []
    }
  }
  return []
}

function mapBinding(row: Record<string, unknown>): BindingRecord {
  return {
    id: String(row.id),
    status: String(row.status) as EnterpriseKmsBindingStatus,
    deploymentNamespace: String(row.deployment_namespace),
    driverId: row.driver_id == null ? null : String(row.driver_id),
    edition: row.edition === 'oss' ? 'oss' : 'enterprise',
    profileId: row.profile_id == null ? null : String(row.profile_id),
    settingsRevision: row.settings_revision == null ? null : String(row.settings_revision),
    allowedKekRefs: toStringArray(row.allowed_kek_refs),
    epoch: Number(row.epoch),
    maintenanceFenceReason: row.maintenance_fence_reason == null ? null : String(row.maintenance_fence_reason),
    maintenanceCheckpointId: row.maintenance_checkpoint_id == null ? null : String(row.maintenance_checkpoint_id),
    createdAt: new Date(String(row.created_at)),
    updatedAt: new Date(String(row.updated_at)),
  }
}

function mapScope(row: Record<string, unknown>): ScopeRecord {
  return {
    id: String(row.id),
    deploymentNamespace: String(row.deployment_namespace),
    scopeKind: String(row.scope_kind) as EnterpriseKmsScopeKind,
    logicalKeyId: String(row.logical_key_id),
    status: String(row.status) as EnterpriseKmsScopeStatus,
    activeGeneration: row.active_generation == null ? null : Number(row.active_generation),
    activeWrapperRevision: row.active_wrapper_revision == null ? null : Number(row.active_wrapper_revision),
    createdAt: new Date(String(row.created_at)),
    updatedAt: new Date(String(row.updated_at)),
  }
}

function mapEnvelope(row: Record<string, unknown>): EnvelopeRecord {
  const blob = Buffer.isBuffer(row.wrapped_dek_blob)
    ? row.wrapped_dek_blob
    : row.wrapped_dek_blob instanceof Uint8Array
      ? Buffer.from(row.wrapped_dek_blob)
      : Buffer.from(String(row.wrapped_dek_blob), 'base64')
  return {
    id: String(row.id),
    scopeId: String(row.scope_id),
    deploymentNamespace: String(row.deployment_namespace),
    scopeKind: String(row.scope_kind) as EnterpriseKmsScopeKind,
    logicalKeyId: String(row.logical_key_id),
    generation: Number(row.generation),
    wrapperRevision: Number(row.wrapper_revision),
    driverId: String(row.driver_id),
    profileId: String(row.profile_id),
    settingsRevision: String(row.settings_revision),
    kekRef: String(row.kek_ref),
    wrapFormat: String(row.wrap_format),
    contextDigest: String(row.context_digest),
    wrappedDekBlob: blob,
    status: String(row.status) as EnterpriseKmsEnvelopeStatus,
    bindingEpoch: Number(row.binding_epoch),
    activatedAt: row.activated_at == null ? null : new Date(String(row.activated_at)),
    createdAt: new Date(String(row.created_at)),
    updatedAt: new Date(String(row.updated_at)),
  }
}

function mapCheckpoint(row: Record<string, unknown>): MaintenanceCheckpointRecord {
  return {
    id: String(row.id),
    kind: String(row.kind) as EnterpriseKmsCheckpointKind,
    status: String(row.status) as EnterpriseKmsCheckpointStatus,
    sourceProfile: String(row.source_profile),
    sourceDriverId: String(row.source_driver_id),
    targetProfile: String(row.target_profile),
    targetDriverId: String(row.target_driver_id),
    deploymentNamespace: String(row.deployment_namespace),
    baseEpoch: Number(row.base_epoch),
    targetEpoch: Number(row.target_epoch),
    scopeInventory: toStringArray(row.scope_inventory),
    recoveryArtifactRef: row.recovery_artifact_ref == null ? null : String(row.recovery_artifact_ref),
    ciphertextRewritten: Boolean(row.ciphertext_rewritten),
    summary: row.summary && typeof row.summary === 'object' ? (row.summary as Record<string, unknown>) : null,
    createdAt: new Date(String(row.created_at)),
    updatedAt: new Date(String(row.updated_at)),
  }
}

function isPgUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === '23505'
}

export const ENTERPRISE_KMS_SCHEMA_DDL = [
  `create table if not exists "enterprise_kms_bindings" ("id" uuid not null default gen_random_uuid(), "singleton_key" text not null default 'default', "status" text not null, "deployment_namespace" text not null, "driver_id" text null, "edition" text not null default 'enterprise', "profile_id" text null, "settings_revision" text null, "allowed_kek_refs" jsonb not null default '[]'::jsonb, "epoch" int not null default 1, "maintenance_fence_reason" text null, "maintenance_checkpoint_id" uuid null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), primary key ("id"), constraint "enterprise_kms_bindings_singleton_key_unique" unique ("singleton_key"));`,
  `create table if not exists "enterprise_kms_scopes" ("id" uuid not null default gen_random_uuid(), "deployment_namespace" text not null, "scope_kind" text not null, "logical_key_id" text not null, "status" text not null, "active_generation" int null, "active_wrapper_revision" int null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), primary key ("id"), constraint "enterprise_kms_scopes_ns_kind_key_unique" unique ("deployment_namespace", "scope_kind", "logical_key_id"));`,
  `create table if not exists "enterprise_kms_dek_envelopes" ("id" uuid not null default gen_random_uuid(), "scope_id" uuid not null, "deployment_namespace" text not null, "scope_kind" text not null, "logical_key_id" text not null, "generation" int not null, "wrapper_revision" int not null, "driver_id" text not null, "profile_id" text not null, "settings_revision" text not null, "kek_ref" text not null, "wrap_format" text not null, "context_digest" text not null, "wrapped_dek_blob" bytea not null, "status" text not null, "binding_epoch" int not null, "activated_at" timestamptz null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), primary key ("id"), constraint "enterprise_kms_dek_envelopes_slot_rev_unique" unique ("deployment_namespace", "logical_key_id", "generation", "wrapper_revision"));`,
  `create index if not exists "enterprise_kms_dek_envelopes_scope_status_idx" on "enterprise_kms_dek_envelopes" ("scope_id", "status");`,
  `create unique index if not exists "enterprise_kms_dek_envelopes_one_active_idx" on "enterprise_kms_dek_envelopes" ("deployment_namespace", "logical_key_id", "generation") where status = 'active';`,
  `create table if not exists "enterprise_kms_maintenance_checkpoints" ("id" uuid not null default gen_random_uuid(), "kind" text not null, "status" text not null, "source_profile" text not null, "source_driver_id" text not null, "target_profile" text not null, "target_driver_id" text not null, "deployment_namespace" text not null, "base_epoch" int not null, "target_epoch" int not null, "scope_inventory" jsonb not null default '[]'::jsonb, "recovery_artifact_ref" text null, "ciphertext_rewritten" boolean not null default false, "summary" jsonb null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), primary key ("id"));`,
  `create index if not exists "enterprise_kms_checkpoints_status_idx" on "enterprise_kms_maintenance_checkpoints" ("status", "created_at");`,
] as const

/**
 * Authoritative PostgreSQL store for Enterprise deployment bindings, scope registry,
 * versioned DEK envelopes, and maintenance checkpoints.
 */
export class EnterpriseKeyStore {
  constructor(private readonly pool: KeyStorePoolHandle) {}

  async ensureSchema(): Promise<void> {
    for (const statement of ENTERPRISE_KMS_SCHEMA_DDL) {
      await this.pool.query(statement)
    }
  }

  async getBinding(client: KeyStoreSqlClient = this.pool): Promise<BindingRecord | null> {
    const result = await client.query(
      `select * from enterprise_kms_bindings where singleton_key = 'default' limit 1`,
    )
    return result.rows[0] ? mapBinding(result.rows[0]) : null
  }

  async initializeBinding(input: {
    deploymentNamespace: string
    driverId: string
    profileId: string
    settingsRevision: string
    allowedKekRefs: string[]
    edition?: 'oss' | 'enterprise'
  }): Promise<BindingRecord> {
    const id = crypto.randomUUID()
    const result = await this.pool.query(
      `insert into enterprise_kms_bindings (
        id, singleton_key, status, deployment_namespace, driver_id, edition,
        profile_id, settings_revision, allowed_kek_refs, epoch, created_at, updated_at
      ) values ($1, 'default', 'active', $2, $3, $4, $5, $6, $7::jsonb, 1, now(), now())
      on conflict (singleton_key) do nothing
      returning *`,
      [
        id,
        input.deploymentNamespace,
        input.driverId,
        input.edition ?? 'enterprise',
        input.profileId,
        input.settingsRevision,
        JSON.stringify([...new Set(input.allowedKekRefs)]),
      ],
    )
    if (result.rows[0]) return mapBinding(result.rows[0])
    const existing = await this.getBinding()
    if (!existing) {
      throw new EnterpriseKmsError('binding_missing', '[internal] Failed to initialize deployment KMS binding.')
    }
    if (
      existing.status !== 'active'
      || existing.deploymentNamespace !== input.deploymentNamespace
      || existing.driverId !== input.driverId
      || existing.profileId !== input.profileId
    ) {
      throw new EnterpriseKmsError(
        'binding_mismatch',
        '[internal] Deployment KMS binding already exists with a different driver, profile, or namespace.',
      )
    }
    return existing
  }

  async fenceBinding(input: {
    expectedEpoch: number
    reason: string
    checkpointId: string
    expectedSourceScopes?: ReadonlyArray<ScopeRecord>
  }): Promise<BindingRecord> {
    return this.pool.withTransaction(async (tx) => {
      const current = await this.lockBinding(tx)
      if (!current || current.epoch !== input.expectedEpoch || !['active', 'unadopted'].includes(current.status)) {
        throw new EnterpriseKmsError(
          'epoch_mismatch',
          '[internal] Deployment KMS binding epoch changed or another maintenance run fenced it first.',
        )
      }
      const checkpoint = await this.lockCheckpoint(tx, input.checkpointId)
      if (
        checkpoint.baseEpoch !== current.epoch
        || checkpoint.status === 'activated'
        || checkpoint.status === 'discarded'
      ) {
        throw new EnterpriseKmsError('checkpoint_conflict', '[internal] Cannot fence serving for a finalized or stale checkpoint.')
      }
      const { expectedSourceScopes } = input
      if (expectedSourceScopes) {
        const scopes = await this.listScopes(current.deploymentNamespace, tx)
        const matches = scopes.length === expectedSourceScopes.length && scopes.every((scope, index) => {
          const expected = expectedSourceScopes[index]
          return !!expected && scope.id === expected.id
            && scope.status === expected.status
            && scope.activeGeneration === expected.activeGeneration
            && scope.activeWrapperRevision === expected.activeWrapperRevision
        })
        if (!matches) {
          throw new EnterpriseKmsError('checkpoint_conflict', '[internal] Source KMS scope inventory changed before fencing.')
        }
      }
      const result = await tx.query(
        `update enterprise_kms_bindings
         set status = 'fenced', maintenance_fence_reason = $2, maintenance_checkpoint_id = $3, updated_at = now()
         where id = $1 returning *`,
        [current.id, input.reason, input.checkpointId],
      )
      return mapBinding(result.rows[0])
    })
  }

  async activateBindingEpoch(input: {
    expectedEpoch: number
    targetEpoch: number
    deploymentNamespace: string
    driverId: string
    profileId: string
    settingsRevision: string
    allowedKekRefs: string[]
  }): Promise<BindingRecord> {
    const result = await this.pool.query(
      `update enterprise_kms_bindings
       set status = 'active',
           deployment_namespace = $3,
           driver_id = $4,
           profile_id = $5,
           settings_revision = $6,
           allowed_kek_refs = $7::jsonb,
           epoch = $2,
           maintenance_fence_reason = null,
           maintenance_checkpoint_id = null,
           updated_at = now()
       where singleton_key = 'default' and epoch = $1
       returning *`,
      [
        input.expectedEpoch,
        input.targetEpoch,
        input.deploymentNamespace,
        input.driverId,
        input.profileId,
        input.settingsRevision,
        JSON.stringify([...new Set(input.allowedKekRefs)]),
      ],
    )
    if (!result.rows[0]) {
      throw new EnterpriseKmsError('epoch_mismatch', '[internal] Deployment KMS binding epoch CAS failed during activation.')
    }
    return mapBinding(result.rows[0])
  }

  /**
   * Greenfield adoption: create the singleton binding directly in the fenced state at epoch 1 so
   * no serving process can observe an active binding before every target wrapper is verified.
   */
  async initializeFencedBinding(input: {
    deploymentNamespace: string
    driverId: string
    profileId: string
    settingsRevision: string
    allowedKekRefs: string[]
    reason: string
    checkpointId: string
  }): Promise<BindingRecord> {
    const result = await this.pool.query(
      `insert into enterprise_kms_bindings (
        id, singleton_key, status, deployment_namespace, driver_id, edition,
        profile_id, settings_revision, allowed_kek_refs, epoch,
        maintenance_fence_reason, maintenance_checkpoint_id, created_at, updated_at
      ) values ($1, 'default', 'fenced', $2, $3, 'enterprise', $4, $5, $6::jsonb, 1, $7, $8, now(), now())
      on conflict (singleton_key) do nothing
      returning *`,
      [
        crypto.randomUUID(),
        input.deploymentNamespace,
        input.driverId,
        input.profileId,
        input.settingsRevision,
        JSON.stringify([...new Set(input.allowedKekRefs)]),
        input.reason,
        input.checkpointId,
      ],
    )
    if (result.rows[0]) return mapBinding(result.rows[0])
    const existing = await this.getBinding()
    if (existing?.status === 'fenced' && existing.maintenanceCheckpointId === input.checkpointId) return existing
    throw new EnterpriseKmsError(
      'epoch_mismatch',
      '[internal] A deployment KMS binding was created concurrently before adoption could fence it.',
    )
  }

  /** The staged wrapper a resumed run already wrote for this slot and binding epoch, if any. */
  async findStagedEnvelope(input: {
    deploymentNamespace: string
    logicalKeyId: string
    generation: number
    bindingEpoch: number
  }): Promise<EnvelopeRecord | null> {
    const result = await this.pool.query(
      `select * from enterprise_kms_dek_envelopes
       where deployment_namespace = $1
         and logical_key_id = $2
         and generation = $3
         and binding_epoch = $4
         and status = 'staged'
       order by wrapper_revision desc
       limit 1`,
      [input.deploymentNamespace, input.logicalKeyId, input.generation, input.bindingEpoch],
    )
    return result.rows[0] ? mapEnvelope(result.rows[0]) : null
  }

  /** Next unused wrapper revision for a slot, skipping revisions held by historical or discarded wrappers. */
  async nextWrapperRevision(deploymentNamespace: string, logicalKeyId: string, generation: number): Promise<number> {
    const result = await this.pool.query<{ max_revision: number | string | null }>(
      `select max(wrapper_revision) as max_revision from enterprise_kms_dek_envelopes
       where deployment_namespace = $1 and logical_key_id = $2 and generation = $3`,
      [deploymentNamespace, logicalKeyId, generation],
    )
    const current = result.rows[0]?.max_revision
    return current == null ? 1 : Number(current) + 1
  }

  async registerScope(input: {
    deploymentNamespace: string
    scopeKind: EnterpriseKmsScopeKind
    logicalKeyId: string
  }, client: KeyStoreSqlClient = this.pool): Promise<ScopeRecord> {
    const id = crypto.randomUUID()
    const inserted = await client.query(
      `insert into enterprise_kms_scopes (
        id, deployment_namespace, scope_kind, logical_key_id, status, created_at, updated_at
      ) values ($1, $2, $3, $4, 'never_issued', now(), now())
      on conflict (deployment_namespace, scope_kind, logical_key_id) do nothing
      returning *`,
      [id, input.deploymentNamespace, input.scopeKind, input.logicalKeyId],
    )
    if (inserted.rows[0]) return mapScope(inserted.rows[0])
    const existing = await this.getScope(input.deploymentNamespace, input.scopeKind, input.logicalKeyId, client)
    if (!existing) {
      throw new EnterpriseKmsError('scope_not_registered', '[internal] Registered scope could not be read back.')
    }
    return existing
  }

  async registerScopeForServingBinding(input: {
    deploymentNamespace: string
    scopeKind: EnterpriseKmsScopeKind
    logicalKeyId: string
    expectedEpoch: number
  }): Promise<ScopeRecord> {
    return this.pool.withTransaction(async (tx) => {
      const current = await tx.query(
        "select status, epoch, deployment_namespace from enterprise_kms_bindings where singleton_key = 'default' for share",
      )
      const binding = current.rows[0]
      if (binding?.status !== 'active'
        || Number(binding.epoch) !== input.expectedEpoch
        || binding.deployment_namespace !== input.deploymentNamespace) {
        throw new EnterpriseKmsError('epoch_mismatch', '[internal] The KMS serving binding changed before scope registration.')
      }
      return this.registerScope(input, tx)
    })
  }

  async getScope(
    deploymentNamespace: string,
    scopeKind: EnterpriseKmsScopeKind,
    logicalKeyId: string,
    client: KeyStoreSqlClient = this.pool,
  ): Promise<ScopeRecord | null> {
    const result = await client.query(
      `select * from enterprise_kms_scopes
       where deployment_namespace = $1 and scope_kind = $2 and logical_key_id = $3
       limit 1`,
      [deploymentNamespace, scopeKind, logicalKeyId],
    )
    return result.rows[0] ? mapScope(result.rows[0]) : null
  }

  async listScopes(deploymentNamespace: string, client: KeyStoreSqlClient = this.pool): Promise<ScopeRecord[]> {
    const result = await client.query(
      `select * from enterprise_kms_scopes where deployment_namespace = $1 order by logical_key_id asc, scope_kind asc`,
      [deploymentNamespace],
    )
    return result.rows.map(mapScope)
  }

  async getActiveEnvelope(
    deploymentNamespace: string,
    logicalKeyId: string,
    client: KeyStoreSqlClient = this.pool,
  ): Promise<{ scope: ScopeRecord; envelope: EnvelopeRecord | null } | null> {
    const scopeRes = await client.query(
      `select * from enterprise_kms_scopes
       where deployment_namespace = $1 and logical_key_id = $2
       limit 1`,
      [deploymentNamespace, logicalKeyId],
    )
    if (!scopeRes.rows[0]) return null
    const scope = mapScope(scopeRes.rows[0])
    if (scope.status === 'never_issued' || scope.activeGeneration == null || scope.activeWrapperRevision == null) {
      return { scope, envelope: null }
    }
    const envRes = await client.query(
      `select * from enterprise_kms_dek_envelopes
       where scope_id = $1
         and deployment_namespace = $2
         and logical_key_id = $3
         and generation = $4
         and wrapper_revision = $5
         and status = 'active'
       limit 1`,
      [scope.id, deploymentNamespace, logicalKeyId, scope.activeGeneration, scope.activeWrapperRevision],
    )
    if (!envRes.rows[0]) {
      throw new EnterpriseKmsError(
        'envelope_missing',
        '[internal] Active scope is missing its authoritative DEK envelope record.',
      )
    }
    return { scope, envelope: mapEnvelope(envRes.rows[0]) }
  }

  async getPinnedEnvelope(input: {
    deploymentNamespace: string
    logicalKeyId: string
    generation: number
    wrapperRevision: number
  }): Promise<EnvelopeRecord | null> {
    const result = await this.pool.query(
      `select * from enterprise_kms_dek_envelopes
       where deployment_namespace = $1
         and logical_key_id = $2
         and generation = $3
         and wrapper_revision = $4
       limit 1`,
      [input.deploymentNamespace, input.logicalKeyId, input.generation, input.wrapperRevision],
    )
    return result.rows[0] ? mapEnvelope(result.rows[0]) : null
  }

  async listAllEnvelopes(deploymentNamespace?: string): Promise<EnvelopeRecord[]> {
    const result = deploymentNamespace
      ? await this.pool.query(
          `select * from enterprise_kms_dek_envelopes where deployment_namespace = $1 order by logical_key_id asc, generation asc, wrapper_revision asc`,
          [deploymentNamespace],
        )
      : await this.pool.query(
          `select * from enterprise_kms_dek_envelopes order by deployment_namespace asc, logical_key_id asc, generation asc, wrapper_revision asc`,
        )
    return result.rows.map(mapEnvelope)
  }

  /**
   * Atomically publish the first DEK envelope for a `never_issued` scope against the expected
   * active binding epoch. Returns `{ won: true, envelope }` if this candidate won, or
   * `{ won: false, envelope }` with the committed winner if a concurrent process raced first.
   */
  async publishInitialEnvelope(input: {
    scopeId: string
    deploymentNamespace: string
    scopeKind: EnterpriseKmsScopeKind
    logicalKeyId: string
    driverId: string
    profileId: string
    settingsRevision: string
    kekRef: string
    wrapFormat: string
    contextDigest: string
    wrappedDekBlob: Buffer
    expectedEpoch: number
  }): Promise<{ won: boolean; envelope: EnvelopeRecord }> {
    try {
      return await this.pool.withTransaction(async (tx) => {
        const bindingRes = await tx.query(
          `select status, epoch, driver_id from enterprise_kms_bindings where singleton_key = 'default' for share`,
        )
        const binding = bindingRes.rows[0]
        if (!binding || binding.status !== 'active' || Number(binding.epoch) !== input.expectedEpoch) {
          throw new EnterpriseKmsError(
            'epoch_mismatch',
            '[internal] Active deployment KMS binding changed before envelope publication.',
          )
        }
        const scopeRes = await tx.query(
          `select * from enterprise_kms_scopes where id = $1 for update`,
          [input.scopeId],
        )
        const scope = scopeRes.rows[0] ? mapScope(scopeRes.rows[0]) : null
        if (!scope || scope.deploymentNamespace !== input.deploymentNamespace || scope.logicalKeyId !== input.logicalKeyId) {
          throw new EnterpriseKmsError('scope_not_registered', '[internal] Scope disappeared before envelope publication.')
        }
        if (scope.status === 'active' && scope.activeGeneration != null && scope.activeWrapperRevision != null) {
          const existing = await tx.query(
            `select * from enterprise_kms_dek_envelopes
             where scope_id = $1 and generation = $2 and wrapper_revision = $3 and status = 'active'
             limit 1`,
            [scope.id, scope.activeGeneration, scope.activeWrapperRevision],
          )
          if (!existing.rows[0]) {
            throw new EnterpriseKmsError('envelope_missing', '[internal] Winning scope is missing its active envelope.')
          }
          return { won: false, envelope: mapEnvelope(existing.rows[0]) }
        }
        if (scope.status !== 'never_issued') {
          throw new EnterpriseKmsError('scope_not_provisionable', '[internal] Scope is not in never_issued state.')
        }

        const envId = crypto.randomUUID()
        const envInsert = await tx.query(
          `insert into enterprise_kms_dek_envelopes (
            id, scope_id, deployment_namespace, scope_kind, logical_key_id,
            generation, wrapper_revision, driver_id, profile_id, settings_revision,
            kek_ref, wrap_format, context_digest, wrapped_dek_blob, status,
            binding_epoch, activated_at, created_at, updated_at
          ) values ($1, $2, $3, $4, $5, 1, 1, $6, $7, $8, $9, $10, $11, $12, 'active', $13, now(), now(), now())
          returning *`,
          [
            envId,
            scope.id,
            input.deploymentNamespace,
            input.scopeKind,
            input.logicalKeyId,
            input.driverId,
            input.profileId,
            input.settingsRevision,
            input.kekRef,
            input.wrapFormat,
            input.contextDigest,
            input.wrappedDekBlob,
            input.expectedEpoch,
          ],
        )
        await tx.query(
          `update enterprise_kms_scopes
           set status = 'active', active_generation = 1, active_wrapper_revision = 1, updated_at = now()
           where id = $1`,
          [scope.id],
        )
        return { won: true, envelope: mapEnvelope(envInsert.rows[0]) }
      })
    } catch (error) {
      if (isPgUniqueViolation(error)) {
        const current = await this.getActiveEnvelope(input.deploymentNamespace, input.logicalKeyId)
        if (current?.envelope) return { won: false, envelope: current.envelope }
      }
      throw error
    }
  }

  private async lockBinding(tx: KeyStoreSqlClient): Promise<BindingRecord | null> {
    const result = await tx.query(
      `select * from enterprise_kms_bindings where singleton_key = 'default' for update`,
    )
    return result.rows[0] ? mapBinding(result.rows[0]) : null
  }

  private async lockCheckpoint(tx: KeyStoreSqlClient, checkpointId: string): Promise<MaintenanceCheckpointRecord> {
    const result = await tx.query(
      `select * from enterprise_kms_maintenance_checkpoints where id = $1 for update`,
      [checkpointId],
    )
    if (!result.rows[0]) {
      throw new EnterpriseKmsError('checkpoint_conflict', '[internal] Maintenance checkpoint not found.')
    }
    return mapCheckpoint(result.rows[0])
  }

  private async lockOwnedCheckpoint(
    tx: KeyStoreSqlClient,
    binding: BindingRecord | null,
    checkpointId: string,
  ): Promise<MaintenanceCheckpointRecord> {
    const checkpoint = await this.lockCheckpoint(tx, checkpointId)
    if (
      binding?.status !== 'fenced'
      || binding.maintenanceCheckpointId !== checkpointId
      || binding.epoch !== checkpoint.baseEpoch
      || checkpoint.status === 'activated'
      || checkpoint.status === 'discarded'
    ) {
      throw new EnterpriseKmsError('checkpoint_conflict', '[internal] Maintenance checkpoint does not own the active fence.')
    }
    return checkpoint
  }

  async registerMaintenanceScope(checkpointId: string, input: {
    deploymentNamespace: string
    scopeKind: EnterpriseKmsScopeKind
    logicalKeyId: string
  }): Promise<ScopeRecord> {
    return this.pool.withTransaction(async (tx) => {
      const binding = await this.lockBinding(tx)
      const checkpoint = await this.lockOwnedCheckpoint(tx, binding, checkpointId)
      if (
        checkpoint.deploymentNamespace !== input.deploymentNamespace
        || !checkpoint.scopeInventory.includes(input.logicalKeyId)
      ) {
        throw new EnterpriseKmsError('checkpoint_conflict', '[internal] Scope does not match the maintenance target.')
      }
      return this.registerScope(input, tx)
    })
  }

  /** Stage a new wrapper revision (for rewrap/adoption) or a new DEK generation (for rotation). */
  async stageEnvelope(input: {
    checkpointId: string
    scopeId: string
    deploymentNamespace: string
    scopeKind: EnterpriseKmsScopeKind
    logicalKeyId: string
    generation: number
    wrapperRevision: number
    driverId: string
    profileId: string
    settingsRevision: string
    kekRef: string
    wrapFormat: string
    contextDigest: string
    wrappedDekBlob: Buffer
    bindingEpoch: number
  }): Promise<EnvelopeRecord> {
    return this.pool.withTransaction(async (tx) => {
      const binding = await this.lockBinding(tx)
      const checkpoint = await this.lockOwnedCheckpoint(tx, binding, input.checkpointId)
      if (
        checkpoint.targetEpoch !== input.bindingEpoch
        || checkpoint.deploymentNamespace !== input.deploymentNamespace
        || checkpoint.targetDriverId !== input.driverId
        || checkpoint.targetProfile !== input.profileId
        || !checkpoint.scopeInventory.includes(input.logicalKeyId)
      ) {
        throw new EnterpriseKmsError('checkpoint_conflict', '[internal] Envelope does not match the maintenance target.')
      }
      const id = crypto.randomUUID()
      const result = await tx.query(
        `insert into enterprise_kms_dek_envelopes (
          id, scope_id, deployment_namespace, scope_kind, logical_key_id,
          generation, wrapper_revision, driver_id, profile_id, settings_revision,
          kek_ref, wrap_format, context_digest, wrapped_dek_blob, status,
          binding_epoch, created_at, updated_at
        ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, 'staged', $15, now(), now())
        returning *`,
        [
          id,
          input.scopeId,
          input.deploymentNamespace,
          input.scopeKind,
          input.logicalKeyId,
          input.generation,
          input.wrapperRevision,
          input.driverId,
          input.profileId,
          input.settingsRevision,
          input.kekRef,
          input.wrapFormat,
          input.contextDigest,
          input.wrappedDekBlob,
          input.bindingEpoch,
        ],
      )
      return mapEnvelope(result.rows[0])
    })
  }

  async activateStagedEnvelopesAndBinding(input: {
    checkpointId: string
    expectedEpoch: number
    targetEpoch: number
    deploymentNamespace: string
    driverId: string
    profileId: string
    settingsRevision: string
    allowedKekRefs: string[]
    stagedEnvelopeIds: string[]
    unissuedScopes?: ReadonlyArray<{ logicalKeyId: string; scopeKind: EnterpriseKmsScopeKind }>
  }): Promise<BindingRecord> {
    return this.pool.withTransaction(async (tx) => {
      const current = await this.lockBinding(tx)
      if (!current || current.epoch !== input.expectedEpoch) {
        throw new EnterpriseKmsError('epoch_mismatch', '[internal] Binding epoch changed before activation.')
      }
      const checkpoint = await this.lockOwnedCheckpoint(tx, current, input.checkpointId)
      if (
        (checkpoint.status !== 'staged' && checkpoint.status !== 'verifying')
        || checkpoint.targetEpoch !== input.targetEpoch
        || checkpoint.deploymentNamespace !== input.deploymentNamespace
        || checkpoint.targetDriverId !== input.driverId
        || checkpoint.targetProfile !== input.profileId
      ) {
        throw new EnterpriseKmsError('checkpoint_conflict', '[internal] Checkpoint does not match the activation target.')
      }

      for (const envelopeId of input.stagedEnvelopeIds) {
        const envRes = await tx.query(
          `select * from enterprise_kms_dek_envelopes where id = $1 and status = 'staged' for update`,
          [envelopeId],
        )
        const staged = envRes.rows[0] ? mapEnvelope(envRes.rows[0]) : null
        if (!staged) {
          throw new EnterpriseKmsError('envelope_missing', '[internal] Expected staged DEK envelope is missing.')
        }
        if (
          staged.bindingEpoch !== checkpoint.targetEpoch
          || staged.deploymentNamespace !== checkpoint.deploymentNamespace
          || staged.driverId !== checkpoint.targetDriverId
          || staged.profileId !== checkpoint.targetProfile
          || staged.settingsRevision !== input.settingsRevision
          || !checkpoint.scopeInventory.includes(staged.logicalKeyId)
        ) {
          throw new EnterpriseKmsError('checkpoint_conflict', '[internal] Staged DEK envelope does not match the maintenance target.')
        }
        await tx.query(
          `update enterprise_kms_dek_envelopes
           set status = 'historical', updated_at = now()
           where scope_id = $1 and status = 'active'`,
          [staged.scopeId],
        )
        await tx.query(
          `update enterprise_kms_dek_envelopes
           set status = 'active', activated_at = now(), updated_at = now()
           where id = $1`,
          [staged.id],
        )
        await tx.query(
          `update enterprise_kms_scopes
           set status = 'active',
               active_generation = $2,
               active_wrapper_revision = $3,
               updated_at = now()
           where id = $1`,
          [staged.scopeId, staged.generation, staged.wrapperRevision],
        )
      }

      for (const scope of input.unissuedScopes ?? []) {
        await this.registerScope({ ...scope, deploymentNamespace: input.deploymentNamespace }, tx)
      }

      const updatedBinding = await tx.query(
        `update enterprise_kms_bindings
         set status = 'active',
             deployment_namespace = $3,
             driver_id = $4,
             profile_id = $5,
             settings_revision = $6,
             allowed_kek_refs = $7::jsonb,
             epoch = $2,
             maintenance_fence_reason = null,
             maintenance_checkpoint_id = null,
             updated_at = now()
         where singleton_key = 'default' and epoch = $1
         returning *`,
        [
          input.expectedEpoch,
          input.targetEpoch,
          input.deploymentNamespace,
          input.driverId,
          input.profileId,
          input.settingsRevision,
          JSON.stringify([...new Set(input.allowedKekRefs)]),
        ],
      )
      if (!updatedBinding.rows[0]) {
        throw new EnterpriseKmsError('epoch_mismatch', '[internal] Binding epoch CAS failed during activation.')
      }
      await tx.query(
        `update enterprise_kms_maintenance_checkpoints
         set status = 'activated', updated_at = now()
         where id = $1`,
        [input.checkpointId],
      )
      return mapBinding(updatedBinding.rows[0])
    })
  }

  async discardMaintenanceCheckpoint(checkpointId: string): Promise<number> {
    return this.pool.withTransaction(async (tx) => {
      const binding = await this.lockBinding(tx)
      const checkpoint = await this.lockCheckpoint(tx, checkpointId)
      if (checkpoint.status === 'discarded') return 0
      if (checkpoint.status === 'activated') {
        throw new EnterpriseKmsError(
          'checkpoint_conflict',
          '[internal] Activated checkpoint cannot be discarded; perform a verified reverse rewrap or rotation.',
        )
      }
      if (
        binding?.status !== 'fenced'
        || binding.maintenanceCheckpointId !== checkpoint.id
        || binding.epoch !== checkpoint.baseEpoch
      ) {
        throw new EnterpriseKmsError('checkpoint_conflict', '[internal] Cannot discard a checkpoint that does not own the maintenance fence.')
      }
      if (checkpoint.ciphertextRewritten) {
        throw new EnterpriseKmsError(
          'maintenance_fenced',
          '[internal] Cannot discard staging or reopen source serving after application ciphertext has been rewritten. Resume under the pinned checkpoint or restore the pre-rotation backup to a quarantined target.',
        )
      }

      const result = await tx.query(
        `update enterprise_kms_dek_envelopes
         set status = 'discarded', updated_at = now()
         where status = 'staged' and binding_epoch = $1 and deployment_namespace = $2
           and driver_id = $3 and profile_id = $4 and logical_key_id = any($5::text[])`,
        [
          checkpoint.targetEpoch,
          checkpoint.deploymentNamespace,
          checkpoint.targetDriverId,
          checkpoint.targetProfile,
          checkpoint.scopeInventory,
        ],
      )
      if (checkpoint.kind === 'adopt' || binding.deploymentNamespace !== checkpoint.deploymentNamespace) {
        await tx.query(
          `delete from enterprise_kms_scopes s
           where s.deployment_namespace = $1 and s.logical_key_id = any($2::text[])
             and s.status = 'never_issued'
             and not exists (
               select 1 from enterprise_kms_dek_envelopes e where e.scope_id = s.id and e.status <> 'discarded'
             )`,
          [checkpoint.deploymentNamespace, checkpoint.scopeInventory],
        )
      }
      const discardedEnvelopes = result.rowCount ?? 0
      await tx.query(
        `update enterprise_kms_maintenance_checkpoints
         set status = 'discarded', summary = $2::jsonb, updated_at = now() where id = $1`,
        [checkpoint.id, JSON.stringify({ ...(checkpoint.summary ?? {}), discardedEnvelopes })],
      )
      await tx.query(
        `update enterprise_kms_bindings
         set status = $2, maintenance_fence_reason = null, maintenance_checkpoint_id = null, updated_at = now()
         where id = $1`,
        [binding.id, checkpoint.kind === 'adopt' ? 'unadopted' : 'active'],
      )
      return discardedEnvelopes
    })
  }

  async createCheckpoint(input: {
    kind: EnterpriseKmsCheckpointKind
    sourceProfile: string
    sourceDriverId: string
    targetProfile: string
    targetDriverId: string
    deploymentNamespace: string
    baseEpoch: number
    targetEpoch: number
    scopeInventory: string[]
    recoveryArtifactRef?: string | null
    summary?: Record<string, unknown> | null
  }): Promise<MaintenanceCheckpointRecord> {
    const id = crypto.randomUUID()
    const result = await this.pool.query(
      `insert into enterprise_kms_maintenance_checkpoints (
        id, kind, status, source_profile, source_driver_id, target_profile, target_driver_id,
        deployment_namespace, base_epoch, target_epoch, scope_inventory, recovery_artifact_ref,
        ciphertext_rewritten, summary, created_at, updated_at
      ) values ($1, $2, 'staged', $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, false, $12::jsonb, now(), now())
      returning *`,
      [
        id,
        input.kind,
        input.sourceProfile,
        input.sourceDriverId,
        input.targetProfile,
        input.targetDriverId,
        input.deploymentNamespace,
        input.baseEpoch,
        input.targetEpoch,
        JSON.stringify(input.scopeInventory),
        input.recoveryArtifactRef ?? null,
        input.summary ? JSON.stringify(input.summary) : null,
      ],
    )
    return mapCheckpoint(result.rows[0])
  }

  async getCheckpoint(id: string): Promise<MaintenanceCheckpointRecord | null> {
    const result = await this.pool.query(
      `select * from enterprise_kms_maintenance_checkpoints where id = $1 limit 1`,
      [id],
    )
    return result.rows[0] ? mapCheckpoint(result.rows[0]) : null
  }

  async updateCheckpoint(
    id: string,
    patch: {
      status?: EnterpriseKmsCheckpointStatus
      ciphertextRewritten?: boolean
      summary?: Record<string, unknown> | null
    },
  ): Promise<MaintenanceCheckpointRecord> {
    const result = await this.pool.query(
      `update enterprise_kms_maintenance_checkpoints
       set status = coalesce($2, status),
           ciphertext_rewritten = coalesce($3, ciphertext_rewritten),
           summary = coalesce($4::jsonb, summary),
           updated_at = now()
       where id = $1 and status not in ('activated', 'discarded')
       returning *`,
      [
        id,
        patch.status ?? null,
        patch.ciphertextRewritten ?? null,
        patch.summary ? JSON.stringify(patch.summary) : null,
      ],
    )
    if (!result.rows[0]) {
      throw new EnterpriseKmsError('checkpoint_conflict', '[internal] Maintenance checkpoint is missing or already finalized.')
    }
    return mapCheckpoint(result.rows[0])
  }
}
