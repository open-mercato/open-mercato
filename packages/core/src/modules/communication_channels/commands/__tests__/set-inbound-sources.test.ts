jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
}))
jest.mock('../../lib/adapter-registry-singleton', () => ({
  getChannelAdapterRegistry: jest.fn(),
}))
jest.mock('../../lib/credential-refresh', () => ({
  refreshCredentialsIfNeeded: jest.fn(async (input: { credentials: Record<string, unknown> }) => ({
    credentials: input.credentials,
    refreshed: false,
  })),
}))
jest.mock('../../events', () => ({
  emitCommunicationChannelsEvent: jest.fn().mockResolvedValue(undefined),
}))
jest.mock('../push-register', () => ({
  pushRegister: jest.fn(),
  scheduleWatchReconciliation: jest.fn(async () => undefined),
}))
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: jest.fn() }),
}))

import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { getChannelAdapterRegistry } from '../../lib/adapter-registry-singleton'
import { emitCommunicationChannelsEvent } from '../../events'
import { pushRegister, scheduleWatchReconciliation } from '../push-register'
import { refreshCredentialsIfNeeded } from '../../lib/credential-refresh'
import {
  COMMUNICATION_CHANNELS_SET_INBOUND_SOURCES_COMMAND_ID,
  getInboundSources,
  setInboundSources,
  setInboundSourcesCommand,
} from '../set-inbound-sources'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const OWNER = '33333333-3333-4333-8333-333333333333'
const OTHER = '55555555-5555-4555-8555-555555555555'
const CHANNEL = '44444444-4444-4444-8444-444444444444'
const CREATED = new Date('2026-11-01T00:00:00.000Z')

type Row = Record<string, unknown>

function buildRow(overrides: Row = {}): Row {
  return {
    id: CHANNEL,
    tenantId: TENANT,
    organizationId: ORG,
    providerKey: 'imap',
    isActive: true,
    status: 'connected',
    credentialsRef: 'ref',
    userId: OWNER,
    channelState: { uidValidity: 7, uidNext: 50, lastFolder: 'INBOX' },
    inboundSources: null,
    inboundSourcesUpdatedAt: null,
    createdAt: CREATED,
    lastError: null,
    ...overrides,
  }
}

function buildAdapter(overrides: Record<string, unknown> = {}) {
  return {
    providerKey: 'imap',
    capabilities: { inboundSources: true },
    listInboundSources: jest.fn(async () => [
      { id: 'INBOX', name: 'INBOX', selectable: true },
      { id: 'Offers', name: 'Offers', selectable: true },
      { id: 'Sent', name: 'Sent', selectable: false, unselectableReason: 'not_inbound' },
    ]),
    prepareInboundSourcesChange: jest.fn(async () => ({ data: { starts: { Offers: { uidValidity: 3, uidNext: 12 } } } })),
    applyInboundSourcesChange: jest.fn((input: { channelState: Record<string, unknown>; plan: { data?: Record<string, unknown> } }) => ({
      ...input.channelState,
      folders: (input.plan.data as { starts: unknown }).starts,
    })),
    ...overrides,
  }
}

function setup(row: Row, adapter: Record<string, unknown> | undefined, lockedRow?: Row, options: { frozen?: boolean } = {}) {
  const flush = jest.fn(async () => undefined)
  const execute = jest.fn(async (sql: string) => (sql.includes('pg_try_advisory_xact_lock_shared') ? [{ acquired: !options.frozen }] : []))
  const em: Record<string, unknown> = { flush, execute }
  em.fork = jest.fn(() => em)
  em.transactional = jest.fn(async (work: (tx: unknown) => Promise<unknown>) => work(em))
  ;(findOneWithDecryption as jest.Mock).mockReset()
  ;(findOneWithDecryption as jest.Mock).mockResolvedValueOnce(row).mockResolvedValue(lockedRow ?? row)
  ;(getChannelAdapterRegistry as jest.Mock).mockReturnValue({ get: () => adapter })
  const credentialsService = {
    resolve: jest.fn(async () => ({ imapHost: 'shared.example.com' })),
    resolveById: jest.fn(async () => ({ imapHost: 'mail.example.com' })),
  }
  const container = {
    resolve: jest.fn((name: string) => {
      if (name === 'em') return em
      if (name === 'integrationCredentialsService') return credentialsService
      throw new Error(`unexpected resolve: ${name}`)
    }),
  } as never
  return { container, flush, execute, credentialsService }
}

