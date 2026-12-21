import { organizationEventScope } from '@open-mercato/shared/lib/events/organization-scope'
import { randomBytes } from 'node:crypto'
import { requireMfaEnrollmentSudo } from '../lib/mfa-sudo'
import type { EntityManager } from '@mikro-orm/postgresql'
import { compare, hash } from 'bcryptjs'
import { ZodError } from 'zod'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { hashForLookup, lookupHashCandidates } from '@open-mercato/shared/lib/encryption/aes'
import { EnforcementAudience, EnforcementScope, MfaEnforcementPolicy, MfaRecoveryCode, UserMfaMethod } from '../data/entities'
import { emitSecurityEvent } from '../events'
import type { MfaProviderRegistry } from '../lib/mfa-provider-registry'
import type { MfaProviderConfirmResult, MfaProviderRuntimeContext, MfaProviderSetupResult, MfaProviderUser } from '../lib/mfa-provider-interface'
import { mfaProviderSupportsAudience } from '../lib/mfa-provider-interface'
import {
  audienceForPrincipal,
  enrollmentLockKey,
  isCustomerPrincipal,
  principalFilter,
  toMfaPrincipal,
  type CustomerMfaPrincipalResolverLike,
  type MfaPrincipal,
} from '../lib/mfa-principal'
import type { SecurityModuleConfig } from '../lib/security-config'
import { readSecurityModuleConfig } from '../lib/security-config'
import { resolveEffectivePortalPolicy, type MfaEnforcementService } from './MfaEnforcementService'

type PortalMfaRemovalScope = { tenantId: string; organizationId: string }

type ProviderDisplay = {
  type: string
  label: string
  icon: string
  allowMultiple: boolean
  components?: {
    setup?: string
    list?: string
    details?: string
    challenge?: string
  }
}

export class MfaServiceError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
  ) {
    super(message)
    this.name = 'MfaServiceError'
  }
}

export class MfaService {
  constructor(
    private readonly em: EntityManager,
    private readonly mfaProviderRegistry: MfaProviderRegistry,
    private readonly securityConfig: SecurityModuleConfig = readSecurityModuleConfig(),
    private readonly customerMfaPrincipalResolver: CustomerMfaPrincipalResolverLike | null = null,
    private readonly mfaEnforcementService?: Pick<MfaEnforcementService, 'resolveEffectivePolicy'>,
  ) {}

  async setupMethod(
    userId: string,
    providerType: string,
    payload: unknown,
    context?: MfaProviderRuntimeContext,
  ): Promise<MfaProviderSetupResult>
  async setupMethod(
    principal: MfaPrincipal,
    providerType: string,
    payload: unknown,
    context?: MfaProviderRuntimeContext,
  ): Promise<MfaProviderSetupResult>
  async setupMethod(
    principalInput: string | MfaPrincipal,
    providerType: string,
    payload: unknown,
    context?: MfaProviderRuntimeContext,
  ): Promise<MfaProviderSetupResult> {
    const principal = toMfaPrincipal(principalInput)
    const userId = principal.id
    const provider = this.mfaProviderRegistry.get(providerType)
    if (!provider) {
      throw new MfaServiceError(`MFA provider '${providerType}' is not registered`, 400)
    }
    if (!mfaProviderSupportsAudience(provider, audienceForPrincipal(principal))) {
      throw new MfaServiceError(`MFA provider '${providerType}' is not available for this account`, 400)
    }

    const user = await this.findPrincipalUser(principal)
    if (!user?.tenantId) {
      throw new MfaServiceError('User not found', 404)
    }
    const tenantId = user.tenantId

    const resolveSetupPayload = async () => provider.resolveSetupPayload
      ? provider.resolveSetupPayload({
        id: user.id,
        email: user.email ?? null,
        tenantId,
        organizationId: user.organizationId ?? null,
      }, payload)
      : payload

    const beginSetup = async () => {
      const resolvedPayload = await resolveSetupPayload()
      return context
        ? provider.setup(userId, resolvedPayload, context)
        : provider.setup(userId, resolvedPayload)
    }

    const setup = async (
      em: EntityManager,
      activatePendingSetup?: () => MfaProviderSetupResult,
    ): Promise<MfaProviderSetupResult> => {
      await this.ensureProviderCanBeConfigured(principal, providerType, provider.allowMultiple, em)

      const result = activatePendingSetup ? activatePendingSetup() : await beginSetup()
      const now = new Date()
      const pending = providerType === 'otp_email'
        ? await findOneWithDecryption(em, UserMfaMethod, {
          ...principalFilter(principal),
          tenantId,
          organizationId: user.organizationId ?? null,
          type: providerType,
          isActive: false,
          deletedAt: null,
        }, { refresh: true }, { tenantId, organizationId: user.organizationId ?? null })
        : null
      const method = pending ?? em.create(UserMfaMethod, {
        ...principalFilter(principal),
        tenantId,
        organizationId: user.organizationId ?? null,
        type: providerType,
        isActive: false,
        secret: result.setupId,
        secretHash: hashForLookup(result.setupId),
        providerMetadata: null,
        createdAt: now,
        updatedAt: now,
      })
      method.secret = result.setupId
      method.secretHash = hashForLookup(result.setupId)
      method.updatedAt = now
      em.persist(method)
      await em.flush()

      return result
    }

    if (providerType !== 'otp_email') return setup(this.em)

    let activatePendingSetup: (() => MfaProviderSetupResult) | undefined
    if (provider.prepareSetup) {
      await this.ensureProviderCanBeConfigured(principal, providerType, provider.allowMultiple)
      activatePendingSetup = await provider.prepareSetup(userId, await resolveSetupPayload(), context)
    }
    return this.em.transactional(async (em) => {
      await em.execute('select pg_advisory_xact_lock(hashtextextended(?::text, 0))', [enrollmentLockKey(principal)])
      return setup(em, activatePendingSetup)
    })
  }

