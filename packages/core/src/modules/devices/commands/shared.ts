import type { EntityManager } from '@mikro-orm/postgresql'
import { UniqueConstraintViolationException, type LockMode } from '@mikro-orm/core'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { CrudEventsConfig, CrudIndexerConfig } from '@open-mercato/shared/lib/crud/types'
import { E } from '#generated/entities.ids.generated'
import { UserDevice } from '../data/entities'
import type { CommandReplayAuthorizationArgs } from '@open-mercato/shared/lib/commands'
import { ensureOrganizationScope, ensureTenantScope } from '@open-mercato/shared/lib/commands/scope'
import { extractUndoPayload } from '@open-mercato/shared/lib/commands/undo'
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

export async function authorizeDeviceReplay(
  commandKind: DeviceReplayCommandKind,
  { operation, input, ctx, logEntry }: CommandReplayAuthorizationArgs<unknown>,
): Promise<void> {
  const auth = ctx.auth
  if (!auth?.tenantId || !auth.sub || auth.isApiKey) {
    const { translate } = await resolveTranslations()
    throw forbidden(translate('devices.errors.forbidden', 'Access denied'))
  }
  if (logEntry.tenantId) ensureTenantScope(ctx, logEntry.tenantId)
  const replayInput = operation === 'redo' ? deviceReplaySchemas[commandKind].parse(input) : null
  if (replayInput) {
    ensureTenantScope(ctx, replayInput.tenantId)
    if (replayInput.organizationId) ensureOrganizationScope(ctx, replayInput.organizationId)
  }
  const snapshots = extractUndoPayload<DeviceUndoPayload>(logEntry)
  const undoResourceId = commandKind === 'register' ? snapshots?.after?.id : snapshots?.before?.id
  const resourceId = replayInput && 'id' in replayInput
    ? replayInput.id
    : operation === 'undo'
      ? undoResourceId ?? logEntry.resourceId
      : logEntry.resourceId
  const em = ctx.transactionalEm ?? (ctx.container.resolve('em') as EntityManager)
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
    targetUserIds.add(device.userId)
  }
  if (commandKind === 'register' && replayInput) targetUserIds.add(replayInput.userId)
  const authorizedOrganizationId =
    ctx.selectedOrganizationId
    ?? device?.organizationId
    ?? replayInput?.organizationId
    ?? null
  for (const targetUserId of targetUserIds) {
    if (targetUserId === auth.sub) continue
    await assertActorCanModifySuperAdminUserTarget({
      em,
      rbacService: ctx.container.resolve('rbacService') as RbacService,
      actorUserId: auth.sub,
      tenantId: auth.tenantId,
      organizationId: authorizedOrganizationId,
      targetUserId,
    })
  }
}
