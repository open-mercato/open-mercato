import { ActionLogService } from '../actionLogService'
import { ActionLog } from '../../data/entities'

describe('ActionLogService.findByOperationId', () => {
  function makeKysely(firstRow: { id: string } | undefined) {
    const chain: any = {
      selectFrom: jest.fn(() => chain),
      select: jest.fn(() => chain),
      where: jest.fn(() => chain),
      orderBy: jest.fn(() => chain),
      limit: jest.fn(() => chain),
      executeTakeFirst: jest.fn(async () => firstRow),
    }
    return chain
  }

  it('finds unencrypted JSONB rows via the fast SQL path', async () => {
    const row = Object.assign(new ActionLog(), {
      id: 'log-plain-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      contextJson: { operationId: 'op-plain-1' },
    })
    const forkedEm: any = {
      findOne: jest.fn(async () => row),
      find: jest.fn(async () => []),
    }
    const em: any = {
      getKysely: () => makeKysely({ id: 'log-plain-1' }),
      fork: () => forkedEm,
    }
    const service = new ActionLogService(em)
    ;(service as any).decryptDetachedEntry = jest.fn(async (entry: ActionLog) => entry)

    const found = await service.findByOperationId('op-plain-1', { tenantId: 'tenant-1', organizationId: 'org-1' })
    expect(found?.id).toBe('log-plain-1')
    expect(forkedEm.find).not.toHaveBeenCalled()
  })

  it('falls back to bounded decrypted scan when context_json is encrypted at rest', async () => {
    const encryptedOther = Object.assign(new ActionLog(), {
      id: 'log-enc-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      contextJson: 'iv:cipher:tag:v1' as any,
    })
    const encryptedMatch = Object.assign(new ActionLog(), {
      id: 'log-enc-2',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      contextJson: 'iv2:cipher2:tag2:v1' as any,
    })
    const forkedEm: any = {
      findOne: jest.fn(async () => null),
      find: jest.fn(async () => [encryptedOther, encryptedMatch]),
    }
    const em: any = {
      getKysely: () => makeKysely(undefined),
      fork: () => forkedEm,
    }
    const service = new ActionLogService(em)
    ;(service as any).decryptDetachedEntry = jest.fn(async (entry: ActionLog) => ({
      ...entry,
      contextJson: entry.id === 'log-enc-2' ? { operationId: 'op-encrypted-2' } : { operationId: 'op-other' },
    }))

    const found = await service.findByOperationId('op-encrypted-2', { tenantId: 'tenant-1', organizationId: 'org-1' })
    expect(found?.id).toBe('log-enc-2')
    expect(forkedEm.find).toHaveBeenCalledTimes(1)
  })
})
