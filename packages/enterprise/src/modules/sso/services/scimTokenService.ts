import { randomBytes } from 'node:crypto'
import type { CacheStrategy } from '@open-mercato/cache'
import { runWithCacheTenant } from '@open-mercato/cache'
import { readRateLimitConfig } from '@open-mercato/shared/lib/ratelimit/config'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { SCIM_ADMISSION_TTL_MS, scimAdmissionCacheKey, scimAdmissionTokenTag, scimAdmissionTokenKey, scimTokenLookupHash } from '../lib/scim-admission-cache'
import { isBrandedSsoHttpError, type SsoErrorTranslation, type SsoErrorTranslationParams } from '../lib/errors'
import type { RequiredEntityData } from '@mikro-orm/core'
import { EntityManager, LockMode } from '@mikro-orm/postgresql'
import { hash, compare } from 'bcryptjs'
import { ScimToken, SsoConfig } from '../data/entities'
import type { SsoAdminScope } from './ssoConfigService'
import type { SsoAuthorizationService } from './ssoAuthorizationService'
import { forbidden } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'

const BCRYPT_COST = 10
const TOKEN_PREFIX = 'omscim_'

export interface ScimTokenPublic {
  id: string
  ssoConfigId: string
  name: string
  tokenPrefix: string
  isActive: boolean
  createdBy: string | null
  createdAt: Date
}

export interface ScimTokenCreateResult {
  id: string
  token: string
  prefix: string
  name: string
}

export class ScimTokenService {
  constructor(
    private em: EntityManager,
    private cache?: CacheStrategy,
    private ssoAuthorizationService?: SsoAuthorizationService,
  ) {}

  async generateToken(
    ssoConfigId: string,
    name: string,
    scope: SsoAdminScope,
  ): Promise<ScimTokenCreateResult> {
    const authorization = this.ssoAuthorizationService
    const actorUserId = scope.actorUserId
    if (!authorization || !actorUserId) {
      const { translate } = await resolveTranslations()
      throw forbidden(translate('sso.errors.authorizationDenied'))
    }
    return this.em.transactional(async (txEm) => {
      const where: Record<string, unknown> = { id: ssoConfigId, deletedAt: null }
      if (!scope.isSuperAdmin) {
        if (!scope.organizationId) throw new ScimTokenError('Organization context is required', 403, { key: 'sso.errors.organizationRequired' })
        where.organizationId = scope.organizationId
      }
      const config = await txEm.findOne(SsoConfig, where, { refresh: true, lockMode: LockMode.PESSIMISTIC_WRITE })
      if (!config) throw new ScimTokenError('SSO configuration not found', 404, { key: 'sso.admin.error.notFound' })
      if (config.jitEnabled) {
        throw new ScimTokenError('Cannot create SCIM tokens while JIT provisioning is enabled. Disable JIT first.', 409, { key: 'sso.errors.scimBlockedByJit' })
      }

      await authorization.assertConfiguration(txEm, config, undefined, actorUserId, { scimActorIsRequester: true })

      const raw = TOKEN_PREFIX + randomBytes(32).toString('hex')
      const tokenHash = await hash(raw, BCRYPT_COST)
      const tokenPrefix = raw.slice(0, 12)

      try {
        const token = txEm.create(ScimToken, {
          ssoConfigId,
          name,
          tokenHash,
          tokenLookupHash: scimTokenLookupHash(raw),
          tokenPrefix,
          isActive: true,
          createdBy: actorUserId,
          tenantId: config.tenantId ?? null,
          organizationId: config.organizationId,
        } as RequiredEntityData<ScimToken>)
        await txEm.persist(token).flush()
        return { id: token.id, token: raw, prefix: tokenPrefix, name }
      } catch {
        const error = new Error('[internal] SCIM token persistence unavailable')
        try {
          getTelemetryRuntime()?.reportError(error, { module: 'sso', code: 'sso.scim_token_persistence_unavailable' })
        } catch {}
        throw error
      }
    })
  }

