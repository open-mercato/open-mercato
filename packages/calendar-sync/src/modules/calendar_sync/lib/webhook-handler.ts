import { createHash, timingSafeEqual } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { readBoundedRequestBody, WebhookBodyTooLargeError } from '@open-mercato/shared/lib/webhooks'
import { CommunicationChannel } from '@open-mercato/core/modules/communication_channels/data/entities'
import { CalendarConnection } from '../data/entities'
import { isCalendarOwnerActive } from './channel-reader'
import { getCalendarProviderAdapter } from './provider/registry'
import type { CalendarNotificationResult, CalendarProviderAdapter } from './provider/types'
import { enqueueInboundSync } from './queues'

const logger = createLogger('calendar_sync').child({ component: 'webhook' })

const MAX_NOTIFICATION_ITEMS = 100
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export type WebhookHandlerDeps = {
  em: EntityManager
  getAdapter?: (providerKey: string) => CalendarProviderAdapter | null
  enqueueInbound?: typeof enqueueInboundSync
  maxBodyBytes?: number
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

export function constantTimeTokenMatchesHash(token: string, expectedHexHash: string): boolean {
  if (!token || !expectedHexHash) return false
  const actualHex = sha256Hex(token)
  const a = Buffer.from(actualHex, 'utf8')
  const b = Buffer.from(expectedHexHash.trim().toLowerCase(), 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

function extractStoredTokenHash(channelState: Record<string, unknown> | null | undefined): string | null {
  if (!channelState || typeof channelState !== 'object') return null
  const candidates = [
    channelState.pushTokenHash,
    channelState.watchTokenHash,
    channelState.webhookTokenHash,
    channelState.tokenHash,
  ]
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim().length > 0) return c.trim()
  }
  // Also check nested push object if provider stores under push.*
  const nested = channelState.push
  if (nested && typeof nested === 'object') {
    const n = nested as Record<string, unknown>
    for (const key of ['tokenHash', 'pushTokenHash', 'watchTokenHash']) {
      if (typeof n[key] === 'string' && (n[key] as string).trim().length > 0) {
        return (n[key] as string).trim()
      }
    }
  }
  return null
}

function extractBaseChannelId(rawChannelId: string): string {
  // Providers may qualify watch ids as `<communication_channel_id>.<random>`
  const dot = rawChannelId.indexOf('.')
  return dot > 0 ? rawChannelId.slice(0, dot) : rawChannelId
}

export async function handleCalendarWebhookRequest(
  req: Request,
  providerKey: string,
  deps: WebhookHandlerDeps,
): Promise<Response> {
  // 1. Bounded body read FIRST before any adapter code or DB lookup
  let rawBody: string
  try {
    rawBody = await readBoundedRequestBody(
      req,
      deps.maxBodyBytes !== undefined ? { maxBytes: deps.maxBodyBytes } : undefined,
    )
  } catch (err) {
    if (err instanceof WebhookBodyTooLargeError) {
      const { t } = await resolveTranslations()
      return new Response(JSON.stringify({ error: t('calendar_sync.errors.webhookBodyTooLarge') }), {
        status: 413,
        headers: {
          'content-type': 'application/json',
          connection: 'close',
        },
      })
    }
    throw err
  }

  // 2. Lookup provider adapter
  const adapter = (deps.getAdapter ?? getCalendarProviderAdapter)(providerKey)
  if (!adapter || typeof adapter.parseNotification !== 'function') {
    const { t } = await resolveTranslations()
    return new Response(JSON.stringify({ error: t('calendar_sync.errors.unknownWebhookProvider') }), {
      status: 404,
      headers: { 'content-type': 'application/json' },
    })
  }

  const url = new URL(req.url)
  let parsed: CalendarNotificationResult
  try {
    parsed = adapter.parseNotification({ headers: req.headers, body: rawBody, query: url.searchParams })
  } catch {
    // Invalid provider input is a client error. Never log the body or token.
    return new Response(null, { status: 400 })
  }

  if (parsed.kind === 'validation') {
    // Always enforce text/plain; charset=utf-8 and nosniff regardless of adapter contentType
    return new Response(parsed.response.body, {
      status: parsed.response.status,
      headers: {
        'content-type': 'text/plain; charset=utf-8',
        'x-content-type-options': 'nosniff',
      },
    })
  }

  if (parsed.kind === 'sync' || parsed.kind === 'ignore') {
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }

  // parsed.kind === 'changes' -> verify each item against stored channel push state & return uniform 202
  if (parsed.items.length > MAX_NOTIFICATION_ITEMS) return new Response(null, { status: 413 })
  const enqueueFn = deps.enqueueInbound ?? enqueueInboundSync
  const em = deps.em.fork()
  const byChannel = new Map<string, typeof parsed.items>()
  for (const item of parsed.items) {
    if (typeof item?.channelId !== 'string' || typeof item.token !== 'string' || !item.token) continue
    const id = extractBaseChannelId(item.channelId).toLowerCase()
    if (!UUID_REGEX.test(id)) continue
    const items = byChannel.get(id) ?? []
    items.push(item)
    byChannel.set(id, items)
  }

  // Fetch each channel once. The request supplies no trusted tenant or organization.
  const channels = byChannel.size ? await em.find(CommunicationChannel, {
    id: { $in: [...byChannel.keys()] }, providerKey, deletedAt: null,
  }) : []
  const verified = channels.filter((channel) => {
    if (!channel.isActive || channel.status !== 'connected') return false
    const state = channel.channelState as Record<string, unknown> | null
    const hash = extractStoredTokenHash(state)
    if (!hash) return false
    return byChannel.get(channel.id)?.some((item) =>
      (state?.watchChannelId == null || state.watchChannelId === item.channelId)
      && constantTimeTokenMatchesHash(item.token, hash),
    )
  })
  const connections = verified.length ? await em.find(CalendarConnection, {
    $or: verified.map(({ id: channelId, tenantId }) => ({ channelId, tenantId })),
    providerKey, status: 'active', deletedAt: null,
  }) : []
  for (const connection of connections) {
    if (connection.userId && !(await isCalendarOwnerActive(em, connection.userId, connection.tenantId))) continue
    await enqueueFn({ connectionId: connection.id, tenantId: connection.tenantId })
  }
  if (verified.length < byChannel.size) {
    logger.debug('Dropped invalid or unknown calendar webhook items', {
      providerKey, acceptedCount: verified.length, droppedCount: byChannel.size - verified.length,
    })
  }

  // Uniform 202 regardless of item validity so callers cannot probe channel IDs
  return new Response(JSON.stringify({ accepted: true }), {
    status: 202,
    headers: { 'content-type': 'application/json' },
  })
}
