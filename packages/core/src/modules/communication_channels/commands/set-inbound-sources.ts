import { organizationEventScope } from '@open-mercato/shared/lib/events/organization-scope'
import type { AwilixContainer } from 'awilix'
import type { CommandHandler } from '@open-mercato/shared/lib/commands'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { isTransientLockDbError } from '@open-mercato/shared/lib/db/pg-errors'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { CommunicationChannel } from '../data/entities'
import { getChannelAdapterRegistry } from '../lib/adapter-registry-singleton'
import { refreshCredentialsIfNeeded } from '../lib/credential-refresh'
import { resolveChannelCredentials, type ChannelCredentialsService } from '../lib/channel-credentials'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import { assertCanManageChannel, channelOrgScopeWhere } from '../lib/access-control'
import { withLockedChannel } from '../lib/channel-state-write'
import {
  InboundSourcesWritesFrozenError,
  assertInboundSourcesWritesOpen,
  inboundSourcesWriterLock,
} from '../lib/inbound-sources-fence'
import { emitCommunicationChannelsEvent } from '../events'
import type { ChannelAdapter, InboundSourceIssue, InboundSourceOption, InboundSourcesChangePlan } from '../lib/adapter'
import {
  INBOUND_SOURCES_MANAGE_FEATURE,
  INBOUND_SOURCES_RESOURCE_KIND,
  effectiveInboundSources,
  inboundSourcesVersion,
  isInboundSourceIssueError,
  missingInboundSources,
  readStoredInboundSources,
  resolveInboundSourcesSelection,
} from '../lib/inbound-sources'
import { pushRegister, scheduleWatchReconciliation } from './push-register'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'

const logger = createLogger('communication_channels').child({ component: 'inbound-sources' })

/**
 * Access matrix (spec D6): a personal channel is changed by its owner holding
 * `connect_user_channel`; a shared channel by a holder of
 * `channel.inbound_sources.manage` alone, so the feature can be delegated
 * without the personal-channel feature. Everything else is a masked 404.
 */
const CONNECT_USER_CHANNEL_FEATURE = 'communication_channels.connect_user_channel'

export interface InboundSourcesScope {
  tenantId: string
  organizationId: string | null
  userId: string
  userFeatures: string[]
}

export interface InboundSourcesView {
  channelId: string
  supported: boolean
  inboundSources: string[] | null
  effectiveSources: string[]
  version: string | null
  available: InboundSourceOption[]
  missing: string[]
  providerError: { code: string } | null
}

export interface SetInboundSourcesResult {
  channelId: string
  /** The channel's own organization (`null` for a tenant-wide channel); used for the action log. */
  channelOrganizationId: string | null
  previousSources: string[] | null
  inboundSources: string[] | null
  version: string | null
  unchanged: boolean
  /** `deferred`: the watch is reconciled in the background (the channel is not `connected`, or the re-register threw). `failed`: the provider refused the new watch. */
  pushStatus?: 'active' | 'failed' | 'deferred'
  issues?: InboundSourceIssue[]
}

type Translate = (key: string, fallback: string) => string

async function loadTranslate(): Promise<Translate> {
  try {
    const { translate } = await resolveTranslations()
    return (key, fallback) => translate(key, fallback)
  } catch (error) {
    logger.warn('could not load translations for inbound sources errors', { err: error })
    try {
      getTelemetryRuntime()?.reportError(error, {
        module: 'communication_channels',
        code: 'communication_channels.inbound_sources_i18n_failed',
      })
    } catch {
      logger.warn('could not report an inbound sources translation failure')
    }
    return (_key, fallback) => fallback
  }
}

