import { resolveServiceCurrentReadDek, resolveServiceReadDeks, resolveServiceWriteDek } from '../serviceKeys'
import type { TenantDek } from '../kms'

const dek = (key: string): TenantDek => ({ tenantId: 'tenant-a', key, fetchedAt: 0 })

class GetDekOnlyService {
  private readonly key = 'only'

  async getDek(): Promise<TenantDek> {
    return dek(this.key)
  }
}

describe('tenant encryption service key bridge', () => {
  it('serves reads and writes from getDek on an older replacement', async () => {
    const service = new GetDekOnlyService()

    await expect(resolveServiceWriteDek(service, 'tenant-a')).resolves.toMatchObject({ key: 'only' })
    await expect(resolveServiceReadDeks(service, 'tenant-a')).resolves.toEqual([dek('only')])
    await expect(resolveServiceCurrentReadDek(service, 'tenant-a')).resolves.toMatchObject({ key: 'only' })
  })

  it('prefers the key accessors over getDek', async () => {
    const getDek = jest.fn(async () => dek('legacy'))
    const service = {
      getDek,
      getWriteDek: async () => dek('write'),
      getReadDeks: async () => [dek('read'), dek('older')],
    }

    await expect(resolveServiceWriteDek(service, 'tenant-a')).resolves.toMatchObject({ key: 'write' })
    await expect(resolveServiceCurrentReadDek(service, 'tenant-a')).resolves.toMatchObject({ key: 'read' })
    expect(getDek).not.toHaveBeenCalled()
  })

  it('lists no read keys when getDek has none', async () => {
    await expect(resolveServiceReadDeks({ getDek: async () => null }, 'tenant-a')).resolves.toEqual([])
  })

  it('rejects a service with no key accessor at all', async () => {
    await expect(resolveServiceWriteDek({}, 'tenant-a')).rejects.toThrow('[internal]')
    await expect(resolveServiceReadDeks({}, 'tenant-a')).rejects.toThrow('[internal]')
  })
})
