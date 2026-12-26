import { EntityManager, type FilterQuery, type RequiredEntityData } from '@mikro-orm/postgresql'
import { User, Session } from '@open-mercato/core/modules/auth/data/entities'
import { ApiKey } from '@open-mercato/core/modules/api_keys/data/entities'
import { computeEmailHash } from '@open-mercato/core/modules/auth/lib/emailHash'
import { lockAuthorizationUserRows } from '@open-mercato/core/modules/auth/lib/authorizationStateLocks'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { SsoIdentity, SsoUserDeactivation, ScimProvisioningLog } from '../data/entities'
import { toScimUserResource, fromScimUserPayload, type ScimUserResource, type ScimUserPayload } from '../lib/scim-mapper'
import { coerceBoolean } from '../lib/scim-utils'
import { parseScimFilter, scimFilterToWhere } from '../lib/scim-filter'
import { buildListResponse } from '../lib/scim-response'
import type { ScimScope } from '../api/scim/context'
import type { ScimPatchOperation } from '../lib/scim-patch'

export class ScimService {
  constructor(private em: EntityManager) {}

  async createUser(
    payload: Record<string, unknown>,
    scope: ScimScope,
    baseUrl: string,
  ): Promise<{ resource: ScimUserResource; status: number }> {
    return this.em.transactional((txEm) => this.createUserInTransaction(txEm, payload, scope, baseUrl))
  }