  async confirmMethod(
    userId: string,
    setupId: string,
    payload: unknown,
    providerType?: string,
    context?: MfaProviderRuntimeContext,
  ): Promise<{ recoveryCodes?: string[] }>
  async confirmMethod(
    principal: MfaPrincipal,
    setupId: string,
    payload: unknown,
    providerType?: string,
    context?: MfaProviderRuntimeContext,
  ): Promise<{ recoveryCodes?: string[] }>
  async confirmMethod(
    principalInput: string | MfaPrincipal,
    setupId: string,
    payload: unknown,
    providerType?: string,
    context?: MfaProviderRuntimeContext,
  ): Promise<{ recoveryCodes?: string[] }> {
    const principal = toMfaPrincipal(principalInput)
    const userId = principal.id
    const user = await this.findPrincipalUser(principal)
    if (!user?.tenantId) {
      throw new MfaServiceError('User not found', 404)
    }
    const userScope = { tenantId: user.tenantId, organizationId: user.organizationId ?? null }
    const method = await this.em.transactional(async (em) => {
      await em.execute('select pg_advisory_xact_lock(hashtextextended(?::text, 0))', [enrollmentLockKey(principal)])
      const method = await findOneWithDecryption(em, UserMfaMethod, {
        ...principalFilter(principal),
        tenantId: userScope.tenantId,
        organizationId: userScope.organizationId,
        isActive: false,
        deletedAt: null,
        $or: [{ secretHash: { $in: lookupHashCandidates(setupId) } }, { secretHash: null, secret: setupId }],
      }, { refresh: true }, userScope)
      if (!method) {
        throw new MfaServiceError('MFA setup session not found', 404)
      }
      if (providerType && method.type !== providerType) {
        throw new MfaServiceError('MFA setup session does not match the requested provider', 400)
      }

      const provider = this.mfaProviderRegistry.get(method.type)
      if (!provider) {
        throw new MfaServiceError(`MFA provider '${method.type}' is not registered`, 400)
      }

      await this.ensureProviderCanBeConfigured(principal, method.type, provider.allowMultiple, em)

      if (context?.request && !isCustomerPrincipal(principal)) {
        const activeMethodCount = await em.count(UserMfaMethod, {
          ...principalFilter(principal),
          isActive: true,
          deletedAt: null,
        })
        await requireMfaEnrollmentSudo(context.request, userId, activeMethodCount > 0, context.commandContext)
      }

      let confirmation: MfaProviderConfirmResult
      try {
        confirmation = await provider.confirmSetup(userId, setupId, payload, context)
      } catch (error) {
        if (error instanceof ZodError) {
          throw new MfaServiceError('Invalid payload', 400)
        }
        throw error
      }
      const resolvedLabel = this.getLabelFromMetadata(confirmation.metadata) ?? method.label ?? null

      if (resolvedLabel && provider.allowMultiple) {
        const duplicate = await findOneWithDecryption(em, UserMfaMethod, {
          ...principalFilter(principal),
          type: method.type,
          label: resolvedLabel,
          isActive: true,
          deletedAt: null,
        }, { refresh: true }, { tenantId: method.tenantId, organizationId: method.organizationId })
        if (duplicate) {
          throw new MfaServiceError(`An MFA method with this name already exists`, 409)
        }
      }

      method.providerMetadata = confirmation.metadata
      method.secret = confirmation.secret ?? null
      method.secretHash = confirmation.secret ? hashForLookup(confirmation.secret) : null
      method.label = resolvedLabel
      method.isActive = true
      method.updatedAt = new Date()
      await em.flush()

      return method
    })

    await emitSecurityEvent('security.mfa.enrolled', {
      userId,
      principalType: principal.type,
      tenantId: method.tenantId,
      organizationId: method.organizationId ?? null,
      methodType: method.type,
      methodId: method.id,
      enrolledAt: new Date().toISOString(),
    }, organizationEventScope(method))

    return {}
  }

