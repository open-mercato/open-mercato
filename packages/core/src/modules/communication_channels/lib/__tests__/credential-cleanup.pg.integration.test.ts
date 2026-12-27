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
import {
  cleanupDisconnectedChannelCredentials,
  purgeOrphanedChannelCredentials,
} from '../credential-cleanup'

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
})
