/** @jest-environment node */

jest.mock('@open-mercato/shared/lib/db/advisoryLock', () => ({
  withAdvisoryXactLock: jest.fn((em: unknown, _key: string, fn: (txEm: unknown) => Promise<unknown>) => fn(em)),
}))

import type { EntityManager } from '@mikro-orm/postgresql'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { withAdvisoryXactLock } from '@open-mercato/shared/lib/db/advisoryLock'
import { registerTelemetryErrorReporter } from '@open-mercato/shared/lib/telemetry/runtime'
import type { ChannelAdapter } from '../adapter'
import {
  CHANNEL_CREDENTIAL_UNDO_WINDOW_ENV_VAR,
  ChannelRevocationInProgressError,
  cleanupDisconnectedChannelCredentials,
  CREDENTIAL_RECONNECT_LEASES_KEY,
  CREDENTIAL_REVOCATION_LEASE_KEY,
  DEFAULT_CHANNEL_CREDENTIAL_UNDO_WINDOW_MINUTES,
  purgeOrphanedChannelCredentials,
  readChannelCredentialUndoWindowMinutes,
  resetChannelCredentialUndoWindowWarningForTests,
  scheduleDisconnectedChannelCredentialCleanup,
} from '../credential-cleanup'
import { withChannelConnectionLockFenced } from '../credential-revocation-fence'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const CHANNEL_ID = '44444444-4444-4444-8444-444444444444'
const CRED_ID = '55555555-5555-4555-8555-555555555555'

function makePayload(overrides: Record<string, unknown> = {}) {
  return {
    channelId: CHANNEL_ID,
    credentialsRef: CRED_ID,
    providerKey: 'gmail',
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    userId: USER_ID,
    lifecycleGeneration: '6',
    ...overrides,
  }
}

function makeAdapter(overrides: Partial<ChannelAdapter> = {}): ChannelAdapter {
  return {
    providerKey: 'gmail',
    channelType: 'email',
    capabilities: {} as never,
    sendMessage: jest.fn(),
    verifyWebhook: jest.fn(),
    getStatus: jest.fn(),
    convertOutbound: jest.fn(),
    normalizeInbound: jest.fn(),
    revokeCredentials: jest.fn(async () => undefined),
    ...overrides,
  }
}

