import type { EntityManager } from '@mikro-orm/postgresql'
import { recordCorrection } from '../lib/trace/correctionService'
import { AgentCorrection, AgentEvalCase } from '../data/entities'

/** Minimal in-memory EntityManager fake (create/persist/flush). See trace-ingestion-service.test.ts. */
function createFakeEm(options: { failFlushOf?: unknown } = {}) {
  const stores = new Map<unknown, Array<Record<string, unknown>>>()
  const pending: Array<Record<string, unknown>> = []
  let idSeq = 0
  let transactions = 0
  let transactionActive = false
  const assertTransactionScope = (target: unknown) => {
    if (transactionActive && target === em) throw new Error('[internal] outer EntityManager used inside a transaction')
  }
  const storeFor = (entity: unknown) => {
    if (!stores.has(entity)) stores.set(entity, [])
    return stores.get(entity)!
  }
  const em = {
    create(entity: unknown, data: Record<string, unknown>) {
      const row: Record<string, unknown> = { ...data, __entity: entity }
      return row
    },
    persist(row: Record<string, unknown>) {
      assertTransactionScope(this)
      pending.push(row)
      return em
    },
    async flush() {
      assertTransactionScope(this)
      for (const row of pending.splice(0)) {
        const entity = (row as { __entity?: unknown }).__entity
        if (options.failFlushOf && entity === options.failFlushOf) throw new Error('[internal] draft insert failed')
        if (!row.id) row.id = `id-${++idSeq}`
        const store = storeFor(entity)
        if (!store.includes(row)) store.push(row)
      }
    },
    async transactional<T>(work: (trx: typeof em) => Promise<T>): Promise<T> {
      transactions += 1
      const snapshot = new Map(Array.from(stores, ([entity, rows]) => [entity, rows.map((row) => ({ ...row }))]))
      const trx = { ...em }
      transactionActive = true
      try {
        return await work(trx)
      } catch (error) {
        stores.clear()
        for (const [entity, rows] of snapshot) stores.set(entity, rows)
        pending.splice(0)
        throw error
      } finally {
        transactionActive = false
      }
    },
  }
  return { em: em as unknown as EntityManager, storeFor, transactionCount: () => transactions }
}

const BASE = {
  tenantId: 'tenant-1',
  organizationId: 'org-1',
  proposalId: 'prop-1',
  agentRunId: 'run-1',
  agentDefinitionId: 'deals.health_check',
  correctedByUserId: 'user-1',
  evalInput: { dealId: 'd1' },
}

describe('recordCorrection', () => {
  it('writes the correction and auto-drafts a linked draft eval case (edit)', async () => {
    const { em, storeFor } = createFakeEm()
    const result = await recordCorrection(em, {
      ...BASE,
      action: 'edit',
      proposedValue: { stage: 'won' },
      correctedValue: { stage: 'lost' },
      reason: 'wrong stage',
    })

    const corrections = storeFor(AgentCorrection)
    const cases = storeFor(AgentEvalCase)
    expect(corrections).toHaveLength(1)
    expect(cases).toHaveLength(1)
    expect(result.correctionId).toBe(corrections[0].id)
    expect(result.evalCaseId).toBe(cases[0].id)

    // Correction is linked to the drafted case; case captures input + corrected expected.
    expect(corrections[0].evalCaseId).toBe(cases[0].id)
    expect(corrections[0].reason).toBe('wrong stage')
    expect(cases[0].status).toBe('draft')
    expect(cases[0].sourceType).toBe('correction')
    expect(cases[0].sourceId).toBe(corrections[0].id)
    expect(cases[0].input).toEqual({ dealId: 'd1' })
    expect(cases[0].expected).toEqual({ stage: 'lost' })
  })

  it('drafts a case with null expected for a reject', async () => {
    const { em, storeFor } = createFakeEm()
    await recordCorrection(em, {
      ...BASE,
      action: 'reject',
      proposedValue: { stage: 'won' },
      correctedValue: null,
      reason: 'not actionable',
    })
    expect(storeFor(AgentEvalCase)[0].expected).toBeNull()
  })

  it('rejects an empty reason (mandatory backstop)', async () => {
    const { em } = createFakeEm()
    await expect(
      recordCorrection(em, {
        ...BASE,
        action: 'edit',
        proposedValue: {},
        correctedValue: {},
        reason: '   ',
      }),
    ).rejects.toThrow(/reason is required/)
  })

  it('is all-or-nothing: a failed eval-case draft leaves no correction behind and surfaces the error', async () => {
    const { em, storeFor, transactionCount } = createFakeEm({ failFlushOf: AgentEvalCase })
    await expect(
      recordCorrection(em, {
        ...BASE,
        action: 'edit',
        proposedValue: { stage: 'won' },
        correctedValue: { stage: 'lost' },
        reason: 'wrong stage',
      }),
    ).rejects.toThrow('draft insert failed')
    expect(transactionCount()).toBe(1)
    expect(storeFor(AgentCorrection)).toHaveLength(0)
    expect(storeFor(AgentEvalCase)).toHaveLength(0)
  })
})
