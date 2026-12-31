import { createHash } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { raw, type EntityName } from '@mikro-orm/core'
import type { ChannelAdapter } from '@open-mercato/core/modules/communication_channels/lib/adapter'
import {
  DEVICE_UNREGISTERED,
  supportsReceiptChecking,
} from '@open-mercato/core/modules/communication_channels/lib/push-adapter'
import type { CommunicationChannel } from '@open-mercato/core/modules/communication_channels/data/entities'
import type { UserDevice } from '@open-mercato/core/modules/devices/data/entities'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { PushNotificationDelivery } from '../data/entities'
import { tryDeactivateUnregisteredDevice } from './push-delivery'

const logger = createLogger('push_notifications')

type Resolve = <T = unknown>(name: string) => T

interface ChannelAdapterRegistryLike {
  list(): ChannelAdapter[]
  get(providerKey: string): ChannelAdapter | undefined
}

interface CredentialsServiceLike {
  resolve(
    integrationId: string,
    scope: { tenantId: string; organizationId: string; userId?: string | null },
  ): Promise<Record<string, unknown> | null>
}

export type ReceiptReaperResult = { checked: number; unregistered: number }

// A receipt only exists after the provider has attempted handoff to FCM/APNs, so a just-`sent` row has
// nothing to poll yet. Wait MIN_AGE before the first check (Expo recommends ~15m) and stop looking after
// MAX_AGE — a row not resolved within the window is left as `sent` (best-effort hygiene, not a
// correctness guarantee). Both tunable; MAX is clamped above MIN so the window is always non-empty.
// Parse an int env var, falling back to `fallback` only when it is unset/non-numeric — a legitimately
// configured `0` is preserved (`|| fallback` would coerce it, since `0` is falsy).
function envInt(name: string, fallback: number): number {
  const parsed = Number.parseInt(process.env[name] ?? '', 10)
  return Number.isFinite(parsed) ? parsed : fallback
}
// A negative value must NOT collapse to 0 (that would poll before any receipt exists and mark the
// delivery `receiptChecked` forever). Preserve a legitimately-configured 0 but floor a negative back to
// the default — mirroring the reaper's `raw >= MIN ? raw : DEFAULT` guard (resolveReclaimBatchLimit).
const RECEIPT_MIN_AGE_MINUTES_RAW = envInt('OM_PUSH_RECEIPT_MIN_AGE_MINUTES', 15)
const RECEIPT_MIN_AGE_MS = (RECEIPT_MIN_AGE_MINUTES_RAW >= 0 ? RECEIPT_MIN_AGE_MINUTES_RAW : 15) * 60 * 1000
const RECEIPT_MAX_AGE_MS = Math.max(
  RECEIPT_MIN_AGE_MS + 60 * 1000,
  envInt('OM_PUSH_RECEIPT_MAX_AGE_MINUTES', 60) * 60 * 1000,
)
// Bound the per-tick scan so a busy tenant's `sent` backlog cannot fetch an unbounded row set.
const RECEIPT_BATCH_LIMIT = Math.max(1, envInt('OM_PUSH_RECEIPT_BATCH_LIMIT', 500))

/** The provider ticket id persisted by the send path, or null when there is nothing to poll. */
function ticketIdOf(delivery: PushNotificationDelivery): string | null {
  const id = (delivery.providerResponse as { externalMessageId?: unknown } | null | undefined)?.externalMessageId
  return typeof id === 'string' && id.length > 0 ? id : null
}

/** A row whose receipt was already resolved on a prior sweep — skip it (marker is JSON, no migration). */
function isReceiptChecked(delivery: PushNotificationDelivery): boolean {
  return (delivery.providerResponse as { receiptChecked?: unknown } | null | undefined)?.receiptChecked === true
}

function readSentTokenGeneration(delivery: PushNotificationDelivery): { hash: string; updatedAt: Date } | null {
  const generation = delivery.providerResponse?.sentTokenGeneration
  if (!generation || typeof generation !== 'object' || !('hash' in generation) || !('updatedAt' in generation)) return null
  const { hash, updatedAt } = generation
  if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash) || typeof updatedAt !== 'string') return null
  const version = new Date(updatedAt)
  return Number.isNaN(version.getTime()) ? null : { hash, updatedAt: version }
}

