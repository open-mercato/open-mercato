import { mapRun } from '../components/types'
import { GEN_AI_ATTRIBUTES } from '../lib/trace/genAiAttributes'
import {
  reasoningOutputRelation,
  resolveRunReasoningTokens,
  resolveRunReasoningTokensFromSpans,
} from '../lib/trace/runReasoningTokens'

const runBase = {
  id: '11111111-1111-4111-8111-111111111111',
  agent_id: 'agent_orchestrator.test',
  status: 'ok',
  runtime: 'native',
  created_at: '2026-12-14T10:00:00.000Z',
  input_tokens: 1200,
  output_tokens: 800,
}

describe('mapRun reasoningTokens mapping', () => {
  it('reads snake_case usage_detail.reasoning from list rows', () => {
    const run = mapRun({ ...runBase, usage_detail: { output: 500, reasoning: 300 } })
    expect(run?.reasoningTokens).toBe(300)
  })

  it('reads camelCase usageDetail.reasoning from serialized entity detail rows', () => {
    const run = mapRun({ ...runBase, usageDetail: { output: 500, reasoning: 275 } })
    expect(run?.reasoningTokens).toBe(275)
  })

  it('preserves explicit zero from usage_detail.reasoning', () => {
    const run = mapRun({ ...runBase, usage_detail: { output: 800, reasoning: 0, estimated: true } })
    expect(run?.reasoningTokens).toBe(0)
  })

  it('returns null when usage_detail or reasoning is absent, null, or invalid', () => {
    expect(mapRun({ ...runBase })?.reasoningTokens).toBeNull()
    expect(mapRun({ ...runBase, usage_detail: null })?.reasoningTokens).toBeNull()
    expect(mapRun({ ...runBase, usage_detail: {} })?.reasoningTokens).toBeNull()
    expect(mapRun({ ...runBase, usage_detail: { reasoning: -10 } })?.reasoningTokens).toBeNull()
    expect(mapRun({ ...runBase, usage_detail: { reasoning: 'not-a-number' } })?.reasoningTokens).toBeNull()
  })
})

describe('resolveRunReasoningTokens', () => {
  it('prefers positive run-level usage_detail.reasoning over span totals', () => {
    expect(
      resolveRunReasoningTokens({ reasoningTokens: 300 }, [{ usage: { reasoningTokens: 120 } }]),
    ).toBe(300)
  })

  it('falls back to summing LLM span reasoning tokens when run-level value is null', () => {
    expect(
      resolveRunReasoningTokens({ reasoningTokens: null }, [
        { usage: { reasoningTokens: 180 } },
        { usage: {} },
        { usage: { reasoningTokens: 120 } },
      ]),
    ).toBe(300)
  })

  it('falls back to span reasoning when estimated totals-only usage_detail has reasoning: 0', () => {
    const mapped = mapRun({
      ...runBase,
      usage_detail: { inputUncached: 1200, output: 800, reasoning: 0, estimated: true },
    })!
    expect(mapped.reasoningTokens).toBe(0)
    expect(
      resolveRunReasoningTokens(mapped, [
        { usage: { reasoningTokens: 90 } },
        { usage: { reasoningTokens: 60 } },
      ]),
    ).toBe(150)
  })

  it('returns null instead of 0 when no reasoning tokens were recorded', () => {
    expect(resolveRunReasoningTokens({ reasoningTokens: null })).toBeNull()
    expect(resolveRunReasoningTokens({ reasoningTokens: 0 })).toBeNull()
    expect(resolveRunReasoningTokens({ reasoningTokens: 0 }, [{ usage: { reasoningTokens: 0 } }])).toBeNull()
    expect(resolveRunReasoningTokens({ reasoningTokens: null }, [{ usage: {} }])).toBeNull()
  })
})

describe('resolveRunReasoningTokensFromSpans', () => {
  it('sums reasoning tokens across llm spans only and ignores non-llm spans', () => {
    const result = resolveRunReasoningTokensFromSpans({ reasoningTokens: null }, [
      { kind: 'llm', attributes: { [GEN_AI_ATTRIBUTES.usageReasoningOutputTokens]: 180 } },
      { kind: 'tool', attributes: { [GEN_AI_ATTRIBUTES.usageReasoningOutputTokens]: 999 } },
      { kind: 'llm', attributes: { [GEN_AI_ATTRIBUTES.usageReasoningOutputTokens]: 120 } },
    ])
    expect(result).toBe(300)
  })

  it('prefers positive run-level reasoningTokens without reading spans', () => {
    const result = resolveRunReasoningTokensFromSpans({ reasoningTokens: 450 }, [
      { kind: 'llm', attributes: { [GEN_AI_ATTRIBUTES.usageReasoningOutputTokens]: 10 } },
    ])
    expect(result).toBe(450)
  })
})

describe('reasoningOutputRelation', () => {
  it('classifies native as included, opencode as separate, and others as unknown', () => {
    expect(reasoningOutputRelation('native')).toBe('included')
    expect(reasoningOutputRelation('opencode')).toBe('separate')
    expect(reasoningOutputRelation('external')).toBe('unknown')
    expect(reasoningOutputRelation(null)).toBe('unknown')
    expect(reasoningOutputRelation(undefined)).toBe('unknown')
  })
})
