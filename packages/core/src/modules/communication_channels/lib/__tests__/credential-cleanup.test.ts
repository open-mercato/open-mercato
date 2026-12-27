/** @jest-environment node */

import type { EntityManager } from '@mikro-orm/postgresql'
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
    it('enqueues payload with undo window delay and fails soft on enqueue errors', async () => {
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
    })
  })

  describe('cleanupDisconnectedChannelCredentials', () => {
    function makeDeps(options: {
      channel?: Record<string, unknown> | null
      liveReferences?: number
      peerChannels?: Array<Record<string, unknown>>
      decryptedCredentials?: Record<string, unknown> | null
      resolveByIdError?: Error
      deleteByIdResult?: boolean
      adapters?: Record<string, ChannelAdapter>
    } = {}) {
      const em = {
        findOne: jest.fn(async () => options.channel ?? null),
        count: jest.fn(async () => options.liveReferences ?? 0),
        find: jest.fn(async () => options.peerChannels ?? []),
        execute: jest.fn(async () => ({ affectedRows: 1 })),
      } as unknown as EntityManager

      const resolveById = options.resolveByIdError
        ? jest.fn(async () => {
            throw options.resolveByIdError
          })
        : jest.fn(async () => options.decryptedCredentials ?? { refreshToken: 'rt-secret' })
      const deleteById = jest.fn(async () => options.deleteByIdResult ?? true)
      const resolve = jest.fn(async () => ({ clientId: 'google-client-1', clientSecret: 'sec' }))

      const credentialsService = { resolve, resolveById, deleteById }
      const adapters = options.adapters ?? { gmail: makeAdapter() }
      const getAdapter = (key: string) => adapters[key]

      return { em, credentialsService, adapters, getAdapter, resolveById, deleteById }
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
      expect(deps.deleteById).not.toHaveBeenCalled()
      expect(deps.adapters.gmail.revokeCredentials).not.toHaveBeenCalled()
    })

    it('skips when lifecycleGeneration changed (undo followed by a newer disconnect)', async () => {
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
      expect(deps.deleteById).not.toHaveBeenCalled()
    })

    it('revokes token at provider and hard-deletes credentials after undo window', async () => {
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
      expect(deps.deleteById).toHaveBeenCalledWith(CRED_ID, 'channel_gmail', {
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        userId: USER_ID,
      })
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
      expect(deps.deleteById).toHaveBeenCalledTimes(1)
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
      expect(deps.deleteById).toHaveBeenCalledTimes(1)
    })

    it('still hard-deletes the credential row when decryption or provider revocation fails', async () => {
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
      expect(depsRevokeFail.deleteById).toHaveBeenCalledTimes(1)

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
      expect(depsKmsFail.deleteById).toHaveBeenCalledTimes(1)
    })
  })

  describe('purgeOrphanedChannelCredentials', () => {
    it('respects the stricter of retention cutoff and undo window, revokes, hard-deletes, and clears stale soft-deleted refs', async () => {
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
        deleteById: jest.fn(async () => true),
      }

      const deleted = await purgeOrphanedChannelCredentials({
        em,
        cutoff,
        batchSize: 50,
        now,
        credentialsService,
        env: {},
        getAdapter: () => adapter,
      })

      expect(deleted).toBe(1)
      // Must clamp cutoff to now - 15m so undo window is never cut short
      expect(execute.mock.calls[0]?.[1]?.[0]).toEqual(new Date('2026-12-27T11:45:00.000Z'))
      expect(adapter.revokeCredentials).toHaveBeenCalledTimes(1)
      expect(execute).toHaveBeenCalledTimes(3)
      expect(String(execute.mock.calls[1]?.[0])).toContain('delete from integration_credentials')
      expect(String(execute.mock.calls[2]?.[0])).toContain('update communication_channels')
    })
  })
})
