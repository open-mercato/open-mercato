/** @jest-environment node */

import { randomUUID } from 'node:crypto'
import { MikroORM, PostgreSqlDriver, type EntityManager } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { EncryptionMap } from '../../../entities/data/entities'
import { IntegrationCredentials } from '../../../integrations/data/entities'
import { createCredentialsService } from '../../../integrations/lib/credentials-service'
import { pruneOrphanedIntegrationCredentials } from '../../../integrations/lib/retention'
import { CommunicationChannel } from '../../data/entities'
import disconnectChannelCommand from '../../commands/disconnect-channel'
import deleteChannelCommand from '../../commands/delete-channel'
import type { ChannelAdapter } from '../adapter'
import { createConnectedChannelRow } from '../connect-channel'
import {
  cleanupDisconnectedChannelCredentials,
  CREDENTIAL_REVOCATION_LEASE_KEY,
  purgeOrphanedChannelCredentials,
} from '../credential-cleanup'
import {
  channelConnectionLockKey,
  withOAuthReconnectFence,
} from '../credential-revocation-fence'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

describeWithPostgres('communication_channels credential cleanup on real PostgreSQL (#13939)', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM<PostgreSqlDriver, EntityManager<PostgreSqlDriver>> | undefined
  const prevEncryption = process.env.TENANT_DATA_ENCRYPTION

  beforeAll(async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'no'
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({
        POSTGRES_DB: 'channel_cred_cleanup_pg_test',
        POSTGRES_USER: 'channel_cred_cleanup_pg_test',
        POSTGRES_PASSWORD: 'channel_cred_cleanup_pg_test',
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    orm = await MikroORM.init<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>({
      driver: PostgreSqlDriver,
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'channel_cred_cleanup_pg_test',
      user: 'channel_cred_cleanup_pg_test',
      password: 'channel_cred_cleanup_pg_test',
      entities: [CommunicationChannel, IntegrationCredentials, EncryptionMap],
    })
    await orm.schema.create()
  }, 120_000)

  afterAll(async () => {
    if (prevEncryption === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = prevEncryption
    await orm?.close(true)
    await postgres?.stop()
  }, 60_000)

  function em(): EntityManager {
    if (!orm) throw new Error('ORM not initialized')
    return orm.em
  }

  function makeCommandCtx(credentialsService: ReturnType<typeof createCredentialsService>) {
    return {
      container: {
        resolve: <T = unknown>(name: string) => {
          if (name === 'em') return em() as unknown as T
          if (name === 'integrationCredentialsService') return credentialsService as unknown as T
          return undefined as unknown as T
        },
      },
      auth: null,
      organizationScope: null,
      selectedOrganizationId: null,
      organizationIds: null,
    } as never
  }

  async function seedMailboxWithCreds(opts: {
    tenantId: string
    organizationId: string
    userId: string
    providerKey?: string
    email: string
    token: string
    credentialsService: ReturnType<typeof createCredentialsService>
  }) {
    const f = em().fork()
    const channelId = randomUUID()
    const providerKey = opts.providerKey ?? 'gmail'
    const credId = await opts.credentialsService.saveInstance(
      `channel_${providerKey}`,
      channelId,
      { accessToken: `at-${opts.token}`, refreshToken: `rt-${opts.token}`, email: opts.email },
      { tenantId: opts.tenantId, organizationId: opts.organizationId, userId: opts.userId },
    )
    const channel = f.create(CommunicationChannel, {
      id: channelId,
      providerKey,
      channelType: 'email',
      displayName: opts.email,
      externalIdentifier: opts.email,
      credentialsRef: credId,
      userId: opts.userId,
      isActive: true,
      isPrimary: false,
      status: 'connected',
      tenantId: opts.tenantId,
      organizationId: opts.organizationId,
    })
    await f.persist(channel).flush()
    return { channelId, credId }
  }

  async function countCredentialRow(credId: string): Promise<number> {
    const rows = await em().fork().execute<Array<{ cnt: string }>>(
      'select count(*)::text as cnt from integration_credentials where id = ?',
      [credId],
    )
    return Number(rows[0]?.cnt ?? '0')
  }

  it('hard-deletes credentials whose channel is absent without attempting unfenced provider revocation', async () => {
    const credentialsService = createCredentialsService(em().fork())
    const adapter = {
      providerKey: 'gmail',
      channelType: 'email',
      capabilities: {},
      revokeCredentials: jest.fn(async () => undefined),
    } as unknown as ChannelAdapter

    for (const cleanupKind of ['delayed', 'retention']) {
      const tenantId = randomUUID()
      const organizationId = randomUUID()
      const userId = randomUUID()
      const channelId = randomUUID()
      const credId = await credentialsService.saveInstance(
        'channel_gmail',
        channelId,
        { refreshToken: 'test-refresh-token' },
        { tenantId, organizationId, userId },
      )

      if (cleanupKind === 'delayed') {
        await expect(cleanupDisconnectedChannelCredentials({
          em: em().fork(),
          credentialsService,
          getAdapter: () => adapter,
        }, {
          channelId,
          credentialsRef: credId,
          providerKey: 'gmail',
          tenantId,
          organizationId,
          userId,
        })).resolves.toEqual({ status: 'deleted', revocation: 'unsupported' })
      } else {
        const now = new Date()
        await em().fork().execute(
          'update integration_credentials set updated_at = ? where id = ?',
          [new Date(now.getTime() - 2 * 60 * 60 * 1000), credId],
        )
        const result = await purgeOrphanedChannelCredentials({
          em: em().fork(),
          credentialsService,
          getAdapter: () => adapter,
          now,
          cutoff: new Date(now.getTime() - 60 * 60 * 1000),
          batchSize: 1,
        })
        expect(result.affected).toBe(1)
      }

      expect(await countCredentialRow(credId)).toBe(0)
      expect(adapter.revokeCredentials).not.toHaveBeenCalled()
    }
  })

  it('preserves undo within the undo window, then revokes and hard-deletes credentials after the window', async () => {
    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const userId = randomUUID()
    const credentialsService = createCredentialsService(em().fork())
    const ctx = makeCommandCtx(credentialsService)

    const { channelId, credId } = await seedMailboxWithCreds({
      tenantId,
      organizationId,
      userId,
      email: 'undo-test@example.com',
      token: 'undo-1',
      credentialsService,
    })

    // 1. Disconnect the mailbox
    const disconnected = await disconnectChannelCommand.execute(
      { channelId, userId, scope: { tenantId, organizationId } },
      ctx,
    )
    expect(disconnected.status).toBe('disconnected')
    expect(await countCredentialRow(credId)).toBe(1)

    // 2. Undo within the undo window restores the connection and credentialsRef
    await disconnectChannelCommand.undo!({
      input: { channelId } as never,
      ctx,
      logEntry: { commandPayload: { undo: disconnected.status === 'disconnected' ? disconnected.undo : null } } as never,
    })
    const afterUndo = await em().fork().findOneOrFail(CommunicationChannel, { id: channelId })
    expect(afterUndo.status).toBe('connected')
    expect(afterUndo.credentialsRef).toBe(credId)

    // Delayed job from the undone disconnect must skip
    const revokeCredentials = jest.fn(async () => undefined)
    const fakeAdapter = { providerKey: 'gmail', revokeCredentials } as unknown as ChannelAdapter
    const skipped = await cleanupDisconnectedChannelCredentials(
      { em: em().fork(), credentialsService, getAdapter: () => fakeAdapter },
      {
        channelId,
        credentialsRef: credId,
        providerKey: 'gmail',
        tenantId,
        organizationId,
        userId,
        lifecycleGeneration: '1',
      },
    )
    expect(skipped).toEqual({ status: 'skipped', reason: 'channel_active' })
    expect(await countCredentialRow(credId)).toBe(1)
    expect(revokeCredentials).not.toHaveBeenCalled()

    // 3. Disconnect again and run cleanup after undo window
    const disconnected2 = await disconnectChannelCommand.execute(
      { channelId, userId, scope: { tenantId, organizationId } },
      ctx,
    )
    expect(disconnected2.status).toBe('disconnected')
    const afterDisconnect2 = await em().fork().findOneOrFail(CommunicationChannel, { id: channelId })

    const cleaned = await cleanupDisconnectedChannelCredentials(
      { em: em().fork(), credentialsService, getAdapter: () => fakeAdapter },
      {
        channelId,
        credentialsRef: credId,
        providerKey: 'gmail',
        tenantId,
        organizationId,
        userId,
        lifecycleGeneration: String(afterDisconnect2.lifecycleGeneration),
      },
    )
    expect(cleaned).toEqual({ status: 'deleted', revocation: 'revoked' })
    expect(revokeCredentials).toHaveBeenCalledTimes(1)
    expect(await countCredentialRow(credId)).toBe(0)

    // 4. Late undo after cleanup moves channel to requires_reauth cleanly
    await disconnectChannelCommand.undo!({
      input: { channelId } as never,
      ctx,
      logEntry: { commandPayload: { undo: disconnected2.status === 'disconnected' ? disconnected2.undo : null } } as never,
    })
    const afterLateUndo = await em().fork().findOneOrFail(CommunicationChannel, { id: channelId })
    expect(afterLateUndo.status).toBe('requires_reauth')
    expect(afterLateUndo.credentialsRef).toBeNull()
  })

  it('cleans up credentials when a disconnected channel is subsequently deleted within the undo window', async () => {
    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const userId = randomUUID()
    const credentialsService = createCredentialsService(em().fork())
    const ctx = makeCommandCtx(credentialsService)

    const { channelId, credId } = await seedMailboxWithCreds({
      tenantId,
      organizationId,
      userId,
      email: 'disconnect-then-delete@example.com',
      token: 'disc-del',
      credentialsService,
    })

    const disconnected = await disconnectChannelCommand.execute(
      { channelId, userId, scope: { tenantId, organizationId } },
      ctx,
    )
    expect(disconnected.status).toBe('disconnected')
    const afterDisconnect = await em().fork().findOneOrFail(CommunicationChannel, { id: channelId })

    // User deletes the already-disconnected channel, bumping lifecycleGeneration again
    const deleted = await deleteChannelCommand.execute(
      { channelId, userId, scope: { tenantId, organizationId } },
      ctx,
    )
    expect(deleted.status).toBe('deleted')

    const revokeCredentials = jest.fn(async () => undefined)
    const fakeAdapter = { providerKey: 'gmail', revokeCredentials } as unknown as ChannelAdapter
    const cleaned = await cleanupDisconnectedChannelCredentials(
      { em: em().fork(), credentialsService, getAdapter: () => fakeAdapter },
      {
        channelId,
        credentialsRef: credId,
        providerKey: 'gmail',
        tenantId,
        organizationId,
        userId,
        lifecycleGeneration: String(afterDisconnect.lifecycleGeneration),
      },
    )
    expect(cleaned).toEqual({ status: 'deleted', revocation: 'revoked' })
    expect(revokeCredentials).toHaveBeenCalledTimes(1)
    expect(await countCredentialRow(credId)).toBe(0)
  })

  it('retention sweep deletes orphaned credentials past undo window while protecting live, recent, tenant-wide, and oauth_grant rows', async () => {
    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const userId = randomUUID()
    const credentialsService = createCredentialsService(em().fork())
    const ctx = makeCommandCtx(credentialsService)

    // Tenant-wide OAuth client row (user_id IS NULL) — MUST NEVER be deleted
    await credentialsService.save(
      'channel_gmail',
      { clientId: 'app-client-1', clientSecret: 'app-secret-1' },
      { tenantId, organizationId, userId: null },
    )
    const [tenantClientRow] = await em().fork().execute<Array<{ id: string }>>(
      `select id from integration_credentials where tenant_id = ? and user_id is null and integration_id = 'channel_gmail'`,
      [tenantId],
    )

    // OAuth grant row — MUST NEVER be deleted by channel sweep
    const grantRowId = randomUUID()
    await em().fork().execute(
      `insert into integration_credentials (id, integration_id, credentials, organization_id, tenant_id, user_id, created_at, updated_at)
       values (?, 'acme__oauth_grant', '{}'::json, ?, ?, ?, now() - interval '3 days', now() - interval '3 days')`,
      [grantRowId, organizationId, tenantId, userId],
    )

    // Active mailbox — MUST remain untouched
    const active = await seedMailboxWithCreds({
      tenantId,
      organizationId,
      userId,
      email: 'active@example.com',
      token: 'active',
      credentialsService,
    })

    // Recently deleted mailbox (within undo window) — MUST remain for undo
    const recentDeleted = await seedMailboxWithCreds({
      tenantId,
      organizationId,
      userId,
      email: 'recent-delete@example.com',
      token: 'recent',
      credentialsService,
    })
    const delRes = await deleteChannelCommand.execute(
      { channelId: recentDeleted.channelId, userId, scope: { tenantId, organizationId } },
      ctx,
    )
    expect(delRes.status).toBe('deleted')
    const deletedRow = await em().fork().findOneOrFail(CommunicationChannel, { id: recentDeleted.channelId })
    expect(deletedRow.credentialsRef).toBeNull()

    // Old disconnected mailbox (past undo window & retention window) — MUST be revoked & hard-deleted
    const oldDisconnected = await seedMailboxWithCreds({
      tenantId,
      organizationId,
      userId,
      email: 'old-disconnect@example.com',
      token: 'old-disc',
      credentialsService,
    })
    await disconnectChannelCommand.execute(
      { channelId: oldDisconnected.channelId, userId, scope: { tenantId, organizationId } },
      ctx,
    )
    await em().fork().execute(
      `update communication_channels set updated_at = now() - interval '2 hours' where id = ?`,
      [oldDisconnected.channelId],
    )

    // Old soft-deleted mailbox (even a legacy row that still kept credentials_ref!) — MUST be revoked, hard-deleted, and ref cleared
    const oldDeleted = await seedMailboxWithCreds({
      tenantId,
      organizationId,
      userId,
      email: 'old-delete@example.com',
      token: 'old-del',
      credentialsService,
    })
    await em().fork().execute(
      `update communication_channels set deleted_at = now() - interval '2 hours', updated_at = now() - interval '2 hours' where id = ?`,
      [oldDeleted.channelId],
    )

    const revokedTokens: string[] = []
    const fakeAdapter = {
      providerKey: 'gmail',
      revokeCredentials: jest.fn(async ({ credentials }: { credentials: Record<string, unknown> }) => {
        revokedTokens.push(String(credentials.refreshToken ?? ''))
      }),
    } as unknown as ChannelAdapter

    const result = await pruneOrphanedIntegrationCredentials({
      em: em().fork(),
      credentialsService,
      retentionHours: 1,
      now: new Date(),
      logReport: false,
      purgeOrphanedChannelCredentials: (opts) =>
        purgeOrphanedChannelCredentials({
          ...opts,
          getAdapter: () => fakeAdapter,
        }),
    })

    expect(result.affected).toBe(2)
    expect(revokedTokens.sort()).toEqual(['rt-old-del', 'rt-old-disc'])

    expect(await countCredentialRow(oldDisconnected.credId)).toBe(0)
    expect(await countCredentialRow(oldDeleted.credId)).toBe(0)
    // Legacy soft-deleted channel's stale credentials_ref was also cleared
    const reloadedOldDeleted = await em().fork().findOneOrFail(CommunicationChannel, { id: oldDeleted.channelId })
    expect(reloadedOldDeleted.credentialsRef).toBeNull()

    // Protected rows remain untouched
    expect(await countCredentialRow(tenantClientRow.id)).toBe(1)
    expect(await countCredentialRow(grantRowId)).toBe(1)
    expect(await countCredentialRow(active.credId)).toBe(1)
    expect(await countCredentialRow(recentDeleted.credId)).toBe(1)
  })

  it('races cleanup against reconnect and undo on real PostgreSQL without holding a DB lock during HTTP revocation and never revokes an active peer grant', async () => {
    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const userId = randomUUID()
    const credentialsService = createCredentialsService(em().fork())
    const ctx = makeCommandCtx(credentialsService)

    // --- Race 1: Cleanup acquires durable revocation fence first; concurrent reconnect + undo wait until revocation finishes ---
    const { channelId, credId } = await seedMailboxWithCreds({
      tenantId,
      organizationId,
      userId,
      email: 'race-fence@example.com',
      token: 'race-old',
      credentialsService,
    })

    const disconnected = await disconnectChannelCommand.execute(
      { channelId, userId, scope: { tenantId, organizationId } },
      ctx,
    )
    expect(disconnected.status).toBe('disconnected')
    const afterDisconnect = await em().fork().findOneOrFail(CommunicationChannel, { id: channelId })

    let signalRevokeEntered!: () => void
    const revokeEntered = new Promise<void>((resolve) => {
      signalRevokeEntered = resolve
    })
    let releaseRevoke!: () => void
    const revokeGate = new Promise<void>((resolve) => {
      releaseRevoke = resolve
    })

    let lockFreeDuringHttpCall = false
    let leaseVisibleDuringHttpCall = false
    const events: string[] = []

    const gmailAdapter = {
      providerKey: 'gmail',
      channelType: 'email',
      capabilities: { realtimePush: false },
      revokeCredentials: jest.fn(async () => {
        events.push('revoke:start')
        // Verify durable lease is committed and visible to other connections.
        const fresh = await em().fork().findOneOrFail(CommunicationChannel, { id: channelId })
        leaseVisibleDuringHttpCall = Boolean(
          fresh.channelState && (fresh.channelState as Record<string, unknown>)[CREDENTIAL_REVOCATION_LEASE_KEY],
        )
        // Verify the advisory lock is NOT held during the external HTTP revocation call.
        const probeRows = await em().fork().transactional(async (txEm) =>
          txEm.execute<Array<{ locked: boolean }>>(
            'select pg_try_advisory_xact_lock(hashtextextended(?, 0)) as locked',
            [channelConnectionLockKey(tenantId, userId)],
          ),
        )
        lockFreeDuringHttpCall = probeRows[0]?.locked === true
        signalRevokeEntered()
        await revokeGate
        events.push('revoke:end')
      }),
    } as unknown as ChannelAdapter

    const cleanupPromise = cleanupDisconnectedChannelCredentials(
      { em: em().fork(), credentialsService, getAdapter: () => gmailAdapter },
      {
        channelId,
        credentialsRef: credId,
        providerKey: 'gmail',
        tenantId,
        organizationId,
        userId,
        lifecycleGeneration: String(afterDisconnect.lifecycleGeneration),
      },
    )

    await revokeEntered
    expect(leaseVisibleDuringHttpCall).toBe(true)
    expect(lockFreeDuringHttpCall).toBe(true)

    // Launch a concurrent reconnect while provider revocation is paused in flight.
    let reconnectDone = false
    const reconnectPromise = createConnectedChannelRow({
      em: em().fork(),
      adapter: gmailAdapter,
      providerKey: 'gmail',
      displayName: 'race-fence@example.com',
      externalIdentifier: 'race-fence@example.com',
      credentialsRefId: null,
      persistCredentials: async (target) =>
        credentialsService.saveInstance(
          'channel_gmail',
          target.channelId,
          { accessToken: 'at-new', refreshToken: 'rt-new', email: 'race-fence@example.com' },
          { tenantId, organizationId: target.organizationId ?? tenantId, userId },
        ),
      userId,
      scope: { tenantId, organizationId },
    }).then((row) => {
      reconnectDone = true
      events.push('reconnect:committed')
      return row
    })

    // Give the reconnect loop time to poll: it MUST stay fenced while revocation is in flight.
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(reconnectDone).toBe(false)

    // Complete revocation; Phase 3 clears the lease & deletes the old credential row, then reconnect proceeds.
    releaseRevoke()
    const [cleanupRes, reconnected] = await Promise.all([cleanupPromise, reconnectPromise])

    expect(cleanupRes).toEqual({ status: 'deleted', revocation: 'revoked' })
    expect(events).toEqual(['revoke:start', 'revoke:end', 'reconnect:committed'])
    expect(reconnected.status).toBe('connected')
    expect(reconnected.credentialsRef).toBeTruthy()
    expect(reconnected.credentialsRef).not.toBe(credId)
    expect(await countCredentialRow(credId)).toBe(0)
    expect(await countCredentialRow(reconnected.credentialsRef!)).toBe(1)
    const reloaded = await em().fork().findOneOrFail(CommunicationChannel, { id: channelId })
    expect((reloaded.channelState as Record<string, unknown> | null)?.[CREDENTIAL_REVOCATION_LEASE_KEY]).toBeUndefined()

    // --- Race 2: OAuth reconnect fence wins first; concurrent cleanup waits and NEVER revokes the newly active peer grant ---
    const { channelId: ch2Id, credId: cred2Id } = await seedMailboxWithCreds({
      tenantId,
      organizationId,
      userId,
      email: 'race-oauth@example.com',
      token: 'race-old-2',
      credentialsService,
    })
    await disconnectChannelCommand.execute(
      { channelId: ch2Id, userId, scope: { tenantId, organizationId } },
      ctx,
    )
    const ch2Disconnected = await em().fork().findOneOrFail(CommunicationChannel, { id: ch2Id })

    const revokePeerSpy = jest.fn(async () => undefined)
    const gmailAdapter2 = {
      providerKey: 'gmail',
      channelType: 'email',
      capabilities: { realtimePush: false },
      revokeCredentials: revokePeerSpy,
    } as unknown as ChannelAdapter
    const googleCalAdapter = {
      providerKey: 'google_calendar',
      channelType: 'calendar',
      capabilities: { realtimePush: false },
      oauthClientFallbackProviderKeys: ['gmail'],
    } as unknown as ChannelAdapter
    const adapterMap: Record<string, ChannelAdapter> = {
      gmail: gmailAdapter2,
      google_calendar: googleCalAdapter,
    }
    const getAdapter = (key: string) => adapterMap[key]

    let signalOAuthEntered!: () => void
    const oauthEntered = new Promise<void>((resolve) => {
      signalOAuthEntered = resolve
    })
    let releaseOAuth!: () => void
    const oauthGate = new Promise<void>((resolve) => {
      releaseOAuth = resolve
    })

    const oauthReconnectPromise = withOAuthReconnectFence(
      em().fork(),
      {
        tenantId,
        userId,
        providerKey: 'google_calendar',
        getAdapter,
      },
      async () => {
        signalOAuthEntered()
        // Simulate provider OAuth code exchange in flight outside DB txn.
        await oauthGate
        return createConnectedChannelRow({
          em: em().fork(),
          adapter: googleCalAdapter,
          providerKey: 'google_calendar',
          displayName: 'race-oauth@example.com',
          externalIdentifier: 'race-oauth@example.com',
          credentialsRefId: null,
          persistCredentials: async (target) =>
            credentialsService.saveInstance(
              'channel_google_calendar',
              target.channelId,
              { accessToken: 'at-gcal', refreshToken: 'rt-gcal', email: 'race-oauth@example.com' },
              { tenantId, organizationId: target.organizationId ?? tenantId, userId },
            ),
          userId,
          scope: { tenantId, organizationId },
        })
      },
    )

    await oauthEntered

    // Start cleanup while OAuth exchange is in flight (before the peer channel row exists!).
    const cleanup2Promise = cleanupDisconnectedChannelCredentials(
      { em: em().fork(), credentialsService, getAdapter },
      {
        channelId: ch2Id,
        credentialsRef: cred2Id,
        providerKey: 'gmail',
        tenantId,
        organizationId,
        userId,
        lifecycleGeneration: String(ch2Disconnected.lifecycleGeneration),
      },
    )

    // Let cleanup hit the reconnect fence, then finish the OAuth callback creating the active Google Calendar peer.
    await new Promise((resolve) => setTimeout(resolve, 120))
    releaseOAuth()

    const [peerChannel, cleanup2Res] = await Promise.all([oauthReconnectPromise, cleanup2Promise])
    expect(peerChannel.status).toBe('connected')
    expect(cleanup2Res).toEqual({ status: 'deleted', revocation: 'skipped_shared_active' })
    // CRITICAL: Active peer's shared Google OAuth grant MUST NOT have been revoked!
    expect(revokePeerSpy).not.toHaveBeenCalled()
    expect(await countCredentialRow(cred2Id)).toBe(0)
    expect(await countCredentialRow(peerChannel.credentialsRef!)).toBe(1)

    // --- Race 3: Disconnect undo arrives while provider revocation is in flight; stays fenced until Phase 3 deletes row, then lands in requires_reauth ---
    const { channelId: ch3Id, credId: cred3Id } = await seedMailboxWithCreds({
      tenantId,
      organizationId,
      userId,
      email: 'race-undo@example.com',
      token: 'race-old-3',
      credentialsService,
    })
    const disc3 = await disconnectChannelCommand.execute(
      { channelId: ch3Id, userId, scope: { tenantId, organizationId } },
      ctx,
    )
    expect(disc3.status).toBe('disconnected')
    const ch3AfterDisc = await em().fork().findOneOrFail(CommunicationChannel, { id: ch3Id })

    let signalUndoRevokeEntered!: () => void
    const undoRevokeEntered = new Promise<void>((resolve) => {
      signalUndoRevokeEntered = resolve
    })
    let releaseUndoRevoke!: () => void
    const undoRevokeGate = new Promise<void>((resolve) => {
      releaseUndoRevoke = resolve
    })
    const undoRaceOrder: string[] = []
    const gmailAdapter3 = {
      providerKey: 'gmail',
      channelType: 'email',
      capabilities: { realtimePush: false },
      revokeCredentials: jest.fn(async () => {
        undoRaceOrder.push('revoke:start')
        signalUndoRevokeEntered()
        await undoRevokeGate
        undoRaceOrder.push('revoke:end')
      }),
    } as unknown as ChannelAdapter

    const cleanup3Promise = cleanupDisconnectedChannelCredentials(
      { em: em().fork(), credentialsService, getAdapter: () => gmailAdapter3 },
      {
        channelId: ch3Id,
        credentialsRef: cred3Id,
        providerKey: 'gmail',
        tenantId,
        organizationId,
        userId,
        lifecycleGeneration: String(ch3AfterDisc.lifecycleGeneration),
      },
    )
    await undoRevokeEntered

    let undoFinished = false
    const undo3Promise = disconnectChannelCommand.undo!({
      input: { channelId: ch3Id } as never,
      ctx,
      logEntry: { commandPayload: { undo: disc3.status === 'disconnected' ? disc3.undo : null } } as never,
    }).then(() => {
      undoFinished = true
      undoRaceOrder.push('undo:committed')
    })

    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(undoFinished).toBe(false)

    releaseUndoRevoke()
    const [cleanup3Res] = await Promise.all([cleanup3Promise, undo3Promise])
    expect(cleanup3Res).toEqual({ status: 'deleted', revocation: 'revoked' })
    expect(undoRaceOrder).toEqual(['revoke:start', 'revoke:end', 'undo:committed'])
    const ch3AfterUndo = await em().fork().findOneOrFail(CommunicationChannel, { id: ch3Id })
    expect(ch3AfterUndo.status).toBe('requires_reauth')
    expect(ch3AfterUndo.credentialsRef).toBeNull()
    expect(await countCredentialRow(cred3Id)).toBe(0)

    // --- Race 4: Overlapping OAuth callbacks & active peer disconnected mid-OAuth ---
    // User has an ACTIVE Gmail channel; starts two concurrent Google Calendar OAuth callbacks.
    // Callback B fails early (must NOT strip Callback A's lease). Meanwhile Gmail is disconnected
    // and cleaned up while Callback A is still in flight -> cleanup MUST wait for Callback A
    // and skip provider revocation once Google Calendar commits.
    const { channelId: ch4Id, credId: cred4Id } = await seedMailboxWithCreds({
      tenantId,
      organizationId,
      userId,
      email: 'race-multi-oauth@example.com',
      token: 'race-old-4',
      credentialsService,
    })

    const revokeSpy4 = jest.fn(async () => undefined)
    const gmailAdapter4 = {
      providerKey: 'gmail',
      channelType: 'email',
      capabilities: { realtimePush: false },
      revokeCredentials: revokeSpy4,
    } as unknown as ChannelAdapter
    const gcalAdapter4 = {
      providerKey: 'google_calendar',
      channelType: 'calendar',
      capabilities: { realtimePush: false },
      oauthClientFallbackProviderKeys: ['gmail'],
    } as unknown as ChannelAdapter
    const adapterMap4: Record<string, ChannelAdapter> = {
      gmail: gmailAdapter4,
      google_calendar: gcalAdapter4,
    }
    const getAdapter4 = (key: string) => adapterMap4[key]

    let signalCbAEntered!: () => void
    const cbAEntered = new Promise<void>((resolve) => {
      signalCbAEntered = resolve
    })
    let releaseCbA!: () => void
    const cbAGate = new Promise<void>((resolve) => {
      releaseCbA = resolve
    })

    const cbAPromise = withOAuthReconnectFence(
      em().fork(),
      { tenantId, userId, providerKey: 'google_calendar', getAdapter: getAdapter4 },
      async () => {
        signalCbAEntered()
        await cbAGate
        return createConnectedChannelRow({
          em: em().fork(),
          adapter: gcalAdapter4,
          providerKey: 'google_calendar',
          displayName: 'race-multi-oauth@example.com',
          externalIdentifier: 'race-multi-oauth@example.com',
          credentialsRefId: null,
          persistCredentials: async (target) =>
            credentialsService.saveInstance(
              'channel_google_calendar',
              target.channelId,
              { accessToken: 'at-gcal-4', refreshToken: 'rt-gcal-4', email: 'race-multi-oauth@example.com' },
              { tenantId, organizationId: target.organizationId ?? tenantId, userId },
            ),
          userId,
          scope: { tenantId, organizationId },
        })
      },
    )
    await cbAEntered

    // Overlapping Callback B enters and fails fast — must only remove its own leaseId.
    await expect(
      withOAuthReconnectFence(
        em().fork(),
        { tenantId, userId, providerKey: 'google_calendar', getAdapter: getAdapter4 },
        async () => {
          throw new Error('exchange_failed')
        },
      ),
    ).rejects.toThrow('exchange_failed')

    // Now disconnect the originally active Gmail channel while Callback A is STILL in flight!
    await disconnectChannelCommand.execute(
      { channelId: ch4Id, userId, scope: { tenantId, organizationId } },
      ctx,
    )
    const ch4Disc = await em().fork().findOneOrFail(CommunicationChannel, { id: ch4Id })

    const cleanup4Promise = cleanupDisconnectedChannelCredentials(
      { em: em().fork(), credentialsService, getAdapter: getAdapter4 },
      {
        channelId: ch4Id,
        credentialsRef: cred4Id,
        providerKey: 'gmail',
        tenantId,
        organizationId,
        userId,
        lifecycleGeneration: String(ch4Disc.lifecycleGeneration),
      },
    )

    await new Promise((resolve) => setTimeout(resolve, 120))
    releaseCbA()

    const [peer4, cleanup4Res] = await Promise.all([cbAPromise, cleanup4Promise])
    expect(peer4.status).toBe('connected')
    expect(cleanup4Res).toEqual({ status: 'deleted', revocation: 'skipped_shared_active' })
    expect(revokeSpy4).not.toHaveBeenCalled()
    expect(await countCredentialRow(cred4Id)).toBe(0)
    expect(await countCredentialRow(peer4.credentialsRef!)).toBe(1)
  })
})