  async getUserMethods(userId: string): Promise<UserMfaMethod[]>
  async getUserMethods(principal: MfaPrincipal): Promise<UserMfaMethod[]>
  async getUserMethods(principalInput: string | MfaPrincipal): Promise<UserMfaMethod[]> {
    const principal = toMfaPrincipal(principalInput)
    return findWithDecryption(
      this.em,
      UserMfaMethod,
      {
        ...principalFilter(principal),
        isActive: true,
        deletedAt: null,
      },
      {
        orderBy: { createdAt: 'asc' },
      },
    )
  }

  async getAvailableProviders(
    tenantId: string,
    orgId?: string,
    audience: EnforcementAudience = EnforcementAudience.BACKOFFICE,
  ): Promise<ProviderDisplay[]> {
    const policy = audience === EnforcementAudience.PORTAL
      ? await this.resolvePortalPolicy(this.em, tenantId, orgId)
      : await this.resolveActiveEnforcementPolicy(tenantId, orgId, audience)
    return this.getProviderDisplays(audience, policy?.isEnforced ? policy.allowedMethods ?? null : null)
  }

  getProviderDisplays(audience: EnforcementAudience, allowedMethods: string[] | null): ProviderDisplay[] {
    const providers = this.mfaProviderRegistry.listAvailable(allowedMethods, audience)
    return providers.map((provider) => ({
      type: provider.type,
      label: provider.label,
      icon: provider.icon,
      allowMultiple: provider.allowMultiple,
      ...(provider.components ? { components: provider.components } : {}),
    }))
  }

  async removeMethod(userId: string, methodId: string): Promise<void>
  async removeMethod(principal: MfaPrincipal, methodId: string, scope?: PortalMfaRemovalScope): Promise<void>
  async removeMethod(
    principalInput: string | MfaPrincipal,
    methodId: string,
    scope?: PortalMfaRemovalScope,
  ): Promise<void> {
    const principal = toMfaPrincipal(principalInput)
    const userId = principal.id
    const remove = async (em: EntityManager) => {
      const method = await em.findOne(UserMfaMethod, {
        ...principalFilter(principal),
        isActive: true,
        deletedAt: null,
        id: methodId,
        ...(scope ? { tenantId: scope.tenantId } : {}),
      }, { refresh: true })
      if (!method) {
        throw new MfaServiceError('MFA method not found', 404)
      }

      if (isCustomerPrincipal(principal)) {
        const policy = await this.resolvePortalPolicy(
          em,
          method.tenantId,
          scope?.organizationId ?? method.organizationId,
        )
        if (policy?.isEnforced) {
          const remaining = await em.count(UserMfaMethod, {
            ...principalFilter(principal),
            isActive: true,
            deletedAt: null,
            tenantId: method.tenantId,
            id: { $ne: methodId },
            ...(policy.allowedMethods?.length ? { type: { $in: policy.allowedMethods } } : {}),
          })
          if (remaining === 0) {
            throw new MfaServiceError('Cannot remove the last MFA method while MFA is enforced.', 409)
          }
        }
      }

      method.isActive = false
      method.deletedAt = new Date()
      method.updatedAt = new Date()
      await em.flush()
      return method
    }

    const method = isCustomerPrincipal(principal)
      ? await this.em.transactional(async (em) => {
          await em.execute('select pg_advisory_xact_lock(hashtextextended(?::text, 0))', [enrollmentLockKey(principal)])
          return remove(em)
        })
      : await remove(this.em)

    await emitSecurityEvent('security.mfa.removed', {
      userId,
      principalType: principal.type,
      methodId: method.id,
      methodType: method.type,
    })
  }

