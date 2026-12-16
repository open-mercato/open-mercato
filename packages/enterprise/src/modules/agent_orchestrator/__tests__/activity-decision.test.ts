/**
 * The agent "Activity" tab "Decision" column names what the agent proposed,
 * the same way the Caseload "Proposes" column does, instead of the result kind
 * ("proposal") of every proposing run (issue #12061).
 */

import { buildRunRows } from '../backend/agents/[id]/components/workspaceShared'

const RUN_ID = '156d2af6-1111-4111-8111-111111111111'
const run = { id: RUN_ID, input: { dealId: 'deal-1' }, result_kind: 'proposal', status: 'ok', created_at: '2026-12-09T10:00:00Z' }
const proposalWith = (payload: unknown) => [{ run_id: RUN_ID, disposition: 'pending', confidence: 0.55, payload }]

describe('buildRunRows — the agent Activity tab "Decision" column', () => {
  it('names the proposed action of an option-envelope proposal, not the result kind', () => {
    const envelope = {
      options: [{ id: 'negotiation', confidence: 0.55, actions: [{ type: 'set_stage', payload: { stage: 'negotiation' } }] }],
      rationale: 'Budget confirmed.',
    }
    expect(buildRunRows([run], proposalWith(envelope))[0].decision).toBe('Set stage')
  })

  it('reads an encrypted (JSON string) payload the same way', () => {
    const envelope = JSON.stringify({ options: [{ id: 'a', actions: [{ type: 'create_task', payload: {} }] }] })
    expect(buildRunRows([run], proposalWith(envelope))[0].decision).toBe('Create task')
  })

  it('keeps the legacy top-level decision field and the result-kind fallback', () => {
    expect(buildRunRows([run], proposalWith({ decision: 'approve_claim' }))[0].decision).toBe('approve_claim')
    expect(buildRunRows([run], [])[0].decision).toBe('proposal')
    expect(buildRunRows([{ ...run, result_kind: undefined }], [])[0].decision).toBe('—')
  })
})