const ERROR_KEYS = {
  notFound: ['communication_channels.inboundSources.errors.notFound', 'Channel not found'],
  unsupported: ['communication_channels.inboundSources.errors.unsupported', 'This channel provider cannot read selected inbound sources'],
  notConnected: ['communication_channels.inboundSources.errors.notConnected', 'The channel must be connected to change its inbound sources'],
  providerUnavailable: ['communication_channels.inboundSources.errors.providerUnavailable', 'The mail provider could not be reached'],
  invalid: ['communication_channels.inboundSources.errors.invalid', 'Some sources cannot be selected'],
  busy: ['communication_channels.inboundSources.errors.busy', 'The channel is busy syncing; try again in a moment'],
  frozen: ['communication_channels.inboundSources.errors.frozen', 'Changing inbound sources is paused for maintenance; try again later'],
  changedMeanwhile: ['communication_channels.inboundSources.errors.changedMeanwhile', 'The inbound sources were changed in the meantime; reload and try again'],
  unknownSource: ['communication_channels.inboundSources.errors.unknownSource', 'This source does not exist in the mailbox'],
  notInbound: ['communication_channels.inboundSources.errors.notInbound', 'This source holds sent or discarded mail'],
  notSelectable: ['communication_channels.inboundSources.errors.notSelectable', 'This source cannot be selected'],
  unsupportedSource: ['communication_channels.inboundSources.errors.unsupportedSource', 'This source is not supported'],
} as const

const FIELD_ERROR_KEYS = {
  unknown_source: 'unknownSource',
  not_inbound: 'notInbound',
  not_selectable: 'notSelectable',
  unsupported: 'unsupportedSource',
} as const satisfies Record<string, keyof typeof ERROR_KEYS>

function message(translate: Translate, key: keyof typeof ERROR_KEYS): string {
  const [i18nKey, fallback] = ERROR_KEYS[key]
  return translate(i18nKey, fallback)
}

async function notFound(): Promise<CrudHttpError> {
  return new CrudHttpError(404, { error: message(await loadTranslate(), 'notFound') })
}

async function loadManageableChannel(
  container: AwilixContainer,
  scope: InboundSourcesScope,
  channelId: string,
): Promise<{ em: EntityManager; channel: CommunicationChannel }> {
  // Fresh identity map: the version and access checks must read the stored row, not an entity the request already holds.
  const em = (container.resolve('em') as EntityManager).fork()
  const channel = await findOneWithDecryption(
    em,
    CommunicationChannel,
    {
      id: channelId,
      tenantId: scope.tenantId,
      ...channelOrgScopeWhere(scope.organizationId),
      deletedAt: null,
    },
    undefined,
    { tenantId: scope.tenantId, organizationId: scope.organizationId },
  )
  if (!channel) throw await notFound()
  try {
    assertCanManageChannel(channel, scope.userId, scope.userFeatures, INBOUND_SOURCES_MANAGE_FEATURE)
  } catch {
    throw await notFound()
  }
  if (channel.userId != null && !authorizeFeatures([CONNECT_USER_CHANNEL_FEATURE], { grantedFeatures: scope.userFeatures })) {
    throw await notFound()
  }
  return { em, channel }
}

function supportsInboundSources(adapter: ChannelAdapter | undefined): adapter is ChannelAdapter & {
  listInboundSources: NonNullable<ChannelAdapter['listInboundSources']>
} {
  return Boolean(adapter && adapter.capabilities?.inboundSources === true && typeof adapter.listInboundSources === 'function')
}

function isReadableChannel(channel: CommunicationChannel): boolean {
  return channel.isActive !== false && (channel.status === 'connected' || channel.status === 'error')
}

async function resolveChannelCredentialsForSources(
  container: AwilixContainer,
  channel: CommunicationChannel,
  adapter: ChannelAdapter,
): Promise<Record<string, unknown>> {
  let credentialsService: ChannelCredentialsService | null = null
  try {
    credentialsService = container.resolve('integrationCredentialsService') as ChannelCredentialsService
  } catch {
    credentialsService = null
  }
  const credentialsScope = {
    tenantId: channel.tenantId,
    organizationId: channel.organizationId ?? channel.tenantId,
    userId: channel.userId ?? null,
  }
  let credentials: Record<string, unknown> = {}
  if (channel.credentialsRef && credentialsService) {
    credentials = (await resolveChannelCredentials(credentialsService, channel, credentialsScope)) ?? {}
  }
  const refreshed = await refreshCredentialsIfNeeded(
    { adapter, channelId: channel.id, credentialsRef: channel.credentialsRef, credentials, scope: credentialsScope },
    { credentialsService },
  )
  return refreshed.credentials
}

function channelScopeOf(channel: CommunicationChannel) {
  return { tenantId: channel.tenantId, organizationId: channel.organizationId ?? null }
}

type InboundSourcesFailureCode =
  | 'communication_channels.inbound_sources_credentials_failed'
  | 'communication_channels.inbound_sources_event_emit_failed'
  | 'communication_channels.inbound_sources_list_failed'
  | 'communication_channels.inbound_sources_prepare_failed'
  | 'communication_channels.inbound_sources_push_reregister_failed'
  | 'communication_channels.inbound_sources_watch_reconcile_mark_failed'