describe('channel credential cleanup', () => {
  beforeEach(() => {
    resetChannelCredentialUndoWindowWarningForTests()
    jest.clearAllMocks()
  })

  describe('readChannelCredentialUndoWindowMinutes', () => {
    it('defaults to 15 minutes, honors valid non-negative integers, and falls back on invalid values', () => {
      expect(readChannelCredentialUndoWindowMinutes({})).toBe(
        DEFAULT_CHANNEL_CREDENTIAL_UNDO_WINDOW_MINUTES,
      )
      expect(
        readChannelCredentialUndoWindowMinutes({
          [CHANNEL_CREDENTIAL_UNDO_WINDOW_ENV_VAR]: '30',
        }),
      ).toBe(30)
      expect(
        readChannelCredentialUndoWindowMinutes({
          [CHANNEL_CREDENTIAL_UNDO_WINDOW_ENV_VAR]: '0',
        }),
      ).toBe(0)
      expect(
        readChannelCredentialUndoWindowMinutes({
          [CHANNEL_CREDENTIAL_UNDO_WINDOW_ENV_VAR]: 'not-a-number',
        }),
      ).toBe(DEFAULT_CHANNEL_CREDENTIAL_UNDO_WINDOW_MINUTES)
    })
  })

  describe('scheduleDisconnectedChannelCredentialCleanup', () => {
    it('enqueues payload with undo window delay and reports telemetry on enqueue errors', async () => {
      const report = jest.fn()
      const unregister = registerTelemetryErrorReporter(report)
      try {
        const enqueue = jest.fn(async () => 'job-1')
        const payload = makePayload()
        await expect(
          scheduleDisconnectedChannelCredentialCleanup(payload, { delayMs: 900_000, enqueue }),
        ).resolves.toBe(true)
        expect(enqueue).toHaveBeenCalledWith(payload, { delayMs: 900_000 })

        const failingEnqueue = jest.fn(async () => {
          throw new Error('redis down')
        })
        await expect(
          scheduleDisconnectedChannelCredentialCleanup(payload, {
            delayMs: 900_000,
            enqueue: failingEnqueue,
          }),
        ).resolves.toBe(false)
        expect(report).toHaveBeenCalledWith(
          expect.any(Error),
          expect.objectContaining({
            module: 'communication_channels',
            code: 'communication_channels.credential_cleanup_schedule_failed',
          }),
        )
      } finally {
        unregister()
      }
    })
  })

  describe('cleanupDisconnectedChannelCredentials', () => {
    function makeDeps(options: {
      channel?: Record<string, unknown> | null
      liveReferences?: number
      peerChannels?: Array<Record<string, unknown>>
      decryptedCredentials?: Record<string, unknown> | null
      resolveByIdError?: Error
      deleteAffectedRows?: number
      adapters?: Record<string, ChannelAdapter>
      leaseRows?: Array<{ id: string; provider_key: string; external_identifier: string | null; channel_state: unknown }>
    } = {}) {
      const execute = jest.fn(async (sql: string) => {
        if (sql.includes('from communication_channels') && sql.includes('channel_state is not null')) {
          return options.leaseRows ?? []
        }
        if (sql.includes('delete from integration_credentials')) {
          return { affectedRows: options.deleteAffectedRows ?? 1 }
        }
        return { affectedRows: 1 }
      })
      const em = {
        findOne: jest.fn(async () => options.channel ?? null),
        count: jest.fn(async () => options.liveReferences ?? 0),
        find: jest.fn(async () => options.peerChannels ?? []),
        execute,
      } as unknown as EntityManager

      const resolveById = options.resolveByIdError
        ? jest.fn(async () => {
            throw options.resolveByIdError
          })
        : jest.fn(async () => options.decryptedCredentials ?? { refreshToken: 'rt-secret' })
      const resolve = jest.fn(async () => ({ clientId: 'google-client-1', clientSecret: 'sec' }))

      const credentialsService = { resolve, resolveById }
      const adapters = options.adapters ?? { gmail: makeAdapter() }
      const getAdapter = (key: string) => adapters[key]

      return { em, execute, credentialsService, adapters, getAdapter, resolveById }
    }

    it('skips when the channel was restored (undo within undo window)', async () => {
      const deps = makeDeps({
        channel: {
          id: CHANNEL_ID,
          status: 'connected',
          isActive: true,
          deletedAt: null,
          credentialsRef: CRED_ID,
          lifecycleGeneration: '7',
        },
      })
      const result = await cleanupDisconnectedChannelCredentials(deps, makePayload())
      expect(result).toEqual({ status: 'skipped', reason: 'channel_active' })
      expect(deps.execute).not.toHaveBeenCalled()
      expect(deps.adapters.gmail.revokeCredentials).not.toHaveBeenCalled()
    })

    it('deletes credentials without provider revocation when no channel can hold a fence', async () => {
      const deps = makeDeps({ channel: null })

      await expect(cleanupDisconnectedChannelCredentials(deps, makePayload())).resolves.toEqual({
        status: 'deleted',
        revocation: 'unsupported',
      })
      expect(deps.adapters.gmail.revokeCredentials).not.toHaveBeenCalled()
      expect(deps.execute.mock.calls.some(([sql]) => sql.includes('delete from integration_credentials'))).toBe(true)
    })

    it('skips when lifecycleGeneration changed on a non-deleted channel (undo followed by a newer disconnect)', async () => {
      const deps = makeDeps({
        channel: {
          id: CHANNEL_ID,
          status: 'disconnected',
          isActive: false,
          deletedAt: null,
          credentialsRef: null,
          lifecycleGeneration: '8',
        },
      })
      const result = await cleanupDisconnectedChannelCredentials(deps, makePayload({ lifecycleGeneration: '6' }))
      expect(result).toEqual({ status: 'skipped', reason: 'lifecycle_changed' })
      expect(deps.execute).not.toHaveBeenCalled()
    })

    it('proceeds when an already-disconnected channel is subsequently deleted (disconnect -> delete)', async () => {
      const deps = makeDeps({
        channel: {
          id: CHANNEL_ID,
          status: 'disconnected',
          isActive: false,
          deletedAt: new Date('2026-12-27T11:50:00.000Z'),
          credentialsRef: null,
          lifecycleGeneration: '7',
          externalIdentifier: 'alice@example.com',
          providerKey: 'gmail',
        },
      })
      const result = await cleanupDisconnectedChannelCredentials(deps, makePayload({ lifecycleGeneration: '6' }))
      expect(result).toEqual({ status: 'deleted', revocation: 'revoked' })
      expect(deps.adapters.gmail.revokeCredentials).toHaveBeenCalledTimes(1)
      expect(
        deps.execute.mock.calls.some(([sql]) => String(sql).includes('delete from integration_credentials')),
      ).toBe(true)
    })

    it('still skips when a channel was undone to connected and then deleted (disconnect -> undo -> delete)', async () => {
      const deps = makeDeps({
        channel: {
          id: CHANNEL_ID,
          status: 'connected',
          isActive: true,
          deletedAt: new Date('2026-12-27T11:55:00.000Z'),
          credentialsRef: null,
          lifecycleGeneration: '8',
          externalIdentifier: 'alice@example.com',
          providerKey: 'gmail',
        },
      })
      const result = await cleanupDisconnectedChannelCredentials(deps, makePayload({ lifecycleGeneration: '6' }))
      expect(result).toEqual({ status: 'skipped', reason: 'lifecycle_changed' })
      expect(deps.execute).not.toHaveBeenCalled()
    })

    it('skips a stale disconnect job after disconnect -> reconnect/undo -> disconnect -> delete (generation delta > 1)', async () => {
      const deps = makeDeps({
        channel: {
          id: CHANNEL_ID,
          status: 'disconnected',
          isActive: false,
          deletedAt: new Date('2026-12-27T11:59:00.000Z'),
          credentialsRef: null,
          lifecycleGeneration: '9', // 6 (disc1) -> 7 (reconnect/undo) -> 8 (disc2) -> 9 (delete)
          externalIdentifier: 'alice@example.com',
          providerKey: 'gmail',
        },
      })
      const result = await cleanupDisconnectedChannelCredentials(deps, makePayload({ lifecycleGeneration: '6' }))
      expect(result).toEqual({ status: 'skipped', reason: 'lifecycle_changed' })
      expect(deps.adapters.gmail.revokeCredentials).not.toHaveBeenCalled()
      expect(deps.execute).not.toHaveBeenCalled()
    })

    it('throws ChannelRevocationInProgressError (CrudHttpError 409) instead of bypassing or overwriting an active revocation lease', async () => {
      const future = new Date(Date.now() + 20_000).toISOString()
      const deps = makeDeps({
        channel: {
          id: CHANNEL_ID,
          status: 'disconnected',
          deletedAt: null,
          credentialsRef: null,
          lifecycleGeneration: '6',
          externalIdentifier: 'alice@example.com',
          providerKey: 'gmail',
        },
        leaseRows: [
          {
            id: CHANNEL_ID,
            provider_key: 'gmail',
            external_identifier: 'alice@example.com',
            channel_state: {
              [CREDENTIAL_REVOCATION_LEASE_KEY]: {
                leaseId: 'existing-worker-lease',
                providerKey: 'gmail',
                providerFamilyKeys: ['gmail'],
                externalIdentifier: 'alice@example.com',
                startedAt: new Date().toISOString(),
                expiresAt: future,
              },
            },
          },
        ],
      })

      const err = await cleanupDisconnectedChannelCredentials(
        { ...deps, reconnectWaitMs: 15, pollIntervalMs: 5 },
        makePayload(),
      ).catch((e: unknown) => e)
      expect(err).toBeInstanceOf(ChannelRevocationInProgressError)
      expect(isCrudHttpError(err)).toBe(true)
      expect((err as ChannelRevocationInProgressError).status).toBe(409)
      expect(deps.adapters.gmail.revokeCredentials).not.toHaveBeenCalled()
      // Must NOT overwrite or clear the active worker's revocation lease.
      expect(deps.execute.mock.calls.some(([sql]) => String(sql).includes('update communication_channels'))).toBe(false)
    })

    it('revokes token outside lock and hard-deletes credentials atomically under the owner advisory lock', async () => {
      const deps = makeDeps({
        channel: {
          id: CHANNEL_ID,
          status: 'disconnected',
          isActive: false,
          deletedAt: null,
          credentialsRef: null,
          lifecycleGeneration: '6',
          externalIdentifier: 'alice@example.com',
          providerKey: 'gmail',
        },
      })
      const result = await cleanupDisconnectedChannelCredentials(deps, makePayload())
      expect(result).toEqual({ status: 'deleted', revocation: 'revoked' })
      expect(deps.adapters.gmail.revokeCredentials).toHaveBeenCalledWith({
        channelId: CHANNEL_ID,
        credentials: { refreshToken: 'rt-secret' },
        scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
        oauthClient: { clientId: 'google-client-1', clientSecret: 'sec' },
      })
      expect(withAdvisoryXactLock).toHaveBeenCalledWith(
        deps.em,
        `communication_channels:connection:${TENANT_ID}:${USER_ID}`,
        expect.any(Function),
      )
      const sqls = deps.execute.mock.calls.map(([sql]) => String(sql))
      expect(sqls.some((sql) => sql.includes('channel_state') && sql.includes('||'))).toBe(true)
      expect(sqls.some((sql) => sql.includes('channel_state') && sql.includes(' - ?'))).toBe(true)
      expect(sqls.some((sql) => sql.includes('delete from integration_credentials') && sql.includes('not exists'))).toBe(true)
    })

    it('fences reconnect via durable revocation lease during provider revocation and releases lease on completion', async () => {
      let persistedState: Record<string, unknown> | null = null
      let reconnectEnteredWhileRevoking = false
      let releaseRevoke!: () => void
      const revokeStarted = new Promise<void>((resolve) => {
        releaseRevoke = resolve
      })
      let finishRevoke!: () => void
      const revokeGate = new Promise<void>((resolve) => {
        finishRevoke = resolve
      })

      const execute = jest.fn(async (sql: string, params?: unknown[]) => {
        if (sql.includes('from communication_channels') && sql.includes('channel_state is not null')) {
          return persistedState
            ? [{ id: CHANNEL_ID, provider_key: 'gmail', external_identifier: 'alice@example.com', channel_state: persistedState }]
            : []
        }
        if (sql.includes('set channel_state') && sql.includes('||')) {
          const patch = JSON.parse(String(params?.[0] ?? '{}')) as Record<string, unknown>
          persistedState = { ...(persistedState ?? {}), ...patch }
          return { affectedRows: 1 }
        }
        if (sql.includes('set channel_state') && sql.includes(' - ?')) {
          const key = String(params?.[0] ?? '')
          if (persistedState && key in persistedState) {
            const next = { ...persistedState }
            delete next[key]
            persistedState = next
          }
          return { affectedRows: 1 }
        }
        if (sql.includes('delete from integration_credentials')) {
          return { affectedRows: 1 }
        }
        return { affectedRows: 1 }
      })

      const em = {
        findOne: jest.fn(async () => ({
          id: CHANNEL_ID,
          status: 'disconnected',
          isActive: false,
          deletedAt: null,
          credentialsRef: null,
          lifecycleGeneration: '6',
          externalIdentifier: 'alice@example.com',
          providerKey: 'gmail',
        })),
        count: jest.fn(async () => 0),
        find: jest.fn(async () => []),
        execute,
      } as unknown as EntityManager

      const gmailAdapter = makeAdapter({
        revokeCredentials: jest.fn(async () => {
          expect(persistedState?.[CREDENTIAL_REVOCATION_LEASE_KEY]).toBeDefined()
          releaseRevoke()
          await revokeGate
        }),
      })
      const googleCalAdapter = makeAdapter({
        providerKey: 'google_calendar',
        channelType: 'calendar',
        oauthClientFallbackProviderKeys: ['gmail'],
      })
      const adapters: Record<string, ChannelAdapter> = {
        gmail: gmailAdapter,
        google_calendar: googleCalAdapter,
      }
      const getAdapter = (key: string) => adapters[key]

      const cleanupPromise = cleanupDisconnectedChannelCredentials(
        {
          em,
          credentialsService: {
            resolve: jest.fn(async () => ({ clientId: 'c1', clientSecret: 's1' })),
            resolveById: jest.fn(async () => ({ refreshToken: 'rt-secret' })),
          },
          getAdapter,
        },
        makePayload(),
      )

      await revokeStarted

      const reconnectPromise = withChannelConnectionLockFenced(
        em,
        {
          tenantId: TENANT_ID,
          userId: USER_ID,
          providerKey: 'google_calendar',
          externalIdentifier: 'Alice@Example.com',
          waitDeadlineMs: 2_000,
          pollIntervalMs: 10,
          getAdapter,
        },
        async () => {
          reconnectEnteredWhileRevoking = persistedState?.[CREDENTIAL_REVOCATION_LEASE_KEY] !== undefined
          return 'reconnected'
        },
      )

      await expect(
        withChannelConnectionLockFenced(
          em,
          {
            tenantId: TENANT_ID,
            userId: USER_ID,
            providerKey: 'google_calendar',
            externalIdentifier: 'alice@example.com',
            waitDeadlineMs: 20,
            pollIntervalMs: 5,
            getAdapter,
          },
          async () => 'should-not-run',
        ),
      ).rejects.toBeInstanceOf(ChannelRevocationInProgressError)

      finishRevoke()
      const [cleanupResult, reconnectResult] = await Promise.all([cleanupPromise, reconnectPromise])

      expect(cleanupResult).toEqual({ status: 'deleted', revocation: 'revoked' })
      expect(reconnectResult).toBe('reconnected')
      expect(reconnectEnteredWhileRevoking).toBe(false)
      expect(persistedState?.[CREDENTIAL_REVOCATION_LEASE_KEY]).toBeUndefined()
    })

    it('skips provider revocation when an active OAuth reconnect lease is in progress for the same grant', async () => {
      const future = new Date(Date.now() + 30_000).toISOString()
      const deps = makeDeps({
        channel: {
          id: CHANNEL_ID,
          status: 'disconnected',
          deletedAt: null,
          credentialsRef: null,
          lifecycleGeneration: '6',
          externalIdentifier: 'alice@example.com',
          providerKey: 'gmail',
        },
        leaseRows: [
          {
            id: CHANNEL_ID,
            provider_key: 'gmail',
            external_identifier: 'alice@example.com',
            channel_state: {
              [CREDENTIAL_RECONNECT_LEASES_KEY]: {
                'reconnect-lease-1': {
                  leaseId: 'reconnect-lease-1',
                  providerKey: 'gmail',
                  providerFamilyKeys: ['gmail'],
                  externalIdentifier: null,
                  startedAt: new Date().toISOString(),
                  expiresAt: future,
                },
              },
            },
          },
        ],
      })

      const result = await cleanupDisconnectedChannelCredentials(
        { ...deps, reconnectWaitMs: 15, pollIntervalMs: 5 },
        makePayload(),
      )
      expect(result).toEqual({ status: 'deleted', revocation: 'skipped_shared_active' })
      expect(deps.adapters.gmail.revokeCredentials).not.toHaveBeenCalled()
    })

    it('skips provider revocation when another active channel shares the same account and OAuth family, but still deletes the credential row', async () => {
      const googleCalAdapter = makeAdapter({
        providerKey: 'google_calendar',
        channelType: 'calendar',
        oauthClientFallbackProviderKeys: ['gmail'],
      })
      const deps = makeDeps({
        channel: {
          id: CHANNEL_ID,
          status: 'disconnected',
          deletedAt: null,
          credentialsRef: null,
          lifecycleGeneration: '6',
          externalIdentifier: 'Alice@Example.com',
          providerKey: 'gmail',
        },
        peerChannels: [
          {
            id: '66666666-6666-4666-8666-666666666666',
            providerKey: 'google_calendar',
            externalIdentifier: 'alice@example.com',
            credentialsRef: '77777777-7777-4777-8777-777777777777',
          },
        ],
        adapters: {
          gmail: makeAdapter(),
          google_calendar: googleCalAdapter,
        },
      })

      const result = await cleanupDisconnectedChannelCredentials(deps, makePayload())
      expect(result).toEqual({ status: 'deleted', revocation: 'skipped_shared_active' })
      expect(deps.adapters.gmail.revokeCredentials).not.toHaveBeenCalled()
      expect(
        deps.execute.mock.calls.some(([sql]) => String(sql).includes('delete from integration_credentials')),
      ).toBe(true)
    })

    it('still revokes when the user has another live channel for a different external account', async () => {
      const deps = makeDeps({
        channel: {
          id: CHANNEL_ID,
          status: 'disconnected',
          deletedAt: null,
          credentialsRef: null,
          lifecycleGeneration: '6',
          externalIdentifier: 'alice@example.com',
          providerKey: 'gmail',
        },
        peerChannels: [
          {
            id: '66666666-6666-4666-8666-666666666666',
            providerKey: 'gmail',
            externalIdentifier: 'bob@example.com',
            credentialsRef: '77777777-7777-4777-8777-777777777777',
          },
        ],
      })

      const result = await cleanupDisconnectedChannelCredentials(deps, makePayload())
      expect(result).toEqual({ status: 'deleted', revocation: 'revoked' })
      expect(deps.adapters.gmail.revokeCredentials).toHaveBeenCalledTimes(1)
      expect(
        deps.execute.mock.calls.some(([sql]) => String(sql).includes('delete from integration_credentials')),
      ).toBe(true)
    })

    it('still hard-deletes and reports telemetry when decryption or provider revocation fails', async () => {
      const report = jest.fn()
      const unregister = registerTelemetryErrorReporter(report)
      try {
        const failingRevoke = makeAdapter({
          revokeCredentials: jest.fn(async () => {
            throw new Error('provider network error')
          }),
        })
        const depsRevokeFail = makeDeps({
          channel: {
            id: CHANNEL_ID,
            status: 'disconnected',
            deletedAt: null,
            credentialsRef: null,
            lifecycleGeneration: '6',
            externalIdentifier: 'alice@example.com',
            providerKey: 'gmail',
          },
          adapters: { gmail: failingRevoke },
        })
        expect(await cleanupDisconnectedChannelCredentials(depsRevokeFail, makePayload())).toEqual({
          status: 'deleted',
          revocation: 'failed',
        })
        expect(
          depsRevokeFail.execute.mock.calls.some(([sql]) => String(sql).includes('delete from integration_credentials')),
        ).toBe(true)
        expect(report).toHaveBeenCalledWith(
          expect.any(Error),
          expect.objectContaining({ code: 'communication_channels.credentials_revoke_failed' }),
        )

        const depsKmsFail = makeDeps({
          channel: {
            id: CHANNEL_ID,
            status: 'disconnected',
            deletedAt: null,
            credentialsRef: null,
            lifecycleGeneration: '6',
            externalIdentifier: 'alice@example.com',
            providerKey: 'gmail',
          },
          resolveByIdError: new Error('KMS unavailable'),
        })
        expect(await cleanupDisconnectedChannelCredentials(depsKmsFail, makePayload())).toEqual({
          status: 'deleted',
          revocation: 'no_credentials',
        })
        expect(
          depsKmsFail.execute.mock.calls.some(([sql]) => String(sql).includes('delete from integration_credentials')),
        ).toBe(true)
        expect(report).toHaveBeenCalledWith(
          expect.any(Error),
          expect.objectContaining({ code: 'communication_channels.credentials_open_for_revoke_failed' }),
        )
      } finally {
        unregister()
      }
    })
  })

  describe('purgeOrphanedChannelCredentials', () => {
    it('purges orphaned credentials without revocation when no owner channel can hold a fence', async () => {
      const execute = jest.fn(async (sql: string) => {
        if (sql.includes('from integration_credentials ic')) {
          return [{
            id: CRED_ID,
            integration_id: 'channel_gmail',
            tenant_id: TENANT_ID,
            organization_id: ORG_ID,
            user_id: USER_ID,
            credential_key: CHANNEL_ID,
            channel_id: null,
            channel_external_identifier: null,
          }]
        }
        if (sql.includes('from communication_channels')) return []
        return { affectedRows: 1 }
      })
      const em = { execute, find: jest.fn(async () => []) } as unknown as EntityManager
      const adapter = makeAdapter()

      await expect(purgeOrphanedChannelCredentials({
        em,
        cutoff: new Date('2026-12-27T11:00:00.000Z'),
        batchSize: 1,
        now: new Date('2026-12-27T12:00:00.000Z'),
        credentialsService: {
          resolve: jest.fn(async () => null),
          resolveById: jest.fn(async () => ({ refreshToken: 'test-refresh-token' })),
        },
        getAdapter: () => adapter,
      })).resolves.toEqual({ affected: 1, scanned: 1, hasMore: true })
      expect(adapter.revokeCredentials).not.toHaveBeenCalled()
      expect(execute.mock.calls.some(([sql]) => sql.includes('delete from integration_credentials'))).toBe(true)
    })

    it('clamps cutoff to undo window, revokes, hard-deletes under advisory lock, and clears stale refs', async () => {
      const now = new Date('2026-12-27T12:00:00.000Z')
      const cutoff = new Date('2026-12-27T11:55:00.000Z') // 5m ago, narrower than 15m undo window
      const execute = jest.fn(async (sql: string) => {
        if (sql.includes('from integration_credentials ic')) {
          if (sql.includes('where ic.id = ?')) {
            return [{ id: CRED_ID }]
          }
          return [
            {
              id: CRED_ID,
              integration_id: 'channel_gmail',
              tenant_id: TENANT_ID,
              organization_id: ORG_ID,
              user_id: USER_ID,
              credential_key: CHANNEL_ID,
              channel_id: CHANNEL_ID,
              channel_external_identifier: 'alice@example.com',
            },
          ]
        }
        if (sql.includes('from communication_channels') && sql.includes('channel_state is not null')) {
          return []
        }
        return { affectedRows: 1 }
      })
      const em = {
        execute,
        find: jest.fn(async () => []),
        count: jest.fn(async () => 0),
      } as unknown as EntityManager
      const adapter = makeAdapter()
      const credentialsService = {
        resolve: jest.fn(async () => ({ clientId: 'c1', clientSecret: 's1' })),
        resolveById: jest.fn(async () => ({ refreshToken: 'rt-1' })),
      }

      const result = await purgeOrphanedChannelCredentials({
        em,
        cutoff,
        batchSize: 50,
        now,
        credentialsService,
        env: {},
        getAdapter: () => adapter,
      })

      expect(result).toEqual({ affected: 1, scanned: 1, hasMore: false })
      // Must clamp cutoff to now - 15m so undo window is never cut short
      expect(execute.mock.calls[0]?.[1]?.[0]).toEqual(new Date('2026-12-27T11:45:00.000Z'))
      // Per-batch slice capped at 25
      expect(execute.mock.calls[0]?.[1]?.[5]).toBe(25)
      expect(adapter.revokeCredentials).toHaveBeenCalledTimes(1)
      const sqls = execute.mock.calls.map(([sql]) => String(sql))
      expect(sqls.some((sql) => sql.includes('channel_state') && sql.includes('||'))).toBe(true)
      expect(sqls.some((sql) => sql.includes('channel_state') && sql.includes(' - ?'))).toBe(true)
      expect(sqls.some((sql) => sql.includes('delete from integration_credentials'))).toBe(true)
      expect(sqls.some((sql) => sql.includes('set credentials_ref = null'))).toBe(true)
    })

    it('stops early when wall-clock retention budget is exhausted and signals hasMore=true', async () => {
      const now = new Date('2026-12-27T12:00:00.000Z')
      let clockMs = 1_000
      const execute = jest.fn(async (sql: string) => {
        if (sql.includes('from integration_credentials ic')) {
          if (sql.includes('where ic.id = ?')) {
            return [{ id: CRED_ID }]
          }
          return [
            {
              id: CRED_ID,
              integration_id: 'channel_gmail',
              tenant_id: TENANT_ID,
              organization_id: ORG_ID,
              user_id: USER_ID,
              credential_key: CHANNEL_ID,
              channel_id: CHANNEL_ID,
              channel_external_identifier: 'a@example.com',
            },
            {
              id: '66666666-6666-4666-8666-666666666666',
              integration_id: 'channel_gmail',
              tenant_id: TENANT_ID,
              organization_id: ORG_ID,
              user_id: USER_ID,
              credential_key: '77777777-7777-4777-8777-777777777777',
              channel_id: '77777777-7777-4777-8777-777777777777',
              channel_external_identifier: 'b@example.com',
            },
          ]
        }
        if (sql.includes('from communication_channels') && sql.includes('channel_state is not null')) {
          return []
        }
        if (sql.includes('delete from integration_credentials')) {
          return { affectedRows: 1 }
        }
        return { affectedRows: 0 }
      })
      const em = { execute, find: jest.fn(async () => []), count: jest.fn(async () => 0) } as unknown as EntityManager
      const adapter = makeAdapter({
        revokeCredentials: jest.fn(async () => {
          clockMs += 5_000
        }),
      })
      const credentialsService = {
        resolve: jest.fn(async () => ({ clientId: 'c1', clientSecret: 's1' })),
        resolveById: jest.fn(async () => ({ refreshToken: 'rt-1' })),
      }

      const result = await purgeOrphanedChannelCredentials({
        em,
        cutoff: new Date('2026-12-27T11:00:00.000Z'),
        batchSize: 50,
        now,
        remainingBudgetMs: 1_000,
        clock: () => clockMs,
        credentialsService,
        env: {},
        getAdapter: () => adapter,
      })

      expect(result).toEqual({ affected: 1, scanned: 1, hasMore: true })
      expect(adapter.revokeCredentials).toHaveBeenCalledTimes(1)
    })

    it('advances keyset cursor past deferred rows without spinning or starving later eligible rows', async () => {
      const now = new Date('2026-12-27T12:00:00.000Z')
      const deferredAt = new Date('2026-12-27T10:00:00.000Z')
      const laterAt = new Date('2026-12-27T10:05:00.000Z')
      const laterCredId = '66666666-6666-4666-8666-666666666666'
      const laterChannelId = '77777777-7777-4777-8777-777777777777'
      const activeReconnectLease = {
        leaseId: 'reconnect-1',
        providerKey: 'gmail',
        providerFamilyKeys: ['gmail'],
        externalIdentifier: 'a@example.com',
        credentialsRef: null,
        startedAt: new Date(now.getTime() - 1_000).toISOString(),
        expiresAt: new Date(now.getTime() + 29_000).toISOString(),
      }
      const execute = jest.fn(async (sql: string, params?: unknown[]) => {
        if (sql.includes('from integration_credentials ic')) {
          if (sql.includes('where ic.id = ?')) {
            return [{ id: String(params?.[0]) }]
          }
          if (sql.includes('(ic.updated_at > ? or (ic.updated_at = ? and ic.id > ?))')) {
            return [
              {
                id: laterCredId,
                integration_id: 'channel_gmail',
                tenant_id: TENANT_ID,
                organization_id: ORG_ID,
                user_id: USER_ID,
                credential_key: laterChannelId,
                updated_at: laterAt,
                channel_id: laterChannelId,
                channel_external_identifier: 'b@example.com',
              },
            ]
          }
          return [
            {
              id: CRED_ID,
              integration_id: 'channel_gmail',
              tenant_id: TENANT_ID,
              organization_id: ORG_ID,
              user_id: USER_ID,
              credential_key: CHANNEL_ID,
              updated_at: deferredAt,
              channel_id: CHANNEL_ID,
              channel_external_identifier: 'a@example.com',
            },
          ]
        }
        if (sql.includes('from communication_channels') && sql.includes('channel_state is not null')) {
          return [
            {
              id: CHANNEL_ID,
              provider_key: 'gmail',
              external_identifier: 'a@example.com',
              channel_state: { [CREDENTIAL_RECONNECT_LEASES_KEY]: { 'reconnect-1': activeReconnectLease } },
            },
          ]
        }
        if (sql.includes('delete from integration_credentials')) {
          return { affectedRows: 1 }
        }
        return { affectedRows: 0 }
      })
      const em = { execute, find: jest.fn(async () => []), count: jest.fn(async () => 0) } as unknown as EntityManager
      const adapter = makeAdapter()
      const credentialsService = {
        resolve: jest.fn(async () => ({ clientId: 'c1', clientSecret: 's1' })),
        resolveById: jest.fn(async () => ({ refreshToken: 'rt-1' })),
      }

      const first = await purgeOrphanedChannelCredentials({
        em,
        cutoff: new Date('2026-12-27T11:00:00.000Z'),
        batchSize: 1,
        now,
        clock: () => now.getTime(),
        credentialsService,
        env: {},
        getAdapter: () => adapter,
      })
      expect(first).toEqual({
        affected: 0,
        scanned: 1,
        hasMore: true,
        nextCursor: { updatedAt: deferredAt.toISOString(), id: CRED_ID },
      })

      const second = await purgeOrphanedChannelCredentials({
        em,
        cutoff: new Date('2026-12-27T11:00:00.000Z'),
        batchSize: 2,
        cursor: first.nextCursor,
        now,
        clock: () => now.getTime(),
        credentialsService,
        env: {},
        getAdapter: () => adapter,
      })
      expect(second).toEqual({ affected: 1, scanned: 1, hasMore: false })
      expect(adapter.revokeCredentials).toHaveBeenCalledTimes(1)
    })

    it('rejects reserved __oauth_grant providerKey and skips channels owned by another user or tenant-wide channels', async () => {
      const execute = jest.fn(async () => ({ affectedRows: 1 }))
      const em = {
        findOne: jest.fn(async () => ({
          id: CHANNEL_ID,
          userId: '99999999-9999-4999-8999-999999999999',
          status: 'disconnected',
          isActive: false,
          deletedAt: null,
          credentialsRef: null,
          lifecycleGeneration: '6',
        })),
        find: jest.fn(async () => []),
        count: jest.fn(async () => 0),
        execute,
      } as unknown as EntityManager
      const adapter = makeAdapter()

      await expect(
        cleanupDisconnectedChannelCredentials(
          { em, getAdapter: () => adapter },
          makePayload({ providerKey: 'gmail__oauth_grant' }),
        ),
      ).rejects.toThrow()

      await expect(
        cleanupDisconnectedChannelCredentials(
          { em, getAdapter: () => adapter },
          makePayload(),
        ),
      ).resolves.toEqual({ status: 'skipped', reason: 'lifecycle_changed' })
      expect(execute).not.toHaveBeenCalled()
      expect(adapter.revokeCredentials).not.toHaveBeenCalled()
    })
  })
})
