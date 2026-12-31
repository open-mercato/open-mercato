import { organizationEventScope } from '@open-mercato/shared/lib/events/organization-scope'
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import { LockMode, type EntityManager, type FilterQuery } from '@mikro-orm/postgresql'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  dedupeSudoTargets,
  getSecuritySudoTargetEntries,
  type SecuritySudoTarget,
} from '../lib/module-security-registry'
import {
  ChallengeMethod,
  SudoChallengeConfig,
  SudoChallengeMethodUsed,
  SudoSession,
} from '../data/entities'
import { emitSecurityEvent } from '../events'
import type {
  SudoConfigInput,
  SudoConfigUpdateInput,
} from '../data/validators'
import type { PasswordService } from './PasswordService'
import type { MfaService } from './MfaService'
import type { MfaVerificationService } from './MfaVerificationService'
import { sudoTargets as defaultSudoTargets } from '../security.sudo'
import type { SecurityModuleConfig } from '../lib/security-config'
import { emitMfaEmergencyBypassActiveWarning, readSecurityModuleConfig, requestMfaEmergencyBypassNotification } from '../lib/security-config'
import { configAuthority, sudoConfigMutationCriteria, type SudoAuthScope } from '../lib/sudo-config-scope'

export type { SudoAuthScope } from '../lib/sudo-config-scope'

type SudoMethod = 'password' | 'mfa'

export type SudoAvailableMethod = {
  type: string
  label: string
  icon: string
}

export type SudoProtectionResolution = {
  protected: boolean
  config?: SudoChallengeConfig
  /** Effective TTL: the shortest TTL across every applicable enabled config. */
  ttlSeconds?: number
}

const CHALLENGE_METHOD_STRENGTH: Record<ChallengeMethod, number> = {
  [ChallengeMethod.PASSWORD]: 0,
  [ChallengeMethod.AUTO]: 1,
  [ChallengeMethod.MFA]: 2,
}

const signedSudoTokenPayloadSchema = z.object({
  sid: z.string(),
  sub: z.string(),
  tid: z.string().nullable(),
  oid: z.string().nullable(),
  tgt: z.string(),
  exp: z.number(),
})

type SignedSudoTokenPayload = z.infer<typeof signedSudoTokenPayloadSchema>

type UserScope = {
  id: string
  tenantId: string | null
  organizationId: string | null
}

type BoundPendingSudoSession = SudoSession & {
  targetIdentifier: string
  sudoConfigId: string
  sudoConfigUpdatedAt: Date
}

function readableConfigCriteria(scope?: SudoAuthScope) {
  const authority = configAuthority(scope)
  if (authority.kind === 'unselected') return null
  if (authority.kind === 'platform') return {}
  if (authority.allowedOrganizationIds === null) {
    return { $or: [{ tenantId: authority.tenantId }, { tenantId: null }] }
  }
  return {
    $or: [
      { tenantId: null, organizationId: null },
      { tenantId: authority.tenantId, organizationId: null },
      ...(authority.allowedOrganizationIds.length > 0
        ? [{ tenantId: authority.tenantId, organizationId: { $in: [...authority.allowedOrganizationIds] } }]
        : []),
    ],
  }
}

type DeveloperDefaultPayload = {
  targetIdentifier: string
  label?: string | null
  ttlSeconds?: number
  challengeMethod?: ChallengeMethod
}

function readTrimmedEnv(value: string | undefined): string | undefined {
  const trimmed = value?.trim()
  return trimmed ? trimmed : undefined
}

export class SudoChallengeServiceError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
  ) {
    super(message)
    this.name = 'SudoChallengeServiceError'
  }
}

function configNotFound(): SudoChallengeServiceError {
  return new SudoChallengeServiceError('Sudo configuration not found', 404)
}

export class SudoChallengeService {
  constructor(
    private readonly em: EntityManager,
    private readonly passwordService: PasswordService,
    private readonly mfaService: MfaService,
    private readonly mfaVerificationService: MfaVerificationService,
    private readonly securityConfig: SecurityModuleConfig = readSecurityModuleConfig(),
  ) {}

