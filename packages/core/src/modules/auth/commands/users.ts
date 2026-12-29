import { getPasswordHasher } from '@open-mercato/shared/lib/auth/passwordHasher'
import { getCurrentCacheTenant, runWithCacheTenant } from '@open-mercato/cache'
import type {
  CommandHandler,
  CommandReplayAuthorizationArgs,
  CommandReplayOperation,
  CommandUndoLogEntry,
} from '@open-mercato/shared/lib/commands'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import {
  parseWithCustomFields,
  setCustomFieldsIfAny,
  emitCrudSideEffects,
  emitCrudUndoSideEffects,
  buildChanges,
  requireId,
} from '@open-mercato/shared/lib/commands/helpers'
import { CrudHttpError, forbidden, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { CrudEventsConfig, CrudIndexerConfig } from '@open-mercato/shared/lib/crud/types'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { UniqueConstraintViolationException, LockMode } from '@mikro-orm/core'
import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import {
  User,
  UserRole,
  Role,
  UserAcl,
  Session,
  PasswordReset,
  UserSidebarPreference,
  SidebarVariant,
} from '@open-mercato/core/modules/auth/data/entities'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import {
  resolveFeatureScopedOrganizationIds,
  resolveOrganizationScope,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import { E } from '#generated/entities.ids.generated'
import { z } from 'zod'
import {
  loadCustomFieldSnapshot,
  buildCustomFieldResetMap,
  diffCustomFieldChanges,
} from '@open-mercato/shared/lib/commands/customFieldSnapshots'
import { extractUndoPayload, type UndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { resolveRedoSnapshot } from '@open-mercato/shared/lib/commands/redo'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import {
  getTransactionLifetime,
  onTransactionLifetimeComplete,
} from '@open-mercato/shared/lib/commands/transaction-lifetime'
import { normalizeTenantId } from '@open-mercato/core/modules/auth/lib/tenantAccess'
import { computeEmailHash, emailHashLookupValues } from '@open-mercato/core/modules/auth/lib/emailHash'
import { isReservedInternalEmail } from '@open-mercato/core/modules/auth/lib/reservedEmails'
import { isReservedExecutionPrincipalRoleName } from '@open-mercato/core/modules/auth/lib/reservedRoles'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { buildNotificationFromType } from '@open-mercato/core/modules/notifications/lib/notificationBuilder'
import { resolveNotificationService } from '@open-mercato/core/modules/notifications/lib/notificationService'
import notificationTypes from '@open-mercato/core/modules/auth/notifications'
import { buildPasswordSchema } from '@open-mercato/shared/lib/auth/passwordPolicy'
import { emitAuthEvent } from '@open-mercato/core/modules/auth/events'
import { sendStaffCredentialEmail } from '@open-mercato/core/modules/auth/lib/sendStaffCredentialEmail'
import InviteUserEmail from '@open-mercato/core/modules/auth/emails/InviteUserEmail'
import { INVITE_TOKEN_TTL_MS } from '@open-mercato/core/modules/auth/lib/inviteToken'
import { getSecurityEmailBaseUrl } from '@open-mercato/shared/lib/url'
import { generateAuthToken, hashAuthToken } from '@open-mercato/core/modules/auth/lib/tokenHash'
import { normalizeDisplayNameInput } from '@open-mercato/core/modules/auth/lib/displayName'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import type { MessagesClearChannelInboxStatesService } from '../../messages/lib/channelInboxRecipient'
import {
  assertActorCanAssignUserDestination,
  assertActorCanAccessUserTarget,
  assertActorCanGrantAcl,
  createCurrentGrantChecks,
  assertActorCanGrantRoleTokens,
  assertActorCanModifySuperAdminUserTarget,
  resolveUserDestinationRoles,
  throwUserDestinationOrganizationNotFound,
} from '@open-mercato/core/modules/auth/lib/grantChecks'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import {
  assertReplaySnapshotMatches,
  denyCredentialReplay,
  extractStoredReplayInput,
  hasStoredPasswordInput,
  lockReplayAuthorizationState,
  rerunReplayTransactionGuardAfterLocks,
  requireCurrentReplayFeature,
  requireTransactionalReplayEntityManager,
} from '@open-mercato/core/modules/auth/lib/commandReplay'
import { lockUserRoleWriterAuthorizationState } from '@open-mercato/core/modules/auth/lib/authorizationStateLocks'
import { userTimeZoneSchema } from '@open-mercato/shared/lib/date-locale/validation'
import { PROFILE_PASSWORD_PROOF, type ProfilePasswordProof } from '@open-mercato/core/modules/auth/lib/profilePasswordProof'

const logger = createLogger('auth').child({ component: 'users-commands' })
const USER_REDO_LOG = Symbol('auth.users.redoLog')
const replayProtectedRoleIdsByTenant = new WeakMap<object, ReadonlyMap<string, readonly string[]>>()

type UserReplayRuntimeContext = CommandRuntimeContext & {
  [USER_REDO_LOG]?: CommandUndoLogEntry
}

function withUserRedoLog(
  ctx: CommandRuntimeContext,
  logEntry: CommandUndoLogEntry,
): UserReplayRuntimeContext {
  return { ...ctx, [USER_REDO_LOG]: logEntry }
}

function resolveCommandEm(ctx: CommandRuntimeContext, forkWhenUnbound = false): EntityManager {
  if (ctx.transactionalEm) return ctx.transactionalEm
  const em = ctx.container.resolve('em') as EntityManager
  return forkWhenUnbound ? em.fork() : em
}

type SerializedUser = {
  email: string
  organizationId: string | null
  tenantId: string | null
  roles: string[]
  name: string | null
  isConfirmed: boolean
  timezone?: string | null
  custom?: Record<string, unknown>
}

type UserAclSnapshot = {
  tenantId: string
  features: string[] | null
  isSuperAdmin: boolean
  organizations: string[] | null
}

type UserUndoSnapshot = {
  id: string
  email: string
  organizationId: string | null
  tenantId: string | null
  passwordHash?: string | null
  name: string | null
  isConfirmed: boolean
  timezone?: string | null
  roles: string[]
  acls: UserAclSnapshot[]
  custom?: Record<string, unknown>
}

type UserSnapshots = {
  view: SerializedUser
  undo: UserUndoSnapshot
}

function resolveActorTenantScope(ctx: CommandRuntimeContext): string | null {
  if (ctx.systemActor === true) return null
  const auth = ctx.auth
  if (!auth) return null
  if ((auth as { isSuperAdmin?: boolean }).isSuperAdmin === true) return null
  const actorTenantId = normalizeTenantId(auth.tenantId ?? null) ?? null
  return actorTenantId
}

function assertTargetTenantInScope(actorTenantScope: string | null, targetTenantId: unknown, notFoundError: string): void {
  if (!actorTenantScope) return
  const targetTenant = normalizeTenantId(targetTenantId) ?? null
  if (!targetTenant || targetTenant !== actorTenantScope) {
    throw new CrudHttpError(404, { error: notFoundError })
  }
}

async function assertCommandActorCanAssignUserDestination(
  ctx: CommandRuntimeContext,
  em: EntityManager,
  destination: { destinationTenantId: string | null; destinationOrganizationId: string; roles: Role[] },
  requiredFeature: 'auth.users.create' | 'auth.users.edit' = 'auth.users.create',
): Promise<void> {
  const rbacService = ctx.container.resolve('rbacService') as RbacService
  const actorIsSuperAdmin = ctx.systemActor === true || ctx.auth?.isSuperAdmin === true
  const organizationScope = ctx.organizationScope?.tenantId === destination.destinationTenantId
    ? ctx.organizationScope
    : !actorIsSuperAdmin && ctx.auth?.sub && destination.destinationTenantId
      ? await resolveOrganizationScope({
          em,
          rbac: rbacService,
          auth: ctx.auth,
          tenantId: destination.destinationTenantId,
        })
      : null
  let allowedOrganizationIds = organizationScope?.allowedIds
  if (
    !actorIsSuperAdmin
    && ctx.auth?.sub
    && destination.destinationTenantId
    && typeof rbacService.resolveFeatureOrganizationAccess === 'function'
    && !(Array.isArray(allowedOrganizationIds) && allowedOrganizationIds.length === 0)
  ) {
    const approvedIds = await resolveFeatureScopedOrganizationIds({
      em,
      rbac: rbacService,
      subject: ctx.auth.sub,
      tenantId: destination.destinationTenantId,
      organizationIds: allowedOrganizationIds ?? null,
      requiredFeatures: [requiredFeature],
    })
    if (approvedIds) {
      if (Array.isArray(allowedOrganizationIds)) {
        const approvedSet = new Set(approvedIds)
        allowedOrganizationIds = allowedOrganizationIds.filter((id) => approvedSet.has(id))
      } else {
        allowedOrganizationIds = approvedIds
      }
    }
  }
  await assertActorCanAssignUserDestination({
    em,
    rbacService,
    actorUserId: ctx.auth?.sub,
    actorIsSuperAdmin,
    tenantId: ctx.auth?.tenantId ?? null,
    organizationId: ctx.auth?.orgId ?? null,
    allowedOrganizationIds,
    destinationTenantId: destination.destinationTenantId,
    destinationOrganizationId: destination.destinationOrganizationId,
    roles: destination.roles,
  })
}

async function assertCommandActorCanAccessCurrentUserScope(
  ctx: CommandRuntimeContext,
  em: EntityManager,
  where: FilterQuery<User>,
  requiredFeature: 'auth.users.edit' | 'auth.users.delete',
): Promise<void> {
  if (!ctx.auth?.sub || ctx.systemActor === true || ctx.auth.isSuperAdmin === true) return
  const target = await findOneWithDecryption(
    em, User, where, { refresh: true }, { tenantId: null, organizationId: null },
  )
  if (!target) {
    const { translate } = await resolveTranslations()
    throw new CrudHttpError(404, { error: translate('auth.users.errors.notFound', 'User not found') })
  }
  if (ctx.auth.sub === String(target.id)) return

  const targetTenantId = normalizeTenantId(target.tenantId) ?? null
  const targetOrganizationId = target.organizationId ? String(target.organizationId) : null
  const rbacService = ctx.container.resolve<Partial<RbacService>>('rbacService')

  if (
    ctx.organizationScope
    && ctx.organizationScope.tenantId === targetTenantId
    && Array.isArray(ctx.organizationScope.allowedIds)
    && (!targetOrganizationId || !ctx.organizationScope.allowedIds.includes(targetOrganizationId))
  ) {
    const acl = typeof rbacService.loadAclWithEntityManager === 'function'
      ? await rbacService.loadAclWithEntityManager(em, ctx.auth.sub, {
          tenantId: ctx.auth.tenantId ?? null,
          organizationId: ctx.auth.orgId ?? null,
        })
      : typeof rbacService.loadAcl === 'function'
        ? await rbacService.loadAcl(ctx.auth.sub, {
            tenantId: ctx.auth.tenantId ?? null,
            organizationId: ctx.auth.orgId ?? null,
          })
        : null
    if (!acl?.isSuperAdmin) {
      const { translate } = await resolveTranslations()
      throw forbidden(translate('auth.users.errors.targetAccessDenied', 'Not authorized to access this user.'))
    }
  }

  if (typeof rbacService.userHasAllFeaturesWithEntityManager === 'function') {
    const allowed = await rbacService.userHasAllFeaturesWithEntityManager(
      em,
      ctx.auth.sub,
      [requiredFeature],
      { tenantId: targetTenantId, organizationId: targetOrganizationId },
    )
    if (!allowed) {
      const { translate } = await resolveTranslations()
      throw forbidden(translate('auth.users.errors.targetAccessDenied', 'Not authorized to access this user.'))
    }
  }
}

const passwordSchema = buildPasswordSchema()

const displayNameSchema = z.preprocess(
  normalizeDisplayNameInput,
  z.string().trim().min(1).max(120).nullable().optional(),
)

const createSchema = z.object({
  email: z.string().email(),
  name: displayNameSchema,
  password: passwordSchema.optional(),
  sendInviteEmail: z.boolean().optional(),
  organizationId: z.string().uuid(),
  roles: z.array(z.string()).optional(),
}).refine(
  (data) => data.password || data.sendInviteEmail,
  { message: 'Either password or sendInviteEmail is required', path: ['password'] },
)

const updateSchema = z.object({
  id: z.string().uuid(),
  email: z.string().email().optional(),
  name: displayNameSchema,
  password: passwordSchema.optional(),
  organizationId: z.string().uuid().optional(),
  roles: z.array(z.string()).optional(),
  isConfirmed: z.boolean().optional(),
  timezone: userTimeZoneSchema,
})

export const userCrudEvents: CrudEventsConfig = {
  module: 'auth',
  entity: 'user',
  persistent: true,
  buildPayload: (ctx) => ({
    id: ctx.identifiers.id,
    organizationId: ctx.identifiers.organizationId,
    tenantId: ctx.identifiers.tenantId,
  }),
}

export const userCrudIndexer: CrudIndexerConfig = {
  entityType: E.auth.user,
  buildUpsertPayload: (ctx) => ({
    entityType: E.auth.user,
    recordId: ctx.identifiers.id,
    organizationId: ctx.identifiers.organizationId,
    tenantId: ctx.identifiers.tenantId,
  }),
  buildDeletePayload: (ctx) => ({
    entityType: E.auth.user,
    recordId: ctx.identifiers.id,
    organizationId: ctx.identifiers.organizationId,
    tenantId: ctx.identifiers.tenantId,
  }),
}

async function notifyRoleChanges(
  ctx: CommandRuntimeContext,
  user: User,
  assignedRoles: string[],
  revokedRoles: string[],
): Promise<void> {
  const tenantId = user.tenantId ? String(user.tenantId) : null
  if (!tenantId) return
  const organizationId = user.organizationId ? String(user.organizationId) : null

  const createNotifications = async () => {
    const notificationService = resolveNotificationService(ctx.container)
    if (assignedRoles.length) {
      const assignedType = notificationTypes.find((type) => type.type === 'auth.role.assigned')
      if (assignedType) {
        const notificationInput = buildNotificationFromType({
          ...assignedType,
          bodyKey: 'auth.notifications.role.assigned.bodyWithRoles',
        }, {
          bodyVariables: { roles: assignedRoles.join(', ') },
          recipientUserId: String(user.id),
          sourceEntityType: 'auth:user',
          sourceEntityId: String(user.id),
        })
        await notificationService.create(notificationInput, { tenantId, organizationId })
      }
    }

    if (revokedRoles.length) {
      const revokedType = notificationTypes.find((type) => type.type === 'auth.role.revoked')
      if (revokedType) {
        const notificationInput = buildNotificationFromType({
          ...revokedType,
          bodyKey: 'auth.notifications.role.revoked.bodyWithRoles',
        }, {
          bodyVariables: { roles: revokedRoles.join(', ') },
          recipientUserId: String(user.id),
          sourceEntityType: 'auth:user',
          sourceEntityId: String(user.id),
        })
        await notificationService.create(notificationInput, { tenantId, organizationId })
      }
    }
  }
  const safelyCreateNotifications = async () => {
    try {
      await createNotifications()
    } catch (err) {
      logger.error('Failed to create notification', { err })
    }
  }

  const transactionalEm = ctx.transactionalEm
  if (transactionalEm && getTransactionLifetime(transactionalEm)) {
    onTransactionLifetimeComplete(transactionalEm, async (outcome) => {
      if (outcome === 'committed') await safelyCreateNotifications()
    })
    return
  }

  await safelyCreateNotifications()
}

type CreateUserResult = { user: User; warning?: 'invite_email_failed' }

const createUserCommand: CommandHandler<Record<string, unknown>, CreateUserResult> = {
  id: 'auth.users.create',
  atomicReplay: true,
  replayAuthorization: {
    undoFeatures: ['auth.users.delete'],
    redoFeatures: ['auth.users.create'],
    canReplay: (params) => canReplayUser('create', params),
  },
  stabilizeReplay: (params) => stabilizeUserReplay('create', params),
  authorizeReplay: (params) => authorizeUserReplay('create', params),
  async execute(rawInput, ctx) {
    const { parsed, custom } = parseWithCustomFields(createSchema, rawInput)
    const em = resolveCommandEm(ctx)

    const organization = await findOneWithDecryption(
      em,
      Organization,
      { id: parsed.organizationId },
      { populate: ['tenant'] },
      { tenantId: null, organizationId: parsed.organizationId },
    )
    if (!organization) throw new CrudHttpError(400, { error: 'Organization not found' })
    const tenantId = organization.tenant?.id ? String(organization.tenant.id) : null
    assertTargetTenantInScope(resolveActorTenantScope(ctx), tenantId, 'Organization not found')
    await assertCommandActorCanAssignUserDestination(ctx, em, {
      destinationTenantId: tenantId,
      destinationOrganizationId: parsed.organizationId,
      roles: await resolveUserDestinationRoles({
        em,
        destinationTenantId: tenantId,
        roleTokens: parsed.roles ?? [],
      }),
    }, 'auth.users.create')

    if (isReservedInternalEmail(parsed.email, tenantId)) {
      await throwReservedEmailError()
    }

    const emailHash = computeEmailHash(parsed.email)
    // Email is unique per-tenant, not globally (see Migration20260610120000:
    // users_tenant_email_hash_uniq). Scope the duplicate check to the target tenant so the same
    // email may legitimately exist in other tenants without blocking creation or leaking
    // cross-tenant account existence (#2934).
    const duplicate = await findOneWithDecryption(em, User, { $or: [{ email: parsed.email }, { emailHash: { $in: emailHashLookupValues(parsed.email) } }], deletedAt: null, tenantId } as any, {}, { tenantId: null, organizationId: null })
    if (duplicate) await throwDuplicateEmailError()

    let passwordHash: string | null = null
    if (parsed.password) {
      passwordHash = await getPasswordHasher().hash(parsed.password)
    }

    const de = (ctx.container.resolve('dataEngine') as DataEngine)
    let user!: User
    let assignedRoles: string[] = []
    await withAtomicFlush(em, [
      async () => {
        try {
          user = await de.createOrmEntity({
            entity: User,
            data: {
              email: parsed.email,
              name: parsed.name,
              emailHash,
              passwordHash,
              isConfirmed: true,
              organizationId: parsed.organizationId,
              tenantId,
            },
          })
        } catch (error) {
          if (isUniqueViolation(error)) await throwDuplicateEmailError()
          throw error
        }
      },
      async () => {
        if (Array.isArray(parsed.roles) && parsed.roles.length) {
          await syncUserRoles(em, user, parsed.roles, tenantId)
          assignedRoles = await loadUserRoleNames(em, String(user.id))
        }
      },
    ], { transaction: true, label: 'auth.users.create' })

    await setCustomFieldsIfAny({
      dataEngine: de,
      entityId: E.auth.user,
      recordId: String(user.id),
      organizationId: user.organizationId ? String(user.organizationId) : null,
      tenantId: tenantId,
      values: custom,
    })

    let inviteEmailSent = false
    if (parsed.sendInviteEmail) {
      const inviteResult = await sendInviteToUser(em, user)
      inviteEmailSent = inviteResult.emailSent
    }

    await emitCrudSideEffects({
      dataEngine: de,
      action: 'created',
      entity: user,
      identifiers: {
        id: String(user.id),
        organizationId: user.organizationId ? String(user.organizationId) : null,
        tenantId,
      },
      events: userCrudEvents,
      indexer: userCrudIndexer,
    })

    if (assignedRoles.length && !parsed.sendInviteEmail) {
      await notifyRoleChanges(ctx, user, assignedRoles, [])
    }

    const warning = (parsed.sendInviteEmail && !inviteEmailSent) ? 'invite_email_failed' as const : undefined

    return { user, warning }
  },
  captureAfter: async (_input, { user }, ctx) => {
    const em = resolveCommandEm(ctx, true)
    const roles = await loadUserRoleNames(em, String(user.id))
    const custom = await loadUserCustomSnapshot(
      em,
      String(user.id),
      user.tenantId ? String(user.tenantId) : null,
      user.organizationId ? String(user.organizationId) : null
    )
    return serializeUser(user, roles, custom)
  },
  buildLog: async ({ input, result: { user }, ctx }) => {
    const { translate } = await resolveTranslations()
    const em = resolveCommandEm(ctx, true)
    const roles = await loadUserRoleNames(em, String(user.id))
    const custom = await loadUserCustomSnapshot(
      em,
      String(user.id),
      user.tenantId ? String(user.tenantId) : null,
      user.organizationId ? String(user.organizationId) : null
    )
    const snapshot = captureUserSnapshots(user, roles, undefined, custom)
    // Creating a user is undoable no matter how the account got its credentials —
    // the undo only deletes the row, and it needs no secret to do so. What must
    // never reach `action_logs` is the credential itself: the plaintext `password`
    // the caller sent (dropped from the redo input) and the derived `passwordHash`
    // (dropped from the undo snapshot). A redo therefore restores the original row
    // and id WITHOUT a password, and the account needs a reset to sign in again.
    const { password: _plaintextPassword, ...redoInput } = input
    return {
      redoInput,
      actionLabel: translate('auth.audit.users.create', 'Create user'),
      resourceKind: 'auth.user',
      resourceId: String(user.id),
      tenantId: user.tenantId ? String(user.tenantId) : null,
      organizationId: user.organizationId ? String(user.organizationId) : null,
      snapshotAfter: snapshot.view,
      payload: {
        undo: {
          after: withoutPasswordHash(snapshot.undo),
        },
      },
    }
  },
  undo: async ({ input, logEntry, ctx }) => {
    const userId = typeof logEntry?.resourceId === 'string' ? logEntry.resourceId : null
    if (!userId) return
    const snapshot = logEntry?.snapshotAfter as SerializedUser | undefined
    const em = resolveCommandEm(ctx)
    const de = (ctx.container.resolve('dataEngine') as DataEngine)

    // Evaluate the floor against the user's CURRENT tenant, not the one recorded at
    // creation. A user moved to another tenant after being created would otherwise be
    // checked against the origin tenant — where they no longer hold anything — and the
    // undo would hard-delete the destination tenant's last administrator unchecked.
    // The create snapshot is only a fallback for a row that is already gone.
    let removed: User | null = null
    await withAtomicFlush(em, [
      async () => {
        await authorizeUserReplayAtMutation('create', {
          operation: 'undo',
          input,
          ctx,
          logEntry,
        })
        const current = await findOneWithDecryption(em, User, { id: userId, deletedAt: null }, {}, { tenantId: null, organizationId: null })
        if (current) {
          await assertCommandActorCanManageCurrentUser(
            ctx, em, { id: userId, deletedAt: null }, { requireBoundRbac: true },
          )
        }
        const floorTenantId = current?.tenantId ? String(current.tenantId) : (snapshot?.tenantId ?? null)

        // Undoing a create hard-deletes the user, so it can strip a tenant's last active
        // admin exactly like `auth.users.delete` can — promote a second admin, delete the
        // first, then undo the promotion's create. Same guard applies.
        await enforceProtectedRoleFloor(
          em,
          floorTenantId,
          userId,
          { deleting: true },
          ctx,
          requireReplayProtectedRoleIds(em, floorTenantId),
        )

        await lockUserRoleWriterAuthorizationState(em, { userIds: [userId], roleIds: [] })
        await em.nativeDelete(UserAcl, { user: userId })
        await em.nativeDelete(UserRole, { user: userId })
        await em.nativeDelete(Session, { user: userId })
        await em.nativeDelete(PasswordReset, { user: userId })
        await em.nativeDelete(UserSidebarPreference, { user: userId })
        await em.nativeDelete(SidebarVariant, { user: userId })

        if (snapshot?.custom && Object.keys(snapshot.custom).length) {
          const reset = buildCustomFieldResetMap(undefined, snapshot.custom)
          if (Object.keys(reset).length) {
            await setCustomFieldsIfAny({
              dataEngine: de,
              entityId: E.auth.user,
              recordId: userId,
              organizationId: snapshot.organizationId,
              tenantId: snapshot.tenantId,
              values: reset,
              notify: false,
            })
          }
        }
        removed = await de.deleteOrmEntity({
          entity: User,
          where: { id: userId, deletedAt: null } as FilterQuery<User>,
          soft: false,
        })
      },
    ], { transaction: true, label: 'auth.users.create.undo' })

    await emitCrudUndoSideEffects({
      dataEngine: de,
      action: 'deleted',
      entity: removed,
      identifiers: {
        id: userId,
        organizationId: snapshot?.organizationId ?? null,
        tenantId: snapshot?.tenantId ?? null,
      },
      events: userCrudEvents,
      indexer: userCrudIndexer,
    })

    await invalidateUserCache(ctx, userId, snapshot?.tenantId ?? null)
  },
  // Restores the original stable id (#2506). The after-snapshot deliberately
  // carries no `passwordHash` (see buildLog), so a redone account comes back
  // without a credential and needs a password reset — redo never fabricates one
  // and never resurrects a hash from the audit log.
  redo: async ({ input, logEntry, ctx }) => {
    const after = resolveRedoSnapshot<UserUndoSnapshot>(logEntry)
    if (!after) throw new CrudHttpError(400, { error: '[internal] redo snapshot unavailable for user create' })
    if (isReservedInternalEmail(after.email, after.tenantId)) {
      await throwReservedEmailError()
    }
    const em = resolveCommandEm(ctx)
    const de = (ctx.container.resolve('dataEngine') as DataEngine)
    const emailHash = computeEmailHash(after.email)

    let user: User | null = null
    await withAtomicFlush(em, [
      async () => {
        await authorizeUserReplayAtMutation('create', {
          operation: 'redo',
          input,
          ctx,
          logEntry,
        })
        user = await findOneWithDecryption(em, User, { id: after.id }, {}, { tenantId: null, organizationId: null })
        if (user) {
          user.deletedAt = null
          user.email = after.email
          user.emailHash = emailHash
          user.organizationId = after.organizationId ?? null
          user.tenantId = after.tenantId ?? null
          // Only overwrite the credential when the snapshot actually recorded one;
          // an absent key means "not captured", never "clear the password".
          if ('passwordHash' in after) user.passwordHash = after.passwordHash ?? null
          user.name = after.name ?? null
          user.isConfirmed = after.isConfirmed
          user.timezone = after.timezone ?? null
          await em.flush()
        } else {
          user = await de.createOrmEntity({
            entity: User,
            data: {
              id: after.id,
              email: after.email,
              emailHash,
              organizationId: after.organizationId ?? null,
              tenantId: after.tenantId ?? null,
              passwordHash: after.passwordHash ?? null,
              name: after.name ?? null,
              isConfirmed: after.isConfirmed,
              timezone: after.timezone ?? null,
            },
          })
        }

        if (!user) return

        await lockUserRoleWriterAuthorizationState(em, { userIds: [after.id], roleIds: [] })
        await em.nativeDelete(UserRole, { user: after.id })
        await syncUserRoles(em, user, after.roles, after.tenantId)
        await restoreUserAcls(em, user, after.acls)

        if (after.custom && Object.keys(after.custom).length) {
          const reset = buildCustomFieldResetMap(after.custom, undefined)
          if (Object.keys(reset).length) {
            await setCustomFieldsIfAny({
              dataEngine: de,
              entityId: E.auth.user,
              recordId: after.id,
              organizationId: after.organizationId ?? null,
              tenantId: after.tenantId ?? null,
              values: reset,
              notify: false,
            })
          }
        }
      },
    ], { transaction: true })

    if (!user) throw new CrudHttpError(400, { error: '[internal] redo failed to restore user row' })

    await emitCrudSideEffects({
      dataEngine: de,
      action: 'created',
      entity: user,
      identifiers: {
        id: after.id,
        organizationId: after.organizationId ?? null,
        tenantId: after.tenantId ?? null,
      },
      events: userCrudEvents,
      indexer: userCrudIndexer,
    })

    await invalidateUserCache(ctx, after.id, after.tenantId ?? null)

    return { user }
  },
}

async function sendInviteToUser(
  em: EntityManager,
  user: User,
): Promise<{ emailSent: boolean }> {
  const rawToken = generateAuthToken()
  const tokenHash = hashAuthToken(rawToken)
  const expiresAt = new Date(Date.now() + INVITE_TOKEN_TTL_MS)
  const row = em.create(PasswordReset, { user, token: tokenHash, expiresAt, createdAt: new Date() })
  await em.persist(row).flush()

  const base = getSecurityEmailBaseUrl()
  const inviteUrl = `${base}/reset/${rawToken}`

  const { translate } = await resolveTranslations()
  const subject = translate('auth.email.invite.subject', 'You have been invited')
  const copy = {
    preview: translate('auth.email.invite.preview', 'Set up your account'),
    title: translate('auth.email.invite.title', 'You have been invited'),
    body: translate('auth.email.invite.body', 'An administrator has created an account for you. Click the link below to set your password. This link will expire in 48 hours.'),
    cta: translate('auth.email.invite.cta', 'Set up your password'),
    hint: translate('auth.email.invite.hint', 'If you did not expect this invitation, you can safely ignore this email.'),
  }

  let emailSent = true
  try {
    await sendStaffCredentialEmail(em, String(user.id), {
      to: user.email,
      subject,
      react: InviteUserEmail({ inviteUrl, copy }),
      tenantId: user.tenantId ? String(user.tenantId) : undefined,
      organizationId: user.organizationId ? String(user.organizationId) : null,
    })
  } catch (err) {
    logger.error('Failed to send invitation email', { err })
    emailSent = false
  }

  return { emailSent }
}

function isUniqueViolation(error: unknown): boolean {
  if (error instanceof UniqueConstraintViolationException) return true
  if (!error || typeof error !== 'object') return false
  const code = (error as { code?: string }).code
  if (code === '23505') return true
  const messageRaw = (error as { message?: string })?.message
  const message = typeof messageRaw === 'string' ? messageRaw : ''
  return message.toLowerCase().includes('duplicate key')
}

const updateUserCommand: CommandHandler<Record<string, unknown>, User> = {
  id: 'auth.users.update',
  atomicReplay: true,
  replayAuthorization: {
    custom: true,
    canReplay: (params) => canReplayUser('update', params),
  },
  stabilizeReplay: (params) => stabilizeUserReplay('update', params),
  authorizeReplay: (params) => authorizeUserReplay('update', params),
  async prepare(rawInput, ctx) {
    const { parsed } = parseWithCustomFields(updateSchema, rawInput)
    const em = resolveCommandEm(ctx)
    const existing = await findOneWithDecryption(em, User, { id: parsed.id, deletedAt: null }, {}, { tenantId: null, organizationId: null })
    if (!existing) throw new CrudHttpError(404, { error: 'User not found' })
    assertTargetTenantInScope(resolveActorTenantScope(ctx), existing.tenantId, 'User not found')
    const roles = await loadUserRoleNames(em, parsed.id)
    const acls = await loadUserAclSnapshots(em, parsed.id)
    const custom = await loadUserCustomSnapshot(
      em,
      parsed.id,
      existing.tenantId ? String(existing.tenantId) : null,
      existing.organizationId ? String(existing.organizationId) : null
    )
    return { before: captureUserSnapshots(existing, roles, acls, custom) }
  },
  async execute(rawInput, ctx) {
    const { parsed, custom } = parseWithCustomFields(updateSchema, rawInput)
    const em = resolveCommandEm(ctx)
    const actorTenantScope = resolveActorTenantScope(ctx)
    const existing = await findOneWithDecryption(em, User, { id: parsed.id, deletedAt: null }, {}, { tenantId: null, organizationId: null })
    if (!existing) throw new CrudHttpError(404, { error: 'User not found' })
    if (actorTenantScope && existing.tenantId && String(existing.tenantId) !== actorTenantScope) {
      throw new CrudHttpError(404, { error: 'User not found' })
    }

    const rolesBefore = Array.isArray(parsed.roles)
      ? await loadUserRoleNames(em, parsed.id)
      : null

    let tenantId: string | null | undefined
    let destinationChanged = false
    if (parsed.organizationId !== undefined) {
      const organization = await findOneWithDecryption(
        em,
        Organization,
        { id: parsed.organizationId },
        { populate: ['tenant'] },
        { tenantId: null, organizationId: parsed.organizationId ?? null },
      )
      if (!organization) return throwUserDestinationOrganizationNotFound(400)
      tenantId = organization.tenant?.id ? String(organization.tenant.id) : null
      if (!tenantId) return throwUserDestinationOrganizationNotFound(400)
      const currentUser = await findOneWithDecryption(
        em,
        User,
        { id: parsed.id, deletedAt: null },
        {},
        { tenantId: null, organizationId: null },
      )
      if (!currentUser) throw new CrudHttpError(404, { error: 'User not found' })
      const currentOrganizationId = currentUser.organizationId ? String(currentUser.organizationId) : null
      const currentTenantId = currentUser.tenantId ? String(currentUser.tenantId) : null
      destinationChanged = currentOrganizationId !== parsed.organizationId || currentTenantId !== tenantId
      if (destinationChanged) {
        const destinationRoles = await resolveUserDestinationRoles({
          em,
          targetUserId: parsed.id,
          destinationTenantId: tenantId,
          roleTokens: parsed.roles,
        })
        await assertCommandActorCanAssignUserDestination(ctx, em, {
          destinationTenantId: tenantId,
          destinationOrganizationId: parsed.organizationId,
          roles: destinationRoles,
        }, 'auth.users.edit')
      }
    }

    const userTenantId = existing.tenantId ? String(existing.tenantId) : null
    const targetTenantId = tenantId !== undefined ? tenantId : userTenantId
    const isTenantChanging = targetTenantId !== userTenantId

    if (parsed.email !== undefined && isReservedInternalEmail(parsed.email, targetTenantId)) {
      await throwReservedEmailError()
    }
    if (
      isTenantChanging
      && parsed.email === undefined
      && existing.kind !== 'service'
      && existing.kind !== 'agent'
      && isReservedInternalEmail(String(existing.email ?? ''), targetTenantId)
    ) {
      await throwReservedEmailError()
    }

    // Hash password BEFORE transaction begins to avoid holding locks during CPU-heavy tasks
    let hashed: string | null = null
    let emailHash: string | null = null
    if (parsed.password) {
      hashed = await getPasswordHasher().hash(parsed.password)
    }
    if (parsed.email !== undefined) {
      emailHash = computeEmailHash(parsed.email)
    }

    const updateWhere: Record<string, unknown> = { id: parsed.id, deletedAt: null }
    if (actorTenantScope) updateWhere.tenantId = actorTenantScope

    const de = (ctx.container.resolve('dataEngine') as DataEngine)
    const profileProof = (ctx as CommandRuntimeContext & { [PROFILE_PASSWORD_PROOF]?: ProfilePasswordProof })[PROFILE_PASSWORD_PROOF]
    let user!: User

    await withAtomicFlush(em, [
      async () => {
        const redoLogEntry = (ctx as UserReplayRuntimeContext)[USER_REDO_LOG]
        if (redoLogEntry) {
          await authorizeUserReplayAtMutation('update', {
            operation: 'redo',
            input: rawInput,
            ctx,
            logEntry: redoLogEntry,
          })
        }
        const destinationRoles = parsed.roles
          ? await Promise.all(parsed.roles.map((role) => resolveRole(em, role, targetTenantId)))
          : []
        const floorOptions = {
          deactivating: parsed.isConfirmed === false || isTenantChanging,
          newRoles: parsed.roles,
        }
        const protectedRoleIds = redoLogEntry
          ? requireReplayProtectedRoleIds(em, userTenantId)
          : await discoverProtectedRoleIds(em, userTenantId, floorOptions, ctx)
        await lockUserRoleWriterAuthorizationState(em, {
          userIds: [parsed.id],
          roleIds: [
            ...destinationRoles
              .filter((role): role is Role => role !== null)
              .map((role) => String(role.id)),
            ...protectedRoleIds,
          ],
        })
        await assertCommandActorCanAccessCurrentUserScope(ctx, em, updateWhere as FilterQuery<User>, 'auth.users.edit')
        if (
          parsed.email !== undefined
          || parsed.password !== undefined
          || parsed.isConfirmed !== undefined
          || Array.isArray(parsed.roles)
          || destinationChanged
        ) {
          await assertCommandActorCanManageCurrentUser(ctx, em, updateWhere as FilterQuery<User>)
        }
        await enforceProtectedRoleFloor(
          em,
          userTenantId,
          parsed.id,
          floorOptions,
          ctx,
          protectedRoleIds,
        )

        const current = profileProof || parsed.email !== undefined
          ? await findOneWithDecryption(
            em, User, updateWhere as FilterQuery<User>,
            { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
            { tenantId: userTenantId, organizationId: existing.organizationId ?? null },
          )
          : null
        if (profileProof && (profileProof.userId !== parsed.id || !current || current.passwordHash !== profileProof.passwordHash)) {
          const { translate } = await resolveTranslations()
          const message = translate('auth.profile.form.errors.currentPasswordInvalid', 'Current password is incorrect.')
          throw new CrudHttpError(400, {
            error: message,
            issues: [{ path: ['currentPassword'], message }],
          })
        }

        // Email is unique per-tenant, not globally (see Migration20260610120000:
        // users_tenant_email_hash_uniq) — a matching email in another tenant must not block
        // the update or leak cross-tenant account existence (#2934). `targetTenantId` is the
        // tenant the user will belong to after this update, so the check follows a move.
        if (parsed.email !== undefined) {
          const duplicate = await findOneWithDecryption(
            em,
            User,
            {
              $or: [{ email: parsed.email }, { emailHash: { $in: emailHashLookupValues(parsed.email) } }],
              deletedAt: null,
              tenantId: targetTenantId,
              id: { $ne: parsed.id } as any,
            } as FilterQuery<User>,
            {},
            { tenantId: null, organizationId: null },
          )
          if (duplicate) await throwDuplicateEmailError()
        }

        const emailChanged = parsed.email !== undefined && current?.email !== parsed.email
        try {
          const updated = await de.updateOrmEntity({
            entity: User,
            where: updateWhere as FilterQuery<User>,
            apply: (entity) => {
              if (parsed.email !== undefined) {
                entity.email = parsed.email
                entity.emailHash = emailHash
              }
              if (parsed.name !== undefined) {
                entity.name = parsed.name
              }
              if (parsed.organizationId !== undefined) {
                entity.organizationId = parsed.organizationId
                entity.tenantId = tenantId ?? null
              }
              if (parsed.isConfirmed !== undefined) {
                entity.isConfirmed = parsed.isConfirmed
              }
              if (parsed.timezone !== undefined) {
                entity.timezone = parsed.timezone
              }
              if (hashed) entity.passwordHash = hashed
            },
          })
          if (updated) user = updated
        } catch (error) {
          if (isUniqueViolation(error)) await throwDuplicateEmailError()
          throw error
        }
        if (!user) throw new CrudHttpError(404, { error: 'User not found' })

        if (hashed || emailChanged || parsed.isConfirmed === false) {
          await em.nativeDelete(Session, { user: parsed.id })
        }
        if (hashed || emailChanged) {
          await em.nativeDelete(PasswordReset, { user: String(user.id), usedAt: null })
        }

        if (Array.isArray(parsed.roles)) {
          await syncUserRoles(
            em,
            user,
            parsed.roles,
            user.tenantId ? String(user.tenantId) : tenantId ?? null,
            { authorizationStateLocked: true },
          )
        }

        await setCustomFieldsIfAny({
          dataEngine: de,
          entityId: E.auth.user,
          recordId: String(user.id),
          organizationId: user.organizationId ? String(user.organizationId) : null,
          tenantId: user.tenantId ? String(user.tenantId) : tenantId ?? null,
          values: custom,
        })
      }
    ], { transaction: true, label: destinationChanged ? 'auth.users.update.destination' : 'auth.users.update' })

    const identifiers = {
      id: String(user.id),
      organizationId: user.organizationId ? String(user.organizationId) : null,
      tenantId: user.tenantId ? String(user.tenantId) : tenantId ?? null,
    }

    await emitCrudSideEffects({
      dataEngine: de,
      action: 'updated',
      entity: user,
      identifiers,
      events: userCrudEvents,
      indexer: userCrudIndexer,
    })

    if (hashed) {
      const actorId = ctx.auth?.sub ? String(ctx.auth.sub) : null
      // `system` covers a command invocation with no auth context and one running under
      // `ctx.systemActor`. Without it those writes would be indistinguishable from an
      // administrator setting someone else's password, which is exactly the case security
      // alerting escalates on. Password writes that never reach this command — `mercato
      // auth set-password`, tenant provisioning — set `passwordHash` directly and emit
      // nothing, so a subscriber cannot treat this event as covering every credential change.
      const changedBy = ctx.systemActor === true || !actorId
        ? 'system'
        : actorId === identifiers.id ? 'self' : 'admin'
      void emitAuthEvent('auth.password.changed', {
        id: identifiers.id,
        tenantId: identifiers.tenantId,
        organizationId: identifiers.organizationId,
        changedBy,
        changedById: actorId,
        at: new Date().toISOString(),
      }, {
        persistent: true,
        tenantId: identifiers.tenantId,
        organizationId: identifiers.organizationId,
      }).catch(() => undefined)
    }

    if (Array.isArray(parsed.roles) && rolesBefore) {
      const rolesAfter = await loadUserRoleNames(em, String(user.id))
      const { assigned, revoked } = diffRoleChanges(rolesBefore, rolesAfter)
      if (assigned.length || revoked.length) {
        await notifyRoleChanges(ctx, user, assigned, revoked)
      }
    }

    await invalidateUserCache(ctx, parsed.id, user.tenantId ? String(user.tenantId) : null)

    return user
  },
  captureAfter: async (_input, result, ctx) => {
    const em = resolveCommandEm(ctx, true)
    const roles = await loadUserRoleNames(em, String(result.id))
    const custom = await loadUserCustomSnapshot(
      em,
      String(result.id),
      result.tenantId ? String(result.tenantId) : null,
      result.organizationId ? String(result.organizationId) : null
    )
    return serializeUser(result, roles, custom)
  },
  buildLog: async ({ input, result, snapshots, ctx }) => {
    const { translate } = await resolveTranslations()
    const beforeSnapshots = snapshots.before as UserSnapshots | undefined
    const before = beforeSnapshots?.view
    const beforeUndo = beforeSnapshots?.undo ?? null
    const em = resolveCommandEm(ctx, true)
    const afterRoles = await loadUserRoleNames(em, String(result.id))
    const afterCustom = await loadUserCustomSnapshot(
      em,
      String(result.id),
      result.tenantId ? String(result.tenantId) : null,
      result.organizationId ? String(result.organizationId) : null
    )
    const afterSnapshots = captureUserSnapshots(result, afterRoles, undefined, afterCustom)
    const after = afterSnapshots.view
    const changes = buildChanges(before ?? null, after as Record<string, unknown>, ['email', 'organizationId', 'tenantId', 'name', 'isConfirmed', 'timezone'])
    if (before && !arrayEquals(before.roles, afterRoles)) {
      changes.roles = { from: before.roles, to: afterRoles }
    }
    const customDiff = diffCustomFieldChanges(before?.custom, afterCustom)
    for (const [key, diff] of Object.entries(customDiff)) {
      changes[`cf_${key}`] = diff
    }
    const replayable = typeof input.password !== 'string' || input.password.length === 0
    return {
      replayable,
      actionLabel: translate('auth.audit.users.update', 'Update user'),
      resourceKind: 'auth.user',
      resourceId: String(result.id),
      tenantId: result.tenantId ? String(result.tenantId) : null,
      organizationId: result.organizationId ? String(result.organizationId) : null,
      changes,
      snapshotBefore: before ?? null,
      snapshotAfter: after,
      payload: replayable
        ? {
            undo: {
              before: withoutPasswordHash(beforeUndo),
              after: withoutPasswordHash(afterSnapshots.undo),
            },
          }
        : undefined,
    }
  },
  undo: async ({ input, logEntry, ctx }) => {
    const payload = extractUndoPayload<UndoPayload<UserUndoSnapshot>>(logEntry)
    const before = payload?.before
    const after = payload?.after
    if (!before) return
    const userId = before.id
    const storedReplayInput = extractStoredReplayInput(logEntry.commandPayload, logEntry)
    const replayInput = Object.keys(storedReplayInput).length
      ? storedReplayInput
      : deriveUserUpdateReplayInput(before, after ?? null)
    const em = resolveCommandEm(ctx)
    const de = (ctx.container.resolve('dataEngine') as DataEngine)

    // Reverting an update can drop the tenant below a protected role's floor just as the
    // forward path can — restoring an empty `before.roles` on what is now the last admin,
    // or restoring `isConfirmed: false`. Undo is reachable from the audit-log UI, so the
    // guard has to run here too, inside a transaction so the row lock is valid.
    const restoredTenantId = before.tenantId ? String(before.tenantId) : null
    if ('email' in replayInput && isReservedInternalEmail(before.email, restoredTenantId)) {
      await throwReservedEmailError()
    }

    let updated: User | null = null
    await withAtomicFlush(em, [
      async () => {
        await authorizeUserReplayAtMutation('update', {
          operation: 'undo',
          input,
          ctx,
          logEntry,
        })
        const current = await findOneWithDecryption(em, User, { id: userId, deletedAt: null }, {}, { tenantId: null, organizationId: null })
        if (current && (
          'email' in replayInput
          || 'isConfirmed' in replayInput
          || 'organizationId' in replayInput
          || Array.isArray(replayInput.roles)
        )) {
          await assertCommandActorCanManageCurrentUser(
            ctx, em, { id: userId, deletedAt: null }, { requireBoundRbac: true },
          )
        }
        const currentTenantId = current?.tenantId ? String(current.tenantId) : null
        const effectiveRestoredEmail = 'email' in replayInput ? before.email : String(current?.email ?? '')
        const effectiveRestoredTenantId = 'organizationId' in replayInput ? restoredTenantId : currentTenantId
        if (
          current
          && current.kind !== 'service'
          && current.kind !== 'agent'
          && isReservedInternalEmail(effectiveRestoredEmail, effectiveRestoredTenantId)
        ) {
          await throwReservedEmailError()
        }

        await enforceProtectedRoleFloor(
          em,
          currentTenantId,
          userId,
          {
            deactivating:
              ('isConfirmed' in replayInput && before.isConfirmed === false)
              || ('organizationId' in replayInput && restoredTenantId !== currentTenantId),
            newRoles: Array.isArray(replayInput.roles) ? before.roles : undefined,
          },
          ctx,
          requireReplayProtectedRoleIds(em, currentTenantId),
        )

        const emailChanged = 'email' in replayInput && current?.email !== before.email
        updated = await de.updateOrmEntity({
          entity: User,
          where: { id: userId, deletedAt: null } as FilterQuery<User>,
          apply: (entity) => {
            if ('email' in replayInput) {
              entity.email = before.email
              entity.emailHash = computeEmailHash(before.email)
            }
            if ('organizationId' in replayInput) {
              entity.organizationId = before.organizationId ?? null
              entity.tenantId = before.tenantId ?? null
            }
            if ('name' in replayInput) entity.name = before.name ?? null
            if ('isConfirmed' in replayInput) entity.isConfirmed = before.isConfirmed
            if ('timezone' in replayInput) entity.timezone = before.timezone ?? null
          },
        })
        if (updated && emailChanged) {
          await em.nativeDelete(Session, { user: userId })
          await em.nativeDelete(PasswordReset, { user: userId, usedAt: null })
        }

        if (updated && Array.isArray(replayInput.roles)) {
          await syncUserRoles(em, updated, before.roles, before.tenantId)
        }

        const reset = buildCustomFieldResetMap(before.custom, after?.custom)
        if (Object.keys(reset).length) {
          await setCustomFieldsIfAny({
            dataEngine: de,
            entityId: E.auth.user,
            recordId: before.id,
            organizationId: before.organizationId ?? null,
            tenantId: before.tenantId ?? null,
            values: reset,
            notify: false,
          })
        }
      },
    ], { transaction: true, label: 'auth.users.update.undo' })

    await emitCrudUndoSideEffects({
      dataEngine: de,
      action: 'updated',
      entity: updated,
      identifiers: {
        id: before.id,
        organizationId: before.organizationId ?? null,
        tenantId: before.tenantId ?? null,
      },
      events: userCrudEvents,
      indexer: userCrudIndexer,
    })

    await invalidateUserCache(ctx, userId, before.tenantId ?? null)
  },
  redo: ({ input, ctx, logEntry }) => updateUserCommand.execute(
    input,
    withUserRedoLog(ctx, logEntry),
  ),
}

const deleteUserCommand: CommandHandler<{ body?: Record<string, unknown>; query?: Record<string, unknown> }, User> = {
  id: 'auth.users.delete',
  atomicReplay: true,
  replayAuthorization: {
    undoFeatures: ['auth.users.create'],
    redoFeatures: ['auth.users.delete'],
    canReplay: (params) => canReplayUser('delete', params),
  },
  stabilizeReplay: (params) => stabilizeUserReplay('delete', params),
  authorizeReplay: (params) => authorizeUserReplay('delete', params),
  async prepare(input, ctx) {
    const id = requireId(input, 'User id required')
    const em = resolveCommandEm(ctx)
    const existing = await findOneWithDecryption(em, User, { id, deletedAt: null }, {}, { tenantId: null, organizationId: null })
    if (!existing) return {}
    const actorTenantScope = resolveActorTenantScope(ctx)
    if (actorTenantScope) {
      const targetTenant = normalizeTenantId(existing.tenantId) ?? null
      if (!targetTenant || targetTenant !== actorTenantScope) return {}
    }
    const roles = await loadUserRoleNames(em, id)
    const acls = await loadUserAclSnapshots(em, id)
    const custom = await loadUserCustomSnapshot(
      em,
      id,
      existing.tenantId ? String(existing.tenantId) : null,
      existing.organizationId ? String(existing.organizationId) : null
    )
    return { before: captureUserSnapshots(existing, roles, acls, custom) }
  },
  async execute(input, ctx) {
    const id = requireId(input, 'User id required')
    const em = resolveCommandEm(ctx)
    const de = (ctx.container.resolve('dataEngine') as DataEngine)
    const actorTenantScope = resolveActorTenantScope(ctx)

    const existing = await findOneWithDecryption(em, User, { id, deletedAt: null }, {}, { tenantId: null, organizationId: null })
    if (!existing) throw new CrudHttpError(404, { error: 'User not found' })
    if (actorTenantScope && existing.tenantId && String(existing.tenantId) !== actorTenantScope) {
      throw new CrudHttpError(404, { error: 'User not found' })
    }

    const deleteWhere: Record<string, unknown> = { id, deletedAt: null }
    if (actorTenantScope) deleteWhere.tenantId = actorTenantScope

    let user!: User
    await withAtomicFlush(em, [
      async () => {
        const redoLogEntry = (ctx as UserReplayRuntimeContext)[USER_REDO_LOG]
        if (redoLogEntry) {
          await authorizeUserReplayAtMutation('delete', {
            operation: 'redo',
            input,
            ctx,
            logEntry: redoLogEntry,
          })
        }
        const userTenantId = existing.tenantId ? String(existing.tenantId) : null
        const floorOptions = { deleting: true }
        const protectedRoleIds = redoLogEntry
          ? requireReplayProtectedRoleIds(em, userTenantId)
          : await discoverProtectedRoleIds(em, userTenantId, floorOptions, ctx)
        await lockUserRoleWriterAuthorizationState(em, {
          userIds: [id],
          roleIds: protectedRoleIds,
        })
        await assertCommandActorCanAccessCurrentUserScope(ctx, em, deleteWhere as FilterQuery<User>, 'auth.users.delete')
        await assertCommandActorCanManageCurrentUser(ctx, em, deleteWhere as FilterQuery<User>)
        await enforceProtectedRoleFloor(
          em,
          userTenantId,
          id,
          floorOptions,
          ctx,
          protectedRoleIds,
        )

        await em.nativeDelete(UserAcl, { user: id })
        await em.nativeDelete(UserRole, { user: id })
        await em.nativeDelete(Session, { user: id })
        await em.nativeDelete(PasswordReset, { user: id })
        await em.nativeDelete(UserSidebarPreference, { user: id })
        await em.nativeDelete(SidebarVariant, { user: id })
        const removed = await de.deleteOrmEntity({
          entity: User,
          where: deleteWhere as FilterQuery<User>,
          soft: false,
        })
        if (!removed) throw new CrudHttpError(404, { error: 'User not found' })
        user = removed
      },
    ], { transaction: true })

    await emitCrudSideEffects({
      dataEngine: de,
      action: 'deleted',
      entity: user,
      identifiers: {
        id: String(id),
        organizationId: user.organizationId ? String(user.organizationId) : null,
        tenantId: user.tenantId ? String(user.tenantId) : null,
      },
      events: userCrudEvents,
      indexer: userCrudIndexer,
    })

    await invalidateUserCache(ctx, id, user.tenantId ? String(user.tenantId) : null)

    return user
  },
  buildLog: async ({ snapshots, input, ctx }) => {
    const { translate } = await resolveTranslations()
    const beforeSnapshots = snapshots.before as UserSnapshots | undefined
    const before = beforeSnapshots?.view
    const beforeUndo = beforeSnapshots?.undo ?? null
    const id = requireId(input, 'User id required')
    return {
      actionLabel: translate('auth.audit.users.delete', 'Delete user'),
      resourceKind: 'auth.user',
      resourceId: id,
      snapshotBefore: before ?? null,
      tenantId: before?.tenantId ?? null,
      organizationId: before?.organizationId ?? null,
      payload: {
        undo: {
          before: beforeUndo,
        },
      },
    }
  },
  undo: async ({ input, logEntry, ctx }) => {
    const payload = extractUndoPayload<UndoPayload<UserUndoSnapshot>>(logEntry)
    const before = payload?.before
    if (!before) return
    const em = resolveCommandEm(ctx)
    let user: User | null = null
    const de = (ctx.container.resolve('dataEngine') as DataEngine)

    await withAtomicFlush(em, [
      async () => {
        await authorizeUserReplayAtMutation('delete', {
          operation: 'undo',
          input,
          ctx,
          logEntry,
        })
        const emailHash = computeEmailHash(before.email)
        user = await findOneWithDecryption(em, User, { id: before.id }, {}, { tenantId: null, organizationId: null })
        const restoredTenantId = before.tenantId ? String(before.tenantId) : null
        if (
          (!user || (user.kind !== 'service' && user.kind !== 'agent'))
          && isReservedInternalEmail(before.email, restoredTenantId)
        ) {
          await throwReservedEmailError()
        }
        if (user) {
          if (user.deletedAt) {
            user.deletedAt = null
          }
          user.email = before.email
          user.emailHash = emailHash
          user.organizationId = before.organizationId ?? null
          user.tenantId = before.tenantId ?? null
          user.passwordHash = before.passwordHash ?? null
          user.name = before.name ?? null
          user.isConfirmed = before.isConfirmed
          user.timezone = before.timezone ?? null
          await em.flush()
        } else {
          user = await de.createOrmEntity({
            entity: User,
            data: {
              id: before.id,
              email: before.email,
              emailHash,
              organizationId: before.organizationId ?? null,
              tenantId: before.tenantId ?? null,
              passwordHash: before.passwordHash ?? null,
              name: before.name ?? null,
              isConfirmed: before.isConfirmed,
              timezone: before.timezone ?? null,
            },
          })
        }

        if (!user) return

        await lockUserRoleWriterAuthorizationState(em, { userIds: [before.id], roleIds: [] })
        await em.nativeDelete(UserRole, { user: before.id })
        await syncUserRoles(em, user, before.roles, before.tenantId)

        await restoreUserAcls(em, user, before.acls)

        const reset = buildCustomFieldResetMap(before.custom, undefined)
        if (Object.keys(reset).length) {
          await setCustomFieldsIfAny({
            dataEngine: de,
            entityId: E.auth.user,
            recordId: before.id,
            organizationId: before.organizationId ?? null,
            tenantId: before.tenantId ?? null,
            values: reset,
            notify: false,
          })
        }
      },
    ], { transaction: true })

    await invalidateUserCache(ctx, before.id, before.tenantId ?? null)
  },
  redo: ({ input, ctx, logEntry }) => deleteUserCommand.execute(
    input,
    withUserRedoLog(ctx, logEntry),
  ),
}

type UserReplayCommandKind = 'create' | 'update' | 'delete'

function withoutPasswordHash(snapshot: UserUndoSnapshot | null): UserUndoSnapshot | null {
  if (!snapshot) return null
  const safeSnapshot = { ...snapshot }
  delete safeSnapshot.passwordHash
  return safeSnapshot
}

function normalizeUserAclSnapshots(acls: UserAclSnapshot[]): UserAclSnapshot[] {
  return acls
    .map((acl) => ({
      ...acl,
      features: acl.features ? [...acl.features].sort((left, right) => left.localeCompare(right)) : null,
      organizations: acl.organizations ? [...acl.organizations].sort((left, right) => left.localeCompare(right)) : null,
    }))
    .sort((left, right) => left.tenantId.localeCompare(right.tenantId))
}

function normalizeUserReplaySnapshot(snapshot: UserUndoSnapshot): UserUndoSnapshot {
  // The credential never takes part in the "has the target changed?" comparison.
  // A create's stored snapshot deliberately omits `passwordHash` (it must not sit
  // in `action_logs`), so comparing it against a live snapshot that still carries
  // the hash would report every password-bearing account as changed and refuse
  // the replay.
  // Snapshots recorded before `timezone` existed carry no key; an unset zone is `null` either way.
  return withoutPasswordHash({
    ...snapshot,
    timezone: snapshot.timezone ?? null,
    roles: [...snapshot.roles].sort((left, right) => left.localeCompare(right)),
    acls: normalizeUserAclSnapshots(snapshot.acls),
  }) as UserUndoSnapshot
}

function toUserUpdateReplayState(snapshot: UserUndoSnapshot): SerializedUser {
  return {
    email: snapshot.email,
    organizationId: snapshot.organizationId,
    tenantId: snapshot.tenantId,
    roles: [...snapshot.roles].sort((left, right) => left.localeCompare(right)),
    name: snapshot.name,
    timezone: snapshot.timezone ?? null,
    isConfirmed: snapshot.isConfirmed,
    ...(snapshot.custom && Object.keys(snapshot.custom).length ? { custom: snapshot.custom } : {}),
  }
}

function deriveUserUpdateReplayInput(
  before: UserUndoSnapshot | null,
  after: UserUndoSnapshot | null,
): Record<string, unknown> {
  if (!before) return {}
  if (!after) {
    return {
      id: before.id,
      email: before.email,
      organizationId: before.organizationId,
      name: before.name,
      isConfirmed: before.isConfirmed,
      roles: before.roles,
    }
  }
  const input: Record<string, unknown> = { id: after.id }
  if (before.email !== after.email) input.email = after.email
  if (before.organizationId !== after.organizationId || before.tenantId !== after.tenantId) {
    input.organizationId = after.organizationId
  }
  if (before.name !== after.name) input.name = after.name
  if ((before.timezone ?? null) !== (after.timezone ?? null)) input.timezone = after.timezone ?? null
  if (before.isConfirmed !== after.isConfirmed) input.isConfirmed = after.isConfirmed
  if (!arrayEquals(before.roles, after.roles)) input.roles = after.roles
  return input
}

function isSelfProfileReplay(
  input: Record<string, unknown>,
  ctx: CommandRuntimeContext,
  userId: string,
): boolean {
  if (!ctx.auth?.sub || ctx.auth.sub !== userId) return false
  const allowedKeys = new Set(['id', 'email', 'password', 'timezone'])
  return Object.keys(input).every((key) => allowedKeys.has(key) || input[key] === undefined)
}

async function hasUserReplayFeatureReadOnly(
  rbacService: RbacService,
  em: EntityManager,
  actorUserId: string,
  feature: string,
  scope: { tenantId: string | null; organizationId: string | null },
): Promise<boolean> {
  if (typeof rbacService.userHasAllFeaturesWithEntityManager === 'function') {
    return rbacService.userHasAllFeaturesWithEntityManager(em, actorUserId, [feature], scope)
  }
  if (typeof rbacService.userHasAllFeatures === 'function') {
    return rbacService.userHasAllFeatures(actorUserId, [feature], scope)
  }
  const acl = typeof rbacService.loadAclWithEntityManager === 'function'
    ? await rbacService.loadAclWithEntityManager(em, actorUserId, scope)
    : typeof rbacService.loadAcl === 'function'
      ? await rbacService.loadAcl(actorUserId, scope)
      : null
  if (!acl) return false
  return authorizeFeatures([feature], {
    grantedFeatures: acl.isSuperAdmin ? ['*'] : (Array.isArray(acl.features) ? acl.features : []),
    unrestricted: acl.isSuperAdmin === true,
  })
}

async function canReplayUser(
  commandKind: UserReplayCommandKind,
  params: {
    operation: CommandReplayOperation
    ctx: CommandRuntimeContext
    logEntry: CommandUndoLogEntry
    em: unknown
  },
): Promise<boolean> {
  const { operation, ctx, logEntry, em } = params
  if (ctx.systemActor === true && !ctx.auth) return true
  const actorUserId = ctx.auth?.sub
  if (!actorUserId) return false

  try {
    const undoPayload = extractUndoPayload<UndoPayload<UserUndoSnapshot>>(logEntry)
    const before = undoPayload?.before ?? null
    const after = undoPayload?.after ?? null
    const passwordHashChanged = Boolean(
      commandKind === 'update'
        && before
        && after
        && 'passwordHash' in before
        && 'passwordHash' in after
        && before.passwordHash !== after.passwordHash,
    )
    const createdWithPassword = commandKind === 'create' && Boolean(
      hasStoredPasswordInput(undefined, logEntry)
        || (after && typeof after.passwordHash === 'string' && after.passwordHash.length > 0),
    )
    if (
      createdWithPassword
      || (commandKind === 'update' && (hasStoredPasswordInput(undefined, logEntry) || passwordHashChanged))
    ) {
      return false
    }

    const userId = logEntry.resourceId ?? before?.id ?? after?.id ?? null
    if (!userId) return false

    const resolvedEm = (em && typeof (em as Partial<EntityManager>).findOne === 'function')
      ? (em as EntityManager)
      : (ctx.transactionalEm ?? tryResolve<EntityManager>(ctx.container, 'em'))
    const rbacService = tryResolve<RbacService>(ctx.container, 'rbacService')
    if (!resolvedEm || !rbacService) return false

    const storedReplayInput = extractStoredReplayInput(undefined, logEntry)
    const replayInput = Object.keys(storedReplayInput).length
      ? storedReplayInput
      : deriveUserUpdateReplayInput(before, after)
    const requiredFeature = commandKind === 'create'
      ? operation === 'undo' ? 'auth.users.delete' : 'auth.users.create'
      : commandKind === 'delete'
        ? operation === 'undo' ? 'auth.users.create' : 'auth.users.delete'
        : 'auth.users.edit'
    const isSelfUpdate = commandKind === 'update' && isSelfProfileReplay(replayInput, ctx, userId)
    if (!isSelfUpdate) {
      const allowed = await hasUserReplayFeatureReadOnly(rbacService, resolvedEm, actorUserId, requiredFeature, {
        tenantId: ctx.auth?.tenantId ?? null,
        organizationId: ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null,
      })
      if (!allowed) return false
    }

    const currentUser = await findOneWithDecryption(
      resolvedEm,
      User,
      { id: userId, deletedAt: null },
      {},
      { tenantId: null, organizationId: null },
    )
    if (currentUser) {
      const allowedIds = ctx.organizationScope && ctx.organizationScope.allowedIds !== undefined
        ? ctx.organizationScope.allowedIds
        : (ctx.organizationIds ?? (ctx.auth?.orgId ? [ctx.auth.orgId] : null))
      await assertActorCanAccessUserTarget({
        em: resolvedEm,
        rbacService,
        requireBoundRbac: false,
        actorUserId,
        tenantId: ctx.auth?.tenantId ?? null,
        organizationId: ctx.auth?.orgId ?? null,
        organizationScope: { allowedIds },
        targetUserId: userId,
      })
      if (!isSelfUpdate) {
        const currentTenantId = currentUser.tenantId ? String(currentUser.tenantId) : null
        const currentOrganizationId = currentUser.organizationId ? String(currentUser.organizationId) : null
        const hasCurrentOrgFeature = await hasUserReplayFeatureReadOnly(
          rbacService,
          resolvedEm,
          actorUserId,
          requiredFeature,
          { tenantId: currentTenantId, organizationId: currentOrganizationId },
        )
        if (!hasCurrentOrgFeature) return false
      }
      await assertActorCanModifySuperAdminUserTarget({
        em: resolvedEm,
        rbacService,
        requireBoundRbac: false,
        actorUserId,
        tenantId: ctx.auth?.tenantId ?? null,
        organizationId: ctx.auth?.orgId ?? null,
        targetUserId: userId,
      })
      const requiresCurrentUserManagement =
        (commandKind === 'create' && operation === 'undo')
        || (commandKind === 'delete' && operation === 'redo')
        || (
          commandKind === 'update'
          && (
            'email' in replayInput
            || 'isConfirmed' in replayInput
            || 'organizationId' in replayInput
            || Array.isArray(replayInput.roles)
          )
        )
      if (requiresCurrentUserManagement && actorUserId !== userId) {
        await assertCommandActorCanManageCurrentUser(
          ctx,
          resolvedEm,
          { id: userId, deletedAt: null },
          { requireBoundRbac: false },
        )
      }
    }

    const desiredState = operation === 'undo'
      ? commandKind === 'create' ? null : before
      : commandKind === 'delete' ? null : after
    if (!desiredState) return true

    const restoresMembership = commandKind !== 'update'
      || Array.isArray(replayInput.roles)
      || 'organizationId' in replayInput
    if (restoresMembership) {
      if (!isSelfUpdate) {
        const hasDestinationFeature = await hasUserReplayFeatureReadOnly(
          rbacService,
          resolvedEm,
          actorUserId,
          requiredFeature,
          { tenantId: desiredState.tenantId, organizationId: desiredState.organizationId ?? null },
        )
        if (!hasDestinationFeature) return false
      }
      const roles = await assertActorCanGrantRoleTokens({
        em: resolvedEm,
        rbacService,
        requireBoundRbac: false,
        actorUserId,
        tenantId: desiredState.tenantId,
        organizationId: desiredState.organizationId,
        roleTokens: desiredState.roles,
      })
      await assertActorCanAssignUserDestination({
        em: resolvedEm,
        rbacService,
        requireBoundRbac: false,
        actorUserId,
        tenantId: ctx.auth?.tenantId ?? null,
        organizationId: ctx.auth?.orgId ?? null,
        allowedOrganizationIds: ctx.organizationScope && ctx.organizationScope.allowedIds !== undefined
          ? ctx.organizationScope.allowedIds
          : ctx.organizationIds,
        destinationTenantId: desiredState.tenantId,
        destinationOrganizationId: desiredState.organizationId,
        roles,
      })
    }

    const restoresAcls = commandKind !== 'update' && desiredState.acls.length > 0
    if (restoresAcls) {
      const hasAclManage = await hasUserReplayFeatureReadOnly(
        rbacService,
        resolvedEm,
        actorUserId,
        'auth.acl.manage',
        {
          tenantId: ctx.auth?.tenantId ?? null,
          organizationId: ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null,
        },
      )
      if (!hasAclManage) return false
      for (const acl of desiredState.acls) {
        await assertActorCanGrantAcl({
          em: resolvedEm,
          rbacService,
          requireBoundRbac: false,
          actorUserId,
          tenantId: acl.tenantId,
          organizationId: desiredState.organizationId,
          features: acl.features,
          isSuperAdmin: acl.isSuperAdmin,
          organizations: acl.organizations,
          grantee: 'user',
        })
      }
    }

    return true
  } catch (err) {
    if (!isCrudHttpError(err)) {
      createLogger('auth').child({ component: 'users-replay-auth' }).warn('Unexpected error during user replay preview check', {
        commandKind,
        operation,
        error: err instanceof Error ? err.message : String(err),
      })
      getTelemetryRuntime()?.reportError(err, {
        module: 'auth',
        code: 'auth.user_replay_preview_failed',
        attributes: { commandKind, operation },
      })
    }
    return false
  }
}

async function authorizeUserReplay(
  commandKind: UserReplayCommandKind,
  params: CommandReplayAuthorizationArgs<unknown>,
): Promise<void> {
  const { operation, ctx, logEntry } = params
  const undoPayload = extractUndoPayload<UndoPayload<UserUndoSnapshot>>(logEntry)
  const before = undoPayload?.before ?? null
  const after = undoPayload?.after ?? null
  const passwordHashChanged = Boolean(
    commandKind === 'update'
      && before
      && after
      && 'passwordHash' in before
      && 'passwordHash' in after
      && before.passwordHash !== after.passwordHash,
  )
  const createdWithPassword = commandKind === 'create' && Boolean(
    hasStoredPasswordInput(params.input, logEntry)
      || (after && typeof after.passwordHash === 'string' && after.passwordHash.length > 0),
  )
  if (
    createdWithPassword
    || (commandKind === 'update' && (hasStoredPasswordInput(params.input, logEntry) || passwordHashChanged))
  ) {
    await denyCredentialReplay()
  }
  const userId = logEntry.resourceId ?? before?.id ?? after?.id ?? null
  if (!userId) {
    await assertReplaySnapshotMatches(null, { required: 'user replay snapshot' })
    return
  }

  const storedReplayInput = extractStoredReplayInput(params.input, logEntry)
  const replayInput = Object.keys(storedReplayInput).length
    ? storedReplayInput
    : deriveUserUpdateReplayInput(before, after)
  const requiredFeature = commandKind === 'create'
    ? operation === 'undo' ? 'auth.users.delete' : 'auth.users.create'
    : commandKind === 'delete'
      ? operation === 'undo' ? 'auth.users.create' : 'auth.users.delete'
      : 'auth.users.edit'
  const em = requireTransactionalReplayEntityManager(ctx)
  const isSelfUpdate = commandKind === 'update' && isSelfProfileReplay(replayInput, ctx, userId)
  if (!isSelfUpdate) {
    await requireCurrentReplayFeature(ctx, requiredFeature)
  }

  const currentUser = await findOneWithDecryption(
    em,
    User,
    { id: userId, deletedAt: null },
    {},
    { tenantId: null, organizationId: null },
  )
  const rbacService = ctx.systemActor === true
    ? null
    : ctx.container.resolve('rbacService') as RbacService

  if (rbacService && currentUser) {
    const allowedIds = ctx.organizationScope && ctx.organizationScope.allowedIds !== undefined
      ? ctx.organizationScope.allowedIds
      : (ctx.organizationIds ?? (ctx.auth?.orgId ? [ctx.auth.orgId] : null))
    await assertActorCanAccessUserTarget({
      em,
      rbacService,
      requireBoundRbac: true,
      actorUserId: ctx.auth?.sub,
      tenantId: ctx.auth?.tenantId ?? null,
      organizationId: ctx.auth?.orgId ?? null,
      organizationScope: { allowedIds },
      targetUserId: userId,
    })
    if (!isSelfUpdate && ctx.auth?.sub) {
      const currentTenantId = currentUser.tenantId ? String(currentUser.tenantId) : null
      const currentOrganizationId = currentUser.organizationId ? String(currentUser.organizationId) : null
      const hasCurrentOrgFeature = await rbacService.userHasAllFeaturesWithEntityManager(
        em,
        ctx.auth.sub,
        [requiredFeature],
        { tenantId: currentTenantId, organizationId: currentOrganizationId },
      )
      if (!hasCurrentOrgFeature) {
        const { translate } = await resolveTranslations()
        throw forbidden(translate('auth.users.errors.targetAccessDenied', 'Not authorized to access this user.'))
      }
    }
    await assertActorCanModifySuperAdminUserTarget({
      em,
      rbacService,
      requireBoundRbac: true,
      actorUserId: ctx.auth?.sub,
      tenantId: ctx.auth?.tenantId ?? null,
      organizationId: ctx.auth?.orgId ?? null,
      targetUserId: userId,
    })
  }

  let currentSnapshot: UserUndoSnapshot | null = null
  if (currentUser) {
    const currentTenantId = currentUser.tenantId ? String(currentUser.tenantId) : null
    const currentOrganizationId = currentUser.organizationId ? String(currentUser.organizationId) : null
    const [roles, acls, custom] = await Promise.all([
      loadUserRoleNames(em, userId),
      loadUserAclSnapshots(em, userId),
      loadUserCustomSnapshot(em, userId, currentTenantId, currentOrganizationId),
    ])
    currentSnapshot = captureUserSnapshots(currentUser, roles, acls, custom).undo
  }

  const expectedCurrent = operation === 'undo'
    ? commandKind === 'create' ? after : commandKind === 'update' ? after : null
    : commandKind === 'create' ? null : before

  if (commandKind === 'update') {
    if (!currentSnapshot || !expectedCurrent) {
      await assertReplaySnapshotMatches(currentSnapshot, expectedCurrent)
    } else {
      await assertReplaySnapshotMatches(
        toUserUpdateReplayState(currentSnapshot),
        toUserUpdateReplayState(expectedCurrent),
      )
    }
  } else {
    await assertReplaySnapshotMatches(
      currentSnapshot ? normalizeUserReplaySnapshot(currentSnapshot) : null,
      expectedCurrent ? normalizeUserReplaySnapshot(expectedCurrent) : null,
    )
  }

  const desiredState = operation === 'undo'
    ? commandKind === 'create' ? null : before
    : commandKind === 'delete' ? null : after
  if (!desiredState || !rbacService) return

  const restoresMembership = commandKind !== 'update'
    || Array.isArray(replayInput.roles)
    || 'organizationId' in replayInput
  if (restoresMembership) {
    if (!isSelfUpdate && ctx.auth?.sub) {
      const hasDestinationFeature = await rbacService.userHasAllFeaturesWithEntityManager(
        em,
        ctx.auth.sub,
        [requiredFeature],
        { tenantId: desiredState.tenantId, organizationId: desiredState.organizationId ?? null },
      )
      if (!hasDestinationFeature) {
        const { translate } = await resolveTranslations()
        throw forbidden(translate('auth.users.errors.targetAccessDenied', 'Not authorized to access this user.'))
      }
    }
    const roles = await assertActorCanGrantRoleTokens({
      em,
      rbacService,
      requireBoundRbac: true,
      actorUserId: ctx.auth?.sub,
      tenantId: desiredState.tenantId,
      organizationId: desiredState.organizationId,
      roleTokens: desiredState.roles,
    })
    await assertActorCanAssignUserDestination({
      em,
      rbacService,
      requireBoundRbac: true,
      actorUserId: ctx.auth?.sub,
      tenantId: ctx.auth?.tenantId ?? null,
      organizationId: ctx.auth?.orgId ?? null,
      allowedOrganizationIds: ctx.organizationScope && ctx.organizationScope.allowedIds !== undefined
        ? ctx.organizationScope.allowedIds
        : ctx.organizationIds,
      destinationTenantId: desiredState.tenantId,
      destinationOrganizationId: desiredState.organizationId,
      roles,
    })
  }

  const restoresAcls = commandKind !== 'update' && desiredState.acls.length > 0
  if (!restoresAcls) return
  await requireCurrentReplayFeature(ctx, 'auth.acl.manage')
  for (const acl of desiredState.acls) {
    await assertActorCanGrantAcl({
      em,
      rbacService,
      requireBoundRbac: true,
      actorUserId: ctx.auth?.sub,
      tenantId: acl.tenantId,
      organizationId: desiredState.organizationId,
      features: acl.features,
      isSuperAdmin: acl.isSuperAdmin,
      organizations: acl.organizations,
      grantee: 'user',
    })
  }
}

async function authorizeUserReplayAtMutation(
  commandKind: UserReplayCommandKind,
  params: CommandReplayAuthorizationArgs<unknown>,
): Promise<void> {
  const em = params.ctx.transactionalEm
    ?? params.ctx.container.resolve('em') as EntityManager
  const boundParams = params.ctx.transactionalEm
    ? params
    : { ...params, ctx: { ...params.ctx, transactionalEm: em } }
  await stabilizeUserReplay(commandKind, boundParams)
  await rerunReplayTransactionGuardAfterLocks(boundParams, em)
  await authorizeUserReplay(commandKind, boundParams)
}

async function stabilizeUserReplay(
  commandKind: UserReplayCommandKind,
  params: CommandReplayAuthorizationArgs<unknown>,
): Promise<void> {
  const undoPayload = extractUndoPayload<UndoPayload<UserUndoSnapshot>>(params.logEntry)
  const before = undoPayload?.before ?? null
  const after = undoPayload?.after ?? null
  const passwordHashChanged = Boolean(
    commandKind === 'update'
      && before
      && after
      && 'passwordHash' in before
      && 'passwordHash' in after
      && before.passwordHash !== after.passwordHash,
  )
  const createdWithPassword = commandKind === 'create' && Boolean(
    hasStoredPasswordInput(params.input, params.logEntry)
      || (after && typeof after.passwordHash === 'string' && after.passwordHash.length > 0),
  )
  if (
    createdWithPassword
    || (commandKind === 'update' && (hasStoredPasswordInput(params.input, params.logEntry) || passwordHashChanged))
  ) {
    await denyCredentialReplay()
  }
  const targetUserId = params.logEntry.resourceId ?? before?.id ?? after?.id ?? null
  const em = requireTransactionalReplayEntityManager(params.ctx)
  const transactionLifetime = getTransactionLifetime(em)
  if (!transactionLifetime) {
    throw new Error('[internal] Replay protected-role locks require an explicit transaction lifetime')
  }
  const existingProtectedRoleIdsByTenant = replayProtectedRoleIdsByTenant.get(transactionLifetime)
  const currentTarget = targetUserId
    ? await findOneWithDecryption(
        em,
        User,
        { id: targetUserId },
        {},
        { tenantId: null, organizationId: null },
      )
    : null
  const currentTargetTenantId = normalizeTenantId(currentTarget?.tenantId) ?? null
  const relevantTenantIds = existingProtectedRoleIdsByTenant
    ? Array.from(existingProtectedRoleIdsByTenant.keys()).sort((left, right) => left.localeCompare(right))
    : Array.from(new Set([
        normalizeTenantId(params.ctx.auth?.tenantId) ?? null,
        normalizeTenantId(before?.tenantId) ?? null,
        normalizeTenantId(after?.tenantId) ?? null,
        normalizeTenantId(params.logEntry.tenantId) ?? null,
        currentTargetTenantId,
      ].filter((tenantId): tenantId is string => tenantId !== null))).sort((left, right) => left.localeCompare(right))
  const protectedRoleIdsByTenant = new Map(existingProtectedRoleIdsByTenant ?? [])
  if (!existingProtectedRoleIdsByTenant) {
    for (const tenantId of relevantTenantIds) {
      protectedRoleIdsByTenant.set(
        tenantId,
        await discoverProtectedRoleIds(em, tenantId, { deleting: true }, params.ctx),
      )
    }
  }
  const roleIds: string[] = []
  const seenRoleTokens = new Set<string>()
  for (const snapshot of [before, after]) {
    if (!snapshot?.tenantId) continue
    for (const token of snapshot.roles) {
      const key = `${snapshot.tenantId}:${token}`
      if (seenRoleTokens.has(key)) continue
      seenRoleTokens.add(key)
      const role = await resolveRole(em, token, snapshot.tenantId)
      if (role?.id) roleIds.push(String(role.id))
    }
  }
  await lockReplayAuthorizationState(em, params.ctx, {
    targetUserIds: targetUserId ? [targetUserId] : [],
    targetRoleIds: [
      ...roleIds,
      ...Array.from(protectedRoleIdsByTenant.values()).flat(),
    ],
    targetTenantIds: relevantTenantIds,
  })
  replayProtectedRoleIdsByTenant.set(transactionLifetime, protectedRoleIdsByTenant)
}

registerCommand(createUserCommand)
registerCommand(updateUserCommand)
registerCommand(deleteUserCommand)

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

async function resolveRole(
  em: EntityManager,
  value: string,
  normalizedTenantId: string | null,
): Promise<Role | null> {
  if (UUID_RE.test(value)) {
    const where: Record<string, unknown> = { id: value }
    if (normalizedTenantId !== null) {
      where.tenantId = normalizedTenantId
    }
    return findOneWithDecryption(em, Role, where as any, {}, { tenantId: normalizedTenantId, organizationId: null })
  }
  return findOneWithDecryption(em, Role, { name: value, tenantId: normalizedTenantId }, {}, { tenantId: normalizedTenantId, organizationId: null })
}

function throwRolesNotFound(values: string[]): never {
  const labels = values.map((n) => `"${n}"`).join(', ')
  throw new CrudHttpError(400, { error: `Role(s) not found: ${labels}` })
}

async function syncUserRoles(
  em: EntityManager,
  user: User,
  desiredRoles: string[],
  tenantId: string | null,
  options: { authorizationStateLocked?: boolean } = {},
) {
  const userId = String(user.id)
  const unique = Array.from(new Set(desiredRoles.map((role) => role.trim()).filter(Boolean)))
  const normalizedTenantId = normalizeTenantId(tenantId ?? null) ?? null

  const resolvedRoles: Role[] = []
  const resolvedValues = new Map<string, string>()
  const missingRoles: string[] = []
  for (const value of unique) {
    const role = await resolveRole(em, value, normalizedTenantId)
    if (!role) {
      missingRoles.push(value)
    } else {
      resolvedRoles.push(role)
      resolvedValues.set(String(role.id), value)
    }
  }

  if (missingRoles.length) throwRolesNotFound(missingRoles)

  const discoveredLinks = await findWithDecryption(
    em,
    UserRole,
    { user },
    { orderBy: { id: 'ASC' } },
    { tenantId: null, organizationId: null },
  )
  const discoveredRoleIds = discoveredLinks
    .map((link) => String(link.role?.id ?? (link.role as unknown as string) ?? ''))
    .filter(Boolean)
  const desiredIds = new Set(resolvedRoles.map((role) => String(role.id)))
  if (!options.authorizationStateLocked) {
    await lockUserRoleWriterAuthorizationState(em, {
      userIds: [userId],
      roleIds: [...desiredIds, ...discoveredRoleIds],
    })
  }
  if (desiredIds.size) {
    const lockedRoles = await findWithDecryption(
      em,
      Role,
      { id: { $in: [...desiredIds] } } as FilterQuery<Role>,
      { refresh: true },
      { tenantId: null, organizationId: null },
    )
    const validRoleIds = new Set(
      lockedRoles
        .filter((role) => role.deletedAt == null)
        .filter((role) => normalizedTenantId === null || normalizeTenantId(role.tenantId ?? null) === normalizedTenantId)
        .map((role) => String(role.id)),
    )
    const driftedRoleIds = [...desiredIds].filter((roleId) => !validRoleIds.has(roleId))
    if (driftedRoleIds.length) {
      throwRolesNotFound(driftedRoleIds.map((roleId) => resolvedValues.get(roleId) ?? roleId))
    }
  }
  const currentLinks = await findWithDecryption(
    em,
    UserRole,
    { user, deletedAt: null, role: { deletedAt: null } } as FilterQuery<UserRole>,
    { lockMode: LockMode.PESSIMISTIC_WRITE, orderBy: { id: 'ASC' }, refresh: true },
    { tenantId: null, organizationId: null },
  )
  const currentRoleIds = new Map(
    currentLinks.map((link) => {
      const roleId = String(link.role?.id ?? (link.role as unknown as string) ?? '')
      return [roleId, link] as const
    }),
  )

  const isTechnicalUser = user.kind === 'service' || user.kind === 'agent'
  if (!isTechnicalUser) {
    for (const role of resolvedRoles) {
      if (!currentRoleIds.has(String(role.id)) && isReservedExecutionPrincipalRoleName(role.name)) {
        const { translate } = await resolveTranslations()
        throw new CrudHttpError(400, {
          error: translate(
            'auth.users.errors.executionPrincipalRoleForbidden',
            'Execution principal roles cannot be assigned to human users',
          ),
        })
      }
    }
  }

  for (const [roleId, link] of currentRoleIds.entries()) {
    if (!desiredIds.has(roleId) && link) {
      em.remove(link)
    }
  }

  for (const role of resolvedRoles) {
    if (!currentRoleIds.has(String(role.id))) {
      em.persist(em.create(UserRole, { user, role, createdAt: new Date() }))
    }
  }

  await em.flush()
}

async function loadUserRoleNames(em: EntityManager, userId: string): Promise<string[]> {
  const links = await findWithDecryption(
    em,
    UserRole,
    {
      user: userId as unknown as User,
      deletedAt: null,
      role: { deletedAt: null },
    } as FilterQuery<UserRole>,
    { populate: ['role'] },
    { tenantId: null, organizationId: null },
  )
  const names = links
    .map((link) => link.role?.name ?? '')
    .filter((name): name is string => !!name)
  return Array.from(new Set(names)).sort((a, b) => a.localeCompare(b))
}

function serializeUser(user: User, roles: string[], custom?: Record<string, unknown> | null): SerializedUser {
  const payload: SerializedUser = {
    email: String(user.email ?? ''),
    organizationId: user.organizationId ? String(user.organizationId) : null,
    tenantId: user.tenantId ? String(user.tenantId) : null,
    roles,
    name: user.name ? String(user.name) : null,
    isConfirmed: Boolean(user.isConfirmed),
    timezone: user.timezone ?? null,
  }
  if (custom && Object.keys(custom).length) payload.custom = custom
  return payload
}

function captureUserSnapshots(
  user: User,
  roles: string[],
  acls: UserAclSnapshot[] = [],
  custom?: Record<string, unknown> | null
): UserSnapshots {
  return {
    view: serializeUser(user, roles, custom),
    undo: {
      id: String(user.id),
      email: String(user.email ?? ''),
      organizationId: user.organizationId ? String(user.organizationId) : null,
      tenantId: user.tenantId ? String(user.tenantId) : null,
      passwordHash: user.passwordHash ? String(user.passwordHash) : null,
      name: user.name ? String(user.name) : null,
      isConfirmed: Boolean(user.isConfirmed),
      timezone: user.timezone ?? null,
      roles: [...roles],
      acls,
      ...(custom && Object.keys(custom).length ? { custom } : {}),
    },
  }
}

async function assertCommandActorCanManageCurrentUser(
  ctx: CommandRuntimeContext,
  em: EntityManager,
  where: FilterQuery<User>,
  options?: { requireBoundRbac: boolean },
): Promise<void> {
  if (!ctx.auth || ctx.systemActor === true) return
  const target = await findOneWithDecryption(
    em, User, where, { refresh: true }, { tenantId: null, organizationId: null },
  )
  if (!target) {
    const { translate } = await resolveTranslations()
    throw new CrudHttpError(404, { error: translate('auth.users.errors.notFound', 'User not found') })
  }
  if (ctx.auth.sub === String(target.id)) return

  const tenantId = target.tenantId ? String(target.tenantId) : null
  const organizationId = target.organizationId ? String(target.organizationId) : null
  const rbacService = ctx.container.resolve<RbacService>('rbacService')
  const grantChecks = createCurrentGrantChecks({
    em,
    rbacService,
    actorUserId: ctx.auth.sub,
    tenantId,
    organizationId,
    requireBoundRbac: options?.requireBoundRbac,
  })
  const roles = await resolveUserDestinationRoles({
    em,
    targetUserId: String(target.id),
    destinationTenantId: tenantId,
    roleTokens: undefined,
  })
  await grantChecks.assertRoles(roles)
  for (const acl of await loadUserAclSnapshots(em, String(target.id))) {
    await grantChecks.assertAcl({
      tenantId: acl.tenantId,
      features: acl.features,
      isSuperAdmin: acl.isSuperAdmin,
      organizations: acl.organizations,
      grantee: 'user',
    })
  }
}

async function loadUserAclSnapshots(em: EntityManager, userId: string): Promise<UserAclSnapshot[]> {
  const list = await findWithDecryption(em, UserAcl, { user: userId as unknown as User, deletedAt: null }, {}, { tenantId: null, organizationId: null })
  return list.map((acl) => ({
    tenantId: String(acl.tenantId),
    features: Array.isArray(acl.featuresJson) ? [...acl.featuresJson] : null,
    isSuperAdmin: Boolean(acl.isSuperAdmin),
    organizations: Array.isArray(acl.organizationsJson) ? [...acl.organizationsJson] : null,
  }))
}

async function restoreUserAcls(em: EntityManager, user: User, acls: UserAclSnapshot[]) {
  await lockUserRoleWriterAuthorizationState(em, { userIds: [String(user.id)], roleIds: [] })
  await em.nativeDelete(UserAcl, { user: String(user.id) })
  for (const acl of acls) {
    const entity = em.create(UserAcl, {
      user,
      tenantId: acl.tenantId,
      featuresJson: acl.features ?? null,
      isSuperAdmin: acl.isSuperAdmin,
      organizationsJson: acl.organizations ?? null,
      createdAt: new Date(),
    })
    em.persist(entity)
  }
  await em.flush()
}

async function loadUserCustomSnapshot(
  em: EntityManager,
  id: string,
  tenantId: string | null,
  organizationId: string | null
): Promise<Record<string, unknown>> {
  return await loadCustomFieldSnapshot(em, {
    entityId: E.auth.user,
    recordId: id,
    tenantId,
    organizationId,
  })
}

async function invalidateUserCache(
  ctx: CommandRuntimeContext,
  userId: string,
  tenantId?: string | null,
) {
  const effectiveTenantId = tenantId ?? ctx.auth?.tenantId ?? null
  try {
    const rbacService = ctx.container.resolve('rbacService') as {
      invalidateUserCache: (uid: string, tenantId?: string | null) => Promise<void>
    }
    await rbacService.invalidateUserCache(userId, effectiveTenantId)
  } catch {
    // RBAC not available
  }

  try {
    const cache = ctx.container.resolve('cache') as { deleteByTags?: (tags: string[]) => Promise<void> }
    if (cache?.deleteByTags) {
      const targetTenant = effectiveTenantId ?? getCurrentCacheTenant()
      if (targetTenant === getCurrentCacheTenant()) {
        await cache.deleteByTags([`rbac:user:${userId}`])
      } else {
        await runWithCacheTenant(targetTenant, () => cache.deleteByTags!([`rbac:user:${userId}`]))
      }
    }
  } catch {
    // cache not available
  }

  if (!effectiveTenantId) return
  try {
    const clearChannelInboxStates = tryResolve<MessagesClearChannelInboxStatesService>(
      ctx.container,
      'messagesClearChannelInboxStates',
    )
    if (!clearChannelInboxStates) return
    // Fork a clean EM so post-commit cross-module pruning stays isolated from user command mutations.
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    await clearChannelInboxStates.pruneForTenant(em, ctx.container, effectiveTenantId, userId)
  } catch (err) {
    logger.warn('Failed to prune channel inbox states after user change', {
      tenantId: effectiveTenantId,
      userId,
      err,
    })
    try {
      getTelemetryRuntime()?.reportError(err, {
        module: 'auth',
        code: 'auth.user_channel_inbox_state_prune_failed',
        attributes: {
          tenantId: effectiveTenantId,
          userId,
        },
      })
    } catch (reportErr) {
      logger.warn('Failed to report user channel inbox state prune error', { err: reportErr })
    }
  }
}

function diffRoleChanges(before: string[], after: string[]) {
  const beforeSet = new Set(before)
  const afterSet = new Set(after)
  const assigned = after.filter((role) => !beforeSet.has(role))
  const revoked = before.filter((role) => !afterSet.has(role))
  return { assigned, revoked }
}

function arrayEquals(left: string[] | undefined, right: string[]): boolean {
  if (!left) return false
  if (left.length !== right.length) return false
  return left.every((value, idx) => value === right[idx])
}

async function throwDuplicateEmailError(): Promise<never> {
  const { translate } = await resolveTranslations()
  const message = translate('auth.users.errors.emailExists', 'Email already in use')
  throw new CrudHttpError(400, {
    error: message,
    fieldErrors: { email: message },
    details: [{ path: ['email'], message, code: 'duplicate', origin: 'validation' }],
  })
}

async function throwReservedEmailError(): Promise<never> {
  const { translate } = await resolveTranslations()
  const message = translate('auth.users.errors.emailReserved', 'This email address is reserved for system use.')
  throw new CrudHttpError(400, {
    error: message,
    fieldErrors: { email: message },
    issues: [{ path: ['email'], message }],
    details: [{ path: ['email'], message, code: 'reserved', origin: 'validation' }],
  })
}

type ProtectedRoleFloorOptions = {
  deactivating?: boolean
  newRoles?: string[]
  deleting?: boolean
}

/**
 * True when the requested mutation can lower a role's active holder count. Guards the
 * floor check so that ordinary edits (display name, password, email) never take the
 * tenant-wide role lock — `PUT /api/auth/profile` routes every self-service password
 * change through `auth.users.update`, so an unconditional lock would serialize them.
 */
function couldReduceActiveHolders(options: ProtectedRoleFloorOptions): boolean {
  return options.deleting === true || options.deactivating === true || options.newRoles !== undefined
}

async function discoverProtectedRoleIds(
  em: EntityManager,
  tenantId: string | null,
  options: ProtectedRoleFloorOptions,
  ctx?: CommandRuntimeContext,
): Promise<string[]> {
  if (ctx?.systemActor === true || !couldReduceActiveHolders(options)) return []
  const normalizedTenantId = normalizeTenantId(tenantId) ?? null
  if (!normalizedTenantId) return []
  const roles = await findWithDecryption(em, Role, {
    tenantId: normalizedTenantId,
    minActiveHolders: { $gt: 0 },
    deletedAt: null,
  }, { orderBy: { id: 'ASC' } }, { tenantId: normalizedTenantId, organizationId: null })
  return roles.map((role) => String(role.id))
}

function requireReplayProtectedRoleIds(
  em: EntityManager,
  tenantId: string | null,
): readonly string[] {
  const normalizedTenantId = normalizeTenantId(tenantId) ?? null
  if (!normalizedTenantId) return []
  const transactionLifetime = getTransactionLifetime(em)
  const roleIds = transactionLifetime
    ? replayProtectedRoleIdsByTenant.get(transactionLifetime)?.get(normalizedTenantId)
    : undefined
  if (!roleIds) {
    throw new Error(`[internal] Replay protected-role lock footprint is missing tenant ${normalizedTenantId}`)
  }
  return roleIds
}

async function enforceProtectedRoleFloor(
  em: EntityManager,
  tenantId: string | null,
  userId: string,
  options: ProtectedRoleFloorOptions,
  ctx?: CommandRuntimeContext,
  lockedProtectedRoleIds?: readonly string[],
): Promise<void> {
  // Internal automation (CLI, migrations, tenant teardown) must never be blocked by the
  // floor. Superadmins are deliberately NOT exempt — see the spec's Risks section.
  if (ctx?.systemActor === true) return
  if (!couldReduceActiveHolders(options)) return

  const normalizedTenantId = normalizeTenantId(tenantId) ?? null
  if (!normalizedTenantId) return

  const protectedRoles = lockedProtectedRoleIds
    ? await findWithDecryption(em, Role, {
        id: { $in: [...lockedProtectedRoleIds] },
        tenantId: normalizedTenantId,
        minActiveHolders: { $gt: 0 },
        deletedAt: null,
      }, {
        orderBy: { id: 'ASC' },
        refresh: true,
      }, { tenantId: normalizedTenantId, organizationId: null })
    : await findWithDecryption(em, Role, {
        tenantId: normalizedTenantId,
        minActiveHolders: { $gt: 0 },
        deletedAt: null,
      }, {
        lockMode: LockMode.PESSIMISTIC_WRITE,
        orderBy: { id: 'ASC' },
      }, { tenantId: normalizedTenantId, organizationId: null })

  if (protectedRoles.length === 0) return

  const { translate } = await resolveTranslations()

  for (const role of protectedRoles) {
    const minFloor = role.minActiveHolders ?? 0
    if (minFloor <= 0) continue

    // Active links for this role, scoped to the tenant by the nested user filter so the
    // database — not a post-filter — enforces isolation. Deliberately NOT populated:
    // `findWithDecryption` runs `decryptEntityGraph` over loaded relations, which would
    // decrypt every admin's email and name on each check just to read their ids.
    const activeLinks = await findWithDecryption(em, UserRole, {
      role: role.id,
      deletedAt: null,
      user: {
        deletedAt: null,
        isConfirmed: true,
        tenantId: normalizedTenantId
      }
    }, {}, { tenantId: null, organizationId: null })

    // Count distinct user IDs in the tenant holding this role to prevent overcounting due to duplicate links
    const activeUserIds = Array.from(
      new Set(
        activeLinks
          .map((link) => {
            const userRef = link.user as unknown as { id?: string } | string | null | undefined
            const linkedUserId = typeof userRef === 'string' ? userRef : userRef?.id
            return linkedUserId ? String(linkedUserId) : null
          })
          .filter((id): id is string => !!id)
      )
    )

    // Is the target user currently one of the active holders?
    if (activeUserIds.includes(userId)) {
      // Determine if they will remain an active holder
      let willStillBeActiveHolder = true

      if (options.deleting || options.deactivating) {
        willStillBeActiveHolder = false
      } else if (options.newRoles !== undefined) {
        // Checking role list
        const desiredUnique = Array.from(new Set(options.newRoles.map((r) => r.trim().toLowerCase()).filter(Boolean)))
        const roleNameLower = role.name.toLowerCase()
        const hasRoleByName = desiredUnique.includes(roleNameLower) || desiredUnique.includes(String(role.id).toLowerCase())
        if (!hasRoleByName) {
          willStillBeActiveHolder = false
        }
      }

      if (!willStillBeActiveHolder) {
        const remaining = activeUserIds.length - 1
        if (remaining < minFloor) {
          throw new CrudHttpError(400, {
            error: translate('auth.users.errors.lastHolderOfCriticalRole', 'Cannot remove the last active holder of role "{roleName}"', { roleName: role.name })
          })
        }
      }
    }
  }
}
