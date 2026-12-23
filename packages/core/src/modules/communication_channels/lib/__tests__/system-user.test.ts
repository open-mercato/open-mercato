import { lookupHashCandidates } from '@open-mercato/shared/lib/encryption/aes'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { computeEmailHash } from '@open-mercato/core/modules/auth/lib/emailHash'
import {
  COMMUNICATION_CHANNELS_SYSTEM_USER_ID,
  ensureCommunicationChannelsSystemUser,
  resolveCommunicationChannelsSystemUserId,
  systemUserEmail,
} from '../system-user'

describe('communication_channels system-user helper', () => {
  it('exposes a sentinel zero-UUID', () => {
    expect(COMMUNICATION_CHANNELS_SYSTEM_USER_ID).toBe('00000000-0000-0000-0000-000000000000')
  })

  it('derives a per-tenant system-user email by convention', () => {
    const tenant = '22222222-2222-2222-2222-222222222222'
    expect(systemUserEmail(tenant)).toBe(`system+communication_channels@${tenant}.local`)
  })

  describe('resolveCommunicationChannelsSystemUserId', () => {
    function makeEm(queryResult: { id?: string; kind?: string | null } | null): {
      getConnection: jest.Mock
      execute: jest.Mock
    } {
      const execute = jest.fn(async () => (queryResult ? [queryResult] : []))
      return { getConnection: jest.fn(() => ({ execute })), execute }
    }

    it('returns the channel-bot user id when the users table has a service user', async () => {
      const em = makeEm({ id: 'channel-bot-user-id', kind: 'service' })
      const id = await resolveCommunicationChannelsSystemUserId(em as any, 'tenant-1')
      expect(id).toBe('channel-bot-user-id')
    })

    it('accepts a legacy mock row without kind (SQL filters non-human rows)', async () => {
      const em = makeEm({ id: 'channel-bot-user-id' })
      const id = await resolveCommunicationChannelsSystemUserId(em as any, 'tenant-1')
      expect(id).toBe('channel-bot-user-id')
    })

    // #5599 + #13873: match on `email_hash` AND require `kind IN ('service', 'agent')`
    // so a human account occupying the convention address is never adopted.
    it('matches on email_hash and restricts to non-human service/agent kinds', async () => {
      const em = makeEm({ id: 'channel-bot-user-id', kind: 'service' })
      await resolveCommunicationChannelsSystemUserId(em as any, 'tenant-1')

      const [sql, params] = em.execute.mock.calls[0]
      expect(sql).not.toMatch(/\bemail\s*(=|IN)/i)
      expect(sql).toMatch(/email_hash\s+IN/i)
      expect(sql).toMatch(/kind\s+IN\s*\(\s*'service'\s*,\s*'agent'\s*\)/i)
      expect(sql).toMatch(/deleted_at\s+IS\s+NULL/i)
      expect(params).toEqual([...lookupHashCandidates(systemUserEmail('tenant-1')), 'tenant-1'])
    })

    it('rejects a human user row even if returned by a mock connection (#13873)', async () => {
      const em = makeEm({ id: 'human-hijacker-id', kind: 'human' })
      const id = await resolveCommunicationChannelsSystemUserId(em as any, 'tenant-1', null)
      expect(id).toBe(COMMUNICATION_CHANNELS_SYSTEM_USER_ID)
    })

    it('names the users table without a schema qualifier', async () => {
      const em = makeEm({ id: 'channel-bot-user-id', kind: 'service' })
      await resolveCommunicationChannelsSystemUserId(em as any, 'tenant-1')

      const [sql] = em.execute.mock.calls[0]
      expect(sql).toMatch(/FROM\s+users\b/i)
      expect(sql).not.toMatch(/auth\.users/i)
    })

    it('computes the same digest auth writes to users.email_hash', async () => {
      const em = makeEm({ id: 'channel-bot-user-id', kind: 'service' })
      await resolveCommunicationChannelsSystemUserId(em as any, 'tenant-1')

      const [, params] = em.execute.mock.calls[0]
      expect(params).toContain(computeEmailHash(systemUserEmail('tenant-1')))
    })

    it('binds one placeholder per candidate digest plus the tenant', async () => {
      const em = makeEm({ id: 'channel-bot-user-id', kind: 'service' })
      await resolveCommunicationChannelsSystemUserId(em as any, 'tenant-1')

      const [sql, params] = em.execute.mock.calls[0]
      expect((sql.match(/\?/g) ?? []).length).toBe(params.length)
    })

    it('falls back to the caller-supplied fallbackId when channel-bot user missing', async () => {
      const em = makeEm(null)
      const id = await resolveCommunicationChannelsSystemUserId(
        em as any,
        'tenant-1',
        'fallback-user-id',
      )
      expect(id).toBe('fallback-user-id')
    })

    it('falls back to the sentinel UUID when both channel-bot and fallback are missing', async () => {
      const em = makeEm(null)
      const id = await resolveCommunicationChannelsSystemUserId(em as any, 'tenant-1', null)
      expect(id).toBe(COMMUNICATION_CHANNELS_SYSTEM_USER_ID)
    })

    it('falls back to the sentinel UUID when EM throws (fail-soft)', async () => {
      const em = {
        getConnection: jest.fn(() => {
          throw new Error('em not available')
        }),
      }
      const id = await resolveCommunicationChannelsSystemUserId(em as any, 'tenant-1')
      expect(id).toBe(COMMUNICATION_CHANNELS_SYSTEM_USER_ID)
    })
  })

  describe('ensureCommunicationChannelsSystemUser (#13873)', () => {
    const tenantId = '22222222-2222-4222-8222-222222222222'

    function makeProvisionEm(options: {
      queryRows?: Array<Array<{ id?: string; kind?: string | null }>>
      flushError?: unknown
      createdId?: string
    } = {}) {
      const calls = [...(options.queryRows ?? [[]])]
      const execute = jest.fn(async () => calls.shift() ?? [])
      const createdPayloads: Array<Record<string, unknown>> = []
      const em: any = {
        getConnection: jest.fn(() => ({ execute })),
        getMetadata: jest.fn(() => ({
          find: (entity: unknown) => (entity === User ? {} : undefined),
        })),
        create: jest.fn((_entity: unknown, data: Record<string, unknown>) => {
          const row = { id: options.createdId ?? 'service-user-1', ...data }
          createdPayloads.push(row)
          return row
        }),
        persist: jest.fn(),
        flush: jest.fn(async () => {
          if (options.flushError) throw options.flushError
        }),
        transactional: jest.fn(async (cb: (trx: unknown) => Promise<unknown>) => cb(em)),
      }
      em.fork = jest.fn(() => em)
      return { em, execute, createdPayloads }
    }

    it('creates a non-interactive kind=service user when none exists', async () => {
      const { em, createdPayloads } = makeProvisionEm({
        queryRows: [[]],
        createdId: 'provisioned-service-user',
      })

      const id = await ensureCommunicationChannelsSystemUser(em, tenantId)

      expect(id).toBe('provisioned-service-user')
      expect(createdPayloads).toHaveLength(1)
      expect(createdPayloads[0]).toMatchObject({
        email: systemUserEmail(tenantId),
        emailHash: computeEmailHash(systemUserEmail(tenantId)),
        passwordHash: null,
        isConfirmed: false,
        kind: 'service',
        tenantId,
        organizationId: null,
      })
    })

    it('returns an existing non-human service/agent user without writing', async () => {
      const { em } = makeProvisionEm({
        queryRows: [[{ id: 'existing-service-id', kind: 'service' }]],
      })

      const id = await ensureCommunicationChannelsSystemUser(em, tenantId)

      expect(id).toBe('existing-service-id')
      expect(em.create).not.toHaveBeenCalled()
    })

    it('refuses to adopt an existing human user holding the convention address', async () => {
      const { em, execute } = makeProvisionEm({
        queryRows: [[{ id: 'human-hijacker-id', kind: 'human' }]],
      })

      const id = await ensureCommunicationChannelsSystemUser(em, tenantId)

      expect(id).toBeNull()
      expect(em.create).not.toHaveBeenCalled()
      expect(em.persist).not.toHaveBeenCalled()
      const [sql] = execute.mock.calls[0]
      expect(sql).toMatch(/ORDER\s+BY\s+CASE\s+WHEN\s+kind\s+IN\s*\(\s*'service'\s*,\s*'agent'\s*\)/i)
    })

    it('recovers from a concurrent 23505 race by returning the winning service user', async () => {
      const { em } = makeProvisionEm({
        queryRows: [[], [{ id: 'race-winner-service', kind: 'service' }]],
        flushError: Object.assign(new Error('duplicate key'), { code: '23505' }),
      })

      const id = await ensureCommunicationChannelsSystemUser(em, tenantId)

      expect(id).toBe('race-winner-service')
    })

    it('provisions on demand in a single lookup when resolveCommunicationChannelsSystemUserId is called with ensure=true', async () => {
      const { em, execute } = makeProvisionEm({
        queryRows: [[]],
        createdId: 'on-demand-service-id',
      })

      const id = await resolveCommunicationChannelsSystemUserId(em, tenantId, null, { ensure: true })

      expect(id).toBe('on-demand-service-id')
      expect(execute).toHaveBeenCalledTimes(1)
    })
  })
})