  private async createUserInTransaction(
    txEm: EntityManager,
    payload: Record<string, unknown>,
    scope: ScimScope,
    baseUrl: string,
  ): Promise<{ resource: ScimUserResource; status: number }> {
    const parsed = fromScimUserPayload(payload)
    const email = parsed.email ?? parsed.userName
    if (!email) {
      throw new ScimServiceError(400, 'userName or emails[0].value is required')
    }

    // Idempotency: if externalId already exists for this config, return existing
    if (parsed.externalId) {
      const existingIdentity = await findOneWithDecryption(txEm, SsoIdentity, {
        ssoConfigId: scope.ssoConfigId,
        externalId: parsed.externalId,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId ?? null,
        deletedAt: null,
      }, {}, { tenantId: scope.tenantId ?? null, organizationId: scope.organizationId })
      if (existingIdentity) {
        const existingUser = await findOneWithDecryption(
          txEm, User,
          { id: existingIdentity.userId, organizationId: scope.organizationId, ...(scope.tenantId ? { tenantId: scope.tenantId } : {}), deletedAt: null },
          {},
          { tenantId: scope.tenantId ?? '', organizationId: scope.organizationId },
        )
        if (existingUser) {
          const deactivation = parsed.active === false
            ? await this.createDeactivationTx(txEm, existingUser.id, scope)
            : await findOneWithDecryption(txEm, SsoUserDeactivation, {
              userId: existingUser.id, ssoConfigId: scope.ssoConfigId,
              tenantId: scope.tenantId ?? null, organizationId: scope.organizationId,
            }, {}, { tenantId: scope.tenantId ?? null, organizationId: scope.organizationId })
          await this.logTx(txEm, scope, 'CREATE', existingIdentity.id, parsed.externalId, 200)
          return {
            resource: toScimUserResource(existingUser, existingIdentity, baseUrl, deactivation),
            status: 200,
          }
        }
      }
    }

    // Check if user already exists by email
    const emailHash = computeEmailHash(email)
    const where: FilterQuery<User> = {
      organizationId: scope.organizationId,
      ...(scope.tenantId ? { tenantId: scope.tenantId } : {}),
      deletedAt: null,
      $or: [{ email }, { emailHash }],
    }
    const existingUser = await findOneWithDecryption(
      txEm, User,
      where,
      {},
      { tenantId: scope.tenantId ?? '', organizationId: scope.organizationId },
    )

    if (existingUser) {
      // Check if already linked to this SSO config
      const existingLink = await findOneWithDecryption(txEm, SsoIdentity, {
        ssoConfigId: scope.ssoConfigId,
        userId: existingUser.id,
        tenantId: scope.tenantId ?? null, organizationId: scope.organizationId,
        deletedAt: null,
      }, {}, { tenantId: scope.tenantId ?? null, organizationId: scope.organizationId })
      if (existingLink) {
        if (parsed.active === false) {
          const deactivation = await this.createDeactivationTx(txEm, existingUser.id, scope)
          await this.logTx(txEm, scope, 'CREATE', existingLink.id, parsed.externalId, 200)
          return { resource: toScimUserResource(existingUser, existingLink, baseUrl, deactivation), status: 200 }
        }
        throw new ScimServiceError(409, `User with email ${email} is already linked to this SSO configuration`)
      }

      // Auto-link: create SsoIdentity for existing user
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
        ? await this.createDeactivationTx(txEm, existingUser.id, scope)
        : null

      await this.logTx(txEm, scope, 'CREATE', identity.id, parsed.externalId, 201)
      return {
        resource: toScimUserResource(existingUser, identity, baseUrl, deactivation),
        status: 201,
      }
    }

    // Create new user + identity
    const user = txEm.create(User, {
      tenantId: scope.tenantId ?? null,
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
      ? await this.createDeactivationTx(txEm, user.id, scope)
      : null

    await this.logTx(txEm, scope, 'CREATE', identity.id, parsed.externalId, 201)
    return {
      resource: toScimUserResource(user, identity, baseUrl, deactivation),
      status: 201,
    }
  }

  async getUser(scimId: string, scope: ScimScope, baseUrl: string): Promise<ScimUserResource> {
    const identity = await this.em.findOne(SsoIdentity, {
      id: scimId,
      ssoConfigId: scope.ssoConfigId,
      organizationId: scope.organizationId,
      deletedAt: null,
    })
    if (!identity) throw new ScimServiceError(404, 'User not found')

    const user = await findOneWithDecryption(
      this.em, User,
      { id: identity.userId, deletedAt: null },
      {},
      { tenantId: scope.tenantId ?? '', organizationId: scope.organizationId },
    )
    if (!user) throw new ScimServiceError(404, 'User not found')

    const deactivation = await this.em.findOne(SsoUserDeactivation, {
      userId: user.id, ssoConfigId: scope.ssoConfigId,
    })

    return toScimUserResource(user, identity, baseUrl, deactivation)
  }

  async listUsers(
    filter: string | null,
    startIndex: number,
    count: number,
    scope: ScimScope,
    baseUrl: string,
  ): Promise<Record<string, unknown>> {
    const conditions = parseScimFilter(filter)
    const where = scimFilterToWhere(conditions, scope.ssoConfigId, scope.organizationId)

    const offset = Math.max(0, startIndex - 1)
    const [identities, total] = await this.em.findAndCount(SsoIdentity, where, {
      orderBy: { createdAt: 'asc' },
      limit: count,
      offset,
    })

    const userIds = identities.map((i) => i.userId)

    const users = userIds.length > 0
      ? await findWithDecryption(
          this.em, User,
          { id: { $in: userIds }, deletedAt: null },
          {},
          { tenantId: scope.tenantId ?? '', organizationId: scope.organizationId },
        )
      : []
    const userMap = new Map(users.map((u) => [u.id, u]))

    const deactivations = userIds.length > 0
      ? await this.em.find(SsoUserDeactivation, {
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
  }

  async patchUser(
    scimId: string,
    operations: ScimPatchOperation[],
    scope: ScimScope,
    baseUrl: string,
  ): Promise<ScimUserResource> {
    const identity = await this.em.findOne(SsoIdentity, {
      id: scimId,
      ssoConfigId: scope.ssoConfigId,
      organizationId: scope.organizationId,
      deletedAt: null,
    })
    if (!identity) throw new ScimServiceError(404, 'User not found')

    const user = await findOneWithDecryption(
      this.em, User,
      { id: identity.userId, deletedAt: null },
      {},
      { tenantId: scope.tenantId ?? '', organizationId: scope.organizationId },
    )
    if (!user) throw new ScimServiceError(404, 'User not found')

    for (const op of operations) {
      const normalizedOp = op.op.toLowerCase()
      if (normalizedOp === 'replace' || normalizedOp === 'add') {
        this.applyPatchValue(user, identity, op.path, op.value)
      }
      // 'remove' operations on optional fields — set to null
      if (normalizedOp === 'remove' && op.path) {
        this.applyPatchValue(user, identity, op.path, null)
      }
    }

    // Handle active status changes
    const activeOp = operations.find((op) =>
      op.path?.toLowerCase() === 'active' ||
      (!op.path && op.value && typeof op.value === 'object' && 'active' in (op.value as Record<string, unknown>)),
    )

    if (activeOp) {
      const activeValue = activeOp.path
        ? coerceBoolean(activeOp.value)
        : coerceBoolean((activeOp.value as Record<string, unknown>).active)

      if (activeValue === false) {
        await this.deactivateUser(user.id, scope)
      } else if (activeValue === true) {
        await this.reactivateUser(user.id, scope)
      }
    }

    await this.em.flush()

    const deactivation = await this.em.findOne(SsoUserDeactivation, {
      userId: user.id, ssoConfigId: scope.ssoConfigId,
    })

    await this.log(scope, 'PATCH', identity.id, identity.externalId, 200)
    return toScimUserResource(user, identity, baseUrl, deactivation)
  }

  async deleteUser(scimId: string, scope: ScimScope): Promise<void> {
    const identity = await this.em.findOne(SsoIdentity, {
      id: scimId,
      ssoConfigId: scope.ssoConfigId,
      organizationId: scope.organizationId,
      deletedAt: null,
    })
    if (!identity) throw new ScimServiceError(404, 'User not found')

    await this.deactivateUser(identity.userId, scope)
    await this.log(scope, 'DELETE', identity.id, identity.externalId, 204)
  }

  private applyPatchValue(
    user: User,
    identity: SsoIdentity,
    path: string | undefined,
    value: unknown,
  ): void {
    if (!path) {
      // No path means value is an object with attribute keys
      if (value && typeof value === 'object') {
        const obj = value as Record<string, unknown>
        for (const [key, val] of Object.entries(obj)) {
          this.applyPatchValue(user, identity, key, val)
        }
      }
      return
    }

    const normalizedPath = path.toLowerCase()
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

  private async deactivateUser(userId: string, scope: ScimScope): Promise<SsoUserDeactivation> {
    return this.em.transactional((txEm) => this.deactivateUserInTransaction(txEm, userId, scope))
  }

  private async deactivateUserInTransaction(
    txEm: EntityManager,
    userId: string,
    scope: ScimScope,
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
    const user = await findOneWithDecryption(txEm, User, {
      id: userId, organizationId: scope.organizationId,
      ...(scope.tenantId ? { tenantId: scope.tenantId } : {}),
    }, { fields: ['id', 'tenantId'], refresh: true }, { tenantId: scope.tenantId, organizationId: scope.organizationId })
    await txEm.nativeUpdate(ApiKey, {
      sessionUserId: userId,
      tenantId: user?.tenantId ?? scope.tenantId ?? null,
      organizationId: scope.organizationId,
      deletedAt: null,
    }, { deletedAt: new Date() })
    return deactivation
  }

<<<<<<< HEAD
  private async reactivateUser(userId: string, scope: ScimScope): Promise<void> {
    await this.em.transactional(async (txEm) => {
      await lockAuthorizationUserRows(txEm, [userId])
      const deactivation = await findOneWithDecryption(
        txEm, SsoUserDeactivation,
        { userId, ssoConfigId: scope.ssoConfigId, organizationId: scope.organizationId, tenantId: scope.tenantId ?? null },
        { refresh: true },
        { tenantId: scope.tenantId ?? null, organizationId: scope.organizationId },
      )
      if (deactivation && !deactivation.reactivatedAt) {
        deactivation.reactivatedAt = new Date()
      }
    })
=======
  private async reactivateUserInTransaction(txEm: EntityManager, userId: string, scope: ScimScope): Promise<void> {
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
        await this.setUserActiveInTransaction(txEm, userId, scope, true)
      }
    }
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
  ): Promise<void> {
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
    }
>>>>>>> 3d7fe7f0de (fix(notifications): stop notifying deactivated staff accounts (#13980) (#14306))
  }

  private async createDeactivationTx(txEm: EntityManager, userId: string, scope: ScimScope): Promise<SsoUserDeactivation> {
    return this.deactivateUserInTransaction(txEm, userId, scope)
  }

  private async log(
    scope: ScimScope,
    operation: string,
    resourceId: string | null | undefined,
    externalId: string | null | undefined,
    responseStatus: number,
    errorMessage?: string,
  ): Promise<void> {
    const entry = this.em.create(ScimProvisioningLog, {
      tenantId: scope.tenantId ?? null,
      organizationId: scope.organizationId,
      ssoConfigId: scope.ssoConfigId,
      operation,
      resourceType: 'User',
      resourceId: resourceId ?? null,
      scimExternalId: externalId ?? null,
      responseStatus,
      errorMessage: errorMessage ?? null,
    } as RequiredEntityData<ScimProvisioningLog>)
    await this.em.persist(entry).flush()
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

export class ScimServiceError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
  ) {
    super(message)
    this.name = 'ScimServiceError'
  }
}
