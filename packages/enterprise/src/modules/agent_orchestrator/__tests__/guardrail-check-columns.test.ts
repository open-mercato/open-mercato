import type { EntityManager } from '@mikro-orm/postgresql'
import { AgentGuardrailCheck } from '../data/entities'
import type { GuardrailVerdict } from '../data/validators'
import { splitGuardrailCheckColumns } from '../lib/guardrails/checkColumns'
import { persistVerdict } from '../lib/guardrails/guardrailService'

function createRecordingEm() {
  const created: Array<{ entity: unknown; data: Record<string, unknown> }> = []
  const em = {
    create(entity: unknown, data: Record<string, unknown>) {
      created.push({ entity, data })
      return data
    },
    persist() {
      return em
    },
    async flush() {},
  }
  return { em: em as unknown as EntityManager, created }
}

describe('splitGuardrailCheckColumns', () => {
  it('lifts first-class integrity attributes out of the evidence', () => {
    const { columns, evidence } = splitGuardrailCheckColumns({
      evidence: {
        ruleId: 'abstain',
        outcome: 'needs_review',
        holdsAutoApproval: true,
        dropped: 2,
        repaired: 1,
        shadow: true,
        items: 3,
        violations: [{ itemPath: 'data.findings[0]', reason: 'quote_not_found' }],
        rawOutput: { key: 'raw-1', status: 'stored' },
      },
    })
    expect(columns).toEqual({
      ruleId: 'abstain',
      outcome: 'needs_review',
      holdsAutoApproval: true,
      droppedCount: 2,
      repairedCount: 1,
      shadow: true,
    })
    expect(evidence).toEqual({
      items: 3,
      violations: [{ itemPath: 'data.findings[0]', reason: 'quote_not_found' }],
      rawOutput: { key: 'raw-1', status: 'stored' },
    })
  })

  it('defaults the typed columns and keeps non-integrity evidence untouched', () => {
    expect(splitGuardrailCheckColumns({ evidence: { detail: 'tool_scope: blocked', tool: 'x.y' } })).toEqual({
      columns: {
        ruleId: null,
        outcome: null,
        holdsAutoApproval: false,
        droppedCount: null,
        repairedCount: null,
        shadow: false,
      },
      evidence: { detail: 'tool_scope: blocked', tool: 'x.y' },
    })
    expect(splitGuardrailCheckColumns({}).evidence).toBeNull()
    expect(splitGuardrailCheckColumns({ evidence: { ruleId: 'only' } }).evidence).toBeNull()
  })

  it('ignores malformed attribute values instead of persisting them', () => {
    const { columns } = splitGuardrailCheckColumns({
      evidence: { ruleId: '', outcome: 7, holdsAutoApproval: 'yes', dropped: -1, repaired: Number.NaN, shadow: 'true' } as never,
    })
    expect(columns).toEqual({
      ruleId: null,
      outcome: null,
      holdsAutoApproval: false,
      droppedCount: null,
      repairedCount: null,
      shadow: false,
    })
  })
})

describe('persistVerdict typed check columns', () => {
  it('writes the promoted attributes as columns and strips them from evidence', async () => {
    const { em, created } = createRecordingEm()
    const verdict: GuardrailVerdict = {
      result: 'warn',
      checks: [
        {
          kind: 'abstain_or_review',
          result: 'warn',
          guardrailSetVersion: 'i1-abc',
          evidence: { ruleId: 'review', outcome: 'needs_review', holdsAutoApproval: true, dropped: 0, repaired: 0, items: 0, violations: [] },
        },
        { kind: 'tool_scope', result: 'pass', guardrailSetVersion: 'v1' },
      ],
    }

    await persistVerdict(
      { em, emit: jest.fn().mockResolvedValue(undefined) },
      { tenantId: 'tenant-1', organizationId: 'org-1', agentRunId: 'run-1' },
      { verdict, capability: 'deals.review', phase: 'output', proposalId: null },
    )

    expect(created.map((row) => row.entity)).toEqual([AgentGuardrailCheck, AgentGuardrailCheck])
    expect(created[0].data).toMatchObject({
      kind: 'abstain_or_review',
      result: 'warn',
      ruleId: 'review',
      outcome: 'needs_review',
      holdsAutoApproval: true,
      droppedCount: 0,
      repairedCount: 0,
      shadow: false,
      evidence: { items: 0, violations: [] },
    })
    expect(created[1].data).toMatchObject({
      kind: 'tool_scope',
      ruleId: null,
      outcome: null,
      holdsAutoApproval: false,
      shadow: false,
      evidence: null,
    })
  })
})