  async listConfigs(scope?: SudoAuthScope): Promise<SudoChallengeConfig[]> {
    await this.ensureDeveloperDefaultsRegistered()
    const visible = readableConfigCriteria(scope)
    if (visible === null) return []
    return this.em.find(
      SudoChallengeConfig,
      { ...visible, deletedAt: null },
      {
        orderBy: {
          targetIdentifier: 'asc',
          tenantId: 'asc',
          organizationId: 'asc',
          createdAt: 'asc',
        },
      },
    )
  }

  async getConfigById(id: string, scope?: SudoAuthScope): Promise<SudoChallengeConfig | null> {
    await this.ensureDeveloperDefaultsRegistered()
    const visible = readableConfigCriteria(scope)
    if (visible === null) return null
    return this.em.findOne(SudoChallengeConfig, { ...visible, id, deletedAt: null })
  }

  async isProtected(
    targetIdentifier: string,
    tenantId?: string | null,
    organizationId?: string | null,
  ): Promise<SudoProtectionResolution> {
    await this.ensureDeveloperDefaultsRegistered()
    return this.resolveProtection(this.em, targetIdentifier, tenantId ?? null, organizationId ?? null)
  }

  async initiate(
    userId: string,
    targetIdentifier: string,
    options?: { tenantId?: string | null; organizationId?: string | null },
  ): Promise<{
    required: boolean
    sessionId?: string
    method?: SudoMethod
    availableMfaMethods?: SudoAvailableMethod[]
    expiresAt?: Date
  }> {
    const user = await this.findUserScope(userId)
    if (!user?.tenantId) {
      throw new SudoChallengeServiceError('User not found', 404)
    }
    const scopeTenantId = options?.tenantId !== undefined ? options.tenantId : user.tenantId
    const scopeOrganizationId = options?.organizationId !== undefined ? options.organizationId : user.organizationId
    const protection = await this.isProtected(
      targetIdentifier,
      scopeTenantId,
      scopeOrganizationId,
    )

    if (!protection.protected || !protection.config) {
      return { required: false }
    }

    const userMethods = await this.mfaService.getUserMethods(userId)
    const method = await this.resolveChallengeMethod(protection.config.challengeMethod, userMethods.length, userId, targetIdentifier, {
      tenantId: scopeTenantId,
      organizationId: scopeOrganizationId,
    })

    let sessionToken = randomBytes(16).toString('hex')
    let availableMfaMethods: SudoAvailableMethod[] | undefined
    if (method === 'mfa') {
      const challenge = await this.mfaVerificationService.createChallenge(userId)
      sessionToken = challenge.challengeId
      availableMfaMethods = challenge.availableMethods
    }

    const expiresAt = new Date(Date.now() + this.securityConfig.sudo.pendingChallengeTtlMs)
    const session = this.em.create(SudoSession, {
      userId,
      tenantId: user.tenantId,
      scopeTenantId,
      scopeOrganizationId,
      targetIdentifier,
      sudoConfigId: protection.config.id,
      sudoConfigUpdatedAt: protection.config.updatedAt,
      sessionToken,
      challengeMethod: method,
      expiresAt,
      verifiedAt: null,
      createdAt: new Date(),
    })
    this.em.persist(session)
    await this.em.flush()

    await emitSecurityEvent('security.sudo.challenged', {
      userId,
      tenantId: user.tenantId,
      organizationId: user.organizationId,
      targetIdentifier,
      method,
    }, organizationEventScope(user))

    return {
      required: true,
      sessionId: session.id,
      method,
      availableMfaMethods,
      expiresAt,
    }
  }

  async prepare(
    sessionId: string,
    methodType: string,
    options: { expectedUserId?: string } = {},
    request?: Request,
  ): Promise<{ clientData?: Record<string, unknown> }> {
    const session = await this.getPendingSession(sessionId)
    if (options.expectedUserId && session.userId !== options.expectedUserId) {
      throw new SudoChallengeServiceError('Sudo challenge user mismatch', 403)
    }
    if (session.challengeMethod !== 'mfa') {
      throw new SudoChallengeServiceError('This sudo session does not require MFA', 400)
    }
    return this.mfaVerificationService.prepareChallenge(
      session.sessionToken,
      methodType,
      { request },
      { userId: session.userId },
    )
  }