function reportInboundSourcesFailure(error: unknown, channel: CommunicationChannel, code: InboundSourcesFailureCode): void {
  logger.warn('inbound sources operation failed', { channelId: channel.id, code, err: error })
  try {
    getTelemetryRuntime()?.reportError(error, {
      module: 'communication_channels',
      code,
      attributes: { channelId: channel.id, providerKey: channel.providerKey },
    })
  } catch {
    logger.warn('could not report an inbound sources provider failure', { channelId: channel.id })
  }
}

export async function getInboundSources(params: {
  container: AwilixContainer
  scope: InboundSourcesScope
  channelId: string
}): Promise<InboundSourcesView> {
  const { channel } = await loadManageableChannel(params.container, params.scope, params.channelId)
  const adapter = getChannelAdapterRegistry().get(channel.providerKey)
  const configured = readStoredInboundSources(channel.inboundSources)
  const base: InboundSourcesView = {
    channelId: channel.id,
    supported: supportsInboundSources(adapter),
    inboundSources: configured,
    effectiveSources: effectiveInboundSources(configured),
    version: inboundSourcesVersion(channel),
    available: [],
    missing: [],
    providerError: null,
  }
  if (!supportsInboundSources(adapter)) return base
  if (!isReadableChannel(channel)) return { ...base, providerError: { code: 'channel_not_connected' } }
  let credentials: Record<string, unknown>
  try {
    credentials = await resolveChannelCredentialsForSources(params.container, channel, adapter)
  } catch (error) {
    reportInboundSourcesFailure(error, channel, 'communication_channels.inbound_sources_credentials_failed')
    return { ...base, providerError: { code: 'provider_unavailable' } }
  }
  try {
    const available = await adapter.listInboundSources({ credentials, scope: channelScopeOf(channel) })
    return { ...base, available, missing: missingInboundSources(configured, available) }
  } catch (error) {
    reportInboundSourcesFailure(error, channel, 'communication_channels.inbound_sources_list_failed')
    return { ...base, providerError: { code: 'provider_unavailable' } }
  }
}

/**
 * The save committed but the watch could not be re-registered (the call threw
 * before Gmail answered): mark the channel so the renewal worker reconciles the
 * watch with the saved labels instead of leaving the previous ones active.
 */
async function markWatchReconcilePending(em: EntityManager, channel: CommunicationChannel): Promise<void> {
  try {
    await withLockedChannel(em, channel, async (current, transaction) => {
      current.channelState = { ...(current.channelState ?? {}), pushReconcilePending: true }
      await transaction.flush()
    })
  } catch (error) {
    reportInboundSourcesFailure(error, channel, 'communication_channels.inbound_sources_watch_reconcile_mark_failed')
  }
}

function sameSources(left: string[] | null, right: string[] | null): boolean {
  if (left === null || right === null) return left === right
  if (left.length !== right.length) return false
  const leftSet = new Set(left)
  return leftSet.size === new Set(right).size && right.every((entry) => leftSet.has(entry))
}

