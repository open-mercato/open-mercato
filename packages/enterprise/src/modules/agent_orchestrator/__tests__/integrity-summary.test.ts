/** @jest-environment node */
import {
  buildIntegritySummary,
  integrityCheckRowsFromChecks,
  loadRunIntegritySummary,
  readCheckRuleId,
} from '../lib/guardrails/integrity/summary'

jest.mock('@open-mercato/shared/lib/crud/factory', () => ({
  makeCrudRoute: jest.fn(() => ({ GET: jest.fn() })),
}))

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const RUN_ID = '33333333-3333-4333-8333-333333333333'

type TypedColumns = {
  ruleId?: string
  outcome?: string
  holdsAutoApproval?: boolean
  droppedCount?: number
  repairedCount?: number
}

function integrityRow(kind: string, result: string, columns: TypedColumns) {
  return {
    phase: 'output',
    kind,
    result,
    ruleId: null,
    outcome: null,
    holdsAutoApproval: false,
    droppedCount: 0,
    repairedCount: 0,
    ...columns,
  }
}

describe('buildIntegritySummary', () => {
  it('returns null when the run recorded no integrity rule check', () => {
    expect(buildIntegritySummary([])).toBeNull()
    expect(
      buildIntegritySummary([
        { phase: 'output', kind: 'grounding', result: 'warn', ruleId: null },
        { phase: 'input', kind: 'prompt_injection', result: 'warn', ruleId: 'not-integrity-phase' },
        { phase: 'output', kind: 'evidence_quote', result: 'pass', ruleId: null },
      ]),
    ).toBeNull()
  })

  it('reports clean when every integrity rule passed untouched', () => {
    expect(
      buildIntegritySummary([
        integrityRow('evidence_quote', 'pass', { ruleId: 'quotes' }),
        integrityRow('abstain_or_review', 'pass', { ruleId: 'abstain', outcome: 'none' }),
      ]),
    ).toEqual({
      outcome: 'clean',
      checks: [
        { ruleId: 'quotes', kind: 'evidence_quote', result: 'pass', dropped: 0, repaired: 0 },
        { ruleId: 'abstain', kind: 'abstain_or_review', result: 'pass', dropped: 0, repaired: 0 },
      ],
    })
  })

  it('reports repaired for quiet drops and repairs', () => {
    const summary = buildIntegritySummary([integrityRow('evidence_quote', 'warn', { ruleId: 'quotes', droppedCount: 2 })])
    expect(summary?.outcome).toBe('repaired')
    expect(summary?.checks[0]).toMatchObject({ dropped: 2, repaired: 0 })
  })

  it('reports not_applicable when an abstain rule abstained', () => {
    const summary = buildIntegritySummary([
      integrityRow('evidence_quote', 'warn', { ruleId: 'quotes', repairedCount: 1 }),
      integrityRow('abstain_or_review', 'pass', { ruleId: 'abstain', outcome: 'not_applicable' }),
    ])
    expect(summary?.outcome).toBe('not_applicable')
  })

  it('reports flagged for a held warn or a block', () => {
    expect(
      buildIntegritySummary([integrityRow('reference_exists', 'warn', { ruleId: 'refs', holdsAutoApproval: true })])
        ?.outcome,
    ).toBe('flagged')
    expect(buildIntegritySummary([integrityRow('tool_consulted', 'block', { ruleId: 'rules-read' })])?.outcome).toBe(
      'flagged',
    )
  })

  it('lets needs_review win over every other outcome', () => {
    const summary = buildIntegritySummary([
      integrityRow('evidence_quote', 'block', { ruleId: 'quotes' }),
      integrityRow('abstain_or_review', 'warn', {
        ruleId: 'abstain',
        outcome: 'needs_review',
        holdsAutoApproval: true,
      }),
    ])
    expect(summary?.outcome).toBe('needs_review')
    expect(summary?.checks).toHaveLength(2)
  })

  it('maps custom integrity checks', () => {
    const summary = buildIntegritySummary([{ phase: 'output', kind: 'custom_integrity', result: 'pass', ruleId: 'custom' }])
    expect(summary?.checks).toEqual([
      { ruleId: 'custom', kind: 'custom_integrity', result: 'pass', dropped: 0, repaired: 0 },
    ])
  })

  it('derives the same outcome from in-memory checks before they are persisted', () => {
    const rows = integrityCheckRowsFromChecks(
      [
        {
          kind: 'evidence_quote',
          result: 'warn',
          evidence: { ruleId: 'quotes', items: 2, violations: [], dropped: 1, repaired: 0, ambiguous: 0 },
        },
        {
          kind: 'abstain_or_review',
          result: 'pass',
          evidence: { ruleId: 'abstain', items: 0, violations: [], dropped: 0, repaired: 0, ambiguous: 0, outcome: 'not_applicable' },
        },
        { kind: 'tool_scope', result: 'pass' },
      ],
      'output',
    )
    expect(rows[0]).toMatchObject({ phase: 'output', ruleId: 'quotes', droppedCount: 1 })
    expect(buildIntegritySummary(rows)?.outcome).toBe('not_applicable')
    expect(buildIntegritySummary(integrityCheckRowsFromChecks(rows as never, 'input'))).toBeNull()
  })
})