  async verify(
    sessionId: string,
    methodType: string,
    payload: unknown,
    options: {
      expectedUserId?: string
      tenantId?: string | null
      organizationId?: string | null
      targetIdentifier: string
    },
    request?: Request,
  ): Promise<{ sudoToken: string; expiresAt: Date }> {
    const session = await this.getPendingSession(sessionId)
    if (options.expectedUserId && session.userId !== options.expectedUserId) {
      throw new SudoChallengeServiceError('Sudo challenge user mismatch', 403)
    }
    const user = await this.findUserScope(session.userId)
    if (!user?.tenantId) {
      throw new SudoChallengeServiceError('User not found', 404)
    }
    if (user.tenantId !== session.tenantId) {
      throw new SudoChallengeServiceError('Unable to verify sudo challenge', 403)
    }

    const requestedTenantId = options.tenantId !== undefined ? options.tenantId : user.tenantId
    const requestedOrganizationId = options.organizationId !== undefined ? options.organizationId : user.organizationId
    if (
      options.targetIdentifier !== session.targetIdentifier
      || requestedTenantId !== session.scopeTenantId
      || requestedOrganizationId !== session.scopeOrganizationId
    ) {
      throw new SudoChallengeServiceError('Unable to verify sudo challenge', 403)
    }

    const scopeTenantId = session.scopeTenantId ?? null
    const scopeOrganizationId = session.scopeOrganizationId ?? null
    const protection = await this.isProtected(
      session.targetIdentifier,
      scopeTenantId,
      scopeOrganizationId,
    )
    if (!protection.protected || !protection.config) {
      throw new SudoChallengeServiceError('Sudo protection is not configured for this target', 404)
    }
    if (
      protection.config.id !== session.sudoConfigId
      || protection.config.updatedAt.getTime() !== session.sudoConfigUpdatedAt?.getTime()
    ) {
      throw new SudoChallengeServiceError('Unable to verify sudo challenge', 403)
    }

    let verified = false
    let methodUsed: string = methodType
    if (session.challengeMethod === 'password') {
      const password = this.readPassword(payload)
      verified = await this.passwordService.verifyPassword(session.userId, password)
      methodUsed = SudoChallengeMethodUsed.PASSWORD
    } else {
      verified = await this.mfaVerificationService.verifyChallenge(
        session.sessionToken,
        methodType,
        payload,
        { request },
        { userId: session.userId },
      )
    }

    if (!verified) {
      await emitSecurityEvent('security.sudo.failed', {
        userId: session.userId,
        tenantId: user.tenantId,
        organizationId: user.organizationId,
        targetIdentifier: session.targetIdentifier,
        method: methodUsed,
      }, organizationEventScope(user))
      throw new SudoChallengeServiceError('Unable to verify sudo challenge', 401)
    }

    const pendingToken = session.sessionToken
    const { sudoToken, hashedSudoToken, expiresAt, verifiedAt } = await this.em.transactional(async (transactionalEm) => {
      await transactionalEm.execute('lock table "sudo_challenge_configs" in share mode')
      const currentProtection = await this.resolveProtection(
        transactionalEm,
        session.targetIdentifier,
        scopeTenantId,
        scopeOrganizationId,
      )
      if (
        !currentProtection.protected
        || !currentProtection.config
        || currentProtection.config.id !== session.sudoConfigId
        || currentProtection.config.updatedAt.getTime() !== session.sudoConfigUpdatedAt.getTime()
      ) {
        throw new SudoChallengeServiceError('Unable to verify sudo challenge', 403)
      }

      const ttlSeconds = currentProtection.ttlSeconds ?? this.normalizeTtl(currentProtection.config.ttlSeconds)
      const currentVerifiedAt = new Date()
      const currentExpiresAt = new Date(Date.now() + ttlSeconds * 1000)
      const currentSudoToken = this.signToken({
        sid: session.id,
        sub: session.userId,
        tid: scopeTenantId,
        oid: scopeOrganizationId,
        tgt: session.targetIdentifier,
        exp: currentExpiresAt.getTime(),
      })
      const hashedSudoToken = createHash('sha256').update(currentSudoToken).digest('hex')
      const consumedRows = await transactionalEm.nativeUpdate(
        SudoSession,
        {
          id: session.id,
          sessionToken: pendingToken,
          verifiedAt: null,
          expiresAt: { $gt: currentVerifiedAt },
        },
        {
          sessionToken: hashedSudoToken,
          expiresAt: currentExpiresAt,
          verifiedAt: currentVerifiedAt,
        },
      )
      if (consumedRows !== 1) {
        throw new SudoChallengeServiceError('Unable to verify sudo challenge', 400)
      }
      return {
        sudoToken: currentSudoToken,
        hashedSudoToken,
        expiresAt: currentExpiresAt,
        verifiedAt: currentVerifiedAt,
      }
    })
    session.sessionToken = hashedSudoToken
    session.expiresAt = expiresAt
    session.verifiedAt = verifiedAt

    await emitSecurityEvent('security.sudo.verified', {
      userId: session.userId,
      tenantId: scopeTenantId,
      organizationId: scopeOrganizationId,
      targetIdentifier: session.targetIdentifier,
      method: methodUsed,
      expiresAt: expiresAt.toISOString(),
    }, organizationEventScope({ tenantId: scopeTenantId, organizationId: scopeOrganizationId }))

    return { sudoToken, expiresAt }
  }