export async function setInboundSources(params: {
  container: AwilixContainer
  scope: InboundSourcesScope
  input: { channelId: string; inboundSources: string[] | null; expectedVersion: string | null }
}): Promise<SetInboundSourcesResult> {
  const { container, scope, input } = params
  const { em, channel } = await loadManageableChannel(container, scope, input.channelId)
  const adapter = getChannelAdapterRegistry().get(channel.providerKey)
  const translate = await loadTranslate()
  if (!supportsInboundSources(adapter)) {
    throw new CrudHttpError(400, {
      error: message(translate, 'unsupported'),
      code: 'inbound_sources_unsupported',
    })
  }
  if (!isReadableChannel(channel)) {
    throw new CrudHttpError(409, { error: message(translate, 'notConnected'), code: 'channel_not_connected' })
  }
  const sourcesAdapter = adapter
  await enforceCommandOptimisticLockWithGuards(container, {
    resourceKind: INBOUND_SOURCES_RESOURCE_KIND,
    resourceId: channel.id,
    expected: input.expectedVersion,
    current: inboundSourcesVersion(channel),
  })

  const previousSources = readStoredInboundSources(channel.inboundSources)
  let credentials: Record<string, unknown>
  let nextSources: string[] | null
  try {
    credentials = await resolveChannelCredentialsForSources(container, channel, adapter)
  } catch (error) {
    reportInboundSourcesFailure(error, channel, 'communication_channels.inbound_sources_credentials_failed')
    throw new CrudHttpError(502, { error: message(translate, 'providerUnavailable'), code: 'provider_unavailable' })
  }
  if (input.inboundSources === null) {
    nextSources = null
  } else {
    let available: InboundSourceOption[]
    try {
      available = await adapter.listInboundSources({ credentials, scope: channelScopeOf(channel) })
    } catch (error) {
      reportInboundSourcesFailure(error, channel, 'communication_channels.inbound_sources_list_failed')
      throw new CrudHttpError(502, { error: message(translate, 'providerUnavailable'), code: 'provider_unavailable' })
    }
    const selection = resolveInboundSourcesSelection(input.inboundSources, available)
    if (!selection.ok) {
      const fieldErrors = Object.fromEntries(
        Object.entries(selection.codes).map(([key, code]) => [key, message(translate, FIELD_ERROR_KEYS[code])]),
      )
      throw new CrudHttpError(422, {
        error: message(translate, 'invalid'),
        code: 'invalid_inbound_sources',
        fieldErrors,
        codes: selection.codes,
      })
    }
    nextSources = selection.sources
  }

  if (sameSources(previousSources, nextSources)) {
    return {
      channelId: channel.id,
      channelOrganizationId: channel.organizationId ?? null,
      previousSources,
      inboundSources: previousSources,
      version: inboundSourcesVersion(channel),
      unchanged: true,
    }
  }

  let plan: InboundSourcesChangePlan = {}
  if (typeof adapter.prepareInboundSourcesChange === 'function') {
    try {
      plan = await adapter.prepareInboundSourcesChange({
        credentials,
        scope: channelScopeOf(channel),
        previousSources,
        nextSources,
      })
    } catch (error) {
      reportInboundSourcesFailure(error, channel, 'communication_channels.inbound_sources_prepare_failed')
      throw new CrudHttpError(502, { error: message(translate, 'providerUnavailable'), code: 'provider_unavailable' })
    }
  }

  let committed: Awaited<ReturnType<typeof commitChange>>
  try {
    committed = await commitChange()
  } catch (error) {
    if (error instanceof InboundSourcesWritesFrozenError) {
      throw new CrudHttpError(503, { error: message(translate, 'frozen'), code: 'inbound_sources_frozen' })
    }
    if (isTransientLockDbError(error)) {
      throw new CrudHttpError(503, { error: message(translate, 'busy'), code: 'channel_busy' })
    }
    throw error
  }
  if (!committed) throw await notFound()

  async function commitChange() {
    return withLockedChannel(em, channel, async (current, transaction) => {
      await enforceCommandOptimisticLockWithGuards(container, {
        resourceKind: INBOUND_SOURCES_RESOURCE_KIND,
        resourceId: current.id,
        expected: input.expectedVersion,
        current: inboundSourcesVersion(current),
      })
      if (!isReadableChannel(current)) {
        throw new CrudHttpError(409, { error: message(translate, 'notConnected'), code: 'channel_not_connected' })
      }
      const lockedPrevious = readStoredInboundSources(current.inboundSources)
      if (!sameSources(lockedPrevious, previousSources)) {
        throw new CrudHttpError(409, {
          error: message(translate, 'changedMeanwhile'),
          code: 'inbound_sources_changed',
        })
      }
      if (typeof sourcesAdapter.applyInboundSourcesChange === 'function') {
        current.channelState = sourcesAdapter.applyInboundSourcesChange({
          channelState: { ...(current.channelState ?? {}) },
          previousSources: lockedPrevious,
          nextSources,
          plan,
        })
      }
      current.inboundSources = nextSources
      const previousVersionMs = current.inboundSourcesUpdatedAt?.getTime() ?? 0
      current.inboundSourcesUpdatedAt = new Date(Math.max(Date.now(), previousVersionMs + 1))
      if (isInboundSourceIssueError(current.lastError)) current.lastError = null
      await transaction.flush()
      return {
        version: inboundSourcesVersion(current),
        pushActive: (current.channelState as Record<string, unknown> | null)?.pushStatus === 'active',
        connected: current.status === 'connected',
        previous: lockedPrevious,
      }
    }, {
      beforeLock: async (transaction) => {
        await assertInboundSourcesWritesOpen(transaction)
        await inboundSourcesWriterLock(transaction, channel.id)
      },
    })
  }

  let pushStatus: SetInboundSourcesResult['pushStatus']
  if (committed.pushActive && typeof adapter.registerPush === 'function' && !channel.organizationId) {
    logger.warn('tenant-wide channel with active push: the watch keeps its previous labels until push is re-registered', {
      channelId: channel.id,
    })
  }
  if (committed.pushActive && typeof adapter.registerPush === 'function' && channel.organizationId && !committed.connected) {
    await markWatchReconcilePending(em, channel)
    await scheduleWatchReconciliation(channel, { tenantId: channel.tenantId, organizationId: channel.organizationId })
    pushStatus = 'deferred'
  } else if (committed.pushActive && typeof adapter.registerPush === 'function' && channel.organizationId) {
    try {
      const registration = await pushRegister({
        container,
        scope: { tenantId: channel.tenantId, organizationId: channel.organizationId, userId: scope.userId },
        input: { channelId: channel.id },
        options: { preserveSyncCursor: true },
      })
      pushStatus = registration.error?.code === 'push_inactive' ? undefined : registration.pushStatus
    } catch (error) {
      reportInboundSourcesFailure(error, channel, 'communication_channels.inbound_sources_push_reregister_failed')
      pushStatus = 'deferred'
      await markWatchReconcilePending(em, channel)
      await scheduleWatchReconciliation(channel, { tenantId: channel.tenantId, organizationId: channel.organizationId })
    }
  }

  try {
    await emitCommunicationChannelsEvent('communication_channels.channel.inbound_sources_changed', {
      channelId: channel.id,
      providerKey: channel.providerKey,
      actorUserId: scope.userId,
      previousCount: committed.previous?.length ?? 0,
      nextCount: nextSources?.length ?? 0,
      usesDefault: nextSources === null,
      tenantId: channel.tenantId,
      organizationId: channel.organizationId ?? null,
    }, organizationEventScope(channel))
  } catch (error) {
    reportInboundSourcesFailure(error, channel, 'communication_channels.inbound_sources_event_emit_failed')
  }

  return {
    channelId: channel.id,
    channelOrganizationId: channel.organizationId ?? null,
    previousSources: committed.previous,
    inboundSources: nextSources,
    version: committed.version,
    unchanged: false,
    ...(pushStatus ? { pushStatus } : {}),
    ...(plan.issues && plan.issues.length > 0 ? { issues: plan.issues } : {}),
  }
}

