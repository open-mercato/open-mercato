import { expect, it, jest } from '@jest/globals'
import type { EntityManager } from '@mikro-orm/postgresql'
import { CustomerContactPoint, type CustomerEntity } from '../../../data/entities'
import { applyTombstoneRetention } from '../retention'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string, fallback?: string) => fallback ?? key }),
}))

const guards = {
  child: jest.fn(async () => undefined),
  parent: jest.fn(async () => undefined),
  restore: jest.fn(async () => undefined),
}

const parent = { id: 'parent', tenantId: 'tenant', organizationId: 'org' } as CustomerEntity
const where = { entity: parent.id, tenantId: 'tenant', organizationId: 'org', kind: 'email', deletedAt: { $ne: null } }
const deletedAt = new Date()

function overflowQuery(ids: string[]) {
  return {
    select: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(), offset: jest.fn().mockReturnThis(),
    execute: jest.fn(async () => ids.map((id) => ({ id }))),
  }
}

function deletedCount(_entity: unknown, filter: { id: { $in: string[] } }) {
  return Promise.resolve(filter.id.$in.length)
}

it.each([0, 49, 50, 51, 53])('retains the newest fifty of %i tombstones with a stable tie break', async (count) => {
  const rows = Array.from({ length: count }, (_, index) => ({ id: String(index).padStart(3, '0'), deletedAt }))
  const query = {
    select: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(), offset: jest.fn().mockReturnThis(),
    execute: jest.fn(async () => rows.slice().reverse().slice(50)),
  }
  const em = { createQueryBuilder: jest.fn((_entity: typeof CustomerContactPoint) => query), nativeDelete: jest.fn(deletedCount) }
  const purged = await applyTombstoneRetention(em as unknown as EntityManager, parent, 'email', guards)
  expect(em.createQueryBuilder.mock.calls).toEqual([[CustomerContactPoint]])
  expect(query.select).toHaveBeenCalledWith('id')
  expect(query.where).toHaveBeenCalledWith(where)
  expect(query.orderBy).toHaveBeenCalledWith({ deletedAt: 'desc', id: 'desc' })
  expect(query.offset).toHaveBeenCalledWith(50)
  const expected = rows.slice(0, Math.max(0, count - 50)).map((row) => row.id)
  expect(purged).toEqual(expected)
  if (expected.length) {
    expect(em.nativeDelete.mock.calls).toEqual([[CustomerContactPoint, { ...where, id: { $in: expected } }]])
  } else {
    expect(em.nativeDelete).not.toHaveBeenCalled()
  }
})

it('rejects a purge that removed fewer tombstones than it selected, so the write rolls back', async () => {
  const query = overflowQuery(['002', '001', '000'])
  const em = { createQueryBuilder: jest.fn(() => query), nativeDelete: jest.fn(async () => 2) }
  await expect(applyTombstoneRetention(em as unknown as EntityManager, parent, 'email', guards)).rejects.toMatchObject({ status: 409 })
  expect(em.nativeDelete.mock.calls).toEqual([[CustomerContactPoint, { ...where, id: { $in: ['000', '001', '002'] } }]])
})
