import type { AwilixContainer } from 'awilix'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import type { PhoneCallProviderAdapter } from '@open-mercato/shared/modules/phone_calls/provider'
import type { NormalizedPhoneCall } from '@open-mercato/shared/modules/phone_calls/types'
import { createTillioAdapter } from '../lib/adapter'
import { computeEnvFingerprint } from '../lib/operators-store'
import { runTillioPullJob, type TillioPullJobPayload } from '../lib/pull-job'

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/telemetry/runtime'),
  reportTelemetryError: jest.fn(),
}))

jest.mock('../lib/operators', () => ({
  ...jest.requireActual('../lib/operators'),
  resolveEnvironment: jest.fn(),
  readTillioIntegrationState: jest.fn(),
}))

jest.mock('../lib/operators-store', () => ({
  ...jest.requireActual('../lib/operators-store'),
  readOperatorsBlob: jest.fn(),
}))

const { resolveEnvironment, readTillioIntegrationState } = jest.requireMock('../lib/operators')
const { readOperatorsBlob } = jest.requireMock('../lib/operators-store')

const environment = { apiUrl: 'https://api.example.com', apiKey: 'key', tenantSystemId: 'OM-1' }

const operator = {
  id: 'op-1',
  plugin: 'Ringostat' as const,
  token: 'tok-1',
  tenantDomain: 'tenant.example.com',
  envFingerprint: computeEnvFingerprint(environment),
}

const payload: TillioPullJobPayload = {
  progressJobId: 'job-1',
  scope: { tenantId: 'tn', organizationId: 'org', userId: 'user-1' },
  from: '2026-08-01',
  to: '2026-08-02',
}

function call(externalCallId: string): NormalizedPhoneCall {
  return {
    externalCallId,
    direction: 'inbound',
    status: 'completed',
    participants: [],
    rawPayload: {},
    providerFacts: {},
  } as unknown as NormalizedPhoneCall
}

function createProgressService(overrides: Partial<Record<string, jest.Mock>> = {}) {
  return {
    startJob: jest.fn().mockResolvedValue(undefined),
    updateProgress: jest.fn().mockResolvedValue(undefined),
    completeJob: jest.fn().mockResolvedValue(undefined),
    failJob: jest.fn().mockResolvedValue(undefined),
    markCancelled: jest.fn().mockResolvedValue(undefined),
    isCancellationRequested: jest.fn().mockResolvedValue(false),
    ...overrides,
  }
}

function createContainer(services: Record<string, unknown>): AwilixContainer {
  return { resolve: (name: string) => services[name] } as unknown as AwilixContainer
}

function createAdapter(pages: Array<{ calls: NormalizedPhoneCall[]; nextCursor: string | null }>) {
  const fetchCalls = jest.fn(async () => pages.shift() ?? { calls: [], nextCursor: null })
  return { fetchCalls } as unknown as PhoneCallProviderAdapter & { fetchCalls: jest.Mock }
}

beforeEach(() => {
  resolveEnvironment.mockResolvedValue(environment)
  readTillioIntegrationState.mockResolvedValue({ enabled: true, healthy: true })
  readOperatorsBlob.mockResolvedValue({ operators: [operator], defaultOperatorId: operator.id })
})

