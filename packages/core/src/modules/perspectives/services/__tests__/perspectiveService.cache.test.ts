import { describe, it, expect, jest } from '@jest/globals'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { RolePerspective } from '../../data/entities'
import { loadPerspectivesState, saveRolePerspectives } from '../perspectiveService'

const scope = { tenantId: 'tenant', organizationId: 'org', userId: 'staff' }
const tableId = 'orders'
const roleIds = ['role']

function setup() {
  const values = new Map<string, unknown>()
  const cache = {
    get: async (key: string) => values.get(key),
    set: async (key: string, value: unknown) => { values.set(key, value) },
    deleteByTags: jest.fn(async () => { values.clear() }),
  }
  const original = {
    id: 'view', name: 'Shared', roleId: roleIds[0], tableId, isDefault: false,
    settingsJson: { pageSize: 20 }, createdAt: new Date(), updatedAt: new Date(),
  }
  let committed = original
  const pending = { ...original }
  const writer = {
    find: async () => [pending],
    begin: async () => {},
    flush: async () => {},
    commit: async () => { committed = pending },
    rollback: async () => {},
  }
  const reader = { find: async (entity: unknown) => entity === RolePerspective ? [committed] : [] }
  const read = async () => (await loadPerspectivesState(reader as never, cache as never, {
    scope, tableId, roleIds,
  })).rolePerspectives[0].settings.pageSize
  const save = (afterSave: () => Promise<void>) => withAtomicFlush(writer as never, [
    async () => {
      await saveRolePerspectives(writer as never, cache as never, {
        tableId, tenantId: scope.tenantId, organizationId: scope.organizationId,
        input: { roleIds, name: 'Shared', settings: { pageSize: 50 } },
      })
    },
    afterSave,
  ], { transaction: true })
  return { read, save, cache, reader }
}

describe('role view cache and transaction completion', () => {
  it('evicts a value read between flush and commit', async () => {
    const { read, save, cache } = setup()
    await save(async () => {
      expect(cache.deleteByTags).not.toHaveBeenCalled()
      expect(await read()).toBe(20)
    })
    expect(cache.deleteByTags).toHaveBeenCalledTimes(1)
    expect(await read()).toBe(50)
  })

  it('keeps an older read finishing after commit out of the new cache generation', async () => {
    const { read, save, reader } = setup()
    const original = reader.find
    let finish!: () => void
    const blocked = new Promise<void>((resolve) => { finish = resolve })
    let reading!: () => void
    const started = new Promise<void>((resolve) => { reading = resolve })
    reader.find = async (entity) => {
      const records = await original(entity)
      if (entity === RolePerspective) {
        reading()
        await blocked
      }
      return records
    }
    const earlier = read()
    await started
    await save(async () => {})
    finish()
    expect(await earlier).toBe(20)
    expect(await read()).toBe(50)
  })

  it('leaves the committed cache alone after rollback', async () => {
    const { read, save, cache } = setup()
    expect(await read()).toBe(20)
    await expect(save(async () => { throw new Error('[internal] rollback') })).rejects.toThrow('rollback')
    expect(cache.deleteByTags).not.toHaveBeenCalled()
    expect(await read()).toBe(20)
  })
})