const MAX_CLEANUP_FAILURES = 3

async function collectReceipts(
  em: EntityManager,
  scope: { tenantId: string },
  resolve: Resolve,
<<<<<<< HEAD
  now: Date = new Date(),
): Promise<ReceiptReaperResult> {
=======
  now: Date,
): Promise<Map<PushNotificationDelivery, boolean>> {
  const resolved = new Map<PushNotificationDelivery, boolean>()
>>>>>>> ca0b4bb4f6 (fix(communications): preserve scheduled recipients, inbox progress and notification delivery (#14418) (#14422))
  const registry = resolve('channelAdapterRegistry') as ChannelAdapterRegistryLike | undefined
  if (!registry) return resolved
  const providers = registry.list().filter(supportsReceiptChecking).map((adapter) => adapter.providerKey)
  if (providers.length === 0) return resolved

  const workableRow = raw(
    `(nullif(provider_response->>'externalMessageId', '') is not null and coalesce((provider_response->>'receiptChecked')::boolean, false) = false)`,
  )
  const candidates = await em.find(
    PushNotificationDelivery,
    {
      tenantId: scope.tenantId,
      status: 'sent',
      provider: { $in: providers },
      sentAt: { $gte: new Date(now.getTime() - RECEIPT_MAX_AGE_MS), $lte: new Date(now.getTime() - RECEIPT_MIN_AGE_MS) },
      [workableRow as unknown as string]: true,
    },
    { limit: RECEIPT_BATCH_LIMIT, orderBy: { sentAt: 'asc' } },
  )

  const byProvider = new Map<string, { ticketId: string; delivery: PushNotificationDelivery }[]>()
  for (const delivery of candidates) {
    if (isReceiptChecked(delivery)) continue
    const ticketId = ticketIdOf(delivery)
    if (!ticketId) continue
    const list = byProvider.get(delivery.provider) ?? []
    list.push({ ticketId, delivery })
    byProvider.set(delivery.provider, list)
  }
  if (byProvider.size === 0) return resolved

  let credentialsService: CredentialsServiceLike | undefined
  try {
    credentialsService = resolve('integrationCredentialsService') as CredentialsServiceLike | undefined
  } catch {
    credentialsService = undefined
  }
  const ChannelRef = resolve('CommunicationChannel') as EntityName<CommunicationChannel>

  for (const [provider, entries] of byProvider) {
    const adapter = registry.get(provider)
    if (!adapter || !supportsReceiptChecking(adapter)) continue

    const channel = await em.findOne(ChannelRef, {
      tenantId: scope.tenantId,
      providerKey: provider,
      channelType: 'push',
      isActive: true,
      deletedAt: null,
    })
    if (!channel) continue

    // Credentials are keyed by the CHANNEL's org context, mirroring the send path (see push-delivery).
    const credentialScope = {
      tenantId: scope.tenantId,
      organizationId: channel.organizationId ?? scope.tenantId,
      userId: channel.userId ?? null,
    }
    let credentials: Record<string, unknown> = {}
    if (channel.credentialsRef && credentialsService) {
      credentials = (await credentialsService.resolve(`channel_${provider}`, credentialScope).catch(() => null)) ?? {}
    }

    const byTicket = new Map<string, PushNotificationDelivery[]>()
    for (const entry of entries) {
      const list = byTicket.get(entry.ticketId) ?? []
      list.push(entry.delivery)
      byTicket.set(entry.ticketId, list)
    }

    let outcomes
    try {
      outcomes = await adapter.checkReceipts([...byTicket.keys()], credentials)
    } catch (error) {
      getTelemetryRuntime()?.reportError(error, { module: 'push_notifications', code: 'push_notifications.receipt_check_failed' })
      logger.error('Push receipt check failed', {
        tenantId: scope.tenantId,
        provider,
        error: error instanceof Error ? error.message : String(error),
      })
      continue
    }

    for (const outcome of outcomes) {
      for (const delivery of byTicket.get(outcome.ticketId) ?? []) {
        resolved.set(delivery, outcome.unregistered)
      }
    }
  }
  return resolved
}

type DeviceCleanup = {
  input: Parameters<typeof tryDeactivateUnregisteredDevice>[1]
  deliveries: PushNotificationDelivery[]
}

export async function checkPushReceipts(
  em: EntityManager,
  scope: { tenantId: string },
  resolve: Resolve,
  now: Date = new Date(),
  container: CommandRuntimeContext['container'] | undefined = undefined,
): Promise<ReceiptReaperResult> {
  const receipts = await collectReceipts(em, scope, resolve, now)
  const pending = await em.find(
    PushNotificationDelivery,
    {
      tenantId: scope.tenantId,
      status: 'sent',
      lastError: DEVICE_UNREGISTERED,
      [raw("provider_response->>'receiptCleanupPending'") as unknown as string]: 'true',
    },
    { limit: RECEIPT_BATCH_LIMIT, orderBy: { updatedAt: 'asc' } },
  )
  if (!receipts.size && !pending.length) return { checked: 0, unregistered: 0 }

  const cleanups = new Map<string, DeviceCleanup>()
  const rejected = [...pending]
  for (const [delivery, unregistered] of receipts) {
    if (unregistered) rejected.push(delivery)
  }
  const devicesById = new Map<string, UserDevice>()
  if (rejected.length) {
    const ids = [...new Set(rejected.map((delivery) => delivery.userDeviceId))]
    const devices = await findWithDecryption(
      em,
      resolve('UserDevice') as EntityName<UserDevice>,
      { id: { $in: ids }, tenantId: scope.tenantId, deletedAt: null },
      undefined,
      { tenantId: scope.tenantId },
    )
    for (const device of devices) devicesById.set(device.id, device)
  }

  for (const [delivery, unregistered] of receipts) {
    delivery.providerResponse = {
      ...delivery.providerResponse,
      receiptChecked: true,
      ...(unregistered ? { unregistered: true } : {}),
    }
    if (unregistered) delivery.lastError = DEVICE_UNREGISTERED
  }
  for (const delivery of rejected) {
    const device = devicesById.get(delivery.userDeviceId)
    const generation = readSentTokenGeneration(delivery)
    if (
      !device?.pushToken ||
      !generation ||
      device.pushProvider !== delivery.provider ||
      device.pushTokenUpdatedAt?.getTime() !== generation.updatedAt.getTime() ||
      createHash('sha256').update(device.pushToken).digest('hex') !== generation.hash
    ) {
      if (delivery.providerResponse?.receiptCleanupPending) {
        delivery.providerResponse = { ...delivery.providerResponse, receiptCleanupPending: false }
      }
      continue
    }
    delivery.providerResponse = { ...delivery.providerResponse, receiptCleanupPending: true }
    const cleanup = cleanups.get(device.id)
    if (cleanup) {
      cleanup.deliveries.push(delivery)
    } else {
      cleanups.set(device.id, {
        input: {
          id: device.id,
          tenantId: device.tenantId,
          userId: device.userId,
          organizationId: device.organizationId ?? null,
<<<<<<< HEAD
          expectedPushToken: generation,
        })
        unregistered += 1
      }
    }
    await em.flush()
    for (const input of toDeactivate.values()) {
      await softDeleteUnregisteredDevice(resolve, input)
=======
          expectedPushToken: { ...generation, provider: delivery.provider },
        },
        deliveries: [delivery],
      })
>>>>>>> ca0b4bb4f6 (fix(communications): preserve scheduled recipients, inbox progress and notification delivery (#14418) (#14422))
    }
  }
  await em.flush()

  let unregistered = 0
  for (const { input, deliveries } of cleanups.values()) {
    const outcome = await tryDeactivateUnregisteredDevice(resolve, input, container)
    if (outcome === 'deactivated') unregistered += 1
    for (const delivery of deliveries) {
      const previous = delivery.providerResponse?.receiptCleanupFailures
      const failures = (typeof previous === 'number' ? previous : 0) + (outcome === 'failed' ? 1 : 0)
      delivery.providerResponse = {
        ...delivery.providerResponse,
        receiptCleanupPending: outcome === 'failed' && failures < MAX_CLEANUP_FAILURES,
        ...(failures > 0 ? { receiptCleanupFailures: failures } : {}),
      }
    }
  }
  if (cleanups.size) await em.flush()
  return { checked: receipts.size, unregistered }
}