describe('runTillioPullJob', () => {
  it('counts malformed rows and ingests their valid neighbours on the initial pull and replay', async () => {
    const progressService = createProgressService()
    const seen = new Set<string>()
    const commandBus = { execute: jest.fn(async (_command, { input }) => {
      expect(input.organizationId).toBe(payload.scope.organizationId)
      const created = !seen.has(input.externalCallId)
      seen.add(input.externalCallId)
      return { result: { created } }
    }) }
    const adapter = createTillioAdapter({
      lookupHost: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchImpl: async () => Response.json({
        calls: [{ id: 'first' }, {}, { id: 'last' }],
        pagination: { page: 1, total: 3, pages: 1 },
      }),
    })
    const container = createContainer({ progressService, commandBus, em: {}, integrationCredentialsService: {} })
    await expect(runTillioPullJob({ container, payload, adapter })).resolves.toMatchObject({ fetched: 3, created: 2, failed: 1 })
    await expect(runTillioPullJob({ container, payload, adapter })).resolves.toMatchObject({ fetched: 3, updated: 2, failed: 1 })
    expect(seen).toEqual(new Set(['first', 'last']))
    expect(reportTelemetryError).toHaveBeenCalledTimes(2)
    expect(reportTelemetryError).toHaveBeenCalledWith(
      expect.objectContaining({ message: '[internal] Tillio returned a call payload without a usable id.' }),
      { module: 'tillio', code: 'tillio.call_normalization_failed' },
    )
  })

  it('keeps the job alive through slow fetch and ingestion and stops after completion', async () => {
    jest.useFakeTimers()
    try {
      const heartbeatError = new Error('heartbeat unavailable')
      const touchJobHeartbeat = jest.fn().mockRejectedValueOnce(heartbeatError).mockResolvedValue(undefined)
      const progressService = createProgressService({ touchJobHeartbeat })
      const adapter = createAdapter([])
      const delay = () => new Promise<void>((resolve) => setTimeout(resolve, 65_000))
      adapter.fetchCalls.mockImplementation(async () => {
        await delay()
        return { calls: [call('a')] }
      })
      const commandBus = { execute: async () => {
        await delay()
        return { result: { created: true } }
      } }
      const container = createContainer({ progressService, commandBus, em: {}, integrationCredentialsService: {} })
      const job = runTillioPullJob({ container, payload, adapter })
      await jest.advanceTimersByTimeAsync(60_000)
      expect(touchJobHeartbeat).toHaveBeenCalledWith(payload.progressJobId, payload.scope)
      expect(reportTelemetryError).toHaveBeenCalledWith(heartbeatError, { module: 'tillio', code: 'tillio.heartbeat_failed' })
      touchJobHeartbeat.mockClear()
      await jest.advanceTimersByTimeAsync(70_000)
      await job
      expect(touchJobHeartbeat).toHaveBeenCalled()
      touchJobHeartbeat.mockClear()
      await jest.advanceTimersByTimeAsync(60_000)
      expect(touchJobHeartbeat).not.toHaveBeenCalled()
    } finally {
      jest.useRealTimers()
    }
  })

  it('follows the provider cursor to the last page and completes the job', async () => {
    const progressService = createProgressService()
    const commandBus = { execute: jest.fn().mockResolvedValue({ result: { created: true } }) }
    const adapter = createAdapter([
      { calls: [call('a'), call('b')], nextCursor: '2' },
      { calls: [call('c')], nextCursor: null },
    ])

    const summary = await runTillioPullJob({
      container: createContainer({
        progressService,
        commandBus,
        em: {},
        integrationCredentialsService: {},
      }),
      payload,
      adapter,
    })

    expect(summary).toMatchObject({ fetched: 3, created: 3, updated: 0, failed: 0, batches: 2 })
    expect(adapter.fetchCalls.mock.calls[0][0].cursor).toBeNull()
    expect(adapter.fetchCalls.mock.calls[1][0].cursor).toBe('2')
    expect(commandBus.execute).toHaveBeenCalledTimes(3)
    expect(progressService.completeJob).toHaveBeenCalledWith(
      'job-1',
      { resultSummary: expect.objectContaining({ fetched: 3 }) },
      expect.anything(),
    )
  })

  it('keeps ingesting the batch after a single call fails', async () => {
    const progressService = createProgressService()
    const commandBus = {
      execute: jest
        .fn()
        .mockResolvedValueOnce({ result: { created: true } })
        .mockRejectedValueOnce(new Error('boom'))
        .mockResolvedValueOnce({ result: { created: false } }),
    }
    const adapter = createAdapter([{ calls: [call('a'), call('b'), call('c')], nextCursor: null }])

    const summary = await runTillioPullJob({
      container: createContainer({
        progressService,
        commandBus,
        em: {},
        integrationCredentialsService: {},
      }),
      payload,
      adapter,
    })

    expect(summary).toMatchObject({ fetched: 3, created: 1, updated: 1, failed: 1 })
    expect(progressService.completeJob).toHaveBeenCalled()
  })

  it('stops before touching the provider when the job was cancelled', async () => {
    const progressService = createProgressService({
      isCancellationRequested: jest.fn().mockResolvedValue(true),
    })
    const adapter = createAdapter([{ calls: [call('a')], nextCursor: null }])

    const summary = await runTillioPullJob({
      container: createContainer({
        progressService,
        commandBus: { execute: jest.fn() },
        em: {},
        integrationCredentialsService: {},
      }),
      payload,
      adapter,
    })

    expect(summary.cancelled).toBe(true)
    expect(adapter.fetchCalls).not.toHaveBeenCalled()
    expect(progressService.markCancelled).toHaveBeenCalledWith('job-1', expect.anything())
    expect(progressService.completeJob).not.toHaveBeenCalled()
  })

  it('fails the job without pulling when the operator was detached while it waited', async () => {
    readOperatorsBlob.mockResolvedValue({ operators: [], defaultOperatorId: null })
    const progressService = createProgressService()
    const adapter = createAdapter([{ calls: [call('a')], nextCursor: null }])

    await runTillioPullJob({
      container: createContainer({
        progressService,
        commandBus: { execute: jest.fn() },
        em: {},
        integrationCredentialsService: {},
      }),
      payload,
      adapter,
    })

    expect(adapter.fetchCalls).not.toHaveBeenCalled()
    expect(progressService.failJob).toHaveBeenCalledWith(
      'job-1',
      expect.objectContaining({ resultSummary: expect.objectContaining({ code: 'operator_missing' }) }),
      expect.anything(),
    )
    // The bar prints errorMessage verbatim, so a bare code must never land there.
    expect(progressService.failJob.mock.calls[0][1].errorMessage).not.toBe('operator_missing')
  })

  it('fails the job with the resume cursor when the batch cap ends the sweep', async () => {
    const progressService = createProgressService()
    const commandBus = { execute: jest.fn().mockResolvedValue({ result: { created: true } }) }
    // Never stops advertising a next page, which is exactly what the cap exists for.
    const adapter = {
      fetchCalls: jest.fn(async (input: { cursor: string | null }) => ({
        calls: [call(`c-${input.cursor ?? '1'}`)],
        nextCursor: String(Number(input.cursor ?? '1') + 1),
      })),
    } as unknown as PhoneCallProviderAdapter & { fetchCalls: jest.Mock }

    const summary = await runTillioPullJob({
      container: createContainer({
        progressService,
        commandBus,
        em: {},
        integrationCredentialsService: {},
      }),
      payload,
      adapter,
    })

    expect(summary.truncated).toBe(true)
    expect(summary.resumeCursor).not.toBeNull()
    expect(progressService.completeJob).not.toHaveBeenCalled()
    expect(progressService.failJob).toHaveBeenCalledWith(
      'job-1',
      expect.objectContaining({
        resultSummary: expect.objectContaining({ code: 'pull_truncated', truncated: true }),
      }),
      expect.anything(),
    )
  })

  it('fails the job when the provider stops echoing the requested page', async () => {
    const progressService = createProgressService()
    const commandBus = { execute: jest.fn().mockResolvedValue({ result: { created: true } }) }
    const adapter = {
      fetchCalls: jest.fn(async () => ({
        calls: [call('a')],
        nextCursor: null,
        anomaly: 'page_not_echoed' as const,
        anomalyCursor: '3',
      })),
    } as unknown as PhoneCallProviderAdapter & { fetchCalls: jest.Mock }

    const summary = await runTillioPullJob({
      container: createContainer({
        progressService,
        commandBus,
        em: {},
        integrationCredentialsService: {},
      }),
      payload,
      adapter,
    })

    expect(summary.truncated).toBe(true)
    expect(summary.resumeCursor).toBe('3')
    expect(progressService.completeJob).not.toHaveBeenCalled()
    expect(progressService.failJob).toHaveBeenCalledWith(
      'job-1',
      expect.objectContaining({
        resultSummary: expect.objectContaining({ code: 'pull_pagination_anomaly', anomaly: 'page_not_echoed' }),
      }),
      expect.anything(),
    )
  })
})
