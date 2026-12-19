import { decryptSortCandidatesLean, type SortCandidateDecryptor } from '../bounded-decrypt'

describe('decryptSortCandidatesLean', () => {
  it('resolves one decryptor per distinct (tenantId, organizationId) scope and skips refused rows', async () => {
    const rows = [
      { id: '1', tenant_id: 't1', organization_id: 'o1', display_name: 'enc:a' },
      { id: '2', tenant_id: 't1', organization_id: 'o1', display_name: 'enc:b' },
      { id: '3', tenant_id: 't1', organization_id: null, display_name: 'enc:c' },
      { id: '4', tenant_id: 't1', organization_id: '', display_name: 'enc:d' },
      { id: '5', tenant_id: 'other', organization_id: 'o1', display_name: 'enc:refused' },
    ]
    const createDecryptor = jest.fn(async (tenantId: string | null, organizationId: string | null): Promise<SortCandidateDecryptor> => ({
      decrypt: (row) => ({
        payload: { display_name: `${tenantId}/${organizationId ?? 'NULL'}:${String(row.display_name).replace('enc:', '')}` },
        needsSlowPath: false,
      }),
    }))
    const slowDecrypt = jest.fn(async (row: (typeof rows)[number]) => row)
    const onError = jest.fn()

    const result = await decryptSortCandidatesLean(rows, {
      resolveScope: (row) => row.tenant_id === 'other'
        ? { decrypt: false }
        : { decrypt: true, tenantId: row.tenant_id, organizationId: row.organization_id },
      createDecryptor,
      slowDecrypt,
      isFatal: () => false,
      onError,
      concurrency: 4,
    })

    // null and '' organizationId must be treated as distinct scopes
    expect(createDecryptor).toHaveBeenCalledTimes(3)
    expect(slowDecrypt).not.toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()
    expect(result.map((row) => row.display_name)).toEqual([
      't1/o1:a',
      't1/o1:b',
      't1/NULL:c',
      't1/:d',
      'enc:refused',
    ])
  })

  it('completes needsSlowPath rows via finish() and falls back to slowDecrypt when finish is absent or createDecryptor fails', async () => {
    const rows = [
      { id: 'fast', scope: 'ok', display_name: 'enc:fast' },
      { id: 'finish', scope: 'ok', display_name: 'enc:finish' },
      { id: 'no-finish', scope: 'ok', display_name: 'enc:no-finish' },
      { id: 'broken-scope', scope: 'broken', display_name: 'enc:broken' },
    ]
    const finishSpy = jest.fn(async () => ({ display_name: 'opened-by-finish' }))
    const slowDecrypt = jest.fn(async (row: (typeof rows)[number]) => ({ ...row, display_name: `slow:${row.id}` }))
    const onError = jest.fn()

    const result = await decryptSortCandidatesLean(rows, {
      resolveScope: (row) => ({ decrypt: true, tenantId: row.scope, organizationId: null }),
      createDecryptor: async (tenantId) => {
        if (tenantId === 'broken') throw new Error('non-fatal setup error')
        return {
          decrypt: (row) => {
            if (row.id === 'finish') return { payload: row, needsSlowPath: true, finish: finishSpy }
            if (row.id === 'no-finish') return { payload: row, needsSlowPath: true }
            return { payload: { display_name: 'opened-fast' }, needsSlowPath: false }
          },
        }
      },
      slowDecrypt,
      isFatal: () => false,
      onError,
      concurrency: 2,
    })

    expect(finishSpy).toHaveBeenCalledTimes(1)
    expect(onError).toHaveBeenCalledTimes(1)
    expect(slowDecrypt).toHaveBeenCalledTimes(2)
    expect(result.map((row) => row.display_name)).toEqual([
      'opened-fast',
      'opened-by-finish',
      'slow:no-finish',
      'slow:broken-scope',
    ])
  })

  it('propagates fatal errors from createDecryptor, decrypt, and finish', async () => {
    class FatalError extends Error {}
    const rows = [{ id: '1', display_name: 'enc:1' }]

    await expect(decryptSortCandidatesLean(rows, {
      resolveScope: () => ({ decrypt: true, tenantId: 't1', organizationId: null }),
      createDecryptor: async () => { throw new FatalError('create') },
      slowDecrypt: async (row) => row,
      isFatal: (err) => err instanceof FatalError,
      onError: jest.fn(),
      concurrency: 2,
    })).rejects.toThrow('create')

    await expect(decryptSortCandidatesLean(rows, {
      resolveScope: () => ({ decrypt: true, tenantId: 't1', organizationId: null }),
      createDecryptor: async () => ({
        decrypt: () => { throw new FatalError('sync') },
      }),
      slowDecrypt: async (row) => row,
      isFatal: (err) => err instanceof FatalError,
      onError: jest.fn(),
      concurrency: 2,
    })).rejects.toThrow('sync')

    await expect(decryptSortCandidatesLean(rows, {
      resolveScope: () => ({ decrypt: true, tenantId: 't1', organizationId: null }),
      createDecryptor: async () => ({
        decrypt: (row) => ({
          payload: row,
          needsSlowPath: true,
          finish: async () => { throw new FatalError('finish') },
        }),
      }),
      slowDecrypt: async (row) => row,
      isFatal: (err) => err instanceof FatalError,
      onError: jest.fn(),
      concurrency: 2,
    })).rejects.toThrow('finish')
  })

  it('yields to the event loop every yieldEvery rows', async () => {
    const rows = Array.from({ length: 12 }, (_, index) => ({ id: String(index), display_name: `v-${index}` }))
    let timerFiredDuringScan = false
    const immediatePromise = new Promise<void>((resolve) => {
      setImmediate(() => {
        timerFiredDuringScan = true
        resolve()
      })
    })
    const result = await decryptSortCandidatesLean(rows, {
      resolveScope: () => ({ decrypt: true, tenantId: 't1', organizationId: null }),
      createDecryptor: async () => ({
        decrypt: (row) => ({ payload: { display_name: `dec:${row.display_name}` }, needsSlowPath: false }),
      }),
      slowDecrypt: async (row) => row,
      isFatal: () => false,
      onError: jest.fn(),
      concurrency: 2,
      yieldEvery: 5,
    })
    await immediatePromise
    expect(timerFiredDuringScan).toBe(true)
    expect(result).toHaveLength(12)
    expect(result[11].display_name).toBe('dec:v-11')
  })
})
