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
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { SsoConfig, SsoIdentity, SsoUserDeactivation, ScimProvisioningLog } from '../data/entities'
import { toScimUserResource, fromScimUserPayload, type ScimUserResource, type ScimUserPayload } from '../lib/scim-mapper'
import { coerceBoolean } from '../lib/scim-utils'
import { parseScimFilter, scimFilterToWhere } from '../lib/scim-filter'
import { buildListResponse } from '../lib/scim-response'
import type { ScimScope } from '../api/scim/context'
import type { ScimPatchOperation } from '../lib/scim-patch'
import { forbidden } from '@open-mercato/shared/lib/crud/errors'
import { getSharedApiKeyAuthCache } from '@open-mercato/shared/lib/auth/apiKeyAuthCache'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { hasEnabledModulesRegistry, isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import type { SsoAuthorizationService } from './ssoAuthorizationService'
import { isBrandedSsoHttpError } from '../lib/errors'
import type { SsoReportingLineSyncHook } from '../lib/reporting-line-sync-hook'
import {
  readScimManagerFromPatch,
  readScimManagerFromResource,
  type ScimManagerChange,
} from '../lib/scim-manager'

const managerLogger = createLogger('sso').child({ component: 'scim-manager' })
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const UNKNOWN_MANAGER_LOG_LIMIT = 1000
const loggedUnknownManagers = new Set<string>()

function logUnknownManagerOnce(scope: ScimScope, userId: string, managerRef: string): void {
  const key = [scope.tenantId ?? '-', scope.ssoConfigId, userId, managerRef].join(':')
  if (loggedUnknownManagers.has(key)) return
  if (loggedUnknownManagers.size >= UNKNOWN_MANAGER_LOG_LIMIT) loggedUnknownManagers.clear()
  loggedUnknownManagers.add(key)
  managerLogger.warn('SCIM manager is not provisioned yet; the existing reporting line is kept', {
    tenantId: scope.tenantId,
    ssoConfigId: scope.ssoConfigId,
    userId,
  })
}

const logger = createLogger('sso').child({ component: 'scim-service' })

type UserStatusChangeEvent = {
  id: string
  tenantId: string | null
  organizationId: string | null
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
    private reportingLineSync?: SsoReportingLineSyncHook,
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

    const managerChange = readScimManagerFromResource(payload)
    let userStatusEvent: UserStatusChangeEvent | null = null
    const outcome = await this.withConfigTransaction(scope, async (txEm, scope, authorization, onCommit) => {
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
    await this.syncScimManager(scope, outcome.resource.id, managerChange)
    return outcome
  }

  async getUser(scimId: string, scope: ScimScope, baseUrl: string): Promise<ScimUserResource> {
    return this.withConfigTransaction(scope, async (txEm, currentScope, authorization) => {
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
    return this.withConfigTransaction(scope, async (txEm, currentScope, authorization) => {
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
    const managerChange = readScimManagerFromPatch(operations)
    let userStatusEvent: UserStatusChangeEvent | null = null
    const resource = await this.withConfigTransaction(scope, async (txEm, scope, authorization, onCommit) => {
      const identity = await txEm.findOne(SsoIdentity, {
        id: scimId,
        ssoConfigId: scope.ssoConfigId,
        organizationId: scope.organizationId,
        deletedAt: null,
      })
      if (!identity) throw new ScimServiceError(404, 'User not found')

      const user = await findOneWithDecryption(
        txEm, User,
        { id: identity.userId, organizationId: scope.organizationId, deletedAt: null },
        {},
        { tenantId: scope.tenantId ?? '', organizationId: scope.organizationId },
      )
      if (!user) throw new ScimServiceError(404, 'User not found')

      const resolvedTenantId = await authorization.assertAccount(txEm, scope.config, user, scope.actorUserId ?? null)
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
        (!op.path && op.value && typeof op.value === 'object' && 'active' in (op.value as Record<string, unknown>)),
      )

      if (activeOp) {
        const activeValue = activeOp.path
          ? coerceBoolean(activeOp.value)
          : coerceBoolean((activeOp.value as Record<string, unknown>).active)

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
    await this.syncScimManager(scope, resource.id, managerChange)
    return resource
  }

  private async syncScimManager(scope: ScimScope, identityId: string, change: ScimManagerChange): Promise<void> {
    if (!change.present || !this.reportingLineSync || !scope.tenantId) return
    try {
      const em = this.em.fork()
      const identity = await em.findOne(SsoIdentity, {
        id: identityId,
        tenantId: scope.tenantId,
        ssoConfigId: scope.ssoConfigId,
        organizationId: scope.organizationId,
        deletedAt: null,
      })
      if (!identity) return
      if ('unreadable' in change) {
        managerLogger.warn('SCIM manager value is unreadable; the existing reporting line is kept', {
          tenantId: scope.tenantId,
          ssoConfigId: scope.ssoConfigId,
          userId: identity.userId,
        })
        return
      }
      let managerUserId: string | null = null
      if (change.ref) {
        const candidates: FilterQuery<SsoIdentity>[] = [{ externalId: change.ref }]
        if (UUID_PATTERN.test(change.ref)) candidates.unshift({ id: change.ref })
        const manager = await em.findOne(SsoIdentity, {
          tenantId: scope.tenantId,
          ssoConfigId: scope.ssoConfigId,
          organizationId: scope.organizationId,
          deletedAt: null,
          $or: candidates,
        })
        if (!manager) {
          logUnknownManagerOnce(scope, identity.userId, change.ref)
          return
        }
        managerUserId = manager.userId
      }
      await this.reportingLineSync.syncSsoManager({
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        userId: identity.userId,
        managerUserId,
        actorUserId: scope.actorUserId ?? null,
      })
    } catch (error) {
      managerLogger.error('SCIM manager mapping failed', { tenantId: scope.tenantId, ssoConfigId: scope.ssoConfigId, error })
      getTelemetryRuntime()?.reportError(error, { module: 'sso', code: 'sso.scim_manager_sync_failed' })
    }
  }

  async deleteUser(scimId: string, scope: ScimScope): Promise<void> {
    let userStatusEvent: UserStatusChangeEvent | null = null
    await this.withConfigTransaction(scope, async (txEm, scope, authorization, onCommit) => {
      const identity = await txEm.findOne(SsoIdentity, {
        id: scimId,
        ssoConfigId: scope.ssoConfigId,
        organizationId: scope.organizationId,
        deletedAt: null,
      })
      if (!identity) throw new ScimServiceError(404, 'User not found')

      const user = await findOneWithDecryption(
        txEm, User,
        { id: identity.userId, organizationId: scope.organizationId, deletedAt: null },
        {},
        { tenantId: scope.tenantId, organizationId: scope.organizationId },
      )
      if (!user) throw new ScimServiceError(404, 'User not found')
      const resolvedTenantId = await authorization.assertAccount(txEm, scope.config, user, scope.actorUserId ?? null)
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
    operation: (
      em: EntityManager,
      scope: ScimScope,
      authorization: SsoAuthorizationService,
      onCommit: (callback: () => void) => void,
    ) => Promise<Result>,
  ): Promise<Result> {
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