const ownerScope = { tenantId: TENANT, organizationId: ORG, userId: OWNER, userFeatures: ['communication_channels.connect_user_channel'] }

afterEach(() => {
  jest.clearAllMocks()
})

describe('setInboundSources', () => {
  it('saves a valid selection, rebases the cursor under the lock and bumps the version', async () => {
    const row = buildRow()
    const adapter = buildAdapter()
    const { container, flush } = setup(row, adapter)
    const result = await setInboundSources({
      container,
      scope: ownerScope,
      input: { channelId: CHANNEL, inboundSources: ['Offers', 'inbox'], expectedVersion: CREATED.toISOString() },
    })
    expect(result.unchanged).toBe(false)
    expect(result.inboundSources).toEqual(['Offers', 'INBOX'])
    expect(row.inboundSources).toEqual(['Offers', 'INBOX'])
    expect(row.inboundSourcesUpdatedAt).toBeInstanceOf(Date)
    expect(result.version).toBe((row.inboundSourcesUpdatedAt as Date).toISOString())
    expect(row.channelState).toEqual({
      uidValidity: 7,
      uidNext: 50,
      lastFolder: 'INBOX',
      folders: { Offers: { uidValidity: 3, uidNext: 12 } },
    })
    expect(adapter.prepareInboundSourcesChange).toHaveBeenCalledWith(
      expect.objectContaining({ previousSources: null, nextSources: ['Offers', 'INBOX'] }),
    )
    expect(flush).toHaveBeenCalled()
    expect(emitCommunicationChannelsEvent).toHaveBeenCalledWith(
      'communication_channels.channel.inbound_sources_changed',
      expect.objectContaining({ channelId: CHANNEL, nextCount: 2, usesDefault: false }),
    )
  })

  it('rejects unknown and non-inbound entries with per-entry codes and writes nothing', async () => {
    const row = buildRow()
    const { container, flush } = setup(row, buildAdapter())
    await expect(
      setInboundSources({
        container,
        scope: ownerScope,
        input: { channelId: CHANNEL, inboundSources: ['Offers', 'Nope', 'Sent'], expectedVersion: null },
      }),
    ).rejects.toMatchObject({
      status: 422,
      body: { codes: { 'inboundSources.1': 'unknown_source', 'inboundSources.2': 'not_inbound' } },
    })
    expect(flush).not.toHaveBeenCalled()
    expect(row.inboundSources).toBeNull()
  })

  it('returns 409 for a stale version before contacting the provider', async () => {
    const row = buildRow({ inboundSources: ['Offers'], inboundSourcesUpdatedAt: new Date('2026-11-20T00:00:00.000Z') })
    const adapter = buildAdapter()
    const { container } = setup(row, adapter)
    await expect(
      setInboundSources({
        container,
        scope: ownerScope,
        input: { channelId: CHANNEL, inboundSources: ['INBOX', 'Offers'], expectedVersion: CREATED.toISOString() },
      }),
    ).rejects.toMatchObject({ status: 409 })
    expect(adapter.listInboundSources).not.toHaveBeenCalled()
  })

  it('returns 409 when another save lands between validation and the row lock', async () => {
    const row = buildRow()
    const locked = buildRow({ inboundSources: ['Offers'], inboundSourcesUpdatedAt: new Date('2026-11-29T09:00:00.000Z') })
    const { container, flush } = setup(row, buildAdapter(), locked)
    await expect(
      setInboundSources({
        container,
        scope: ownerScope,
        input: { channelId: CHANNEL, inboundSources: ['Offers'], expectedVersion: CREATED.toISOString() },
      }),
    ).rejects.toMatchObject({ status: 409 })
    expect(flush).not.toHaveBeenCalled()
  })

  it('returns 409 when another save changed the selection between the read and the lock, without a version header', async () => {
    const row = buildRow()
    const locked = buildRow({ inboundSources: ['Invoices'] })
    const { container, flush } = setup(row, buildAdapter(), locked)
    await expect(
      setInboundSources({ container, scope: ownerScope, input: { channelId: CHANNEL, inboundSources: ['Offers'], expectedVersion: null } }),
    ).rejects.toMatchObject({ status: 409, body: { code: 'inbound_sources_changed' } })
    expect(flush).not.toHaveBeenCalled()
  })

  it('refuses a change with 503 while an operator holds the rollback freeze, before taking the channel lock', async () => {
    const { container, flush, execute } = setup(buildRow(), buildAdapter(), undefined, { frozen: true })
    await expect(
      setInboundSources({ container, scope: ownerScope, input: { channelId: CHANNEL, inboundSources: ['Offers'], expectedVersion: null } }),
    ).rejects.toMatchObject({ status: 503, body: { code: 'inbound_sources_frozen', error: 'Changing inbound sources is paused for maintenance; try again later' } })
    expect(flush).not.toHaveBeenCalled()
    const statements = execute.mock.calls.map((call) => String(call[0]))
    expect(statements.some((sql) => sql.includes('pg_try_advisory_xact_lock_shared'))).toBe(true)
    expect(statements.some((sql) => sql.includes('pg_advisory_xact_lock(hashtextextended'))).toBe(false)
  })

  it('answers 503 when the channel row stays locked by ingest batches', async () => {
    const row = buildRow()
    const { container } = setup(row, buildAdapter())
    const em = (container as unknown as { resolve: (name: string) => { transactional: jest.Mock } }).resolve('em')
    em.transactional.mockRejectedValueOnce(Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' }))
    await expect(
      setInboundSources({ container, scope: ownerScope, input: { channelId: CHANNEL, inboundSources: ['Offers'], expectedVersion: null } }),
    ).rejects.toMatchObject({ status: 503, body: { code: 'channel_busy' } })
  })

  it('returns translated per-entry field errors keyed by index', async () => {
    const { container } = setup(buildRow(), buildAdapter())
    await expect(
      setInboundSources({ container, scope: ownerScope, input: { channelId: CHANNEL, inboundSources: ['Nope'], expectedVersion: null } }),
    ).rejects.toMatchObject({ status: 422, body: { fieldErrors: { 'inboundSources.0': 'This source does not exist in the mailbox' } } })
  })

  it('does not depend on the channel updated_at that polls move', async () => {
    const row = buildRow({ updatedAt: new Date('2026-11-29T11:59:59.000Z') })
    const { container } = setup(row, buildAdapter())
    await expect(
      setInboundSources({
        container,
        scope: ownerScope,
        input: { channelId: CHANNEL, inboundSources: ['Offers'], expectedVersion: CREATED.toISOString() },
      }),
    ).resolves.toMatchObject({ unchanged: false })
  })

  it('treats a repeat of the stored selection as a no-op', async () => {
    const row = buildRow({ inboundSources: ['Offers'], inboundSourcesUpdatedAt: new Date('2026-11-20T00:00:00.000Z') })
    const adapter = buildAdapter()
    const { container, flush } = setup(row, adapter)
    const result = await setInboundSources({
      container,
      scope: ownerScope,
      input: { channelId: CHANNEL, inboundSources: ['Offers'], expectedVersion: null },
    })
    expect(result.unchanged).toBe(true)
    expect(flush).not.toHaveBeenCalled()
    expect(adapter.prepareInboundSourcesChange).not.toHaveBeenCalled()
  })

  it('treats the stored selection in another order as a no-op and keeps the stored order', async () => {
    const row = buildRow({ inboundSources: ['Offers', 'INBOX'], inboundSourcesUpdatedAt: new Date('2026-11-20T00:00:00.000Z') })
    const adapter = buildAdapter()
    const { container, flush } = setup(row, adapter)
    const result = await setInboundSources({
      container,
      scope: ownerScope,
      input: { channelId: CHANNEL, inboundSources: ['INBOX', 'Offers'], expectedVersion: null },
    })
    expect(result).toMatchObject({ unchanged: true, inboundSources: ['Offers', 'INBOX'] })
    expect(flush).not.toHaveBeenCalled()
    expect(adapter.prepareInboundSourcesChange).not.toHaveBeenCalled()
  })

  it('restores the default without listing sources and still rebases the cursor', async () => {
    const row = buildRow({ inboundSources: ['Offers'], inboundSourcesUpdatedAt: new Date('2026-11-20T00:00:00.000Z') })
    const adapter = buildAdapter()
    const { container } = setup(row, adapter)
    const result = await setInboundSources({
      container,
      scope: ownerScope,
      input: { channelId: CHANNEL, inboundSources: null, expectedVersion: null },
    })
    expect(result.inboundSources).toBeNull()
    expect(row.inboundSources).toBeNull()
    expect(adapter.listInboundSources).not.toHaveBeenCalled()
    expect(adapter.applyInboundSourcesChange).toHaveBeenCalledWith(
      expect.objectContaining({ previousSources: ['Offers'], nextSources: null }),
    )
  })

  it('clears a previous unreadable-source error when the selection changes', async () => {
    const row = buildRow({ lastError: 'inbound_source_unavailable:["Gone"]' })
    const { container } = setup(row, buildAdapter())
    await setInboundSources({ container, scope: ownerScope, input: { channelId: CHANNEL, inboundSources: ['Offers'], expectedVersion: null } })
    expect(row.lastError).toBeNull()
  })

  it('masks another user’s personal channel as not found', async () => {
    const { container } = setup(buildRow(), buildAdapter())
    await expect(
      setInboundSources({
        container,
        scope: { ...ownerScope, userId: OTHER, userFeatures: ['*'] },
        input: { channelId: CHANNEL, inboundSources: ['Offers'], expectedVersion: null },
      }),
    ).rejects.toMatchObject({ status: 404 })
  })

  it('requires connect_user_channel from the owner of a personal channel', async () => {
    const { container } = setup(buildRow(), buildAdapter())
    await expect(
      setInboundSources({
        container,
        scope: { ...ownerScope, userFeatures: ['communication_channels.channel.inbound_sources.manage'] },
        input: { channelId: CHANNEL, inboundSources: ['Offers'], expectedVersion: null },
      }),
    ).rejects.toMatchObject({ status: 404 })
  })

  it('requires the elevated feature for a shared channel', async () => {
    const shared = buildRow({ userId: null })
    const denied = setup(shared, buildAdapter())
    await expect(
      setInboundSources({
        container: denied.container,
        scope: { ...ownerScope, userFeatures: ['communication_channels.connect_user_channel'] },
        input: { channelId: CHANNEL, inboundSources: ['Offers'], expectedVersion: null },
      }),
    ).rejects.toMatchObject({ status: 404 })

    const allowed = setup(buildRow({ userId: null }), buildAdapter())
    await expect(
      setInboundSources({
        container: allowed.container,
        scope: { ...ownerScope, userFeatures: ['communication_channels.channel.inbound_sources.manage'] },
        input: { channelId: CHANNEL, inboundSources: ['Offers'], expectedVersion: null },
      }),
    ).resolves.toMatchObject({ inboundSources: ['Offers'] })
  })

  it('rejects the setting for an adapter without the capability', async () => {
    const { container } = setup(buildRow(), buildAdapter({ capabilities: {} }))
    await expect(
      setInboundSources({ container, scope: ownerScope, input: { channelId: CHANNEL, inboundSources: ['Offers'], expectedVersion: null } }),
    ).rejects.toMatchObject({ status: 400, body: { code: 'inbound_sources_unsupported' } })
  })

  it('rejects a channel that needs re-authentication', async () => {
    const { container } = setup(buildRow({ status: 'requires_reauth' }), buildAdapter())
    await expect(
      setInboundSources({ container, scope: ownerScope, input: { channelId: CHANNEL, inboundSources: ['Offers'], expectedVersion: null } }),
    ).rejects.toMatchObject({ status: 409, body: { code: 'channel_not_connected' } })
  })

  it('re-registers an active watch without moving the sync cursor', async () => {
    const row = buildRow({ providerKey: 'gmail', channelState: { historyId: '100', pushStatus: 'active' } })
    const adapter = buildAdapter({
      providerKey: 'gmail',
      registerPush: jest.fn(),
      prepareInboundSourcesChange: undefined,
      applyInboundSourcesChange: undefined,
    })
    ;(pushRegister as jest.Mock).mockResolvedValue({ pushStatus: 'active', channelId: CHANNEL, channelState: {} })
    const { container } = setup(row, adapter)
    const result = await setInboundSources({
      container,
      scope: ownerScope,
      input: { channelId: CHANNEL, inboundSources: ['Offers'], expectedVersion: null },
    })
    expect(pushRegister).toHaveBeenCalledWith(
      expect.objectContaining({ input: { channelId: CHANNEL }, options: { preserveSyncCursor: true } }),
    )
    expect(result.pushStatus).toBe('active')
    expect(row.channelState).toEqual({ historyId: '100', pushStatus: 'active' })
  })

  it('defers the watch for a channel in error status and schedules reconciliation', async () => {
    const row = buildRow({ providerKey: 'gmail', status: 'error', channelState: { historyId: '100', pushStatus: 'active' } })
    const { container } = setup(row, buildAdapter({ providerKey: 'gmail', registerPush: jest.fn() }))
    const result = await setInboundSources({ container, scope: ownerScope, input: { channelId: CHANNEL, inboundSources: ['Offers'], expectedVersion: null } })
    expect(result.pushStatus).toBe('deferred')
    expect(pushRegister).not.toHaveBeenCalled()
    expect(row.channelState).toMatchObject({ pushReconcilePending: true })
    expect(scheduleWatchReconciliation).toHaveBeenCalled()
  })

  it('reports a failed watch re-register without failing the save', async () => {
    const row = buildRow({ providerKey: 'gmail', channelState: { historyId: '100', pushStatus: 'active' } })
    ;(pushRegister as jest.Mock).mockRejectedValue(new Error('watch failed'))
    const { container } = setup(row, buildAdapter({ providerKey: 'gmail', registerPush: jest.fn() }))
    const result = await setInboundSources({
      container,
      scope: ownerScope,
      input: { channelId: CHANNEL, inboundSources: ['Offers'], expectedVersion: null },
    })
    expect(result.pushStatus).toBe('failed')
    expect(row.inboundSources).toEqual(['Offers'])
    expect(row.channelState).toMatchObject({ historyId: '100', pushStatus: 'active', pushReconcilePending: true })
    expect(scheduleWatchReconciliation).toHaveBeenCalledWith(expect.objectContaining({ id: CHANNEL }), { tenantId: TENANT, organizationId: ORG })
  })

  it('schedules reconciliation when the watch re-register reports a failure without throwing', async () => {
    const row = buildRow({ providerKey: 'gmail', channelState: { historyId: '100', pushStatus: 'active' } })
    ;(pushRegister as jest.Mock).mockResolvedValue({ pushStatus: 'failed', channelId: CHANNEL, channelState: {}, error: { code: 'no_inbound_labels' } })
    const { container } = setup(row, buildAdapter({ providerKey: 'gmail', registerPush: jest.fn() }))
    const result = await setInboundSources({
      container,
      scope: ownerScope,
      input: { channelId: CHANNEL, inboundSources: ['Offers'], expectedVersion: null },
    })
    expect(result.pushStatus).toBe('failed')
    expect(row.channelState).toMatchObject({ pushReconcilePending: true })
    expect(scheduleWatchReconciliation).toHaveBeenCalledWith(expect.objectContaining({ id: CHANNEL }), { tenantId: TENANT, organizationId: ORG })
  })
})

describe('getInboundSources', () => {
  it('returns the stored setting, version, available sources and missing entries', async () => {
    const row = buildRow({ inboundSources: ['Offers', 'Gone'], inboundSourcesUpdatedAt: new Date('2026-11-20T00:00:00.000Z') })
    const { container } = setup(row, buildAdapter())
    const view = await getInboundSources({ container, scope: ownerScope, channelId: CHANNEL })
    expect(view).toMatchObject({
      supported: true,
      inboundSources: ['Offers', 'Gone'],
      effectiveSources: ['Offers', 'Gone'],
      version: '2026-11-20T00:00:00.000Z',
      missing: ['Gone'],
      providerError: null,
    })
    expect(view.available).toHaveLength(3)
  })

  it('keeps the stored setting visible when the provider listing fails', async () => {
    const adapter = buildAdapter({ listInboundSources: jest.fn(async () => { throw new Error('ECONNRESET') }) })
    const { container } = setup(buildRow(), adapter)
    const view = await getInboundSources({ container, scope: ownerScope, channelId: CHANNEL })
    expect(view.providerError).toEqual({ code: 'provider_unavailable' })
    expect(view.effectiveSources).toEqual(['INBOX'])
  })

  it('lists a personal channel through its own credentials row, never the shared provider row', async () => {
    const adapter = buildAdapter()
    const { container, credentialsService } = setup(buildRow(), adapter)
    await getInboundSources({ container, scope: ownerScope, channelId: CHANNEL })
    expect(credentialsService.resolveById).toHaveBeenCalledWith('ref', 'channel_imap', expect.objectContaining({ userId: OWNER }))
    expect(credentialsService.resolve).not.toHaveBeenCalled()
    expect(adapter.listInboundSources).toHaveBeenCalledWith(
      expect.objectContaining({ credentials: { imapHost: 'mail.example.com' } }),
    )
    expect(refreshCredentialsIfNeeded).toHaveBeenCalledWith(
      expect.objectContaining({ channelId: CHANNEL, credentialsRef: 'ref' }),
      expect.anything(),
    )
  })

  it('lists a shared channel through the tenant-wide provider row', async () => {
    const adapter = buildAdapter()
    const { container, credentialsService } = setup(buildRow({ userId: null }), adapter)
    await getInboundSources({
      container,
      scope: { ...ownerScope, userFeatures: ['communication_channels.channel.inbound_sources.manage'] },
      channelId: CHANNEL,
    })
    expect(credentialsService.resolve).toHaveBeenCalledWith('channel_imap', expect.objectContaining({ userId: null }))
    expect(credentialsService.resolveById).not.toHaveBeenCalled()
    expect(adapter.listInboundSources).toHaveBeenCalledWith(
      expect.objectContaining({ credentials: { imapHost: 'shared.example.com' } }),
    )
  })

  it('reports an unsupported provider without calling it', async () => {
    const { container } = setup(buildRow(), { providerKey: 'whatsapp', capabilities: {} })
    const view = await getInboundSources({ container, scope: ownerScope, channelId: CHANNEL })
    expect(view.supported).toBe(false)
    expect(view.available).toEqual([])
  })
})

describe('set inbound sources command', () => {
  it('is registered under a stable id and logs the before and after selection', async () => {
    expect(setInboundSourcesCommand.id).toBe(COMMUNICATION_CHANNELS_SET_INBOUND_SOURCES_COMMAND_ID)
    expect(setInboundSourcesCommand.isUndoable).toBe(false)
    const input = { scope: ownerScope, channelId: CHANNEL, inboundSources: ['Offers'], expectedVersion: null }
    const log = await setInboundSourcesCommand.buildLog!({
      input,
      result: { channelId: CHANNEL, channelOrganizationId: ORG, previousSources: null, inboundSources: ['Offers'], version: 'v', unchanged: false },
      ctx: {} as never,
    } as never)
    expect(log).toMatchObject({
      resourceKind: 'communication_channels.channel',
      resourceId: CHANNEL,
      tenantId: TENANT,
      organizationId: ORG,
      snapshotBefore: { inboundSources: null },
      snapshotAfter: { inboundSources: ['Offers'] },
    })
    const unchanged = await setInboundSourcesCommand.buildLog!({
      input,
      result: { channelId: CHANNEL, channelOrganizationId: ORG, previousSources: ['Offers'], inboundSources: ['Offers'], version: 'v', unchanged: true },
      ctx: {} as never,
    } as never)
    expect(unchanged).toBeNull()
  })

  it('executes through the shared change flow', async () => {
    const { container } = setup(buildRow(), buildAdapter())
    const result = await setInboundSourcesCommand.execute(
      { scope: ownerScope, channelId: CHANNEL, inboundSources: ['Offers'], expectedVersion: null },
      { container } as never,
    )
    expect(result).toMatchObject({ previousSources: null, inboundSources: ['Offers'], unchanged: false })
  })
})
