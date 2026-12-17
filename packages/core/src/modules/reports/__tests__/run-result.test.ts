import {
  pollDelayMs,
  pollExecution,
  readFkLabels,
  readRunError,
  readTruncation,
  runErrorMessage,
  type ExecutionStatusBody,
} from '../widgets/run-result'

const translate = (_key: string, fallback: string, vars?: Record<string, string | number>) =>
  fallback.replace(/\{(\w+)\}/g, (_m, name: string) => String(vars?.[name] ?? ''))

describe('run-result helpers', () => {
  it('backs off from 2 s to 10 s', () => {
    expect([0, 1, 2, 3, 4, 5, 20].map(pollDelayMs)).toEqual([2000, 4000, 6000, 8000, 10000, 10000, 10000])
  })

  it('reads fk labels and truncation from run meta', () => {
    expect(readFkLabels({ fkLabels: { a: 'Acme', b: 3 } })).toEqual({ a: 'Acme' })
    expect(readFkLabels({})).toBeUndefined()
    expect(readTruncation({ truncated: true, cap: 25000 })).toEqual({ truncated: true, cap: 25000 })
    expect(readTruncation(null)).toEqual({ truncated: false, cap: null })
  })

  it('maps known run error codes to friendly messages', () => {
    const missing = readRunError({ error: { code: 'parameter_required', parameter: 'region' } })
    expect(runErrorMessage(missing, translate)).toContain('"region"')
    const binding = readRunError({ error: { code: 'embed_binding_missing', parameters: ['a', 'b'] } })
    expect(binding.parameter).toBe('a, b')
    expect(runErrorMessage(readRunError({ error: { code: 'unsupported_filter' } }), translate)).toContain('filter')
    expect(runErrorMessage(readRunError({ error: { code: 'OTHER' } }), translate)).toBeNull()
    for (const code of ['dataset_not_aggregatable', 'field_not_aggregatable', 'query_blocked', 'report_timeout', 'report_cancelled']) {
      expect(runErrorMessage(readRunError({ error: { code } }), translate)).toEqual(expect.any(String))
    }
  })

  it('polls until the execution completes', async () => {
    const responses: ExecutionStatusBody[] = [
      { status: 'running' },
      { status: 'running' },
      { status: 'completed', rows: [{ x: 1 }], rowCount: 1 },
    ]
    const sleeps: number[] = []
    const result = await pollExecution('e1', {
      fetchStatus: async () => ({ ok: true, body: responses.shift() ?? null }),
      sleep: async (ms) => { sleeps.push(ms) },
      isCancelled: () => false,
    })
    expect(result).toEqual({ status: 'completed', rows: [{ x: 1 }], rowCount: 1 })
    expect(sleeps).toEqual([2000, 4000, 6000])
  })

  it('reports failure and stops when cancelled', async () => {
    const failed = await pollExecution('e1', {
      fetchStatus: async () => ({ ok: true, body: { status: 'failed', error: 'boom' } }),
      sleep: async () => undefined,
      isCancelled: () => false,
    })
    expect(failed).toEqual({ status: 'failed', error: 'boom' })
    let cancelled = false
    const fetchStatus = jest.fn(async () => ({ ok: true, body: { status: 'running' as const } }))
    const aborted = pollExecution('e1', {
      fetchStatus,
      sleep: async () => { cancelled = true },
      isCancelled: () => cancelled,
    })
    await expect(aborted).resolves.toEqual({ status: 'aborted' })
    expect(fetchStatus).not.toHaveBeenCalled()
  })

  it('gives up after maxAttempts', async () => {
    const result = await pollExecution('e1', {
      fetchStatus: async () => ({ ok: false, body: null }),
      sleep: async () => undefined,
      isCancelled: () => false,
      maxAttempts: 3,
    })
    expect(result).toEqual({ status: 'failed', error: null })
  })
})