  async verifyToken(rawToken: string): Promise<{
    ssoConfigId: string
    organizationId: string
    tenantId: string | null
    createdBy?: string | null
  } | null> {
    const prefix = rawToken.slice(0, 12)

    const candidates = await this.em.find(ScimToken, {
      tokenPrefix: prefix,
      isActive: true,
    })

    if (candidates.length === 0) {
      await hash(rawToken, BCRYPT_COST)
      return null
    }

    for (const candidate of candidates) {
      const tokenHash = candidate.tokenHash
      const isValid = await compare(rawToken, tokenHash)
      if (isValid) {
        if (candidate.tokenLookupHash == null) {
          const tokenLookupHash = scimTokenLookupHash(rawToken)
          const updated = await this.em.nativeUpdate(ScimToken, {
            id: candidate.id,
            tenantId: candidate.tenantId ?? null,
            organizationId: candidate.organizationId,
            ssoConfigId: candidate.ssoConfigId,
            tokenHash,
            isActive: true,
            $or: [{ tokenLookupHash: null }, { tokenLookupHash }],
          }, { tokenLookupHash }).catch(() => {
            const error = new ScimTokenError('[internal] SCIM token enrollment unavailable', 503, { key: 'sso.errors.scimEnrollmentUnavailable' })
            try {
              getTelemetryRuntime()?.reportError(error, { module: 'sso', code: 'sso.scim_enrollment_unavailable' })
            } catch {}
            throw error
          })
          if (updated === 0) return null
        }
        const cache = this.cache
        if (cache && readRateLimitConfig().enabled) {
          try {
            await runWithCacheTenant(null, () => cache.set(
              scimAdmissionCacheKey(rawToken),
              scimAdmissionTokenKey(candidate),
              { ttl: SCIM_ADMISSION_TTL_MS, tags: [scimAdmissionTokenTag(candidate.id)] },
            ))
          } catch (error) {
            try {
              getTelemetryRuntime()?.reportError(error, { module: 'sso', code: 'sso.scim_admission_cache_write_failed' })
            } catch {}
          }
        }
        return {
          ssoConfigId: candidate.ssoConfigId,
          organizationId: candidate.organizationId,
          tenantId: candidate.tenantId ?? null,
          createdBy: candidate.createdBy ?? null,
        }
      }
    }

    return null
  }

  async revokeToken(tokenId: string, scope: SsoAdminScope): Promise<void> {
    const authorization = this.ssoAuthorizationService
    if (!authorization) {
      const { translate } = await resolveTranslations()
      throw forbidden(translate('sso.errors.authorizationDenied'))
    }

    const where: Record<string, unknown> = { id: tokenId }
    if (!scope.isSuperAdmin) {
      if (!scope.organizationId) {
        throw new ScimTokenError('Organization context is required', 403, { key: 'sso.errors.organizationRequired' })
      }
      where.organizationId = scope.organizationId
    }

    const token = await this.em.transactional(async (txEm) => {
      const em = txEm as EntityManager
      const existing = await em.findOne(ScimToken, where)
      if (!existing) throw new ScimTokenError('SCIM token not found', 404, { key: 'sso.errors.scimTokenNotFound' })

      await authorization.assertFeature(em, existing, scope.actorUserId ?? null, 'sso.scim.manage')

      existing.isActive = false
      await em.flush()
      return existing
    })
    const cache = this.cache
    if (cache) {
      try {
        await runWithCacheTenant(null, () => cache.deleteByTags([scimAdmissionTokenTag(token.id)]))
      } catch (error) {
        try {
          getTelemetryRuntime()?.reportError(error, { module: 'sso', code: 'sso.scim_admission_cache_invalidation_failed' })
        } catch {}
      }
    }
  }

  async listTokens(ssoConfigId: string, scope: SsoAdminScope): Promise<ScimTokenPublic[]> {
    const where: Record<string, unknown> = { ssoConfigId }
    if (!scope.isSuperAdmin) {
      if (!scope.organizationId) {
        throw new ScimTokenError('Organization context is required', 403, { key: 'sso.errors.organizationRequired' })
      }
      where.organizationId = scope.organizationId
    }

    const tokens = await this.em.find(ScimToken, where, {
      orderBy: { createdAt: 'desc' },
    })

    return tokens.map((t) => ({
      id: t.id,
      ssoConfigId: t.ssoConfigId,
      name: t.name,
      tokenPrefix: t.tokenPrefix,
      isActive: t.isActive,
      createdBy: t.createdBy ?? null,
      createdAt: t.createdAt,
    }))
  }
}

const SCIM_TOKEN_ERROR_MARKER = Symbol.for('@open-mercato/sso/ScimTokenError')

export class ScimTokenError extends Error {
  readonly [SCIM_TOKEN_ERROR_MARKER] = true

  readonly translationKey?: string
  readonly translationParams?: SsoErrorTranslationParams

  constructor(
    message: string,
    public readonly statusCode: number,
    translation?: SsoErrorTranslation,
  ) {
    super(message)
    this.name = 'ScimTokenError'
    this.translationKey = translation?.key
    this.translationParams = translation?.params
  }
}

export function isScimTokenError(error: unknown): error is ScimTokenError {
  return error instanceof ScimTokenError || isBrandedSsoHttpError(error, SCIM_TOKEN_ERROR_MARKER, 'ScimTokenError')
}