export const COMMUNICATION_CHANNELS_SET_INBOUND_SOURCES_COMMAND_ID = 'communication_channels.channel.set_inbound_sources'

export interface SetInboundSourcesCommandInput {
  scope: InboundSourcesScope
  channelId: string
  inboundSources: string[] | null
  expectedVersion: string | null
}

/**
 * Command-bus entry for the inbound-sources change, so command interceptors run
 * and the action log records who changed which sources a mailbox ingests. Not
 * undoable: an undo would have to re-capture provider start positions, which a
 * new save does correctly.
 */
const setInboundSourcesCommand: CommandHandler<SetInboundSourcesCommandInput, SetInboundSourcesResult> = {
  id: COMMUNICATION_CHANNELS_SET_INBOUND_SOURCES_COMMAND_ID,
  isUndoable: false,
  async execute(input, ctx) {
    return setInboundSources({
      container: ctx.container as AwilixContainer,
      scope: input.scope,
      input: { channelId: input.channelId, inboundSources: input.inboundSources, expectedVersion: input.expectedVersion },
    })
  },
  async buildLog({ input, result }) {
    if (result.unchanged) return null
    return {
      resourceKind: 'communication_channels.channel',
      resourceId: result.channelId,
      tenantId: input.scope.tenantId,
      organizationId: result.channelOrganizationId,
      snapshotBefore: { inboundSources: result.previousSources },
      snapshotAfter: { inboundSources: result.inboundSources },
      payload: { previousSources: result.previousSources, inboundSources: result.inboundSources },
    }
  },
}

registerCommand(setInboundSourcesCommand)

export { setInboundSourcesCommand }
