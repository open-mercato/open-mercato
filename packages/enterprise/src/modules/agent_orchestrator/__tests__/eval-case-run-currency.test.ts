import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import {
  AgentEvalAssertion,
  AgentEvalCase,
  AgentEvalCaseRun,
  AgentEvalSuiteRun,
  AgentRun,
} from '../data/entities'
import { executeCaseRun } from '../lib/eval/evalReplayService'
import { formatCaseRunCost, mapEvalCaseRun } from '../components/evalRunTypes'

jest.mock('../lib/eval/llmJudge', () => ({
  createModelJudge: () => jest.fn(),
  runLlmJudgeForRun: jest.fn(async () => undefined),
}))

jest.mock('../events', () => ({ emitAgentOrchestratorEvent: jest.fn(async () => undefined) }))

const SCOPE = { tenantId: '11111111-1111-4111-8111-111111111111', organizationId: '22222222-2222-4222-8222-222222222222' }
const USER_ID = '33333333-3333-4333-8333-333333333333'

type Row = Record<string, unknown>

function matchValue(actual: unknown, expected: unknown): boolean {
  if (expected && typeof expected === 'object' && '$in' in (expected as object)) {
    return ((expected as { $in: unknown[] }).$in ?? []).includes(actual)
  }
  if (expected === null) return actual === null || actual === undefined
  return actual === expected
}

function createFakeEm(seed: Map<unknown, Row[]>) {
  const stores = new Map<unknown, Row[]>()
  for (const [entity, rows] of seed) stores.set(entity, rows.map((row) => ({ ...row })))
  const pending: Row[] = []
  let idSeq = 0
  const storeFor = (entity: unknown) => {
    if (!stores.has(entity)) stores.set(entity, [])
    return stores.get(entity) as Row[]
  }
  const matches = (row: Row, where: Row) => Object.entries(where).every(([key, value]) => matchValue(row[key], value))
  const em = {
    create: (entity: unknown, data: Row) => ({ ...data, __entity: entity }),
    persist(row: Row) {
      pending.push(row)
      return em
    },
    async flush() {
      for (const row of pending.splice(0)) {
        if (!row.id) row.id = `id-${++idSeq}`
        const store = storeFor(row.__entity)
        if (!store.includes(row)) store.push(row)
      }
    },
    async findOne(entity: unknown, where: Row) {
      return storeFor(entity).find((row) => matches(row, where)) ?? null
    },
    async find(entity: unknown, where: Row) {
      return storeFor(entity).filter((row) => matches(row, where))
    },
    fork: () => em,
    async nativeUpdate(entity: unknown, where: Row, data: Row) {
      const rows = storeFor(entity).filter((row) => matches(row, where))
      for (const row of rows) Object.assign(row, data)
      return rows.length
    },
  }
  return { em: em as unknown as EntityManager, storeFor }
}

describe('AgentEvalCaseRun bigint costMinor and currency propagation', () => {
  it('propagates >32-bit costMinor and currency from AgentRun to AgentEvalCaseRun', async () => {
    const LARGE_COST_MINOR = 3_000_000_000 // exceeds signed 32-bit int max (2,147,483,647)
    const runId = '44444444-4444-4444-8444-444444444444'
    const caseId = '55555555-5555-4555-8555-555555555555'
    const suiteId = '66666666-6666-4666-8666-666666666666'
    const caseRunId = '77777777-7777-4777-8777-777777777777'

    const seed = new Map<unknown, Row[]>([
      [
        AgentEvalSuiteRun,
        [{ id: suiteId, ...SCOPE, agentDefinitionId: 'deals.health_check', judgeMayGate: false, summary: null }],
      ],
      [
        AgentEvalCase,
        [
          {
            id: caseId,
            ...SCOPE,
            agentDefinitionId: 'deals.health_check',
            input: { dealId: 'd-1' },
            expected: { ok: true },
            assertions: null,
            deletedAt: null,
          },
        ],
      ],
      [
        AgentEvalCaseRun,
        [
          {
            id: caseRunId,
            ...SCOPE,
            suiteRunId: suiteId,
            evalCaseId: caseId,
            trialIndex: 0,
            status: 'pending',
          },
        ],
      ],
      [
        AgentEvalAssertion,
        [
          {
            id: '88888888-8888-4888-8888-888888888888',
            ...SCOPE,
            key: 'no_pii',
            scorerKey: 'no_pii',
            title: 'No PII',
            appliesTo: '*',
            type: 'deterministic',
            severity: 'gate',
            enabled: true,
            deletedAt: null,
            config: null,
          },
        ],
      ],
      [
        AgentRun,
        [
          {
            id: runId,
            ...SCOPE,
            agentId: 'deals.health_check',
            status: 'ok',
            runtime: 'native',
            input: { dealId: 'd-1' },
            output: { kind: 'research', data: { ok: true } },
            latencyMs: 450,
            costMinor: LARGE_COST_MINOR,
            currency: 'EUR',
          },
        ],
      ],
    ])

    const { em, storeFor } = createFakeEm(seed)
    const container = {
      resolve: (token: string) => {
        if (token === 'em') return em
        if (token === 'agentRuntime') {
          return {
            run: async (_agentId: string, _input: unknown, ctx: { onRunPersisted?: (id: string) => void }) => {
              ctx.onRunPersisted?.(runId)
              return { kind: 'research', data: { ok: true } }
            },
          }
        }
        return null
      },
    } as unknown as AwilixContainer

    const outcome = await executeCaseRun(container, caseRunId, SCOPE, USER_ID)
    expect(outcome.status).toBe('passed')

    const updated = storeFor(AgentEvalCaseRun)[0]
    expect(updated.costMinor).toBe(LARGE_COST_MINOR)
    expect(updated.currency).toBe('EUR')
  })

  it('maps and formats case run currency in evalRunTypes', () => {
    const mapped = mapEvalCaseRun({
      id: 'cr-1',
      eval_case_id: 'c-1',
      status: 'passed',
      cost_minor: 3_000_000_000,
      currency: 'EUR',
    })
    expect(mapped?.costMinor).toBe(3_000_000_000)
    expect(mapped?.currency).toBe('EUR')
    expect(formatCaseRunCost(125, 'USD')).toBe('1.25 USD')
    expect(formatCaseRunCost(125, null)).toBe('1.25')
    expect(formatCaseRunCost(null, 'USD')).toBeNull()
  })
})
