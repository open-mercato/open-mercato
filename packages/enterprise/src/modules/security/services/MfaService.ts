import { randomBytes } from 'node:crypto'
import { requireMfaEnrollmentSudo } from '../lib/mfa-sudo'
import type { EntityManager } from '@mikro-orm/postgresql'
import { compare, hash } from 'bcryptjs'
import { ZodError } from 'zod'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { EnforcementScope, MfaEnforcementPolicy, MfaRecoveryCode, UserMfaMethod } from '../data/entities'
import { emitSecurityEvent } from '../events'
import type { MfaProviderRegistry } from '../lib/mfa-provider-registry'
import type { MfaProviderConfirmResult, MfaProviderRuntimeContext, MfaProviderSetupResult } from '../lib/mfa-provider-interface'
import type { SecurityModuleConfig } from '../lib/security-config'
import { readSecurityModuleConfig } from '../lib/security-config'
<<<<<<< HEAD
=======
import {
  resolveEffectiveBackofficeEnforcement,
  resolveEffectivePortalPolicy,
  type MfaEnforcementService,
} from './MfaEnforcementService'

const RECOVERY_CODE_PATTERN = /^[0-9A-F]{10}$/
const RECOVERY_CODE_MAX_INPUT_LENGTH = 64

export function normalizeRecoveryCode(input: string): string | null {
  if (typeof input !== 'string' || input.length > RECOVERY_CODE_MAX_INPUT_LENGTH) {
    return null
  }
  const normalized = input.trim().replace(/[\s-]/g, '').toUpperCase()
  return RECOVERY_CODE_PATTERN.test(normalized) ? normalized : null
}

