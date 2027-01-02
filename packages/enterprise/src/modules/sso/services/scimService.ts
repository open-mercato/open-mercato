import { EntityManager, LockMode, type FilterQuery, type RequiredEntityData } from '@mikro-orm/postgresql'
import { LoginToken, User, Session } from '@open-mercato/core/modules/auth/data/entities'
import { emitAuthEvent } from '@open-mercato/core/modules/auth/events'
import { computeEmailHash, emailHashLookupValues } from '@open-mercato/core/modules/auth/lib/emailHash'
import { isReservedInternalEmail } from '@open-mercato/core/modules/auth/lib/reservedEmails'
import {
  lockAuthorizationUserRows,
  lockLateAuthorizationApiKeyRows,
} from '@open-mercato/core/modules/auth/lib/authorizationStateLocks'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { SsoConfig, SsoIdentity, SsoUserDeactivation, ScimProvisioningLog } from '../data/entities'
import { toScimUserResource, fromScimUserPayload, type ScimUserResource, type ScimUserPayload } from '../lib/scim-mapper'
import { coerceBoolean } from '../lib/scim-utils'
import { parseScimFilter, scimFilterToWhere } from '../lib/scim-filter'
import { buildListResponse } from '../lib/scim-response'
import type { ScimScope } from '../api/scim/context'
import type { ScimPatchOperation } from '../lib/scim-patch'
import { forbidden, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime, reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { getSharedApiKeyAuthCache } from '@open-mercato/shared/lib/auth/apiKeyAuthCache'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { hasEnabledModulesRegistry, isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import type { SsoAuthorizationService } from './ssoAuthorizationService'
import { isBrandedSsoHttpError } from '../lib/errors'

const logger = createLogger('sso').child({ component: 'scim' })
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

type ScimLogMeta = {
  operation: string
  resourceId?: string | null
  externalId?: string | null
}

type UserStatusChangeEvent = {
  id: string
  tenantId: string | null
  organizationId: string | null
}

function isDeactivationOnlyPatch(operations: ScimPatchOperation[]): boolean {
  if (!Array.isArray(operations) || operations.length === 0) return false
  for (const op of operations) {
    const normalizedOp = op.op.toLowerCase()
    if (normalizedOp !== 'replace' && normalizedOp !== 'add') return false
    if (op.path) {
      if (op.path.toLowerCase() !== 'active') return false
      if (coerceBoolean(op.value) !== false) return false
      continue
    }
    if (!op.value || typeof op.value !== 'object' || Array.isArray(op.value)) return false
    const entries = Object.entries(op.value as Record<string, unknown>)
    if (entries.length !== 1 || entries[0][0].toLowerCase() !== 'active') return false
    if (coerceBoolean(entries[0][1]) !== false) return false
  }
  return true
}

function extractRefusalErrorMessage(error: unknown): string {
  const raw = error instanceof Error && error.message.trim().length > 0
    ? error.message.trim()
    : 'Authorization denied'
  return raw.slice(0, 500)
}

function isForbiddenError(error: unknown): boolean {
  return (isCrudHttpError(error) && error.status === 403)
    || (isScimServiceError(error) && error.statusCode === 403)
}

async function isApiKeysModuleAvailable(em: EntityManager): Promise<boolean> {
  if (hasEnabledModulesRegistry()) return isModuleEnabled('api_keys')
  if (typeof em.getMetadata !== 'function') return true
  const metadata = em.getMetadata()
  if (typeof metadata?.find !== 'function') return true
  const { ApiKey } = await import('@open-mercato/core/modules/api_keys/data/entities')
  return Boolean(metadata.find(ApiKey))
}

export class ScimService {
  constructor(
    private em: EntityManager,
    private ssoAuthorizationService?: SsoAuthorizationService,
  ) {}

  async createUser(
    payload: Record<string, unknown>,
    scope: ScimScope,
    baseUrl: string,
  ): Promise<{ resource: ScimUserResource; status: number }> {
    const parsed = fromScimUserPayload(payload)
    const email = parsed.email ?? parsed.userName
    if (!email) {
      throw new ScimServiceError(400, 'userName or emails[0].value is required')
    }
    const emailCandidates = [parsed.email, parsed.userName].filter(
      (value): value is string => typeof value === 'string' && value.trim().length > 0,
    )
    if (emailCandidates.some((candidate) => isReservedInternalEmail(candidate, scope.tenantId ?? null))) {
      throw new ScimServiceError(400, 'This email address is reserved for internal system use')
    }

    let userStatusEvent: UserStatusChangeEvent | null = null
    const outcome = await this.withConfigTransaction(
      scope,
      { operation: 'CREATE', externalId: parsed.externalId ?? null },
      async (txEm, scope, authorization, onCommit) => {
      if (parsed.externalId) {
        const existingIdentity = await txEm.findOne(SsoIdentity, {
          ssoConfigId: scope.ssoConfigId,
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          externalId: parsed.externalId,
          deletedAt: null,
        })
        if (existingIdentity) {
          const existingUser = await findOneWithDecryption(
            txEm, User,
            { id: existingIdentity.userId, organizationId: scope.organizationId, deletedAt: null },
            {},
            { tenantId: scope.tenantId ?? '', organizationId: scope.organizationId },
          )
          if (existingUser) {
            const effectiveTenantId = existingUser.tenantId ?? scope.tenantId ?? null
            if (existingUser.kind && existingUser.kind !== 'human') {
              throw new ScimServiceError(400, 'Cannot provision or link a non-human system account via SCIM')
            }
            if (
              isReservedInternalEmail(existingUser.email, effectiveTenantId)
              || emailCandidates.some((candidate) => isReservedInternalEmail(candidate, effectiveTenantId))
            ) {
              throw new ScimServiceError(400, 'This email address is reserved for internal system use')
            }
            await authorization.assertAccount(txEm, scope.config, existingUser, scope.actorUserId ?? null)
            const deactivation = await txEm.findOne(SsoUserDeactivation, {
              userId: existingUser.id, ssoConfigId: scope.ssoConfigId,
            })
            await this.logTx(txEm, scope, 'CREATE', existingIdentity.id, parsed.externalId, 200)
            return {
              resource: toScimUserResource(existingUser, existingIdentity, baseUrl, deactivation),
              status: 200,
            }
          }
        }
      }

      const where: FilterQuery<User> = {
        organizationId: scope.organizationId,
        deletedAt: null,
        $or: [{ email }, { emailHash: { $in: emailHashLookupValues(email) } }],
      }
      const existingUser = await findOneWithDecryption(
        txEm, User,
        where,
        {},
        { tenantId: scope.tenantId ?? '', organizationId: scope.organizationId },
      )

      if (existingUser) {
        const effectiveTenantId = existingUser.tenantId ?? scope.tenantId ?? null
        if (existingUser.kind && existingUser.kind !== 'human') {
          throw new ScimServiceError(400, 'Cannot provision or link a non-human system account via SCIM')
        }
        if (
          isReservedInternalEmail(existingUser.email, effectiveTenantId)
          || emailCandidates.some((candidate) => isReservedInternalEmail(candidate, effectiveTenantId))
        ) {
          throw new ScimServiceError(400, 'This email address is reserved for internal system use')
        }
        const resolvedTenantId = await authorization.assertAccount(txEm, scope.config, existingUser, scope.actorUserId ?? null)
        const existingLink = await txEm.findOne(SsoIdentity, {
          ssoConfigId: scope.ssoConfigId,
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          userId: existingUser.id,
          deletedAt: null,
        })
        if (existingLink) {
          throw new ScimServiceError(409, `User with email ${email} is already linked to this SSO configuration`)
        }

        const now = new Date()
        const identity = txEm.create(SsoIdentity, {
          tenantId: scope.tenantId ?? null,
          organizationId: scope.organizationId,
          ssoConfigId: scope.ssoConfigId,
          userId: existingUser.id,
          idpSubject: parsed.externalId ?? email,
          idpEmail: email,
          idpName: buildDisplayName(parsed),
          idpGroups: [],
          externalId: parsed.externalId ?? null,
          provisioningMethod: 'scim',
          createdAt: now,
          updatedAt: now,
        } as RequiredEntityData<SsoIdentity>)
        await txEm.persist(identity).flush()

        const deactivation = parsed.active === false
          ? await this.createDeactivationTx(txEm, existingUser.id, scope, resolvedTenantId, onCommit)
          : null
        if (deactivation) {
          userStatusEvent = {
            id: existingUser.id,
            tenantId: existingUser.tenantId ?? scope.tenantId ?? resolvedTenantId ?? null,
            organizationId: existingUser.organizationId ?? scope.organizationId,
          }
        }

        await this.logTx(txEm, scope, 'CREATE', identity.id, parsed.externalId, 201)
        return {
          resource: toScimUserResource(existingUser, identity, baseUrl, deactivation),
          status: 201,
        }
      }

      const tenantId = await authorization.assertConfiguration(txEm, scope.config, undefined, scope.actorUserId ?? null)
      if (emailCandidates.some((candidate) => isReservedInternalEmail(candidate, tenantId))) {
        throw new ScimServiceError(400, 'This email address is reserved for internal system use')
      }
      const user = txEm.create(User, {
        tenantId,
        organizationId: scope.organizationId,
        email,
        emailHash: computeEmailHash(email),
        name: buildDisplayName(parsed) ?? undefined,
        passwordHash: null,
        isConfirmed: true,
        createdAt: new Date(),
      })
      await txEm.persist(user).flush()

      const now = new Date()
      const identity = txEm.create(SsoIdentity, {
        tenantId: scope.tenantId ?? null,
        organizationId: scope.organizationId,
        ssoConfigId: scope.ssoConfigId,
        userId: user.id,
        idpSubject: parsed.externalId ?? email,
        idpEmail: email,
        idpName: buildDisplayName(parsed),
        idpGroups: [],
        externalId: parsed.externalId ?? null,
        provisioningMethod: 'scim',
        createdAt: now,
        updatedAt: now,
      } as RequiredEntityData<SsoIdentity>)
      await txEm.persist(identity).flush()

      const deactivation = parsed.active === false
        ? await this.createDeactivationTx(txEm, user.id, scope, tenantId, onCommit)
        : null
      if (deactivation) {
        userStatusEvent = {
          id: user.id,
          tenantId: user.tenantId ?? tenantId ?? scope.tenantId ?? null,
          organizationId: user.organizationId ?? scope.organizationId,
        }
      }

      await this.logTx(txEm, scope, 'CREATE', identity.id, parsed.externalId, 201)
      return {
        resource: toScimUserResource(user, identity, baseUrl, deactivation),
        status: 201,
      }
    })
    await this.emitUserStatusUpdated(userStatusEvent)
    return outcome
  }

  async getUser(scimId: string, scope: ScimScope, baseUrl: string): Promise<ScimUserResource> {
    return this.withConfigTransaction(
      scope,
      { operation: 'GET', resourceId: scimId },
      async (txEm, currentScope, authorization) => {
      const tenantId = await authorization.assertConfiguration(txEm, currentScope.config, undefined, currentScope.actorUserId ?? null)
      const identity = await txEm.findOne(SsoIdentity, {
        id: scimId,
        ssoConfigId: scope.ssoConfigId,
        organizationId: scope.organizationId,
        deletedAt: null,
      })
      if (!identity) throw new ScimServiceError(404, 'User not found')

      const user = await findOneWithDecryption(
        txEm, User,
        { id: identity.userId, tenantId, organizationId: currentScope.organizationId, deletedAt: null },
        {},
        { tenantId, organizationId: currentScope.organizationId },
      )
      if (!user) throw new ScimServiceError(404, 'User not found')

      const deactivation = await txEm.findOne(SsoUserDeactivation, {
        userId: user.id, ssoConfigId: scope.ssoConfigId,
      })

      return toScimUserResource(user, identity, baseUrl, deactivation)
    })
  }

  async listUsers(
    filter: string | null,
    startIndex: number,
    count: number,
    scope: ScimScope,
    baseUrl: string,
  ): Promise<Record<string, unknown>> {
    return this.withConfigTransaction(
      scope,
      { operation: 'LIST' },
      async (txEm, currentScope, authorization) => {
      const tenantId = await authorization.assertConfiguration(txEm, currentScope.config, undefined, currentScope.actorUserId ?? null)
      const conditions = parseScimFilter(filter)
      const where = scimFilterToWhere(conditions, scope.ssoConfigId, scope.organizationId)

      const offset = Math.max(0, startIndex - 1)
      const [identities, total] = await txEm.findAndCount(SsoIdentity, where, {
        orderBy: { createdAt: 'asc' },
        limit: count,
        offset,
      })

      const userIds = identities.map((i) => i.userId)

      const users = userIds.length > 0
        ? await findWithDecryption(
            txEm, User,
            { id: { $in: userIds }, tenantId, organizationId: currentScope.organizationId, deletedAt: null },
            {},
            { tenantId, organizationId: currentScope.organizationId },
          )
        : []
      const userMap = new Map(users.map((u) => [u.id, u]))

      const deactivations = userIds.length > 0
        ? await txEm.find(SsoUserDeactivation, {
            userId: { $in: userIds }, ssoConfigId: scope.ssoConfigId,
          })
        : []
      const deactivationMap = new Map(deactivations.map((d) => [d.userId, d]))

      const resources: ScimUserResource[] = []
      for (const identity of identities) {
        const user = userMap.get(identity.userId)
        if (!user) continue

        const deactivation = deactivationMap.get(user.id) ?? null
        resources.push(toScimUserResource(user, identity, baseUrl, deactivation))
      }

      return buildListResponse(resources, total, startIndex, resources.length)
    })
  }

  async patchUser(
    scimId: string,
    operations: ScimPatchOperation[],
    scope: ScimScope,
    baseUrl: string,
  ): Promise<ScimUserResource> {
    const logMeta: ScimLogMeta = { operation: 'PATCH', resourceId: scimId }
    const deactivationOnly = isDeactivationOnlyPatch(operations)
    let userStatusEvent: UserStatusChangeEvent | null = null
    const resource = await this.withConfigTransaction(scope, logMeta, async (txEm, scope, authorization, onCommit) => {
      const identity = await txEm.findOne(SsoIdentity, {
        id: scimId,
        ssoConfigId: scope.ssoConfigId,
        organizationId: scope.organizationId,
        deletedAt: null,
      })
      if (!identity) throw new ScimServiceError(404, 'User not found')
      logMeta.externalId = identity.externalId ?? null

      const user = await findOneWithDecryption(
        txEm, User,
        { id: identity.userId, organizationId: scope.organizationId, deletedAt: null },
        {},
        { tenantId: scope.tenantId ?? '', organizationId: scope.organizationId },
      )
      if (!user) throw new ScimServiceError(404, 'User not found')

      const resolvedTenantId = deactivationOnly && typeof authorization.assertDeprovisionAccount === 'function'
        ? await authorization.assertDeprovisionAccount(txEm, scope.config, user, scope.actorUserId ?? null)
        : await authorization.assertAccount(txEm, scope.config, user, scope.actorUserId ?? null)
      const effectiveTenantId = scope.tenantId ?? user.tenantId ?? null
      if (user.kind && user.kind !== 'human') {
        throw new ScimServiceError(400, 'Cannot provision or link a non-human system account via SCIM')
      }
      if (isReservedInternalEmail(user.email, effectiveTenantId)) {
        throw new ScimServiceError(400, 'This email address is reserved for internal system use')
      }

      for (const op of operations) {
        const normalizedOp = op.op.toLowerCase()
        if (normalizedOp === 'replace' || normalizedOp === 'add') {
          this.applyPatchValue(user, identity, op.path, op.value, effectiveTenantId)
        }
        if (normalizedOp === 'remove' && op.path) {
          this.applyPatchValue(user, identity, op.path, null, effectiveTenantId)
        }
      }

      await txEm.flush()

      const activeOp = operations.find((op) =>
        op.path?.toLowerCase() === 'active' ||
        (!op.path && op.value && typeof op.value === 'object' && Object.keys(op.value).some((key) => key.toLowerCase() === 'active')),
      )

      if (activeOp) {
        const activeValue = activeOp.path
          ? coerceBoolean(activeOp.value)
          : coerceBoolean(Object.entries(activeOp.value as Record<string, unknown>).find(([key]) => key.toLowerCase() === 'active')?.[1])

        if (activeValue === false) {
          await this.deactivateUserInTransaction(txEm, user.id, scope, resolvedTenantId, onCommit)
          userStatusEvent = {
            id: user.id,
            tenantId: effectiveTenantId ?? resolvedTenantId,
            organizationId: user.organizationId ?? scope.organizationId,
          }
        } else if (activeValue === true) {
          const reactivated = await this.reactivateUserInTransaction(txEm, user.id, scope)
          if (reactivated) {
            userStatusEvent = {
              id: user.id,
              tenantId: effectiveTenantId ?? resolvedTenantId,
              organizationId: user.organizationId ?? scope.organizationId,
            }
          }
        }
      }

      await txEm.flush()

      const deactivation = await txEm.findOne(SsoUserDeactivation, {
        userId: user.id, ssoConfigId: scope.ssoConfigId,
      })

      await this.logTx(txEm, scope, 'PATCH', identity.id, identity.externalId, 200)
      return toScimUserResource(user, identity, baseUrl, deactivation)
    })
    await this.emitUserStatusUpdated(userStatusEvent)
    return resource
  }

  async deleteUser(scimId: string, scope: ScimScope): Promise<void> {
    const logMeta: ScimLogMeta = { operation: 'DELETE', resourceId: scimId }
    let userStatusEvent: UserStatusChangeEvent | null = null
    await this.withConfigTransaction(scope, logMeta, async (txEm, scope, authorization, onCommit) => {
      const identity = await txEm.findOne(SsoIdentity, {
        id: scimId,
        ssoConfigId: scope.ssoConfigId,
        organizationId: scope.organizationId,
        deletedAt: null,
      })
      if (!identity) throw new ScimServiceError(404, 'User not found')
      logMeta.externalId = identity.externalId ?? null

      const user = await findOneWithDecryption(
        txEm, User,
        { id: identity.userId, organizationId: scope.organizationId, deletedAt: null },
        {},
        { tenantId: scope.tenantId, organizationId: scope.organizationId },
      )
      if (!user) throw new ScimServiceError(404, 'User not found')
      const resolvedTenantId = typeof authorization.assertDeprovisionAccount === 'function'
        ? await authorization.assertDeprovisionAccount(txEm, scope.config, user, scope.actorUserId ?? null)
        : await authorization.assertAccount(txEm, scope.config, user, scope.actorUserId ?? null)
      await this.deactivateUserInTransaction(txEm, identity.userId, scope, resolvedTenantId, onCommit)
      userStatusEvent = {
        id: identity.userId,
        tenantId: user.tenantId ?? scope.tenantId ?? resolvedTenantId ?? null,
        organizationId: user.organizationId ?? scope.organizationId,
      }
      await this.logTx(txEm, scope, 'DELETE', identity.id, identity.externalId, 204)
    })
    await this.emitUserStatusUpdated(userStatusEvent)
  }

  private async withConfigTransaction<Result>(
    scope: ScimScope,
    logMeta: ScimLogMeta,
    operation: (
      em: EntityManager,
      scope: ScimScope,
      authorization: SsoAuthorizationService,
      onCommit: (callback: () => void) => void,
    ) => Promise<Result>,
  ): Promise<Result> {
    try {
      const authorization = this.ssoAuthorizationService
      if (!authorization || !scope.actorUserId) {
        const { translate } = await resolveTranslations()
        throw forbidden(translate('sso.errors.authorizationDenied'))
      }
      const afterCommitCallbacks: Array<() => void> = []
      const result = await this.em.transactional(async (txEm) => {
        const config = await findOneWithDecryption(
          txEm, SsoConfig,
          {
            id: scope.ssoConfigId,
            organizationId: scope.organizationId,
            tenantId: scope.tenantId,
            isActive: true,
            deletedAt: null,
          },
          { refresh: true, lockMode: LockMode.PESSIMISTIC_WRITE },
          { tenantId: scope.tenantId, organizationId: scope.organizationId },
        )
        if (!config || config.jitEnabled) {
          const { translate } = await resolveTranslations()
          throw forbidden(translate('sso.errors.authorizationDenied'))
        }
        return operation(txEm, { ...scope, config }, authorization, (callback) => {
          afterCommitCallbacks.push(callback)
        })
      })
      for (const callback of afterCommitCallbacks) {
        callback()
      }
      return result
    } catch (error) {
      if (isForbiddenError(error)) {
        await this.logRefusalBestEffort(scope, logMeta, error)
      }
      throw error
    }
  }

  private async logRefusalBestEffort(
    scope: ScimScope,
    logMeta: ScimLogMeta,
    error: unknown,
  ): Promise<void> {
    const resourceId = typeof logMeta.resourceId === 'string' && UUID_PATTERN.test(logMeta.resourceId)
      ? logMeta.resourceId
      : null
    const errorMessage = extractRefusalErrorMessage(error)
    logger.warn('SCIM request refused with 403', {
      operation: logMeta.operation,
      ssoConfigId: scope.ssoConfigId,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId ?? null,
      resourceId,
    })
    if (typeof this.em.fork !== 'function') return
    try {
      // Fork an independent EntityManager so the 403 audit row commits outside the rolled-back transaction.
      const logEm = this.em.fork()
      const entry = logEm.create(ScimProvisioningLog, {
        tenantId: scope.tenantId ?? null,
        organizationId: scope.organizationId,
        ssoConfigId: scope.ssoConfigId,
        operation: logMeta.operation,
        resourceType: 'User',
        resourceId,
        scimExternalId: logMeta.externalId ?? null,
        responseStatus: 403,
        errorMessage,
      } as RequiredEntityData<ScimProvisioningLog>)
      await logEm.persist(entry).flush()
    } catch (logError) {
      logger.warn('Failed to persist SCIM 403 provisioning log entry', {
        operation: logMeta.operation,
        ssoConfigId: scope.ssoConfigId,
        organizationId: scope.organizationId,
        err: logError,
      })
      reportTelemetryError(logError, {
        module: 'sso',
        code: 'sso.scim_refusal_log_failed',
      })
    }
  }

  private applyPatchValue(
    user: User,
    identity: SsoIdentity,
    path: string | undefined,
    value: unknown,
    tenantId: string | null,
  ): void {
    if (!path) {
      // No path means value is an object with attribute keys
      if (value && typeof value === 'object') {
        const obj = value as Record<string, unknown>
        for (const [key, val] of Object.entries(obj)) {
          this.applyPatchValue(user, identity, key, val, tenantId)
        }
      }
      return
    }

    const normalizedPath = path.toLowerCase()
    if (normalizedPath === 'emails' || normalizedPath.startsWith('emails[') || normalizedPath.startsWith('emails.')) {
      const emailValues: string[] = []
      if (typeof value === 'string') {
        emailValues.push(value)
      } else if (Array.isArray(value)) {
        for (const entry of value) {
          if (typeof entry === 'string') emailValues.push(entry)
          else if (entry && typeof entry === 'object' && typeof (entry as { value?: unknown }).value === 'string') {
            emailValues.push((entry as { value: string }).value)
          }
        }
      } else if (value && typeof value === 'object' && typeof (value as { value?: unknown }).value === 'string') {
        emailValues.push((value as { value: string }).value)
      }
      if (emailValues.some((addr) => isReservedInternalEmail(addr, tenantId))) {
        throw new ScimServiceError(400, 'This email address is reserved for internal system use')
      }
      return
    }

    switch (normalizedPath) {
      case 'displayname':
        user.name = (value as string) || undefined
        identity.idpName = (value as string) ?? null
        break
      case 'name.givenname': {
        const currentParts = (user.name ?? '').split(' ')
        currentParts[0] = (value as string) ?? ''
        user.name = currentParts.join(' ').trim() || undefined
        break
      }
      case 'name.familyname': {
        const currentParts = (user.name ?? '').split(' ')
        const given = currentParts[0] ?? ''
        user.name = value ? `${given} ${value}`.trim() : given || undefined
        break
      }
      case 'username':
        if (typeof value === 'string' && isReservedInternalEmail(value, tenantId)) {
          throw new ScimServiceError(400, 'This email address is reserved for internal system use')
        }
        identity.idpEmail = (value as string) ?? identity.idpEmail
        break
      case 'externalid':
        identity.externalId = (value as string) ?? null
        break
      case 'active':
        // Handled separately via deactivation logic
        break
    }
  }

  private async deactivateUserInTransaction(
    txEm: EntityManager,
    userId: string,
    scope: ScimScope,
    resolvedTenantId: string | null,
    onCommit: (callback: () => void) => void,
  ): Promise<SsoUserDeactivation> {
    await lockAuthorizationUserRows(txEm, [userId])
    let deactivation = await findOneWithDecryption(
      txEm, SsoUserDeactivation,
      { userId, ssoConfigId: scope.ssoConfigId, organizationId: scope.organizationId, tenantId: scope.tenantId ?? null },
      { refresh: true },
      { tenantId: scope.tenantId ?? null, organizationId: scope.organizationId },
    )
    if (deactivation) {
      deactivation.deactivatedAt = new Date()
      deactivation.reactivatedAt = null
    } else {
      deactivation = txEm.create(SsoUserDeactivation, {
        tenantId: scope.tenantId ?? null,
        organizationId: scope.organizationId,
        userId,
        ssoConfigId: scope.ssoConfigId,
        deactivatedAt: new Date(),
      } as RequiredEntityData<SsoUserDeactivation>)
      txEm.persist(deactivation)
    }
    await this.setUserActiveInTransaction(txEm, userId, scope, false)
    const sessionWhere: FilterQuery<Session> = { user: userId }
    await txEm.nativeDelete(Session, sessionWhere)
    await txEm.nativeDelete(LoginToken, { user: userId, usedAt: null })
    const apiKeyTenantId = resolvedTenantId ?? scope.tenantId ?? null
    if (apiKeyTenantId && await isApiKeysModuleAvailable(txEm)) {
      const { deleteSessionApiKeysForUser } = await import('@open-mercato/core/modules/api_keys/lib/privacy')
      const erased = await deleteSessionApiKeysForUser(
        txEm,
        { tenantId: apiKeyTenantId },
        userId,
        {
          lockIdsBeforeDelete: (ids) => lockLateAuthorizationApiKeyRows(txEm, ids),
        },
      )
      const deletedKeyIds = (erased.deletedRefs ?? []).map((ref) => ref.recordId)
      if (deletedKeyIds.length > 0) {
        onCommit(() => {
          const apiKeyCache = getSharedApiKeyAuthCache()
          for (const keyId of deletedKeyIds) {
            apiKeyCache.invalidateByKeyId(keyId)
          }
        })
      }
    }
    return deactivation
  }

  private async reactivateUserInTransaction(txEm: EntityManager, userId: string, scope: ScimScope): Promise<boolean> {
    await lockAuthorizationUserRows(txEm, [userId])
    const deactivation = await findOneWithDecryption(
      txEm, SsoUserDeactivation,
      { userId, ssoConfigId: scope.ssoConfigId, organizationId: scope.organizationId, tenantId: scope.tenantId ?? null },
      { refresh: true },
      { tenantId: scope.tenantId ?? null, organizationId: scope.organizationId },
    )
    if (deactivation && !deactivation.reactivatedAt) {
      deactivation.reactivatedAt = new Date()
      // Only restore the account flag when this SCIM deactivation was the last open one, so a
      // reactivation never re-enables a user another identity provider still keeps deactivated.
      const otherOpenDeactivations = await txEm.count(SsoUserDeactivation, {
        userId,
        reactivatedAt: null,
        id: { $ne: deactivation.id },
      })
      if (otherOpenDeactivations === 0) {
        return this.setUserActiveInTransaction(txEm, userId, scope, true)
      }
    }
    return false
  }

  /**
   * Mirror SCIM `active` onto the user's account flag (`isConfirmed`, the "Active" switch on the
   * user form) so every platform check that honours it — notification recipients, e-mail and push
   * delivery, session eligibility — treats an IdP-deactivated user like a manually deactivated one.
   */
  private async setUserActiveInTransaction(
    txEm: EntityManager,
    userId: string,
    scope: ScimScope,
    active: boolean,
  ): Promise<boolean> {
    const user = await findOneWithDecryption(
      txEm, User,
      {
        id: userId,
        organizationId: scope.organizationId,
        ...(scope.tenantId ? { tenantId: scope.tenantId } : {}),
        deletedAt: null,
      },
      {},
      { tenantId: scope.tenantId ?? null, organizationId: scope.organizationId },
    )
    if (user && user.isConfirmed !== active) {
      user.isConfirmed = active
      return true
    }
    return false
  }

  private async emitUserStatusUpdated(event: UserStatusChangeEvent | null): Promise<void> {
    if (!event?.id || !event.tenantId) return
    try {
      await emitAuthEvent(
        'auth.user.updated',
        {
          id: event.id,
          tenantId: event.tenantId,
          organizationId: event.organizationId,
        },
        {
          persistent: true,
          tenantId: event.tenantId,
          organizationId: event.organizationId,
        },
      )
    } catch (err) {
      logger.warn('Failed to emit auth.user.updated after SCIM status change', {
        userId: event.id,
        err,
      })
      try {
        getTelemetryRuntime()?.reportError(err, {
          module: 'sso',
          code: 'sso.scim_user_status_event_failed',
          attributes: { userId: event.id },
        })
      } catch {
        logger.warn('Could not report SCIM auth.user.updated emit failure', { userId: event.id })
      }
    }
  }

  private async createDeactivationTx(
    txEm: EntityManager,
    userId: string,
    scope: ScimScope,
    resolvedTenantId: string | null,
    onCommit: (callback: () => void) => void,
  ): Promise<SsoUserDeactivation> {
    return this.deactivateUserInTransaction(txEm, userId, scope, resolvedTenantId, onCommit)
  }

  private async logTx(
    txEm: EntityManager,
    scope: ScimScope,
    operation: string,
    resourceId: string | null | undefined,
    externalId: string | null | undefined,
    responseStatus: number,
  ): Promise<void> {
    const entry = txEm.create(ScimProvisioningLog, {
      tenantId: scope.tenantId ?? null,
      organizationId: scope.organizationId,
      ssoConfigId: scope.ssoConfigId,
      operation,
      resourceType: 'User',
      resourceId: resourceId ?? null,
      scimExternalId: externalId ?? null,
      responseStatus,
    } as RequiredEntityData<ScimProvisioningLog>)
    await txEm.persist(entry).flush()
  }
}

function buildDisplayName(parsed: ScimUserPayload): string | null {
  if (parsed.displayName) return parsed.displayName
  const parts = [parsed.givenName, parsed.familyName].filter(Boolean)
  return parts.length > 0 ? parts.join(' ') : null
}

const SCIM_SERVICE_ERROR_MARKER = Symbol.for('@open-mercato/sso/ScimServiceError')

export class ScimServiceError extends Error {
  readonly [SCIM_SERVICE_ERROR_MARKER] = true

  constructor(
    public readonly statusCode: number,
    message: string,
  ) {
    super(message)
    this.name = 'ScimServiceError'
  }
}

export function isScimServiceError(error: unknown): error is ScimServiceError {
  return error instanceof ScimServiceError || isBrandedSsoHttpError(error, SCIM_SERVICE_ERROR_MARKER, 'ScimServiceError')
}
