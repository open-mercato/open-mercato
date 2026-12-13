import { OptionalProps } from '@mikro-orm/core'
import { Entity, Enum, Index, PrimaryKey, Property, Unique } from '@mikro-orm/decorators/legacy'
import {
  ChallengeMethod,
  EnforcementAudience,
  EnforcementScope,
  MfaChallengeFlow,
  MfaChallengeStep,
  MfaMethodType,
  PrincipalType,
  SudoChallengeMethodUsed,
} from './constants'

export {
  ChallengeMethod,
  EnforcementAudience,
  EnforcementScope,
  MfaChallengeFlow,
  MfaChallengeStep,
  MfaMethodType,
  PrincipalType,
  SudoChallengeMethodUsed,
} from './constants'

@Entity({ tableName: 'user_mfa_methods' })
@Index({ name: 'idx_user_mfa_methods_principal_type', properties: ['principalType', 'userId', 'type', 'isActive'] })
@Index({ name: 'idx_user_mfa_methods_tenant', properties: ['tenantId'] })
export class UserMfaMethod {
  [OptionalProps]?: 'principalType'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Enum({ items: Object.values(PrincipalType), type: 'text', name: 'principal_type', default: PrincipalType.USER })
  principalType: PrincipalType = PrincipalType.USER

  @Property({ name: 'user_id', type: 'uuid' })
  userId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'organization_id', type: 'uuid', nullable: true })
  organizationId?: string | null

  @Property({ type: 'text' })
  type!: string

  @Property({ type: 'text', nullable: true })
  label?: string | null

  @Property({ type: 'text', nullable: true })
  secret?: string | null

  @Property({ name: 'secret_hash', type: 'text', nullable: true })
  secretHash?: string | null

  @Property({ name: 'provider_metadata', type: 'jsonb', nullable: true })
  providerMetadata?: Record<string, unknown> | null

  @Property({ name: 'is_active', type: 'boolean', default: true })
  isActive: boolean = true

  @Property({ name: 'last_used_at', type: Date, nullable: true })
  lastUsedAt?: Date | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onCreate: () => new Date(), onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null
}

@Entity({ tableName: 'mfa_recovery_codes' })
@Index({ name: 'idx_mfa_recovery_codes_principal', properties: ['principalType', 'userId', 'isUsed'] })
export class MfaRecoveryCode {
  [OptionalProps]?: 'principalType'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Enum({ items: Object.values(PrincipalType), type: 'text', name: 'principal_type', default: PrincipalType.USER })
  principalType: PrincipalType = PrincipalType.USER

  @Property({ name: 'user_id', type: 'uuid' })
  userId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'code_hash', type: 'text' })
  codeHash!: string

  @Property({ name: 'is_used', type: 'boolean', default: false })
  isUsed: boolean = false

  @Property({ name: 'used_at', type: Date, nullable: true })
  usedAt?: Date | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()
}

@Entity({ tableName: 'mfa_enforcement_policies' })
@Index({ name: 'idx_mfa_enforcement_audience_scope', properties: ['audience', 'scope', 'tenantId'] })
export class MfaEnforcementPolicy {
  [OptionalProps]?: 'audience'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Enum({ items: Object.values(EnforcementAudience), type: 'text', name: 'audience', default: EnforcementAudience.BACKOFFICE })
  audience: EnforcementAudience = EnforcementAudience.BACKOFFICE

  @Property({ type: 'text' })
  scope!: EnforcementScope

  @Property({ name: 'tenant_id', type: 'uuid', nullable: true })
  tenantId?: string | null

  @Property({ name: 'organization_id', type: 'uuid', nullable: true })
  organizationId?: string | null

  @Property({ name: 'is_enforced', type: 'boolean', default: true })
  isEnforced: boolean = true

  @Property({ name: 'allowed_methods', type: 'jsonb', nullable: true })
  allowedMethods?: string[] | null

  @Property({ name: 'enforcement_deadline', type: Date, nullable: true })
  enforcementDeadline?: Date | null

  @Property({ name: 'enforced_by', type: 'uuid' })
  enforcedBy!: string

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onCreate: () => new Date(), onUpdate: () => new Date() })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null
}

