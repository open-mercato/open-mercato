import { describe, expect, it, jest } from '@jest/globals'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CustomerEntity } from '../../../data/entities'
import { readProjection, setProjection } from '../projection'
import { advanceParentVersion, nextVersion } from '../versions'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findOneWithDecryption: jest.fn() }))

describe('contact point versions', () => {
  const clock = new Date('2026-01-02T03:04:05.000Z')

  it('uses the wall clock on insert and when the previous token is older', () => {
    expect(nextVersion(null, clock)).toEqual(clock)
    expect(nextVersion(new Date(0), clock)).toEqual(clock)
  })

  it('produces increasing tokens within a millisecond and across a clock rollback', () => {
    const first = nextVersion(clock, clock)
    const second = nextVersion(first, new Date(0))
    expect(first.getTime()).toBe(clock.getTime() + 1)
    expect(second.getTime()).toBe(clock.getTime() + 2)
  })

  it('reads the wall clock after the flush so the persisted version never trails the flushed one', async () => {
    jest.useFakeTimers({ now: clock })
    try {
      const parent = Object.assign(new CustomerEntity(), { id: 'parent', organizationId: 'org', tenantId: 'tenant', updatedAt: clock })
      let flushed = clock
      const em = {
        flush: jest.fn(async () => {
          jest.setSystemTime(clock.getTime() + 25)
          flushed = new Date()
          parent.updatedAt = flushed
        }),
        nativeUpdate: jest.fn(async () => 1),
      }
      jest.mocked(findOneWithDecryption<CustomerEntity>).mockResolvedValue(parent)
      await advanceParentVersion(em as unknown as EntityManager, parent, clock)
      const [[, , { updatedAt }]] = em.nativeUpdate.mock.calls as unknown as [[unknown, unknown, { updatedAt: Date }]]
      expect(updatedAt.getTime()).toBeGreaterThanOrEqual(flushed.getTime())
    } finally {
      jest.useRealTimers()
    }
  })

  it('flushes the managed projection before persisting and re-reading each version within scope', async () => {
    const parent = Object.assign(new CustomerEntity(), {
      id: 'parent', organizationId: 'org', tenantId: 'tenant', updatedAt: clock,
      primaryPhone: '+48 600 100 200',
    })
    let persisted = clock
    const calls: string[] = []
    const em = {
      flush: jest.fn(async () => { calls.push('flush') }),
      nativeUpdate: jest.fn(async (_entity: unknown, _where: unknown, data: { updatedAt: Date }) => {
        calls.push('version')
        persisted = data.updatedAt
        return 1
      }),
    }
    const readParent = jest.mocked(findOneWithDecryption<CustomerEntity>)
    readParent.mockImplementation(async () => {
      calls.push('refresh')
      parent.updatedAt = persisted
      return parent
    })
    expect(setProjection(parent, 'email', 'a@example.com')).toBe(true)
    expect(setProjection(parent, 'email', 'a@example.com')).toBe(false)
    expect(readProjection(parent, 'phone')).toBe('+48 600 100 200')
    const first = await advanceParentVersion(em as unknown as EntityManager, parent, parent.updatedAt, clock)
    const second = await advanceParentVersion(em as unknown as EntityManager, parent, parent.updatedAt, clock)
    const scope = { tenantId: 'tenant', organizationId: 'org' }
    const where = { id: parent.id, ...scope }
    expect(calls).toEqual(['flush', 'version', 'refresh', 'flush', 'version', 'refresh'])
    expect(first.getTime()).toBe(clock.getTime() + 1)
    expect(second.getTime()).toBe(clock.getTime() + 2)
    expect(em.nativeUpdate).toHaveBeenLastCalledWith(CustomerEntity, where, { updatedAt: second })
    expect(readParent.mock.calls.at(-1)).toEqual([em, CustomerEntity, where, { refresh: true }, scope])
  })
})
