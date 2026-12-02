const findOneWithDecryptionMock = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryptionMock(...args),
}))

import type { EntityManager } from '@mikro-orm/postgresql'
import {
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
  type QueryResult,
} from 'kysely'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { CustomerSettings } from '../../data/entities'
import { readFreeMailDomainOverrides, writeFreeMailDomainOverrides } from '../freeMailDomainSettingsStore'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORGANIZATION_ID = '22222222-2222-4222-8222-222222222222'

type QueryResponder = (query: CompiledQuery) => Array<Record<string, unknown>>

function createFakeEm(responder: QueryResponder) {
  const queries: CompiledQuery[] = []
  const connection: DatabaseConnection = {
    async executeQuery<R>(query: CompiledQuery): Promise<QueryResult<R>> {
      queries.push(query)
      return { rows: responder(query) as R[] }
    },
    async *streamQuery<R>(): AsyncIterableIterator<QueryResult<R>> {
      throw new Error('[internal] streaming is not supported by the fake driver')
    },
  }
  const driver: Driver = {
    init: async () => undefined,
    acquireConnection: async () => connection,
    beginTransaction: async () => undefined,
    commitTransaction: async () => undefined,
    rollbackTransaction: async () => undefined,
    releaseConnection: async () => undefined,
    destroy: async () => undefined,
  }
  const kysely = new Kysely<Record<string, never>>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (db) => new PostgresIntrospector(db),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  const em: Record<string, unknown> = {}
  em.fork = jest.fn(() => em)
  em.getKysely = jest.fn(() => kysely)
  return { em: em as unknown as EntityManager, queries }
}

describe('freeMailDomainSettingsStore', () => {
  beforeEach(() => {
    findOneWithDecryptionMock.mockReset()
  })

  it('reads and parses the stored overrides with scope hints', async () => {
    findOneWithDecryptionMock.mockResolvedValue({
      freeMailDomainOverrides: {
        additional: ['Example-Mail.test'],
        excluded: ['wp.pl', 'not-a-default.test'],
        updatedAt: '2026-12-01T10:00:00.000Z',
      },
    })
    const { em } = createFakeEm(() => [])

    const result = await readFreeMailDomainOverrides(em, { tenantId: TENANT_ID, organizationId: ORGANIZATION_ID })

    expect(result).toEqual({
      additional: ['example-mail.test'],
      excluded: ['wp.pl'],
      updatedAt: '2026-12-01T10:00:00.000Z',
    })
    expect(findOneWithDecryptionMock).toHaveBeenCalledWith(
      em,
      CustomerSettings,
      { tenantId: TENANT_ID, organizationId: ORGANIZATION_ID },
      undefined,
      { tenantId: TENANT_ID, organizationId: ORGANIZATION_ID },
    )
  })

  it('returns null when there is no row or no overrides', async () => {
    const { em } = createFakeEm(() => [])
    findOneWithDecryptionMock.mockResolvedValueOnce(null)
    expect(await readFreeMailDomainOverrides(em, { tenantId: TENANT_ID, organizationId: ORGANIZATION_ID })).toBeNull()
    findOneWithDecryptionMock.mockResolvedValueOnce({ freeMailDomainOverrides: null })
    expect(await readFreeMailDomainOverrides(em, { tenantId: TENANT_ID, organizationId: ORGANIZATION_ID })).toBeNull()
  })

  it('writes an unconditional single-statement upsert with bound parameters when no token is given', async () => {
    const { em, queries } = createFakeEm(() => [{ id: 'settings-1' }])

    const stored = await writeFreeMailDomainOverrides(em, {
      tenantId: TENANT_ID,
      organizationId: ORGANIZATION_ID,
      overrides: { additional: ["evil'); drop table x; --.test"], excluded: ['wp.pl'] },
      expectedUpdatedAt: null,
    })

    expect(queries).toHaveLength(1)
    const [query] = queries
    expect(query.sql).toMatch(/insert into customer_settings/i)
    expect(query.sql).toMatch(/on conflict \(organization_id, tenant_id\) do update/i)
    expect(query.sql).toMatch(/updated_at = now\(\)/i)
    expect(query.sql).not.toMatch(/where customer_settings\.free_mail_domain_overrides/i)
    expect(query.sql).not.toContain('drop table')
    expect(query.parameters).toEqual([ORGANIZATION_ID, TENANT_ID, JSON.stringify(stored)])
    expect(stored.updatedAt).toBe(new Date(stored.updatedAt).toISOString())
    expect(stored.additional).toEqual(["evil'); drop table x; --.test"])
  })

  it('stamps every write with the current time as a fresh version', async () => {
    const { em } = createFakeEm(() => [{ id: 'settings-1' }])
    jest.useFakeTimers()
    try {
      jest.setSystemTime(new Date('2026-12-03T08:00:00.000Z'))
      const first = await writeFreeMailDomainOverrides(em, {
        tenantId: TENANT_ID,
        organizationId: ORGANIZATION_ID,
        overrides: { additional: [], excluded: [] },
        expectedUpdatedAt: null,
      })
      jest.setSystemTime(new Date('2026-12-03T08:00:01.000Z'))
      const second = await writeFreeMailDomainOverrides(em, {
        tenantId: TENANT_ID,
        organizationId: ORGANIZATION_ID,
        overrides: { additional: [], excluded: [] },
        expectedUpdatedAt: first.updatedAt,
      })
      expect(first.updatedAt).toBe('2026-12-03T08:00:00.000Z')
      expect(second.updatedAt).toBe('2026-12-03T08:00:01.000Z')
    } finally {
      jest.useRealTimers()
    }
  })

  it('adds a compare-and-set predicate on the normalized expected token', async () => {
    const { em, queries } = createFakeEm(() => [{ id: 'settings-1' }])

    await writeFreeMailDomainOverrides(em, {
      tenantId: TENANT_ID,
      organizationId: ORGANIZATION_ID,
      overrides: { additional: [], excluded: [] },
      expectedUpdatedAt: '2026-12-01T10:00:00Z',
    })

    const [query] = queries
    expect(query.sql).toMatch(/where customer_settings\.free_mail_domain_overrides->>'updatedAt' = \$4/i)
    expect(query.parameters[3]).toBe('2026-12-01T10:00:00.000Z')
  })

  it('throws the standard 409 with the re-read version when the compare-and-set matches no row', async () => {
    const { em } = createFakeEm(() => [])
    findOneWithDecryptionMock.mockResolvedValue({
      freeMailDomainOverrides: { additional: [], excluded: [], updatedAt: '2026-12-02T09:00:00.000Z' },
    })

    const error = await writeFreeMailDomainOverrides(em, {
      tenantId: TENANT_ID,
      organizationId: ORGANIZATION_ID,
      overrides: { additional: ['example-mail.test'], excluded: [] },
      expectedUpdatedAt: '2026-12-01T10:00:00.000Z',
    }).catch((err: unknown) => err)

    expect(isCrudHttpError(error)).toBe(true)
    if (!isCrudHttpError(error)) return
    expect(error.status).toBe(409)
    expect(error.body).toEqual(expect.objectContaining({
      code: 'optimistic_lock_conflict',
      currentUpdatedAt: '2026-12-02T09:00:00.000Z',
      expectedUpdatedAt: '2026-12-01T10:00:00.000Z',
    }))
  })
})