  async generateRecoveryCodes(userId: string): Promise<string[]>
  async generateRecoveryCodes(principal: MfaPrincipal): Promise<string[]>
  async generateRecoveryCodes(principalInput: string | MfaPrincipal): Promise<string[]> {
    const principal = toMfaPrincipal(principalInput)
    const userId = principal.id
    const user = await this.findPrincipalUser(principal)
    if (!user?.tenantId) {
      throw new MfaServiceError('User not found', 404)
    }

    const activeMethodCount = await this.em.count(UserMfaMethod, {
      ...principalFilter(principal),
      tenantId: user.tenantId,
      isActive: true,
      deletedAt: null,
    })
    if (activeMethodCount === 0) {
      throw new MfaServiceError('At least one active MFA method is required to generate recovery codes.', 409)
    }

    const existingCodes = await this.em.find(MfaRecoveryCode, {
      ...principalFilter(principal),
      isUsed: false,
    })
    const now = new Date()
    for (const code of existingCodes) {
      code.isUsed = true
      code.usedAt = now
    }

    const plaintextCodes: string[] = []
    for (let index = 0; index < this.securityConfig.recoveryCodes.count; index += 1) {
      const code = this.createRecoveryCode()
      const codeHash = await hash(code, this.securityConfig.recoveryCodes.bcryptCost)
      const recoveryCode = this.em.create(MfaRecoveryCode, {
        ...principalFilter(principal),
        tenantId: user.tenantId,
        codeHash,
        isUsed: false,
        createdAt: new Date(),
      })
      this.em.persist(recoveryCode)
      plaintextCodes.push(code)
    }

    await this.em.flush()
    await emitSecurityEvent('security.recovery.regenerated', {
      userId,
      principalType: principal.type,
      total: plaintextCodes.length,
    })
    return plaintextCodes
  }

  async countRemainingRecoveryCodes(principal: MfaPrincipal, tenantId: string): Promise<number> {
    return this.em.count(MfaRecoveryCode, {
      ...principalFilter(toMfaPrincipal(principal)),
      tenantId,
      isUsed: false,
    })
  }

  async verifyRecoveryCode(userId: string, code: string): Promise<boolean>
  async verifyRecoveryCode(principal: MfaPrincipal, code: string): Promise<boolean>
  async verifyRecoveryCode(principalInput: string | MfaPrincipal, code: string): Promise<boolean> {
    const principal = toMfaPrincipal(principalInput)
    if (!(await this.claimRecoveryCode(principal, code))) return false
    await this.emitRecoveryCodeUsed(principal)
    return true
  }

