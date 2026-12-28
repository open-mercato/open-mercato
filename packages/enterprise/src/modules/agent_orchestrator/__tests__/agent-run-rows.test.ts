import { buildRunRows } from '../backend/agents/[id]/components/workspaceShared'

describe('buildRunRows', () => {
  it('marks a finished run without a proposal as completed, not pending', () => {
    const [row] = buildRunRows(
      [{ id: 'run-1', status: 'ok', result_kind: 'research', created_at: '2026-12-10T10:00:00.000Z', latency_ms: 2300, input_tokens: 100, output_tokens: 20 }],
      [],
    )
    expect(row.outcome).toBe('completed')
    expect(row.durationMs).toBe(2300)
    expect(row.tokens).toBe(120)
  })

  it('keeps a still-running run without a proposal pending', () => {
    const [row] = buildRunRows([{ id: 'run-2', status: 'running', created_at: '2026-12-10T10:00:00.000Z' }], [])
    expect(row.outcome).toBe('pending')
    expect(row.tokens).toBeNull()
  })

  it('still derives the outcome of a proposal from its disposition', () => {
    const [row] = buildRunRows(
      [{ id: 'run-3', status: 'ok', created_at: '2026-12-10T10:00:00.000Z' }],
      [{ id: 'p-1', run_id: 'run-3', disposition: 'pending', payload: {} }],
    )
    expect(row.outcome).toBe('pending')
  })

  it('reads the subject, result and eval from JSON-string payloads', () => {
    const [row] = buildRunRows(
      [
        {
          id: 'run-4',
          status: 'ok',
          created_at: '2026-12-10T10:00:00.000Z',
          input: JSON.stringify({ claimId: 'a3aec409-1111-4111-8111-111111111111' }),
          output: JSON.stringify({ kind: 'decision', data: { proposedStatus: 'lab_test_required', rationale: 'Frost damage pattern', confidence: 0.89 } }),
          eval_passed: true,
          input_tokens: 900,
          output_tokens: 120,
        },
      ],
      [],
    )
    expect(row.claim).not.toBe('run-4')
    expect(row.result).toBe('lab_test_required')
    expect(row.resultDetail).toBe('Frost damage pattern')
    expect(row.confidence).toBe(0.89)
    expect(row.evalPassed).toBe(true)
    expect(row.inputTokens).toBe(900)
    expect(row.outputTokens).toBe(120)
  })

  it('summarizes a proposal run by its planned actions and rationale', () => {
    const [row] = buildRunRows(
      [
        {
          id: 'run-5',
          status: 'ok',
          created_at: '2026-12-10T10:00:00.000Z',
          output: JSON.stringify({
            kind: 'proposal',
            proposal: {
              rationale: 'Reply matches the approved rejection',
              options: [{ id: 'primary', confidence: 0.94, actions: [{ type: 'claims_demo.customer_reply.record' }, { type: 'claims_demo.goodwill.grant' }] }],
            },
          }),
        },
      ],
      [],
    )
    expect(row.result).toBe('customer_reply.record · goodwill.grant')
    expect(row.resultDetail).toBe('Reply matches the approved rejection')
    expect(row.confidence).toBe(0.94)
  })
})