  async validateToken(
    token: string,
    targetIdentifier: string,
    options?: {
      expectedUserId?: string
      tenantId?: string | null
      organizationId?: string | null
    },
  ): Promise<boolean> {
    if (!token) return false
    const payload = this.readSignedToken(token)
    if (!payload) return false
    if (payload.exp <= Date.now()) return false
    if (payload.tgt !== targetIdentifier) return false
    if (options?.expectedUserId && payload.sub !== options.expectedUserId) return false
    if (options?.tenantId !== undefined && payload.tid !== (options.tenantId ?? null)) return false
    if (options?.organizationId !== undefined && payload.oid !== (options.organizationId ?? null)) return false

    const hashedToken = createHash('sha256').update(token).digest('hex')
    const baseWhere = {
      id: payload.sid,
      userId: payload.sub,
      targetIdentifier,
      scopeTenantId: payload.tid,
      scopeOrganizationId: payload.oid,
      verifiedAt: { $ne: null },
    }
    const session =
      (await this.em.findOne(SudoSession, { ...baseWhere, sessionToken: hashedToken } as FilterQuery<SudoSession>))
      ?? (await this.em.findOne(SudoSession, { ...baseWhere, sessionToken: token } as FilterQuery<SudoSession>))

    return Boolean(session && session.expiresAt.getTime() > Date.now())
  }