  async claimRecoveryCode(principal: MfaPrincipal, code: string, em: EntityManager = this.em): Promise<boolean> {
    const userId = principal.id
    const candidates = this.buildRecoveryCodeCandidates(code)
    if (candidates.length === 0) {
      return false
    }

    const recoveryCodes = await em.find(
      MfaRecoveryCode,
      {
        ...principalFilter(principal),
        isUsed: false,
      },
      {
        orderBy: { createdAt: 'asc' },
      },
    )

    for (const recoveryCode of recoveryCodes) {
      let valid = false
      for (const candidate of candidates) {
        if (await compare(candidate, recoveryCode.codeHash)) {
          valid = true
          break
        }
      }
      if (!valid) continue
      const claimed = await em.execute<Array<{ id: string }>>(
        'UPDATE mfa_recovery_codes SET is_used = true, used_at = ? WHERE id = ? AND user_id = ? AND principal_type = ? AND tenant_id = ? AND is_used = false RETURNING id',
        [new Date(), recoveryCode.id, userId, principalFilter(principal).principalType, recoveryCode.tenantId],
      )
      return claimed.length > 0
    }

    return false
  }

  async emitRecoveryCodeUsed(principal: MfaPrincipal): Promise<void> {
    const remaining = await this.em.count(MfaRecoveryCode, { ...principalFilter(principal), isUsed: false })
    await emitSecurityEvent('security.recovery.used', { userId: principal.id, principalType: principal.type, remaining })
  }

  private createRecoveryCode(): string {
    return randomBytes(5).toString('hex').toUpperCase()
  }

  private buildRecoveryCodeCandidates(input: string): string[] {
    const trimmed = input.trim()
    const compact = trimmed.replace(/[\s-]/g, '')
    const normalized = compact.toUpperCase()
    const candidates = [trimmed, trimmed.toUpperCase(), compact, normalized]
      .filter((value) => value.length > 0)
    return [...new Set(candidates)]
  }

  private getLabelFromMetadata(metadata: Record<string, unknown>): string | null {
    const value = metadata.label
    return typeof value === 'string' && value.length > 0 ? value : null
  }

  private async ensureProviderCanBeConfigured(
    principal: MfaPrincipal,
    providerType: string,
    allowMultiple: boolean,
    em: EntityManager = this.em,
  ): Promise<void> {
    if (allowMultiple) return

    const existingMethod = await findOneWithDecryption(em, UserMfaMethod, {
      ...principalFilter(principal),
      type: providerType,
      isActive: true,
      deletedAt: null,
    }, { refresh: true }, {})
    if (existingMethod) {
      throw new MfaServiceError(`MFA provider '${providerType}' is already configured`, 409)
    }
  }

  private async findPrincipalUser(principal: MfaPrincipal): Promise<MfaProviderUser | null> {
    if (isCustomerPrincipal(principal)) {
      if (!this.customerMfaPrincipalResolver) return null
      return this.customerMfaPrincipalResolver.resolve(principal.id)
    }
    const user = await this.findUserById(principal.id)
    if (!user?.tenantId) return null
    return {
      id: user.id,
      email: user.email ?? null,
      tenantId: user.tenantId,
      organizationId: user.organizationId ?? null,
    }
  }

  private async findUserById(userId: string): Promise<User | null> {
    return findOneWithDecryption(this.em, User, { id: userId, deletedAt: null }, undefined, {})
  }

  private resolvePortalPolicy(em: EntityManager, tenantId: string, orgId?: string | null) {
    return this.mfaEnforcementService?.resolveEffectivePolicy(tenantId, orgId, EnforcementAudience.PORTAL, em)
      ?? resolveEffectivePortalPolicy(em, tenantId, orgId)
  }

  private async resolveActiveEnforcementPolicy(
    tenantId: string,
    orgId: string | undefined,
    audience: EnforcementAudience,
  ): Promise<MfaEnforcementPolicy | null> {
    if (orgId) {
      const organizationPolicy = await this.em.findOne(MfaEnforcementPolicy, {
        audience,
        scope: EnforcementScope.ORGANISATION,
        tenantId,
        organizationId: orgId,
        isEnforced: true,
        deletedAt: null,
      })
      if (organizationPolicy) return organizationPolicy
    }

    const tenantPolicy = await this.em.findOne(MfaEnforcementPolicy, {
      audience,
      scope: EnforcementScope.TENANT,
      tenantId,
      isEnforced: true,
      deletedAt: null,
    })
    if (tenantPolicy) return tenantPolicy

    return this.em.findOne(MfaEnforcementPolicy, {
      audience,
      scope: EnforcementScope.PLATFORM,
      isEnforced: true,
      deletedAt: null,
    })
  }
}

export default MfaService
