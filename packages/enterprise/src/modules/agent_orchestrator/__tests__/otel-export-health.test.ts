import { beforeEach, describe, expect, jest, test } from '@jest/globals'

type LedgerRow = Record<string, unknown> & { createdAt: Date }

const reportError = jest.fn()
const mockLedger: LedgerRow[] = []
const mockFindOne = jest.fn(
  async (_em: unknown, _entity: unknown, where: Record<string, unknown>, options?: { orderBy?: Record<string, string> }) => {
    const matches = mockLedger.filter((row) => Object.entries(where).every(([field, value]) => row[field] === value))
    if (options?.orderBy?.createdAt === 'desc') matches.sort((left, right) => right.createdAt.getTime() - left.createdAt.getTime())
    return matches[0] ?? null
  },
)

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: Parameters<typeof mockFindOne>) => mockFindOne(...args),
}))

import { AgentTraceExport } from '../data/entities'
import {
  EMPTY_OTEL_EXPORT_HEALTH,
  readOtelExportHealth,
  recordOtelExportOutcome,
} from '../lib/trace/otel/exportHealth'

const SCOPE = { tenantId: '11111111-1111-4111-8111-111111111111', organizationId: '22222222-2222-4222-8222-222222222222' }
const OTHER_ORG = { ...SCOPE, organizationId: '33333333-3333-4333-8333-333333333333' }
const RUN_ID = '44444444-4444-4444-8444-444444444444'

function at(minute: number): Date {
  return new Date(Date.UTC(2026, 9, 27, 12, minute, 0))
}

function makeContainer(options: { flushRejects?: boolean; withEm?: boolean } = {}) {
  const forks: Array<{ pending: LedgerRow[] }> = []
  const em = {
    fork: () => {
      const state = { pending: [] as LedgerRow[] }
      forks.push(state)
      return {
        create: (_entity: unknown, data: LedgerRow) => ({ ...data }),
        persist: (row: LedgerRow) => {
          state.pending.push(row)
        },
        flush: async () => {
          if (options.flushRejects) throw new Error('database down')
          mockLedger.push(...state.pending)
          state.pending = []
        },
      }
    },
  }
  return {
    forks,
    container: {
      resolve: (token: string) => {
        if (token === 'em' && options.withEm !== false) return em
        throw new Error(`Unexpected DI token in test: ${token}`)
      },
    } as never,
  }
}

beforeEach(() => {
  reportError.mockClear()
  mockFindOne.mockClear()
  mockLedger.length = 0
})

describe('recordOtelExportOutcome', () => {
  test('appends a success row with the run, destination kind and attempt', async () => {
    const { container } = makeContainer()
    await recordOtelExportOutcome(container, {
      outcome: 'success',
      scope: SCOPE,
      agentRunId: RUN_ID,
      destinationId: 'deployment',
      attempts: 2,
      at: at(1),
    })
    expect(mockLedger).toEqual([
      expect.objectContaining({
        ...SCOPE,
        agentRunId: RUN_ID,
        destinationId: 'deployment',
        status: 'ok',
        errorCode: null,
        attempts: 2,
        exportedAt: at(1),
        createdAt: at(1),
      }),
    ])
  })

  test('sanitizes the error code and the destination id', async () => {
    const { container } = makeContainer()
    await recordOtelExportOutcome(container, {
      outcome: 'error',
      errorCode: 'Bearer abc def',
      scope: SCOPE,
      agentRunId: null,
      destinationId: 'https://collector.example.com/v1/traces?token=x y',
      attempts: 0,
      at: at(2),
    })
    expect(mockLedger[0]).toEqual(
      expect.objectContaining({
        status: 'error',
        errorCode: 'unknown',
        destinationId: null,
        agentRunId: null,
        attempts: 1,
        exportedAt: null,
      }),
    )
  })

  test('swallows write failures and reports them', async () => {
    const { container } = makeContainer({ flushRejects: true })
    await expect(
      recordOtelExportOutcome(container, { outcome: 'success', scope: SCOPE, agentRunId: RUN_ID, destinationId: null }),
    ).resolves.toBeUndefined()
    expect(reportError).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ module: 'agent_orchestrator', code: 'agent_orchestrator.otel_export_health_write_failed' }),
    )
  })

  test('swallows a missing entity manager', async () => {
    const { container } = makeContainer({ withEm: false })
    await expect(
      recordOtelExportOutcome(container, { outcome: 'success', scope: SCOPE, agentRunId: RUN_ID, destinationId: null }),
    ).resolves.toBeUndefined()
    expect(mockLedger).toHaveLength(0)
  })
})

describe('readOtelExportHealth', () => {
  test('reads the latest success and error for the organization', async () => {
    const { container } = makeContainer()
    await recordOtelExportOutcome(container, { outcome: 'success', scope: SCOPE, agentRunId: RUN_ID, destinationId: null, at: at(1) })
    await recordOtelExportOutcome(container, { outcome: 'error', errorCode: 'http_503', scope: SCOPE, agentRunId: RUN_ID, destinationId: null, at: at(2) })
    await recordOtelExportOutcome(container, { outcome: 'success', scope: SCOPE, agentRunId: RUN_ID, destinationId: null, at: at(3) })
    await recordOtelExportOutcome(container, { outcome: 'error', errorCode: 'timeout', scope: OTHER_ORG, agentRunId: RUN_ID, destinationId: null, at: at(4) })

    expect(await readOtelExportHealth(container, SCOPE)).toEqual({
      lastSuccessAt: at(3).toISOString(),
      lastErrorAt: at(2).toISOString(),
      lastErrorCode: 'http_503',
    })
    expect(mockFindOne).toHaveBeenCalledWith(
      expect.anything(),
      AgentTraceExport,
      { ...SCOPE, status: 'ok' },
      { orderBy: { createdAt: 'desc' } },
      SCOPE,
    )
  })

  test('keeps both outcomes of concurrent jobs instead of the last writer', async () => {
    const { container, forks } = makeContainer()
    await Promise.all([
      recordOtelExportOutcome(container, { outcome: 'success', scope: SCOPE, agentRunId: RUN_ID, destinationId: null, at: at(5) }),
      recordOtelExportOutcome(container, { outcome: 'error', errorCode: 'http_429', scope: SCOPE, agentRunId: RUN_ID, destinationId: null, at: at(5) }),
    ])
    expect(forks).toHaveLength(2)
    expect(await readOtelExportHealth(container, SCOPE)).toEqual({
      lastSuccessAt: at(5).toISOString(),
      lastErrorAt: at(5).toISOString(),
      lastErrorCode: 'http_429',
    })
  })

  test('never throws and yields the empty record on failure', async () => {
    expect(await readOtelExportHealth(makeContainer().container, SCOPE)).toEqual(EMPTY_OTEL_EXPORT_HEALTH)
    expect(await readOtelExportHealth(makeContainer({ withEm: false }).container, SCOPE)).toEqual(EMPTY_OTEL_EXPORT_HEALTH)
    const failure = new Error('query failed')
    mockFindOne.mockRejectedValueOnce(failure)
    expect(await readOtelExportHealth(makeContainer().container, SCOPE)).toEqual(EMPTY_OTEL_EXPORT_HEALTH)
    expect(reportError).toHaveBeenCalledWith(failure, {
      module: 'agent_orchestrator',
      code: 'agent_orchestrator.otel_export_health_read_failed',
      attributes: SCOPE,
    })
  })
})