@Entity({ tableName: 'sudo_challenge_configs' })
@Index({ name: 'idx_sudo_configs_target', properties: ['targetIdentifier'] })
export class SudoChallengeConfig {
  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'tenant_id', type: 'uuid', nullable: true })
  tenantId?: string | null

  @Property({ name: 'organization_id', type: 'uuid', nullable: true })
  organizationId?: string | null

  @Property({ name: 'label', type: 'text', nullable: true })
  label: string | null = null

  @Property({ name: 'target_identifier', type: 'text' })
  targetIdentifier!: string

  @Property({ name: 'is_enabled', type: 'boolean', default: true })
  isEnabled: boolean = true

  @Property({ name: 'is_developer_default', type: 'boolean', default: false })
  isDeveloperDefault: boolean = false

  @Property({ name: 'ttl_seconds', type: 'integer', default: 300 })
  ttlSeconds: number = 300

  @Property({ name: 'challenge_method', type: 'text', default: 'auto' })
  challengeMethod: ChallengeMethod = ChallengeMethod.AUTO

  @Property({ name: 'configured_by', type: 'uuid', nullable: true })
  configuredBy?: string | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()

  @Property({ name: 'updated_at', type: Date, onCreate: () => new Date(), onUpdate: (config: SudoChallengeConfig) => new Date(Math.max(Date.now(), config.updatedAt.getTime())) })
  updatedAt: Date = new Date()

  @Property({ name: 'deleted_at', type: Date, nullable: true })
  deletedAt?: Date | null
}

@Entity({ tableName: 'sudo_sessions' })
@Index({ name: 'idx_sudo_sessions_token', properties: ['sessionToken', 'expiresAt'] })
export class SudoSession {
  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Property({ name: 'user_id', type: 'uuid' })
  userId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'scope_tenant_id', type: 'uuid', nullable: true })
  scopeTenantId?: string | null

  @Property({ name: 'scope_organization_id', type: 'uuid', nullable: true })
  scopeOrganizationId?: string | null

  @Property({ name: 'target_identifier', type: 'text', nullable: true })
  targetIdentifier?: string | null

  @Property({ name: 'sudo_config_id', type: 'uuid', nullable: true })
  sudoConfigId?: string | null

  @Property({ name: 'sudo_config_updated_at', type: Date, nullable: true })
  sudoConfigUpdatedAt?: Date | null

  @Property({ name: 'session_token', type: 'text' })
  sessionToken!: string

  @Property({ name: 'challenge_method', type: 'text' })
  challengeMethod!: string

  @Property({ name: 'expires_at', type: Date })
  expiresAt!: Date

  @Property({ name: 'verified_at', type: Date, nullable: true })
  verifiedAt?: Date | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()
}

@Entity({ tableName: 'mfa_challenges' })
@Index({ name: 'idx_mfa_challenges_lookup', properties: ['id', 'expiresAt'] })
export class MfaChallenge {
  [OptionalProps]?: 'principalType' | 'step'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Enum({ items: Object.values(PrincipalType), type: 'text', name: 'principal_type', default: PrincipalType.USER })
  principalType: PrincipalType = PrincipalType.USER

  @Property({ name: 'user_id', type: 'uuid' })
  userId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ name: 'organization_id', type: 'uuid', nullable: true })
  organizationId?: string | null

  @Enum({ items: Object.values(MfaChallengeFlow), type: 'text', name: 'flow', nullable: true })
  flow?: MfaChallengeFlow | null

  @Enum({ items: Object.values(MfaChallengeStep), type: 'text', name: 'step', default: MfaChallengeStep.CHALLENGE })
  step: MfaChallengeStep = MfaChallengeStep.CHALLENGE

  @Property({ name: 'otp_code_hash', type: 'text', nullable: true })
  otpCodeHash?: string | null

  @Property({ name: 'method_type', type: 'text', nullable: true })
  methodType?: string | null

  @Property({ name: 'method_id', type: 'uuid', nullable: true })
  methodId?: string | null

  @Property({ name: 'provider_challenge', type: 'jsonb', nullable: true })
  providerChallenge?: Record<string, unknown> | null

  @Property({ type: 'integer', default: 0 })
  attempts: number = 0

  @Property({ name: 'expires_at', type: Date })
  expiresAt!: Date

  @Property({ name: 'verified_at', type: Date, nullable: true })
  verifiedAt?: Date | null

  @Property({ name: 'created_at', type: Date, onCreate: () => new Date() })
  createdAt: Date = new Date()
}

@Entity({ tableName: 'mfa_verification_states' })
@Unique({ name: 'mfa_verification_states_tenant_principal_user_unique', properties: ['tenantId', 'principalType', 'userId'] })
export class MfaVerificationState {
  [OptionalProps]?: 'principalType'

  @PrimaryKey({ type: 'uuid', defaultRaw: 'gen_random_uuid()' })
  id!: string

  @Enum({ items: Object.values(PrincipalType), type: 'text', name: 'principal_type', default: PrincipalType.USER })
  principalType: PrincipalType = PrincipalType.USER

  @Property({ name: 'user_id', type: 'uuid' })
  userId!: string

  @Property({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string

  @Property({ type: 'integer', default: 0 })
  attempts: number = 0

  @Property({ name: 'reset_at', type: Date })
  resetAt!: Date

  @Property({ name: 'locked_until', type: Date, nullable: true })
  lockedUntil?: Date | null

  @Property({ name: 'updated_at', type: Date, onCreate: () => new Date(), onUpdate: () => new Date() })
  updatedAt: Date = new Date()
}
