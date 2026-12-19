import type { TenantFieldDecryptor, TenantFieldDecryptResult } from '../../encryption/tenantDataEncryptionService'
import { decryptSortCandidatesLean, mapWithConcurrencyYielding } from '../bounded-decrypt'

describe('decryptSortCandidatesLean', () => {
  it('resolves one decryptor per distinct (tenantId, organizationId) scope and skips refused rows', async () => {
    const rows = [
      { id: '1', tenant_id: 't1', organization_id: 'o1', display_name: 'enc:a' },
      { id: '2', tenant_id: 't1', organization_id: 'o1', display_name: 'enc:b' },
      { id: '3', tenant_id: 't1', organization_id: null, display_name: 'enc:c' },
      { id: '4', tenant_id: 't1', organization_id: '', display_name: 'enc:d' },
      { id: '5', tenant_id: 'other', organization_id: 'o1', display_name: 'enc:refused' },
    ]
    const createDecryptor = jest.fn(async (tenantId: string | null, organizationId: string | null): Promise<TenantFieldDecryptor> => ({
      decrypt: (row) => ({
        payload: { display_name: `${tenantId}/${organizationId ?? 'NULL'}:${String(row.display_name).replace('enc:', '')}` },
        needsSlowPath: false,
      }),
    }))
    const slowDecrypt = jest.fn(async (row: (typeof rows)[number]) => row)
    const onError = jest.fn()

    const result = await decryptSortCandidatesLean(rows, {
      resolveScope: (row) => row.tenant_id === 'other'
        ? { decrypt: false, reason: 'tenant-mismatch', rowTenantId: 'other', callerTenantId: 't1' }
        : { decrypt: true, tenantId: row.tenant_id, organizationId: row.organization_id },
      createDecryptor,
      slowDecrypt,
      isFatal: () => false,
      onError,
      concurrency: 4,
    })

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

  it('completes needsSlowPath rows via finish() and falls back to slowDecrypt when createDecryptor fails', async () => {
    const rows = [
      { id: 'fast', scope: 'ok', display_name: 'enc:fast' },
      { id: 'finish', scope: 'ok', display_name: 'enc:finish' },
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
    expect(slowDecrypt).toHaveBeenCalledTimes(1)
    expect(result).toEqual([
      { id: 'fast', scope: 'ok', display_name: 'opened-fast' },
      { id: 'finish', scope: 'ok', display_name: 'opened-by-finish' },
      { id: 'broken-scope', scope: 'broken', display_name: 'slow:broken-scope' },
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

  it('keeps the stored row and reports a non-fatal error from decrypt or finish', async () => {
    const rows = ['sync', 'finish', 'fine'].map((id) => ({ id, display_name: `enc:${id}` }))
    const onError = jest.fn()
    const result = await decryptSortCandidatesLean(rows, {
      resolveScope: () => ({ decrypt: true, tenantId: 't1', organizationId: null }),
      createDecryptor: async () => ({
        decrypt: (row) => {
          if (row.id === 'sync') throw new Error('sync')
          if (row.id === 'finish') return { payload: row, needsSlowPath: true, finish: async () => { throw new Error('finish') } }
          return { payload: { display_name: 'opened' }, needsSlowPath: false }
        },
      }),
      slowDecrypt: async (row) => row,
      isFatal: () => false,
      onError,
      concurrency: 2,
    })
    expect(result.map((row) => row.display_name)).toEqual(['enc:sync', 'enc:finish', 'opened'])
    expect(onError.mock.calls.map(([err]) => (err as Error).message)).toEqual(['sync', 'finish'])
  })

  it('creates the decryptors of many scopes with bounded concurrency', async () => {
    const rows = Array.from({ length: 30 }, (_, index) => ({ id: String(index), organization_id: `o${index % 10}` }))
    let inFlight = 0
    let peak = 0
    const createDecryptor = jest.fn(async (): Promise<TenantFieldDecryptor> => {
      inFlight += 1
      peak = Math.max(peak, inFlight)
      await new Promise((resolve) => setImmediate(resolve))
      inFlight -= 1
      return { decrypt: (payload) => ({ payload, needsSlowPath: false }) }
    })
    await decryptSortCandidatesLean(rows, {
      resolveScope: (row) => ({ decrypt: true, tenantId: 't1', organizationId: row.organization_id }),
      createDecryptor,
      slowDecrypt: async (row) => row,
      isFatal: () => false,
      onError: jest.fn(),
      concurrency: 4,
    })
    expect(createDecryptor).toHaveBeenCalledTimes(10)
    expect(peak).toBe(4)
  })

  describe('event-loop turns', () => {
    const rows = Array.from({ length: 12 }, (_, index) => ({ id: String(index), display_name: `v-${index}` }))

    async function withTurnCounter<R>(run: (turns: () => number) => Promise<R>): Promise<R> {
      let turns = 0
      let active = true
      const tick = () => {
        if (!active) return
        turns += 1
        setImmediate(tick)
      }
      setImmediate(tick)
      try {
        return await run(() => turns)
      } finally {
        active = false
      }
    }

    const distinctTurns = (seen: number[]) => new Set(seen).size

    it.each(['decrypt', 'finish', 'slowDecrypt'] as const)('gives other work a turn every yieldEvery rows in the %s pass', async (pass) => {
      const seen: number[] = []
      const result = await withTurnCounter((turns) => decryptSortCandidatesLean(rows, {
        resolveScope: () => ({ decrypt: true, tenantId: 't1', organizationId: null }),
        createDecryptor: async () => {
          if (pass === 'slowDecrypt') throw new Error('[internal] no decryptor')
          return {
            decrypt: (row): TenantFieldDecryptResult => {
              if (pass === 'decrypt') {
                seen.push(turns())
                return { payload: { display_name: 'opened' }, needsSlowPath: false }
              }
              return {
                payload: row,
                needsSlowPath: true,
                finish: async () => {
                  seen.push(turns())
                  return { display_name: 'opened' }
                },
              }
            },
          }
        },
        slowDecrypt: async (row) => {
          seen.push(turns())
          return { ...row, display_name: 'opened' }
        },
        isFatal: () => false,
        onError: jest.fn(),
        concurrency: 2,
        yieldEvery: 5,
      }))
      expect(seen).toHaveLength(rows.length)
      expect(distinctTurns(seen)).toBe(3)
      expect(result.map((row) => row.id)).toEqual(rows.map((row) => row.id))
      expect(result.every((row) => row.display_name === 'opened')).toBe(true)
    })

    it('yields by default on a long scan', async () => {
      const seen: number[] = []
      const many = Array.from({ length: 4_001 }, (_, index) => index)
      const result = await withTurnCounter((turns) => mapWithConcurrencyYielding(many, 8, async (item, index) => {
        seen.push(turns())
        return item + index
      }))
      expect(distinctTurns(seen)).toBe(3)
      expect(result).toEqual(many.map((item) => item * 2))
    })
  })
})
