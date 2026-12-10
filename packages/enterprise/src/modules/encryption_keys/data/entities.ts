import { OptionalProps } from '@mikro-orm/core'
import { Entity, Index, PrimaryKey, Property, Unique } from '@mikro-orm/decorators/legacy'

export type EnterpriseKmsBindingStatus = 'unadopted' | 'active' | 'fenced'
export type EnterpriseKmsScopeKind = 'tenant' | 'system'
export type EnterpriseKmsScopeStatus = 'never_issued' | 'active' | 'retired'
export type EnterpriseKmsEnvelopeStatus = 'staged' | 'active' | 'historical' | 'discarded'
export type EnterpriseKmsCheckpointKind = 'adopt' | 'rewrap' | 'rotate'
export type EnterpriseKmsCheckpointStatus = 'staged' | 'verifying' | 'activated' | 'discarded' | 'fenced_failed'

@Entity({ tableName: 'enterprise_kms_bindings' })
export class EnterpriseKmsBinding {
  [OptionalProps]?: 'singletonKey' | 'edition' | 'allowedKekRefs' | 'epoch' | 'createdAt' | 'updatedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Unique({ name: 'enterprise_kms_bindings_singleton_key_unique' })
  @Property({ name: 'singleton_key', type: 'text', default: 'default' })
  singletonKey: string = 'default'

  @Property({ type: 'text' })
  status!: EnterpriseKmsBindingStatus

  @Property({ name: 'deployment_namespace', type: 'text' })
  deploymentNamespace!: string

  @Property({ name: 'driver_id', type: 'text', nullable: true })
  driverId?: string | null

  @Property({ type: 'text', default: 'enterprise' })
  edition: 'oss' | 'enterprise' = 'enterprise'

  @Property({ name: 'profile_id', type: 'text', nullable: true })
  profileId?: string | null

  @Property({ name: 'settings_revision', type: 'text', nullable: true })
  settingsRevision?: string | null

  @Property({ name: 'allowed_kek_refs', type: 'jsonb', defaultRaw: "'[]'::jsonb" })
  allowedKekRefs: string[] = []

  @Property({ type: 'integer', default: 1 })
  epoch: number = 1

  @Property({ name: 'maintenance_fence_reason', type: 'text', nullable: true })
  maintenanceFenceReason?: string | null

  @Property({ name: 'maintenance_checkpoint_id', type: 'uuid', nullable: true })
  maintenanceCheckpointId?: string | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onCreate: () => new Date(), onUpdate: () => new Date() })
  updatedAt: Date = new Date()
}

@Entity({ tableName: 'enterprise_kms_scopes' })
@Unique({
  name: 'enterprise_kms_scopes_ns_kind_key_unique',
  properties: ['deploymentNamespace', 'scopeKind', 'logicalKeyId'],
})
export class EnterpriseKmsScope {
  [OptionalProps]?: 'createdAt' | 'updatedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'deployment_namespace', type: 'text' })
  deploymentNamespace!: string

  @Property({ name: 'scope_kind', type: 'text' })
  scopeKind!: EnterpriseKmsScopeKind

  @Property({ name: 'logical_key_id', type: 'text' })
  logicalKeyId!: string

  @Property({ type: 'text' })
  status!: EnterpriseKmsScopeStatus

  @Property({ name: 'active_generation', type: 'integer', nullable: true })
  activeGeneration?: number | null

  @Property({ name: 'active_wrapper_revision', type: 'integer', nullable: true })
  activeWrapperRevision?: number | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onCreate: () => new Date(), onUpdate: () => new Date() })
  updatedAt: Date = new Date()
}

@Entity({ tableName: 'enterprise_kms_dek_envelopes' })
@Unique({
  name: 'enterprise_kms_dek_envelopes_slot_rev_unique',
  properties: ['deploymentNamespace', 'logicalKeyId', 'generation', 'wrapperRevision'],
})
@Index({ name: 'enterprise_kms_dek_envelopes_scope_status_idx', properties: ['scopeId', 'status'] })
export class EnterpriseKmsDekEnvelope {
  [OptionalProps]?: 'createdAt' | 'updatedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'scope_id', type: 'uuid' })
  scopeId!: string

  @Property({ name: 'deployment_namespace', type: 'text' })
  deploymentNamespace!: string

  @Property({ name: 'scope_kind', type: 'text' })
  scopeKind!: EnterpriseKmsScopeKind

  @Property({ name: 'logical_key_id', type: 'text' })
  logicalKeyId!: string

  @Property({ type: 'integer' })
  generation!: number

  @Property({ name: 'wrapper_revision', type: 'integer' })
  wrapperRevision!: number

  @Property({ name: 'driver_id', type: 'text' })
  driverId!: string

  @Property({ name: 'profile_id', type: 'text' })
  profileId!: string

  @Property({ name: 'settings_revision', type: 'text' })
  settingsRevision!: string

  @Property({ name: 'kek_ref', type: 'text' })
  kekRef!: string

  @Property({ name: 'wrap_format', type: 'text' })
  wrapFormat!: string

  @Property({ name: 'context_digest', type: 'text' })
  contextDigest!: string

  @Property({ name: 'wrapped_dek_blob', type: 'blob' })
  wrappedDekBlob!: Buffer

  @Property({ type: 'text' })
  status!: EnterpriseKmsEnvelopeStatus

  @Property({ name: 'binding_epoch', type: 'integer' })
  bindingEpoch!: number

  @Property({ name: 'activated_at', type: Date, nullable: true })
  activatedAt?: Date | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onCreate: () => new Date(), onUpdate: () => new Date() })
  updatedAt: Date = new Date()
}

@Entity({ tableName: 'enterprise_kms_maintenance_checkpoints' })
@Index({ name: 'enterprise_kms_checkpoints_status_idx', properties: ['status', 'createdAt'] })
export class EnterpriseKmsMaintenanceCheckpoint {
  [OptionalProps]?: 'scopeInventory' | 'ciphertextRewritten' | 'createdAt' | 'updatedAt'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ type: 'text' })
  kind!: EnterpriseKmsCheckpointKind

  @Property({ type: 'text' })
  status!: EnterpriseKmsCheckpointStatus

  @Property({ name: 'source_profile', type: 'text' })
  sourceProfile!: string

  @Property({ name: 'source_driver_id', type: 'text' })
  sourceDriverId!: string

  @Property({ name: 'target_profile', type: 'text' })
  targetProfile!: string

  @Property({ name: 'target_driver_id', type: 'text' })
  targetDriverId!: string

  @Property({ name: 'deployment_namespace', type: 'text' })
  deploymentNamespace!: string

  @Property({ name: 'base_epoch', type: 'integer' })
  baseEpoch!: number

  @Property({ name: 'target_epoch', type: 'integer' })
  targetEpoch!: number

  @Property({ name: 'scope_inventory', type: 'jsonb', defaultRaw: "'[]'::jsonb" })
  scopeInventory: string[] = []

  @Property({ name: 'recovery_artifact_ref', type: 'text', nullable: true })
  recoveryArtifactRef?: string | null

  @Property({ name: 'ciphertext_rewritten', type: 'boolean', default: false })
  ciphertextRewritten: boolean = false

  @Property({ type: 'jsonb', nullable: true })
  summary?: Record<string, unknown> | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onCreate: () => new Date(), onUpdate: () => new Date() })
  updatedAt: Date = new Date()
}