  async createConfig(
    input: SudoConfigInput,
    configuredBy: string,
    scope?: SudoAuthScope,
  ): Promise<SudoChallengeConfig> {
    const location = { tenantId: input.tenantId ?? null, organizationId: input.organizationId ?? null }
    this.validateScope(location.tenantId, location.organizationId)
    this.assertWritableLocation(scope, location.tenantId, location.organizationId)
    await this.assertOrganizationInTenant(location.tenantId, location.organizationId)
    await this.ensureDeveloperDefaultsRegistered()
    await this.ensureUniqueConfig(input.targetIdentifier, location.tenantId, location.organizationId)

    const config = this.em.create(SudoChallengeConfig, {
      ...location,
      label: input.label ?? null,
      targetIdentifier: input.targetIdentifier,
      isEnabled: input.isEnabled,
      ttlSeconds: this.normalizeTtl(input.ttlSeconds),
      challengeMethod: input.challengeMethod,
      configuredBy,
      isDeveloperDefault: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    this.em.persist(config)
    await this.em.flush()

    await emitSecurityEvent('security.sudo.config.created', {
      id: config.id,
      targetIdentifier: config.targetIdentifier,
      configuredBy,
    })

    return config
  }

  async findWritableConfig(id: string, scope: SudoAuthScope | undefined, lockEm?: EntityManager) {
    const where = sudoConfigMutationCriteria(id, scope)
    if (where === null) return null
    const config = await findOneWithDecryption(
      lockEm ?? this.em,
      SudoChallengeConfig,
      where,
      lockEm ? { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true } : { refresh: true },
      scope,
    )
    if (config) this.assertWritableLocation(scope, config.tenantId ?? null, config.organizationId ?? null)
    return config
  }

  async writeConfig<TBefore, TResult>(
    id: string,
    scope: SudoAuthScope | undefined,
    mutation: { data: SudoConfigUpdateInput; configuredBy: string } | null,
    boundary: {
      onMissing?: () => void
      before: (config: SudoChallengeConfig) => Promise<TBefore>
      after: (config: SudoChallengeConfig, before: TBefore) => TResult
    },
  ): Promise<TResult> {
    const { result, event } = await this.em.transactional(async (em) => {
      const config = await this.findWritableConfig(id, scope, em)
      if (!config) {
        boundary.onMissing?.()
        throw new SudoChallengeServiceError('Sudo configuration not found', 404)
      }
      const before = await boundary.before(config)
      if (mutation) {
        await this.applyConfigUpdate(em, config, mutation.data, mutation.configuredBy, scope)
      } else {
        await this.applyConfigDelete(em, config)
      }
      return {
        result: boundary.after(config, before),
        event: { id: config.id, targetIdentifier: config.targetIdentifier },
      }
    })

    if (mutation) {
      await emitSecurityEvent('security.sudo.config.updated', { ...event, configuredBy: mutation.configuredBy })
    } else {
      await emitSecurityEvent('security.sudo.config.deleted', event)
    }
    return result
  }

  async updateConfig(
    id: string,
    input: SudoConfigUpdateInput,
    configuredBy: string,
    scope?: SudoAuthScope,
  ): Promise<SudoChallengeConfig> {
    await this.ensureDeveloperDefaultsRegistered()
    return this.writeConfig(id, scope, { data: input, configuredBy }, {
      before: async () => {},
      after: (config) => config,
    })
  }

  async deleteConfig(id: string, scope?: SudoAuthScope): Promise<void> {
    await this.writeConfig(id, scope, null, {
      before: async () => {},
      after: () => undefined,
    })
  }

  private async applyConfigUpdate(
    em: EntityManager,
    config: SudoChallengeConfig,
    input: SudoConfigUpdateInput,
    configuredBy: string,
    scope?: SudoAuthScope,
  ): Promise<void> {
    const nextTenantId = input.tenantId !== undefined ? input.tenantId ?? null : config.tenantId ?? null
    const nextOrganizationId = input.organizationId !== undefined ? input.organizationId ?? null : config.organizationId ?? null
    const nextTargetIdentifier = input.targetIdentifier ?? config.targetIdentifier
    this.validateScope(nextTenantId, nextOrganizationId)
    this.assertWritableLocation(scope, nextTenantId, nextOrganizationId)
    await this.assertOrganizationInTenant(nextTenantId, nextOrganizationId, em)
    await this.ensureUniqueConfig(nextTargetIdentifier, nextTenantId, nextOrganizationId, config.id, em)

    if (input.tenantId !== undefined) config.tenantId = input.tenantId ?? null
    if (input.organizationId !== undefined) config.organizationId = input.organizationId ?? null
    if (input.label !== undefined) config.label = input.label ?? null
    if (input.targetIdentifier !== undefined) config.targetIdentifier = input.targetIdentifier
    if (input.isEnabled !== undefined) config.isEnabled = input.isEnabled
    if (input.ttlSeconds !== undefined) config.ttlSeconds = this.normalizeTtl(input.ttlSeconds)
    if (input.challengeMethod !== undefined) config.challengeMethod = input.challengeMethod
    config.configuredBy = configuredBy
    config.updatedAt = new Date(Math.max(Date.now(), config.updatedAt.getTime() + 1))
    await em.flush()
  }

  private async applyConfigDelete(em: EntityManager, config: SudoChallengeConfig): Promise<void> {
    config.deletedAt = new Date()
    config.updatedAt = new Date(Math.max(Date.now(), config.updatedAt.getTime() + 1))
    await em.flush()
  }

  async registerDeveloperDefault(
    input: DeveloperDefaultPayload,
  ): Promise<void> {
    const existing = await this.em.findOne(SudoChallengeConfig, {
      targetIdentifier: input.targetIdentifier,
      tenantId: null,
      organizationId: null,
      isDeveloperDefault: true,
    })

    if (existing) {
      const ttlSeconds = this.normalizeTtl(input.ttlSeconds)
      const challengeMethod = input.challengeMethod ?? ChallengeMethod.AUTO
      const changed = !existing.isEnabled
        || Boolean(existing.deletedAt)
        || existing.ttlSeconds !== ttlSeconds
        || existing.challengeMethod !== challengeMethod
      if (changed) {
        existing.isEnabled = true
        existing.deletedAt = null
        existing.ttlSeconds = ttlSeconds
        existing.challengeMethod = challengeMethod
        existing.updatedAt = new Date()
        await this.em.flush()
      }
      return
    }

    const config = this.em.create(SudoChallengeConfig, {
      tenantId: null,
      organizationId: null,
      label: input.label ?? null,
      targetIdentifier: input.targetIdentifier,
      isEnabled: true,
      isDeveloperDefault: true,
      ttlSeconds: this.normalizeTtl(input.ttlSeconds),
      challengeMethod: input.challengeMethod ?? ChallengeMethod.AUTO,
      configuredBy: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    this.em.persist(config)
    await this.em.flush()
  }

  async cleanupExpired(): Promise<number> {
    return this.em.nativeDelete(SudoSession, {
      expiresAt: { $lte: new Date() },
    })
  }

  private async ensureDeveloperDefaultsRegistered(): Promise<void> {
    const registryEntries = getSecuritySudoTargetEntries()
    const registryTargets = registryEntries.flatMap((entry) => entry.targets ?? [])
    const fallbackTargets = registryEntries.length === 0 ? defaultSudoTargets : []

    for (const target of dedupeSudoTargets([
      ...registryTargets,
      ...fallbackTargets,
    ])) {
      await this.registerDeveloperDefault(this.readDeveloperDefault(target))
    }
  }

  private readDeveloperDefault(target: SecuritySudoTarget): DeveloperDefaultPayload {
    return {
      targetIdentifier: target.identifier,
      label: target.label ?? null,
      ttlSeconds: target.ttlSeconds,
      challengeMethod: this.toChallengeMethod(target.challengeMethod),
    }
  }

  private async ensureUniqueConfig(
    targetIdentifier: string,
    tenantId: string | null,
    organizationId: string | null,
    ignoreId?: string,
    em = this.em,
  ): Promise<void> {
    const existing = await em.findOne(SudoChallengeConfig, {
      targetIdentifier,
      tenantId,
      organizationId,
      deletedAt: null,
    })
    if (existing && existing.id !== ignoreId) {
      throw new SudoChallengeServiceError('A sudo configuration for this target and scope already exists', 409)
    }
  }

  private validateScope(tenantId: string | null, organizationId: string | null): void {
    if (organizationId && !tenantId) {
      throw new SudoChallengeServiceError('Organization-scoped sudo config requires a tenant', 400)
    }
  }

  private async assertOrganizationInTenant(
    tenantId: string | null,
    organizationId: string | null,
    em = this.em,
  ): Promise<void> {
    if (!organizationId || !tenantId) return
    const organization = await findOneWithDecryption(
      em,
      Organization,
      {
        id: organizationId,
        tenant: { id: tenantId, deletedAt: null },
        deletedAt: null,
      } as FilterQuery<Organization>,
      { fields: ['id'] },
      { tenantId, organizationId },
    )
    if (!organization) {
      throw configNotFound()
    }
  }

  private assertWritableLocation(
    scope: SudoAuthScope | undefined,
    tenantId: string | null,
    organizationId: string | null,
  ): void {
    const authority = configAuthority(scope)
    if (authority.kind === 'platform') return
    if (
      authority.kind !== 'tenant'
      || authority.tenantId !== tenantId
      || (authority.organizationId !== null && organizationId !== null && authority.organizationId !== organizationId)
    ) {
      throw configNotFound()
    }
    if (authority.allowedOrganizationIds === null) return
    if (organizationId === null) {
      throw new SudoChallengeServiceError('Tenant-wide security settings require access to all organizations.', 403)
    }
    if (!authority.allowedOrganizationIds.includes(organizationId)) {
      throw configNotFound()
    }
  }

  private async resolveChallengeMethod(
    configuredMethod: ChallengeMethod,
    availableMfaMethodCount: number,
    userId?: string,
    targetIdentifier?: string,
    scope?: { tenantId: string | null; organizationId: string | null },
  ): Promise<SudoMethod> {
    if (this.securityConfig.mfa.emergencyBypass) {
      let wouldHaveBeenMfa = false
      try {
        wouldHaveBeenMfa = this.resolveChallengeMethodWithoutBypass(configuredMethod, availableMfaMethodCount) === 'mfa'
      } catch {
        wouldHaveBeenMfa = configuredMethod === ChallengeMethod.MFA
      }
      if (wouldHaveBeenMfa) {
        emitMfaEmergencyBypassActiveWarning('sudo challenge downgraded to password', {
          configuredMethod,
          availableMfaMethodCount,
          userId,
          targetIdentifier,
        })
        if (scope) await requestMfaEmergencyBypassNotification(scope)
      }
      return 'password'
    }
    return this.resolveChallengeMethodWithoutBypass(configuredMethod, availableMfaMethodCount)
  }

  private resolveChallengeMethodWithoutBypass(
    configuredMethod: ChallengeMethod,
    availableMfaMethodCount: number,
  ): SudoMethod {
    if (configuredMethod === ChallengeMethod.PASSWORD) return 'password'
    if (configuredMethod === ChallengeMethod.MFA) {
      if (availableMfaMethodCount === 0) {
        throw new SudoChallengeServiceError('This sudo target requires MFA, but no MFA methods are configured', 400)
      }
      return 'mfa'
    }
    return availableMfaMethodCount > 0 ? 'mfa' : 'password'
  }

  private async resolveProtection(
    em: EntityManager,
    targetIdentifier: string,
    tenantId: string | null,
    organizationId: string | null,
  ): Promise<SudoProtectionResolution> {
    const candidates = await em.find(SudoChallengeConfig, {
      targetIdentifier,
      deletedAt: null,
    })

    const ordered = candidates
      .filter((config) => this.matchesScope(config, tenantId, organizationId))
      .sort((left, right) => this.compareConfigPriority(left, right, tenantId, organizationId))
    const resolved = ordered[0]
    if (!resolved) return { protected: false }

    const mandates = ordered.filter((config) => config.isEnabled && !config.isDeveloperDefault)
    const applicable = resolved.isEnabled
      ? [resolved, ...mandates.filter((config) => config !== resolved)]
      : mandates
    if (applicable.length === 0) return { protected: false }

    const strictest = applicable.reduce((current, candidate) =>
      CHALLENGE_METHOD_STRENGTH[candidate.challengeMethod] > CHALLENGE_METHOD_STRENGTH[current.challengeMethod]
        ? candidate
        : current,
    )
    const ttlSeconds = Math.min(...applicable.map((config) => this.normalizeTtl(config.ttlSeconds)))
    return { protected: true, config: strictest, ttlSeconds }
  }

  private matchesScope(config: SudoChallengeConfig, tenantId: string | null, organizationId: string | null): boolean {
    if (config.organizationId) {
      return config.organizationId === organizationId && config.tenantId === tenantId
    }
    if (config.tenantId) {
      return config.tenantId === tenantId
    }
    return true
  }

  private compareConfigPriority(
    left: SudoChallengeConfig,
    right: SudoChallengeConfig,
    tenantId: string | null,
    organizationId: string | null,
  ): number {
    const leftScore = this.getScopePriority(left, tenantId, organizationId)
    const rightScore = this.getScopePriority(right, tenantId, organizationId)
    if (leftScore !== rightScore) return leftScore - rightScore
    if (left.isDeveloperDefault !== right.isDeveloperDefault) {
      return left.isDeveloperDefault ? 1 : -1
    }
    return right.updatedAt.getTime() - left.updatedAt.getTime()
  }

  private getScopePriority(
    config: SudoChallengeConfig,
    tenantId: string | null,
    organizationId: string | null,
  ): number {
    if (config.organizationId === organizationId && config.tenantId === tenantId) return 0
    if (!config.organizationId && config.tenantId === tenantId) return 1
    if (!config.organizationId && !config.tenantId && !config.isDeveloperDefault) return 2
    if (!config.organizationId && !config.tenantId && config.isDeveloperDefault) return 3
    return 4
  }

  private async getPendingSession(sessionId: string): Promise<BoundPendingSudoSession> {
    const session = await this.em.findOne(SudoSession, { id: sessionId })
    if (!session) {
      throw new SudoChallengeServiceError('Sudo challenge session not found', 404)
    }
    if (!session.targetIdentifier || !session.sudoConfigId || !session.sudoConfigUpdatedAt) {
      throw new SudoChallengeServiceError('Sudo challenge session not found', 404)
    }
    if (session.verifiedAt) {
      throw new SudoChallengeServiceError('Unable to verify sudo challenge', 400)
    }
    if (session.expiresAt.getTime() <= Date.now()) {
      throw new SudoChallengeServiceError('Sudo challenge session expired', 400)
    }
    return session as BoundPendingSudoSession
  }

  private async findUserScope(userId: string): Promise<UserScope | null> {
    const user = await findOneWithDecryption(
      this.em,
      User,
      { id: userId, deletedAt: null },
      undefined,
      {},
    )

    if (!user) return null
    return {
      id: String(user.id),
      tenantId: user.tenantId ? String(user.tenantId) : null,
      organizationId: user.organizationId ? String(user.organizationId) : null,
    }
  }

  private normalizeTtl(value?: number | null): number {
    const rawValue = value ?? this.securityConfig.sudo.defaultTtlSeconds
    return Math.min(
      Math.max(rawValue, this.securityConfig.sudo.minTtlSeconds),
      this.securityConfig.sudo.maxTtlSeconds,
    )
  }

  private readPassword(payload: unknown): string {
    if (!payload || typeof payload !== 'object') {
      throw new SudoChallengeServiceError('Password is required', 400)
    }
    const maybePassword = (payload as Record<string, unknown>).password
    if (typeof maybePassword !== 'string' || maybePassword.trim().length === 0) {
      throw new SudoChallengeServiceError('Password is required', 400)
    }
    return maybePassword
  }

  private signToken(payload: SignedSudoTokenPayload): string {
    const encodedPayload = Buffer.from(JSON.stringify(payload)).toString('base64url')
    const signature = createHmac('sha256', this.getSudoSecret()).update(encodedPayload).digest('base64url')
    return `${encodedPayload}.${signature}`
  }

  private readSignedToken(token: string): SignedSudoTokenPayload | null {
    const [encodedPayload, signature] = token.split('.')
    if (!encodedPayload || !signature) return null

    const expected = createHmac('sha256', this.getSudoSecret()).update(encodedPayload).digest('base64url')
    const signatureBuffer = Buffer.from(signature)
    const expectedBuffer = Buffer.from(expected)
    if (signatureBuffer.length !== expectedBuffer.length) return null
    if (!timingSafeEqual(signatureBuffer, expectedBuffer)) return null

    try {
      const parsed = signedSudoTokenPayloadSchema.safeParse(
        JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8')),
      )
      if (!parsed.success) return null
      return parsed.data
    } catch {
      return null
    }
  }

  private getSudoSecret(): string {
    const secret =
      readTrimmedEnv(process.env.OM_SECURITY_SUDO_SECRET)
      ?? readTrimmedEnv(process.env.AUTH_JWT_SECRET)
      ?? readTrimmedEnv(process.env.AUTH_SECRET)
      ?? readTrimmedEnv(process.env.JWT_SECRET)
    if (secret) return secret
    throw new Error(
      'Sudo step-up tokens require OM_SECURITY_SUDO_SECRET, AUTH_JWT_SECRET, AUTH_SECRET, or JWT_SECRET to be set.',
    )
  }

  private toChallengeMethod(
    method: SecuritySudoTarget['challengeMethod'],
  ): ChallengeMethod | undefined {
    switch (method) {
      case 'password':
        return ChallengeMethod.PASSWORD
      case 'mfa':
        return ChallengeMethod.MFA
      case 'auto':
      default:
        return ChallengeMethod.AUTO
    }
  }
}

export default SudoChallengeService
