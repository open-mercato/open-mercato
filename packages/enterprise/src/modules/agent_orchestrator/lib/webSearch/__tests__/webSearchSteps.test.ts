import type { SearchStep } from '@open-mercato/web-research'
import { createStepEmitter, toProgressPayload, type WebSearchProgressScope } from '../steps'

const mockEmit = jest.fn(async () => undefined)
jest.mock('../../../events', () => ({
  emitAgentOrchestratorEvent: (...args: unknown[]) => mockEmit(...(args as [])),
}))

const scope: WebSearchProgressScope = {
  runId: 'run-1',
  agentId: 'deals.web_researcher',
  tenantId: 'tenant-1',
  organizationId: 'org-1',
  query: 'open mercato pricing',
}

const step = (overrides: Partial<SearchStep> = {}): SearchStep => ({
  seq: 3,
  at: '2026-07-26T00:00:00.000Z',
  phase: 'adapter',
  event: 'blocked',
  adapterId: 'serp-html',
  ...overrides,
})

describe('toProgressPayload', () => {
  it('carries the adapter, outcome and reason an operator needs', () => {
    const payload = toProgressPayload(
      step({ detail: 'HTTP 429 from html.duckduckgo.com', metrics: { latencyMs: 812, resultCount: 0 } }),
      scope,
    )

    expect(payload).toMatchObject({
      runId: 'run-1',
      agentId: 'deals.web_researcher',
      sequence: 3,
      phase: 'adapter',
      event: 'blocked',
      adapterId: 'serp-html',
      detail: 'HTTP 429 from html.duckduckgo.com',
      latencyMs: 812,
      resultCount: 0,
    })
  })

  it('never carries a result list, only a summary', () => {
    const payload = toProgressPayload(step({ event: 'ok', metrics: { resultCount: 10 } }), scope)
    expect(Object.keys(payload)).not.toContain('results')
  })

  // The SSE route truncates a frame at 4KB; a long adapter reason must not push
  // the payload past it and cost the operator the whole step.
  it('truncates a long detail and a long query', () => {
    const payload = toProgressPayload(step({ detail: 'x'.repeat(1000) }), {
      ...scope,
      query: 'q'.repeat(500),
    })

    expect(payload.detail?.length).toBeLessThanOrEqual(240)
    expect(payload.query.length).toBeLessThanOrEqual(120)
    expect(JSON.stringify(payload).length).toBeLessThan(4096)
  })

  it('uses an opaque correlation id outside a run and never copies the search query', () => {
    const secretQuery = 'confidential acquisition target open mercato pricing'
    const payload = toProgressPayload(step(), { ...scope, runId: null, query: secretQuery })
    expect(payload.id).toBeTruthy()
    expect(payload.id).not.toBe(secretQuery)
    expect(payload.id).not.toContain('confidential')
    expect(payload.id).not.toContain('open mercato pricing')
    expect(payload.runId).toBeNull()
  })

  it('uses explicit searchId when provided outside a run and reuses one opaque id per emitter', () => {
    mockEmit.mockClear()
    const explicit = toProgressPayload(step(), { ...scope, runId: null, searchId: 'search-42' })
    expect(explicit.id).toBe('search-42')

    const emit = createStepEmitter({ ...scope, runId: null, query: 'secret-search-marker' })
    emit(step({ seq: 1, event: 'started' }))
    emit(step({ seq: 2, event: 'ok' }))

    expect(mockEmit).toHaveBeenCalledTimes(2)
    const firstPayload = mockEmit.mock.calls[0]?.[1] as { id: string }
    const secondPayload = mockEmit.mock.calls[1]?.[1] as { id: string }
    expect(firstPayload.id).toBeTruthy()
    expect(firstPayload.id).toBe(secondPayload.id)
    expect(firstPayload.id).not.toContain('secret-search-marker')
  })

  it('normalizes whitespace-only runId and searchId to an opaque correlation id and null runId', () => {
    mockEmit.mockClear()
    const payload = toProgressPayload(step(), {
      ...scope,
      runId: '   ',
      searchId: '  ',
      query: 'secret-whitespace-query',
    })
    expect(payload.runId).toBeNull()
    expect(payload.id.trim().length).toBeGreaterThan(0)
    expect(payload.id).not.toContain('secret-whitespace-query')

    const emit = createStepEmitter({
      ...scope,
      runId: '   ',
      searchId: '  ',
      query: 'secret-whitespace-query',
    })
    emit(step({ seq: 1, event: 'started' }))
    emit(step({ seq: 2, event: 'ok' }))

    expect(mockEmit).toHaveBeenCalledTimes(2)
    const first = mockEmit.mock.calls[0]?.[1] as { id: string; runId: string | null }
    const second = mockEmit.mock.calls[1]?.[1] as { id: string; runId: string | null }
    expect(first.runId).toBeNull()
    expect(second.runId).toBeNull()
    expect(first.id).toBe(second.id)
    expect(first.id.trim().length).toBeGreaterThan(0)
    expect(first.id).not.toContain('secret-whitespace-query')
  })

  it('nulls absent optional fields rather than omitting them', () => {
    const payload = toProgressPayload(step({ adapterId: undefined, detail: undefined }), scope)
    expect(payload.adapterId).toBeNull()
    expect(payload.detail).toBeNull()
    expect(payload.latencyMs).toBeNull()
  })
})
