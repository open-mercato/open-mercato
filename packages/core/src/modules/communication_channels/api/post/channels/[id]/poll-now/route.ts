import { NextResponse } from 'next/server'
import { z } from 'zod'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CommunicationChannel } from '../../../../../data/entities'
import {
  ChannelAccessDeniedError,
  assertCanManageChannel,
  channelOrgScopeWhereFromFilter,
} from '../../../../../lib/access-control'
import {
  channelNotFoundResponse,
  hasTenantWideChannelWriteAccess,
  isOutOfScopeOrglessPersonalChannel,
  organizationAccessDeniedResponse,
  resolveChannelRequestOrgScope,
  withScopedAuthOrg,
} from '../../../../../lib/request-org-scope'
import { COMMUNICATION_CHANNELS_QUEUES, getCommunicationChannelsQueue } from '../../../../../lib/queue'
import { isHubPolledChannel } from '../../../../../lib/polling-eligibility'
import type { PollChannelJobPayload } from '../../../../../workers/poll-channel'
import { validateRouteMutationGuard } from '../../../../../lib/route-mutation-guard'
import { tryAcquirePollLease, type PollLeaseStore } from '../../../../../lib/poll-lease'

const logger = createLogger('communication_channels').child({ component: 'poll-now' })

type RbacServiceLike = {
  loadAcl: (
    userId: string,
    scope: { tenantId: string | null; organizationId: string | null },
  ) => Promise<{ isSuperAdmin: boolean; features: string[]; organizations: string[] | null }>
}

export const metadata = {
  path: '/communication_channels/channels/[id]/poll-now',
  POST: {
    // Owner self-service: a user may sync their OWN mailbox (gated by
    // `connect_user_channel`). Polling a shared/tenant-wide channel still
    // requires `manage` — enforced per channel type by `assertCanManageChannel`.
    requireAuth: true,
    requireFeatures: ['communication_channels.connect_user_channel'],
  },
}

type RouteContext = {
  params: Promise<{ id: string }> | { id: string }
}

async function pollRefusal(key: string, fallback: string, code: string): Promise<Response> {
  let error = fallback
  try {
    const { translate } = await resolveTranslations()
    error = translate(key, fallback)
  } catch (cause) {
    try {
      getTelemetryRuntime()?.reportError(cause, {
        module: 'communication_channels',
        code: 'communication_channels.poll_refusal_translation_failed',
      })
    } catch {
      logger.warn('Failed to report poll refusal translation error', {
        code: 'communication_channels.poll_refusal_telemetry_failed',
        refusalCode: code,
      })
    }
  }
  return NextResponse.json({ error, code }, { status: 409 })
}

/**
 * Manual poll trigger — enqueues a single `poll-channel` job immediately so
 * the operator (or a demo) doesn't have to wait for the 60-second scheduler
 * tick + per-channel `poll_interval_seconds` window.
 *
 * Per-user access guard mirrors the rest of the channels API: only the channel
 * owner (or an admin with `communication_channels.admin`) can trigger a poll.
 */