describe('evidence readers', () => {
  it('reads the in-memory rule id defensively', () => {
    expect(readCheckRuleId({ ruleId: 'quotes' })).toBe('quotes')
    expect(readCheckRuleId({ ruleId: '' })).toBeNull()
    expect(readCheckRuleId(null)).toBeNull()
    expect(readCheckRuleId(['quotes'])).toBeNull()
  })
})

describe('loadRunIntegritySummary', () => {
  it('reads only the run\'s tenant- and organization-scoped check rows', async () => {
    const find = jest.fn(async () => [integrityRow('evidence_quote', 'pass', { ruleId: 'quotes' })])
    const em = { find } as unknown as Parameters<typeof loadRunIntegritySummary>[0]
    const summary = await loadRunIntegritySummary(em, RUN_ID, { tenantId: TENANT, organizationId: ORG })
    expect(summary?.outcome).toBe('clean')
    const [entity, where] = find.mock.calls[0] as unknown as [{ name: string }, Record<string, unknown>]
    expect(entity.name).toBe('AgentGuardrailCheck')
    expect(where).toEqual({ agentRunId: RUN_ID, tenantId: TENANT, organizationId: ORG })
    const options = (find.mock.calls[0] as unknown as [unknown, unknown, { fields: string[] }])[2]
    expect(options.fields).toEqual(
      expect.arrayContaining(['ruleId', 'outcome', 'holdsAutoApproval', 'droppedCount', 'repairedCount']),
    )
    expect(options.fields).not.toContain('evidence')
  })
})

describe('GET /guardrail-checks list', () => {
  it('lists the typed rule columns and filters on them', async () => {
    const { makeCrudRoute } = await import('@open-mercato/shared/lib/crud/factory')
    await import('../api/guardrail-checks/route')
    const options = (makeCrudRoute as jest.Mock).mock.calls[0][0] as {
      list: {
        fields: string[]
        transformItem?: (item: Record<string, unknown>) => Record<string, unknown>
        buildFilters: (query: Record<string, unknown>) => Promise<Record<string, unknown>>
      }
    }
    expect(options.list.fields).toEqual(
      expect.arrayContaining(['rule_id', 'outcome', 'holds_auto_approval', 'dropped_count', 'repaired_count', 'shadow']),
    )
    expect(options.list.transformItem?.({ id: 'check-1', rule_id: 'quotes' })).toEqual({
      id: 'check-1',
      rule_id: 'quotes',
      ruleId: 'quotes',
    })
    expect(options.list.transformItem?.({ id: 'check-2', rule_id: null })).toMatchObject({ ruleId: null })
    await expect(
      options.list.buildFilters({ ruleId: 'quotes', outcome: 'needs_review', holdsAutoApproval: true }),
    ).resolves.toEqual({
      rule_id: { $eq: 'quotes' },
      outcome: { $eq: 'needs_review' },
      holds_auto_approval: { $eq: true },
    })
  })

  it('parses holdsAutoApproval tokens and rejects an unparseable value', async () => {
    const { guardrailCheckListQuerySchema } = await import('../data/validators')
    expect(guardrailCheckListQuerySchema.parse({ holdsAutoApproval: 'true' }).holdsAutoApproval).toBe(true)
    expect(guardrailCheckListQuerySchema.parse({ holdsAutoApproval: '0' }).holdsAutoApproval).toBe(false)
    expect(guardrailCheckListQuerySchema.parse({}).holdsAutoApproval).toBeUndefined()
    expect(guardrailCheckListQuerySchema.parse({ holdsAutoApproval: '' }).holdsAutoApproval).toBeUndefined()
    expect(guardrailCheckListQuerySchema.safeParse({ holdsAutoApproval: 'maybe' }).success).toBe(false)
  })
})
