/** @jest-environment node */

jest.mock('@open-mercato/shared/lib/db/advisoryLock', () => ({
  withAdvisoryXactLock: jest.fn((em: unknown, _key: string, fn: (txEm: unknown) => Promise<unknown>) => fn(em)),
}))

import type { EntityManager } from '@mikro-orm/postgresql'
import { withAdvisoryXactLock } from '@open-mercato/shared/lib/db/advisoryLock'
import { registerTelemetryErrorReporter } from '@open-mercato/shared/lib/telemetry/runtime'
import type { ChannelAdapter } from '../adapter'
import {
  CHANNEL_CREDENTIAL_UNDO_WINDOW_ENV_VAR,
  cleanupDisconnectedChannelCredentials,
  DEFAULT_CHANNEL_CREDENTIAL_UNDO_WINDOW_MINUTES,
  purgeOrphanedChannelCredentials,
  readChannelCredentialUndoWindowMinutes,
  resetChannelCredentialUndoWindowWarningForTests,
  scheduleDisconnectedChannelCredentialCleanup,
} from '../credential-cleanup'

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
    } = {}) {
      const execute = jest.fn(async () => ({ affectedRows: options.deleteAffectedRows ?? 1 }))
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
      expect(deps.execute).toHaveBeenCalledTimes(1)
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
      expect(String(deps.execute.mock.calls[0]?.[0])).toContain('delete from integration_credentials')
      expect(String(deps.execute.mock.calls[0]?.[0])).toContain('not exists')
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
      expect(deps.execute).toHaveBeenCalledTimes(1)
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
      expect(deps.execute).toHaveBeenCalledTimes(1)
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
        expect(depsRevokeFail.execute).toHaveBeenCalledTimes(1)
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
        expect(depsKmsFail.execute).toHaveBeenCalledTimes(1)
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
    it('clamps cutoff to undo window, revokes, hard-deletes under advisory lock, and clears stale refs', async () => {
      const now = new Date('2026-12-27T12:00:00.000Z')
      const cutoff = new Date('2026-12-27T11:55:00.000Z') // 5m ago, narrower than 15m undo window
      const execute = jest.fn()
        .mockResolvedValueOnce([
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
        ])
        .mockResolvedValueOnce({ affectedRows: 1 })
        .mockResolvedValueOnce({ affectedRows: 1 })
      const em = {
        execute,
        find: jest.fn(async () => []),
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
      expect(execute).toHaveBeenCalledTimes(3)
      expect(String(execute.mock.calls[1]?.[0])).toContain('delete from integration_credentials')
      expect(String(execute.mock.calls[2]?.[0])).toContain('update communication_channels')
    })

    it('stops early when wall-clock retention budget is exhausted and signals hasMore=true', async () => {
      const now = new Date('2026-12-27T12:00:00.000Z')
      let clockMs = 1_000
      const execute = jest.fn()
        .mockResolvedValueOnce([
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
        ])
        .mockResolvedValueOnce({ affectedRows: 1 })
        .mockResolvedValueOnce({ affectedRows: 0 })
      const em = { execute, find: jest.fn(async () => []) } as unknown as EntityManager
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
  })
})
