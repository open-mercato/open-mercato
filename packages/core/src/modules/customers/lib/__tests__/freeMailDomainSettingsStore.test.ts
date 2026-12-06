const findOneWithDecryptionMock = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryptionMock(...args),
}))

import type { EntityManager } from '@mikro-orm/postgresql'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { CustomerSettings } from '../../data/entities'
import { readFreeMailDomainOverrides, writeFreeMailDomainOverrides } from '../freeMailDomainSettingsStore'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORGANIZATION_ID = '22222222-2222-4222-8222-222222222222'
const STORED_VERSION = '2026-12-01T10:00:00.000Z'

type ExecutedStatement = { sql: string; params: unknown[] }

function createFakeEm(lockedOverrides: unknown = null) {
  const statements: ExecutedStatement[] = []
  const events: string[] = []
  const trx = {
    execute: jest.fn(async (sql: string, params: unknown[] = []) => {
      statements.push({ sql, params })
      if (/for update/i.test(sql)) return [{ free_mail_domain_overrides: lockedOverrides }]
      return []
    }),
  }
  const em: Record<string, unknown> = {}
  em.fork = jest.fn(() => em)
  em.transactional = jest.fn(async (callback: (tx: typeof trx) => Promise<unknown>) => {
    events.push('begin')
    try {
      const result = await callback(trx)
      events.push('commit')
      return result
    } catch (error) {
      events.push('rollback')
      throw error
    }
  })
  return { em: em as unknown as EntityManager, statements, events }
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

  it('ensures the row, locks it, then updates it inside one transaction with bound parameters', async () => {
    const { em, statements, events } = createFakeEm(null)

    await writeFreeMailDomainOverrides(em, {
      tenantId: TENANT_ID,
      organizationId: ORGANIZATION_ID,
      overrides: { additional: ['example-mail.test'], excluded: ['wp.pl'] },
    })

    expect(events).toEqual(['begin', 'commit'])
    expect(statements).toHaveLength(3)
    expect(statements[0].sql).toMatch(/insert into customer_settings[\s\S]*on conflict \(organization_id, tenant_id\) do nothing/)
    expect(statements[0].params.slice(1)).toEqual([ORGANIZATION_ID, TENANT_ID])
    expect(statements[1].sql).toMatch(/select free_mail_domain_overrides[\s\S]*for update/)
    expect(statements[1].params).toEqual([ORGANIZATION_ID, TENANT_ID])
    expect(statements[2].sql).toMatch(/update customer_settings[\s\S]*set free_mail_domain_overrides = \?::jsonb/)
    expect(statements[2].params.slice(1)).toEqual([ORGANIZATION_ID, TENANT_ID])
    for (const statement of statements) {
      expect(statement.sql).not.toContain(ORGANIZATION_ID)
      expect(statement.sql).not.toContain('example-mail.test')
    }
  })

  it('returns the locked before-image and stamps the write with a fresh version', async () => {
    const { em, statements } = createFakeEm({ additional: ['old-mail.test'], excluded: [], updatedAt: STORED_VERSION })
    const startedAt = Date.now()

    const { before, stored } = await writeFreeMailDomainOverrides(em, {
      tenantId: TENANT_ID,
      organizationId: ORGANIZATION_ID,
      overrides: { additional: ['example-mail.test'], excluded: [] },
    })

    expect(before).toEqual({ additional: ['old-mail.test'], excluded: [], updatedAt: STORED_VERSION })
    expect(stored.additional).toEqual(['example-mail.test'])
    expect(stored.updatedAt).not.toBe(STORED_VERSION)
    expect(Date.parse(stored.updatedAt)).toBeGreaterThanOrEqual(startedAt)
    expect(new Date(stored.updatedAt).toISOString()).toBe(stored.updatedAt)
    expect(JSON.parse(String(statements[2].params[0]))).toEqual(stored)
  })

  it('passes the locked version to assertVersion before writing', async () => {
    const { em, statements } = createFakeEm({ additional: [], excluded: [], updatedAt: STORED_VERSION })
    const assertVersion = jest.fn(async (current: string | null) => {
      expect(statements).toHaveLength(2)
      expect(current).toBe(STORED_VERSION)
    })

    await writeFreeMailDomainOverrides(em, {
      tenantId: TENANT_ID,
      organizationId: ORGANIZATION_ID,
      overrides: { additional: [], excluded: [] },
      assertVersion,
    })

    expect(assertVersion).toHaveBeenCalledTimes(1)
    expect(statements).toHaveLength(3)
  })

  it('passes null to assertVersion when no override is stored yet', async () => {
    const { em } = createFakeEm(null)
    const assertVersion = jest.fn(async () => undefined)

    await writeFreeMailDomainOverrides(em, {
      tenantId: TENANT_ID,
      organizationId: ORGANIZATION_ID,
      overrides: { additional: [], excluded: [] },
      assertVersion,
    })

    expect(assertVersion).toHaveBeenCalledWith(null)
  })

  it('rolls back without updating when assertVersion throws a conflict', async () => {
    const { em, statements, events } = createFakeEm({ additional: [], excluded: [], updatedAt: STORED_VERSION })

    const error = await writeFreeMailDomainOverrides(em, {
      tenantId: TENANT_ID,
      organizationId: ORGANIZATION_ID,
      overrides: { additional: ['example-mail.test'], excluded: [] },
      assertVersion: async () => {
        throw new CrudHttpError(409, { code: 'optimistic_lock_conflict' })
      },
    }).then(() => null, (err: unknown) => err)

    expect(isCrudHttpError(error) && error.status).toBe(409)
    expect(events).toEqual(['begin', 'rollback'])
    expect(statements.some((statement) => /^\s*update/i.test(statement.sql))).toBe(false)
  })
})