export async function POST(req: Request, context: RouteContext): Promise<Response> {
  const { id } = await context.params
  if (!z.string().uuid().safeParse(id).success) {
    return NextResponse.json({ error: 'Invalid channel id' }, { status: 400 })
  }

  const auth = await getAuthFromRequest(req)
  if (!auth?.sub || !auth?.tenantId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const container = await createRequestContainer()
  const orgScope = await resolveChannelRequestOrgScope({ container, auth, request: req })
  if (!orgScope.ok) return orgScope.response
  if (orgScope.isEmpty) {
    return channelNotFoundResponse()
  }
  const { orgFilter, organizationId } = orgScope
  const em = (container.resolve('em') as EntityManager).fork()
  const dscope = { tenantId: auth.tenantId as string, organizationId }

  const channel = await findOneWithDecryption(
    em,
    CommunicationChannel,
    {
      id,
      tenantId: auth.tenantId as string,
      ...channelOrgScopeWhereFromFilter(orgFilter),
      deletedAt: null,
    },
    undefined,
    dscope,
  )
  if (!channel || isOutOfScopeOrglessPersonalChannel(channel, orgScope)) {
    return channelNotFoundResponse()
  }
  const channelOrgId = (channel as { organizationId?: string | null }).organizationId ?? null

  // Load features via RBAC so admin bypass is honoured.
  let userFeatures: string[] = []
  try {
    const rbac = container.resolve('rbacService') as RbacServiceLike
    const acl = await rbac.loadAcl(auth.sub as string, {
      tenantId: auth.tenantId as string,
      organizationId: channelOrgId ?? organizationId,
    })
    userFeatures = acl?.isSuperAdmin ? ['*'] : Array.isArray(acl?.features) ? acl.features : []
  } catch {
    userFeatures = []
  }
  try {
    assertCanManageChannel(
      { userId: (channel as { userId?: string | null }).userId },
      auth.sub as string,
      userFeatures,
      'communication_channels.manage',
    )
  } catch (err) {
    if (err instanceof ChannelAccessDeniedError) {
      return channelNotFoundResponse()
    }
    throw err
  }
  if (
    (channel as { userId?: string | null }).userId == null &&
    channelOrgId === null &&
    !(await hasTenantWideChannelWriteAccess({
      container,
      auth,
      orgScope,
      requiredFeatures: ['communication_channels.manage'],
    }))
  ) {
    return organizationAccessDeniedResponse()
  }

  if (!channel.isActive) {
    return pollRefusal(
      'communication_channels.errors.pollNowDisabled',
      'Channel is disabled',
      'channel_disabled',
    )
  }
  // Allow manual poll-now from 'connected' AND 'error' states. The operator's
  // intent in clicking "Poll now" while the channel is in error is exactly
  // "retry the connection right now"; a successful poll auto-resets status
  // back to 'connected' (see poll-channel.ts).
  // Block only the explicitly-broken lifecycle states.
  if (channel.status === 'requires_reauth') {
    return pollRefusal(
      'communication_channels.errors.pollNowRequiresReauth',
      'Channel needs reauthentication — reconnect from /backend/profile/communication-channels',
      'channel_requires_reauth',
    )
  }
  if (channel.status === 'disconnected') {
    return pollRefusal(
      'communication_channels.errors.pollNowDisconnected',
      'Channel is disconnected — reconnect to resume polling',
      'channel_disconnected',
    )
  }
  // The poll worker returns immediately for a channel whose adapter declares
  // real-time push, so enqueueing a job here would answer 202 for work that can
  // never run and the UI would promise messages that never arrive (#4980).
  if (!isHubPolledChannel(channel.capabilities)) {
    return pollRefusal(
      'communication_channels.errors.pollNowPushDriven',
      'Channel is push-driven — polling does not apply. Inbound messages arrive through the provider push connection.',
      'channel_push_driven',
    )
  }

  const guard = await validateRouteMutationGuard({
    container,
    req,
    auth: withScopedAuthOrg(auth, channelOrgId ?? organizationId),
    input: {
      resourceKind: 'communication_channels.channel',
      resourceId: channel.id,
      operation: 'custom',
      mutationPayload: { action: 'poll-now' },
    },
  })
  if ('response' in guard) return guard.response

  // Enqueue-time dedupe guard (#8713) — refuse when a poll-channel job is
  // already believed queued/running for this channel (e.g. the scheduled
  // tick just enqueued one). `cacheStore` is null only when the DI container
  // has no cache registered; fail open rather than block manual polls on that.
  let cacheStore: PollLeaseStore | null = null
  try {
    cacheStore = container.resolve('cache') as PollLeaseStore
  } catch {
    cacheStore = null
  }
  if (cacheStore) {
    const acquired = await tryAcquirePollLease(cacheStore, {
      tenantId: auth.tenantId as string,
      channelId: channel.id,
    })
    if (!acquired) {
      return pollRefusal(
        'communication_channels.errors.pollNowAlreadyQueued',
        'A poll is already queued or running for this channel. Try again in a moment.',
        'channel_poll_already_queued',
      )
    }
  }

  const queue = getCommunicationChannelsQueue(COMMUNICATION_CHANNELS_QUEUES.poll)
  const payload: PollChannelJobPayload = {
    channelId: channel.id,
    scope: {
      tenantId: auth.tenantId as string,
      organizationId: channelOrgId,
    },
    attempt: 1,
  }
  await queue.enqueue(payload as unknown as Record<string, unknown>)
  await guard.afterSuccess()

  return NextResponse.json(
    {
      ok: true,
      channelId: channel.id,
      queued: true,
      message: 'Poll queued — new messages will appear after the worker runs.',
    },
    { status: 202 },
  )
}

export const openApi = {
  tags: ['CommunicationChannels'],
  methods: {
    POST: {
      summary: 'Manually trigger a poll cycle for a channel (demo / operator override)',
      tags: ['CommunicationChannels'],
      responses: [
        { status: 202, description: 'Poll job enqueued' },
        { status: 400, description: 'Invalid channel id or organization scope' },
        { status: 401, description: 'Unauthorized' },
        { status: 403, description: 'Organization access is denied for a tenant-wide channel' },
        { status: 404, description: 'Channel not found' },
        {
          status: 409,
          description:
            'Channel disabled, not connected, push-driven (never polled), or a poll is already queued/running for it',
        },
      ],
    },
  },
}
export default POST