type PortalMfaRemovalScope = { tenantId: string; organizationId: string }
>>>>>>> fd4f14c984 (fix(security): normalize staff recovery codes once and cap failed attempts (#14526))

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
  ) {}

  async setupMethod(
    userId: string,
    providerType: string,
    payload: unknown,
    context?: MfaProviderRuntimeContext,
  ): Promise<MfaProviderSetupResult> {
    const provider = this.mfaProviderRegistry.get(providerType)
    if (!provider) {
      throw new MfaServiceError(`MFA provider '${providerType}' is not registered`, 400)
    }

    const user = await this.findUserById(userId)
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
      await this.ensureProviderCanBeConfigured(userId, providerType, provider.allowMultiple, em)

      const result = activatePendingSetup ? activatePendingSetup() : await beginSetup()
      const now = new Date()
      const pending = providerType === 'otp_email'
        ? await findOneWithDecryption(em, UserMfaMethod, {
          userId,
          tenantId,
          organizationId: user.organizationId ?? null,
          type: providerType,
          isActive: false,
          deletedAt: null,
        }, { refresh: true }, { tenantId, organizationId: user.organizationId ?? null })
        : null
      const method = pending ?? em.create(UserMfaMethod, {
        userId,
        tenantId,
        organizationId: user.organizationId ?? null,
        type: providerType,
        isActive: false,
        secret: result.setupId,
        providerMetadata: null,
        createdAt: now,
        updatedAt: now,
      })
      method.secret = result.setupId
      method.updatedAt = now
      em.persist(method)
      await em.flush()

      return result
    }

    if (providerType !== 'otp_email') return setup(this.em)

    let activatePendingSetup: (() => MfaProviderSetupResult) | undefined
    if (provider.prepareSetup) {
      await this.ensureProviderCanBeConfigured(userId, providerType, provider.allowMultiple)
      activatePendingSetup = await provider.prepareSetup(userId, await resolveSetupPayload(), context)
    }
    return this.em.transactional(async (em) => {
      await em.execute('select pg_advisory_xact_lock(hashtextextended(?::text, 0))', [`security:mfa:enrollment:${userId}`])
      return setup(em, activatePendingSetup)
    })
  }

  async confirmMethod(
    userId: string,
    setupId: string,
    payload: unknown,
    providerType?: string,
    context?: MfaProviderRuntimeContext,
  ): Promise<{ recoveryCodes?: string[] }> {
    const method = await this.em.transactional(async (em) => {
      await em.execute('select pg_advisory_xact_lock(hashtextextended(?::text, 0))', [`security:mfa:enrollment:${userId}`])
      const method = await findOneWithDecryption(em, UserMfaMethod, {
        userId,
        isActive: false,
        deletedAt: null,
        secret: setupId,
      }, { refresh: true }, {})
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

      await this.ensureProviderCanBeConfigured(userId, method.type, provider.allowMultiple, em)

      if (context?.request) {
        const activeMethodCount = await em.count(UserMfaMethod, {
          userId,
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
          userId,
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
      method.label = resolvedLabel
      method.isActive = true
      method.updatedAt = new Date()
      await em.flush()

      return method
    })

    await emitSecurityEvent('security.mfa.enrolled', {
      userId,
      tenantId: method.tenantId,
      organizationId: method.organizationId ?? null,
      methodType: method.type,
      methodId: method.id,
      enrolledAt: new Date().toISOString(),
    })

    return {}
  }

  async getUserMethods(userId: string): Promise<UserMfaMethod[]> {
    return this.em.find(
      UserMfaMethod,
      {
        userId,
        isActive: true,
        deletedAt: null,
      },
      {
        orderBy: { createdAt: 'asc' },
      },
    )
  }

  async getAvailableProviders(tenantId: string, orgId?: string): Promise<ProviderDisplay[]> {
    const activePolicy = await this.resolveActiveEnforcementPolicy(tenantId, orgId)
    const providers = this.mfaProviderRegistry.listAvailable(activePolicy?.allowedMethods ?? null)
    return providers.map((provider) => ({
      type: provider.type,
      label: provider.label,
      icon: provider.icon,
      allowMultiple: provider.allowMultiple,
      ...(provider.components ? { components: provider.components } : {}),
    }))
  }

  async removeMethod(userId: string, methodId: string): Promise<void> {
    const method = await this.em.findOne(UserMfaMethod, {
      id: methodId,
      userId,
      isActive: true,
      deletedAt: null,
    })
    if (!method) {
      throw new MfaServiceError('MFA method not found', 404)
    }

    method.isActive = false
    method.deletedAt = new Date()
    method.updatedAt = new Date()
    await this.em.flush()

    await emitSecurityEvent('security.mfa.removed', {
      userId,
      methodId: method.id,
      methodType: method.type,
    })
  }

  async generateRecoveryCodes(userId: string): Promise<string[]> {
    const user = await this.findUserById(userId)
    if (!user?.tenantId) {
      throw new MfaServiceError('User not found', 404)
    }

    const existingCodes = await this.em.find(MfaRecoveryCode, {
      userId,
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
        userId,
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
      total: plaintextCodes.length,
    })
    return plaintextCodes
  }

<<<<<<< HEAD
  async verifyRecoveryCode(userId: string, code: string): Promise<boolean> {
    const candidates = this.buildRecoveryCodeCandidates(code)
    if (candidates.length === 0) {
=======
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

  async claimRecoveryCode(
    principal: MfaPrincipal,
    code: string,
    em: EntityManager = this.em,
    tenantId?: string | null,
  ): Promise<boolean> {
    const userId = principal.id
    const normalizedCode = normalizeRecoveryCode(code)
    if (!normalizedCode) {
>>>>>>> fd4f14c984 (fix(security): normalize staff recovery codes once and cap failed attempts (#14526))
      return false
    }

    const recoveryCodes = await this.em.find(
      MfaRecoveryCode,
      {
<<<<<<< HEAD
        userId,
=======
        ...principalFilter(principal),
        ...(tenantId ? { tenantId } : {}),
>>>>>>> fd4f14c984 (fix(security): normalize staff recovery codes once and cap failed attempts (#14526))
        isUsed: false,
      },
      {
        orderBy: { createdAt: 'asc' },
      },
    )

    for (const recoveryCode of recoveryCodes) {
<<<<<<< HEAD
      let valid = false
      for (const candidate of candidates) {
        if (await compare(candidate, recoveryCode.codeHash)) {
          valid = true
          break
        }
      }
      if (!valid) continue
      const claimed = await this.em.execute<Array<{ id: string }>>(
        'UPDATE mfa_recovery_codes SET is_used = true, used_at = ? WHERE id = ? AND user_id = ? AND tenant_id = ? AND is_used = false RETURNING id',
        [new Date(), recoveryCode.id, userId, recoveryCode.tenantId],
=======
      if (!(await compare(normalizedCode, recoveryCode.codeHash))) continue
      const claimed = await em.execute<Array<{ id: string }>>(
        'UPDATE mfa_recovery_codes SET is_used = true, used_at = ? WHERE id = ? AND user_id = ? AND principal_type = ? AND tenant_id = ? AND is_used = false RETURNING id',
        [new Date(), recoveryCode.id, userId, principalFilter(principal).principalType, recoveryCode.tenantId],
>>>>>>> fd4f14c984 (fix(security): normalize staff recovery codes once and cap failed attempts (#14526))
      )
      if (claimed.length === 0) return false
      const remaining = await this.em.count(MfaRecoveryCode, { userId, isUsed: false })
      await emitSecurityEvent('security.recovery.used', { userId, remaining })
      return true
    }

    return false
  }

  private createRecoveryCode(): string {
    return randomBytes(5).toString('hex').toUpperCase()
  }

  private getLabelFromMetadata(metadata: Record<string, unknown>): string | null {
    const value = metadata.label
    return typeof value === 'string' && value.length > 0 ? value : null
  }

  private async ensureProviderCanBeConfigured(
    userId: string,
    providerType: string,
    allowMultiple: boolean,
    em: EntityManager = this.em,
  ): Promise<void> {
    if (allowMultiple) return

    const existingMethod = await findOneWithDecryption(em, UserMfaMethod, {
      userId,
      type: providerType,
      isActive: true,
      deletedAt: null,
    }, { refresh: true }, {})
    if (existingMethod) {
      throw new MfaServiceError(`MFA provider '${providerType}' is already configured`, 409)
    }
  }

  private async findUserById(userId: string): Promise<User | null> {
    return findOneWithDecryption(this.em, User, { id: userId, deletedAt: null }, undefined, {})
  }

  private async resolveActiveEnforcementPolicy(
    tenantId: string,
    orgId?: string,
  ): Promise<MfaEnforcementPolicy | null> {
    if (orgId) {
      const organizationPolicy = await this.em.findOne(MfaEnforcementPolicy, {
        scope: EnforcementScope.ORGANISATION,
        tenantId,
        organizationId: orgId,
        isEnforced: true,
        deletedAt: null,
      })
      if (organizationPolicy) return organizationPolicy
    }

    const tenantPolicy = await this.em.findOne(MfaEnforcementPolicy, {
      scope: EnforcementScope.TENANT,
      tenantId,
      isEnforced: true,
      deletedAt: null,
    })
    if (tenantPolicy) return tenantPolicy

    return this.em.findOne(MfaEnforcementPolicy, {
      scope: EnforcementScope.PLATFORM,
      isEnforced: true,
      deletedAt: null,
    })
  }
}

export default MfaService
