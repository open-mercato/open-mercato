import type { EntityManager } from '@mikro-orm/postgresql'
import { UniqueConstraintViolationException, type LockMode } from '@mikro-orm/core'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { CrudEventsConfig, CrudIndexerConfig } from '@open-mercato/shared/lib/crud/types'
import { E } from '#generated/entities.ids.generated'
import { UserDevice } from '../data/entities'
import type {
  CommandReplayAuthorizationArgs,
  CommandReplayOperation,
  CommandReplayScope,
  CommandRuntimeContext,
  CommandUndoLogEntry,
} from '@open-mercato/shared/lib/commands'
import { ensureOrganizationScope, ensureTenantScope } from '@open-mercato/shared/lib/commands/scope'
import { extractUndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { forbidden } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { assertActorCanModifySuperAdminUserTarget } from '@open-mercato/core/modules/auth/lib/grantChecks'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { deactivateDeviceCommandSchema, registerDeviceCommandSchema, updateDeviceCommandSchema } from '../data/validators'

export type DeviceSnapshot = {
  id: string
  tenantId: string
  organizationId: string | null
  userId: string
  deviceId: string
  platform: string
  clientAppVersion: string | null
  osVersion: string | null
  locale: string | null
  // Last-8 fingerprint of the push token — NEVER the plaintext. Audit snapshots and the undo payload
  // both persist to `action_logs` (no TTL, never purged, and `persistLog` permits a null tenantId the
  // encryption subscriber skips), so storing the real token there would leak a device credential
  // forever. The live encrypted column is the single source of truth; undo re-reads it (see applySnapshot).
  pushTokenFingerprint: string | null
  pushProvider: string | null
  pushTokenUpdatedAt: string | null
  lastSeenAt: string
  deletedAt: string | null
}

export type DeviceUndoPayload = {
  before?: DeviceSnapshot | null
  after?: DeviceSnapshot | null
}

export const deviceIndexer: CrudIndexerConfig<UserDevice> = {
  entityType: E.devices.user_device,
}

export const deviceEvents: CrudEventsConfig<UserDevice> = {
  module: 'devices',
  entity: 'user_device',
  persistent: true,
  buildPayload: (ctx) => ({
    id: ctx.identifiers.id,
    tenantId: ctx.identifiers.tenantId,
    organizationId: ctx.identifiers.organizationId,
  }),
}

function toDate(value: string | null | undefined): Date | null {
  if (!value) return null
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

// Persist at most the last 8 chars of the (long) provider token — never the full secret. Mirrors the
// delivery log's `token_snapshot` (push-fanout.ts) so audit/undo carry a stable, non-sensitive fingerprint.
function fingerprintPushToken(token: string | null): string | null {
  return token ? token.slice(-8) : null
}

export function serializeDevice(device: UserDevice): DeviceSnapshot {
  return {
    id: device.id,
    tenantId: device.tenantId,
    organizationId: device.organizationId ?? null,
    userId: device.userId,
    deviceId: device.deviceId,
    platform: device.platform,
    clientAppVersion: device.clientAppVersion ?? null,
    osVersion: device.osVersion ?? null,
    locale: device.locale ?? null,
    pushTokenFingerprint: fingerprintPushToken(device.pushToken ?? null),
    pushProvider: device.pushProvider ?? null,
    pushTokenUpdatedAt: device.pushTokenUpdatedAt ? device.pushTokenUpdatedAt.toISOString() : null,
    lastSeenAt: device.lastSeenAt.toISOString(),
    deletedAt: device.deletedAt ? device.deletedAt.toISOString() : null,
  }
}

export function applySnapshot(device: UserDevice, snapshot: DeviceSnapshot): void {
  device.platform = snapshot.platform as UserDevice['platform']
  device.clientAppVersion = snapshot.clientAppVersion
  device.osVersion = snapshot.osVersion
  device.locale = snapshot.locale
  // The push credential triple (token, provider, token_updated_at) is deliberately NOT restored from a
  // snapshot. The snapshot carries only a fingerprint, and the token is a device-issued credential whose
  // live encrypted column is authoritative — undo preserves whatever token the device currently holds.
  // Restoring a stale token, or the redacted/undecryptable placeholder a snapshot could otherwise carry,
  // would unrecoverably brick delivery. Reverting metadata is safe; reverting the secret is not.
  device.lastSeenAt = toDate(snapshot.lastSeenAt) ?? new Date()
  device.deletedAt = toDate(snapshot.deletedAt)
}

export function applyPushRegistration(
  device: UserDevice,
  provider: string | null | undefined,
  token: string | null | undefined,
  now: Date,
): void {
  if (provider !== undefined) {
    if (device.pushProvider && device.pushProvider !== provider && token === undefined) {
      device.pushToken = null
      device.pushTokenUpdatedAt = null
    }
    device.pushProvider = provider
  }
  if (token !== undefined) {
    device.pushToken = token
    device.pushTokenUpdatedAt = now
  }
}

export async function loadExistingDevice(
  em: EntityManager,
  // organizationId is part of the device identity (a null value matches IS NULL, mirroring the
  // coalesce(...) bucket in the unique index), so a device is looked up per (tenant, org, user, device).
  scope: { tenantId: string; organizationId: string | null; userId: string; deviceId: string },
  options: { lockMode?: LockMode } = {},
): Promise<UserDevice | null> {
  // push_token is encrypted at rest; decrypt on read so snapshots/undo payloads keep the plaintext.
  const dscope = { tenantId: scope.tenantId, organizationId: scope.organizationId }
  const lock = options.lockMode ? { lockMode: options.lockMode } : undefined
  const active = await findOneWithDecryption(em, UserDevice, { ...scope, deletedAt: null }, lock, dscope)
  if (active) return active
  return findOneWithDecryption(em, UserDevice, scope, { ...lock, orderBy: { createdAt: 'desc' } }, dscope)
}

// Postgres SQLSTATE for unique_violation. MikroORM doesn't re-export pg error codes, so name it here.
const PG_UNIQUE_VIOLATION = '23505'

// A concurrent first-registration of the same (tenant, org, user, device_id) loses the race against the
// partial unique index. Surface it as a 409 conflict instead of a raw 500 — the endpoint is an
// idempotent upsert, so the caller can simply re-issue the request to land on the existing row.
export function isDeviceUniqueViolation(error: unknown): boolean {
  if (error instanceof UniqueConstraintViolationException) return true
  if (!error || typeof error !== 'object') return false
  if ((error as { code?: string }).code === PG_UNIQUE_VIOLATION) return true
  const message = (error as { message?: string }).message
  return typeof message === 'string' && message.toLowerCase().includes('duplicate key')
}

type DeviceReplayCommandKind = 'register' | 'update' | 'deactivate'

const deviceReplaySchemas = {
  register: registerDeviceCommandSchema,
  update: updateDeviceCommandSchema,
  deactivate: deactivateDeviceCommandSchema,
}

function normalizeNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function extractStoredDeviceRedoInput(logEntry: CommandUndoLogEntry): unknown {
  const payload = logEntry.commandPayload
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null
  const record = payload as Record<string, unknown>
  if ('__redoInput' in record && record.__redoInput && typeof record.__redoInput === 'object') {
    return record.__redoInput
  }
  return null
}

async function hasDevicesAdminFeature(
  rbacService: Partial<RbacService>,
  em: EntityManager,
  userId: string,
  scope: { tenantId: string; organizationId: string | null },
  allowCachedFallback: boolean,
): Promise<boolean> {
  if (scope.organizationId === null) {
    if (typeof rbacService.resolveFeatureOrganizationAccessWithEntityManager === 'function') {
      const access = await rbacService.resolveFeatureOrganizationAccessWithEntityManager(
        em,
        userId,
        ['devices.admin'],
        { tenantId: scope.tenantId },
      )
      return access?.unrestricted === true
    }
    if (allowCachedFallback && typeof rbacService.resolveFeatureOrganizationAccess === 'function') {
      const access = await rbacService.resolveFeatureOrganizationAccess(
        userId,
        ['devices.admin'],
        { tenantId: scope.tenantId },
      )
      return access?.unrestricted === true
    }
    return false
  }
  if (typeof rbacService.userHasAllFeaturesWithEntityManager === 'function') {
    return rbacService.userHasAllFeaturesWithEntityManager(em, userId, ['devices.admin'], scope)
  }
  if (allowCachedFallback && typeof rbacService.userHasAllFeatures === 'function') {
    return rbacService.userHasAllFeatures(userId, ['devices.admin'], scope)
  }
  return false
}

function resolveAuthoritativeDeviceOrganizationId(params: {
  commandKind: DeviceReplayCommandKind
  device: UserDevice | null
  replayInput: { organizationId?: string | null } | null
  snapshots: DeviceUndoPayload | null
}): string | null {
  const { commandKind, device, replayInput, snapshots } = params
  if (device) {
    return normalizeNonEmptyString(device.organizationId)
  }
  if (replayInput && 'organizationId' in replayInput && replayInput.organizationId !== undefined) {
    return normalizeNonEmptyString(replayInput.organizationId)
  }
  const primarySnapshot = commandKind === 'register' ? snapshots?.after : snapshots?.before
  if (primarySnapshot && 'organizationId' in primarySnapshot && primarySnapshot.organizationId !== undefined) {
    return normalizeNonEmptyString(primarySnapshot.organizationId)
  }
  const secondarySnapshot = commandKind === 'register' ? snapshots?.before : snapshots?.after
  if (secondarySnapshot && 'organizationId' in secondarySnapshot && secondarySnapshot.organizationId !== undefined) {
    return normalizeNonEmptyString(secondarySnapshot.organizationId)
  }
  return null
}

export async function resolveDeviceReplayScope(
  commandKind: DeviceReplayCommandKind,
  params: {
    operation: CommandReplayOperation
    ctx: CommandRuntimeContext
    logEntry: CommandUndoLogEntry
    em: unknown
  },
): Promise<CommandReplayScope> {
  const { operation, ctx, logEntry } = params
  const snapshots = extractUndoPayload<DeviceUndoPayload>(logEntry)
  let replayInput: ReturnType<(typeof deviceReplaySchemas)[DeviceReplayCommandKind]['parse']> | null = null
  if (operation === 'redo') {
    const candidate = extractStoredDeviceRedoInput(logEntry)
    if (candidate !== null && candidate !== undefined) {
      const parsed = deviceReplaySchemas[commandKind].safeParse(candidate)
      if (parsed.success) replayInput = parsed.data
    }
  }

  const undoResourceId = commandKind === 'register' ? snapshots?.after?.id : snapshots?.before?.id
  const resourceId = replayInput && 'id' in replayInput
    ? replayInput.id
    : operation === 'undo'
      ? undoResourceId ?? logEntry.resourceId
      : logEntry.resourceId

  const authTenantId = normalizeNonEmptyString(ctx.auth?.tenantId)
  const fallbackTenantId = normalizeNonEmptyString(replayInput?.tenantId)
    ?? normalizeNonEmptyString(snapshots?.after?.tenantId)
    ?? normalizeNonEmptyString(snapshots?.before?.tenantId)
    ?? normalizeNonEmptyString(logEntry.tenantId)
    ?? authTenantId

  const em = (params.em && typeof (params.em as Partial<EntityManager>).findOne === 'function')
    ? (params.em as EntityManager)
    : (ctx.transactionalEm ?? tryResolve<EntityManager>(ctx.container, 'em') ?? null)

  let device: UserDevice | null = null
  if (resourceId && authTenantId && em) {
    device = await findOneWithDecryption(
      em,
      UserDevice,
      { id: resourceId, tenantId: authTenantId },
      { disableIdentityMap: true },
      { tenantId: authTenantId, organizationId: null },
    )
  }

  const tenantId = normalizeNonEmptyString(device?.tenantId) ?? fallbackTenantId
  const organizationId = resolveAuthoritativeDeviceOrganizationId({
    commandKind,
    device,
    replayInput,
    snapshots,
  })
  return { tenantId, organizationId }
}

async function verifyDeviceReplayAccess(
  commandKind: DeviceReplayCommandKind,
  params: {
    operation: CommandReplayOperation
    input: unknown
    ctx: CommandRuntimeContext
    logEntry: CommandUndoLogEntry
    em?: unknown
    readOnly?: boolean
  },
): Promise<void> {
  const { operation, input, ctx, logEntry, readOnly = false } = params
  if (ctx.systemActor === true && !ctx.auth) return
  const auth = ctx.auth
  if (!auth?.tenantId || !auth.sub || auth.isApiKey) {
    const { translate } = await resolveTranslations()
    throw forbidden(translate('devices.errors.forbidden', 'Access denied'))
  }
  if (logEntry.tenantId) ensureTenantScope(ctx, logEntry.tenantId)

  let replayInput: ReturnType<(typeof deviceReplaySchemas)[DeviceReplayCommandKind]['parse']> | null = null
  if (operation === 'redo') {
    if (readOnly) {
      const candidate = input ?? extractStoredDeviceRedoInput(logEntry)
      if (candidate === null || candidate === undefined) {
        const { translate } = await resolveTranslations()
        throw forbidden(translate('devices.errors.forbidden', 'Access denied'))
      }
      const parsed = deviceReplaySchemas[commandKind].safeParse(candidate)
      if (!parsed.success) {
        const { translate } = await resolveTranslations()
        throw forbidden(translate('devices.errors.forbidden', 'Access denied'))
      }
      replayInput = parsed.data
    } else {
      replayInput = deviceReplaySchemas[commandKind].parse(input)
    }
  }
  if (replayInput) {
    ensureTenantScope(ctx, replayInput.tenantId)
    if (replayInput.organizationId) ensureOrganizationScope(ctx, replayInput.organizationId)
  }

  const snapshots = extractUndoPayload<DeviceUndoPayload>(logEntry)
  if (snapshots?.before?.tenantId) ensureTenantScope(ctx, snapshots.before.tenantId)
  if (snapshots?.after?.tenantId) ensureTenantScope(ctx, snapshots.after.tenantId)
  if (snapshots?.before?.organizationId) ensureOrganizationScope(ctx, snapshots.before.organizationId)
  if (snapshots?.after?.organizationId) ensureOrganizationScope(ctx, snapshots.after.organizationId)

  const undoResourceId = commandKind === 'register' ? snapshots?.after?.id : snapshots?.before?.id
  const resourceId = replayInput && 'id' in replayInput
    ? replayInput.id
    : operation === 'undo'
      ? undoResourceId ?? logEntry.resourceId
      : logEntry.resourceId

  const em = (params.em && typeof (params.em as Partial<EntityManager>).findOne === 'function')
    ? (params.em as EntityManager)
    : (ctx.transactionalEm ?? (ctx.container.resolve('em') as EntityManager))

  const device = resourceId
    ? await findOneWithDecryption(
        em,
        UserDevice,
        { id: resourceId, tenantId: auth.tenantId },
        { disableIdentityMap: true },
        { tenantId: auth.tenantId, organizationId: null },
      )
    : null

  const targetUserIds = new Set<string>()
  if (device) {
    if (device.organizationId) ensureOrganizationScope(ctx, device.organizationId)
    const deviceUserId = normalizeNonEmptyString(device.userId)
    if (deviceUserId) targetUserIds.add(deviceUserId)
  }
  const beforeUserId = normalizeNonEmptyString(snapshots?.before?.userId)
  if (beforeUserId) targetUserIds.add(beforeUserId)
  const afterUserId = normalizeNonEmptyString(snapshots?.after?.userId)
  if (afterUserId) targetUserIds.add(afterUserId)
  if (replayInput && 'userId' in replayInput) {
    const inputUserId = normalizeNonEmptyString(replayInput.userId)
    if (inputUserId) targetUserIds.add(inputUserId)
  }

  const nonSelfTargetUserIds = Array.from(targetUserIds).filter((userId) => userId !== auth.sub)
  const requiresAdmin = targetUserIds.size === 0 || nonSelfTargetUserIds.length > 0
  if (!requiresAdmin) return

  const rbacService = tryResolve<RbacService>(ctx.container, 'rbacService')
    ?? (ctx.container.resolve('rbacService') as RbacService | null | undefined)
  if (!rbacService) {
    const { translate } = await resolveTranslations()
    throw forbidden(translate('devices.errors.forbidden', 'Access denied'))
  }

  const targetOrganizationId = resolveAuthoritativeDeviceOrganizationId({
    commandKind,
    device,
    replayInput,
    snapshots,
  })
  if (targetOrganizationId) {
    ensureOrganizationScope(ctx, targetOrganizationId)
  }

  const hasAdmin = await hasDevicesAdminFeature(
    rbacService,
    em,
    auth.sub,
    { tenantId: auth.tenantId, organizationId: targetOrganizationId },
    readOnly,
  )
  if (!hasAdmin) {
    const { translate } = await resolveTranslations()
    throw forbidden(translate('devices.errors.forbidden', 'Access denied'))
  }

  for (const targetUserId of nonSelfTargetUserIds) {
    await assertActorCanModifySuperAdminUserTarget({
      em,
      rbacService,
      actorUserId: auth.sub,
      tenantId: auth.tenantId,
      organizationId: ctx.selectedOrganizationId ?? auth.orgId ?? null,
      targetUserId,
    })
  }
}

export async function authorizeDeviceReplay(
  commandKind: DeviceReplayCommandKind,
  { operation, input, ctx, logEntry }: CommandReplayAuthorizationArgs<unknown>,
): Promise<void> {
  await verifyDeviceReplayAccess(commandKind, {
    operation,
    input,
    ctx,
    logEntry,
    readOnly: false,
  })
}

export async function canReplayDevice(
  commandKind: DeviceReplayCommandKind,
  params: {
    operation: CommandReplayOperation
    ctx: CommandRuntimeContext
    logEntry: CommandUndoLogEntry
    em: unknown
  },
): Promise<boolean> {
  try {
    await verifyDeviceReplayAccess(commandKind, {
      operation: params.operation,
      input: undefined,
      ctx: params.ctx,
      logEntry: params.logEntry,
      em: params.em,
      readOnly: true,
    })
    return true
  } catch {
    return false
  }
}
