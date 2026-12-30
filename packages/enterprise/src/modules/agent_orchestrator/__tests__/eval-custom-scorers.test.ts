/** @jest-environment node */
import { z } from 'zod'
import { GET } from '../api/eval-scorers/route'
import {
  describeScorers,
  getScorerDefinition,
  listScorerDefinitions,
  parseScorerConfig,
  registerEvalScorer,
  resetCustomEvalScorersForTests,
  runScorer,
  unregisterEvalScorer,
} from '../lib/eval/registry'
import {
  registerEvalScorer as registerFromSdk,
  resetCustomEvalScorersForTests as resetFromSdk,
  resolvePathAll,
  SKIP_REASON,
  skipped,
  unregisterEvalScorer as unregisterFromSdk,
  type ScorerDefinition,
  type ScorerRunView,
} from '../lib/sdk/evalScorers'
import { registerEvalScorer as registerFromDefineAgent } from '../lib/sdk/defineAgent'
import type { Json } from '../lib/eval/types'

function runView(overrides: Partial<ScorerRunView> = {}): ScorerRunView {
  return {
    input: null,
    output: null,
    resultKind: 'research',
    agentType: null,
    confidence: 0.9,
    status: 'completed',
    latencyMs: 100,
    costMinor: 1,
    inputTokens: 10,
    outputTokens: 5,
    toolCalls: [],
    stepCount: 0,
    disposition: null,
    guardrailChecks: [],
    ...overrides,
  }
}

describe('list_recall scorer', () => {
  it('matches objects by keyField order-insensitively with nested paths and case sensitivity', () => {
    const actualOutput = {
      findings: [
        { clauseId: 'CL-200', severity: 'low', meta: { tag: 'B' } },
        { clauseId: 'CL-100', severity: 'high', meta: { tag: 'A' } },
        { clauseId: 'CL-300', severity: 'medium', meta: { tag: 'C' } },
      ],
    }
    const expected = {
      findings: [
        { clauseId: 'cl-100', meta: { tag: 'a' } },
        { clauseId: 'cl-200', meta: { tag: 'b' } },
      ],
    }

    const caseSensitive = runScorer('list_recall', runView({ output: actualOutput }), expected, {
      path: 'findings',
      keyField: 'clauseId',
    })
    expect(caseSensitive).toMatchObject({
      passed: false,
      score: 0,
      evidence: { recall: 0, minRecall: 1, matched: 0, total: 2 },
    })

    const caseInsensitive = runScorer('list_recall', runView({ output: actualOutput }), expected, {
      path: 'findings',
      keyField: 'clauseId',
      caseInsensitive: true,
    })
    expect(caseInsensitive).toMatchObject({
      passed: true,
      score: 1,
      evidence: { recall: 1, minRecall: 1, matched: 2, total: 2, missing: [] },
    })

    const nestedKey = runScorer('list_recall', runView({ output: actualOutput }), expected, {
      path: 'findings',
      keyField: 'meta.tag',
      caseInsensitive: true,
    })
    expect(nestedKey).toMatchObject({ passed: true, score: 1 })
  })

  it('does not false-positive when keyField is missing on both actual and expected items', () => {
    const actualOutput = { findings: [{ clauseId: 'CL-1' }, { clauseId: 'CL-2' }] }
    const expected = { findings: [{ clauseId: 'CL-99' }] }
    const verdict = runScorer('list_recall', runView({ output: actualOutput }), expected, {
      path: 'findings',
      keyField: 'clause_id',
    })
    expect(verdict).toMatchObject({
      passed: false,
      score: 0,
      evidence: { recall: 0, matched: 0, total: 1, missing: [{ clauseId: 'CL-99' }] },
    })
  })

  it('matches plain objects via subset match when keyField is omitted', () => {
    const actualOutput = {
      items: [
        { id: '2', category: 'tax', confidence: 0.91, extra: 'ignored' },
        { id: '1', category: 'legal', confidence: 0.88, extra: 'also ignored' },
      ],
    }
    const expected = {
      items: [
        { id: '1', category: 'legal' },
        { id: '2', category: 'tax' },
      ],
    }

    expect(runScorer('list_recall', runView({ output: actualOutput }), expected, { path: 'items' })).toMatchObject({
      passed: true,
      score: 1,
      evidence: { recall: 1, matched: 2, total: 2, missing: [] },
    })

    const partial = runScorer(
      'list_recall',
      runView({ output: actualOutput }),
      { items: [{ id: '1', category: 'legal' }, { id: '2', category: 'finance' }] },
      { path: 'items', minRecall: 0.5 },
    )
    expect(partial).toMatchObject({
      passed: true,
      score: 0.5,
      evidence: {
        recall: 0.5,
        minRecall: 0.5,
        matched: 1,
        total: 2,
        missing: [{ id: '2', category: 'finance' }],
      },
    })
  })

  it('matches primitives with order-insensitivity, caseInsensitive, and minRecall threshold', () => {
    const verdictPass = runScorer('list_recall', runView({ output: ['Beta', 'Alpha', 'Gamma'] }), null, {
      source: 'config',
      value: '["alpha","beta"]',
      caseInsensitive: true,
    })
    expect(verdictPass).toMatchObject({ passed: true, score: 1, evidence: { matched: 2, total: 2, missing: [] } })

    const verdictThresholdPass = runScorer('list_recall', runView({ output: [1, 3] }), null, {
      source: 'config',
      value: '[1,2,3,4]',
      minRecall: 0.5,
    })
    expect(verdictThresholdPass).toMatchObject({
      passed: true,
      score: 0.5,
      evidence: { recall: 0.5, minRecall: 0.5, matched: 2, total: 4, missing: [2, 4] },
    })

    const verdictThresholdFail = runScorer('list_recall', runView({ output: [1] }), null, {
      source: 'config',
      value: '[1,2,3,4]',
      minRecall: 0.5,
    })
    expect(verdictThresholdFail).toMatchObject({
      passed: false,
      score: 0.25,
      evidence: { recall: 0.25, minRecall: 0.5, matched: 1, total: 4, missing: [2, 3, 4] },
    })
  })

  it('supports wildcard paths against both config and expected sources', () => {
    const output = {
      findings: [{ clauseId: 'CL-2' }, { clauseId: 'CL-1' }],
    }
    expect(
      runScorer('list_recall', runView({ output }), null, {
        source: 'config',
        path: 'findings[*].clauseId',
        value: '["CL-1","CL-2"]',
      }),
    ).toMatchObject({ passed: true, score: 1 })

    expect(
      runScorer(
        'list_recall',
        runView({ output }),
        { findings: [{ clauseId: 'CL-1' }, { clauseId: 'CL-2' }, { clauseId: 'CL-3' }] },
        { source: 'expected', path: 'findings[*].clauseId', minRecall: 0.6 },
      ),
    ).toMatchObject({
      passed: true,
      score: 2 / 3,
      evidence: { matched: 2, total: 3, missing: ['CL-3'] },
    })
  })

  it('caps missing items evidence at 25 and reports missingOmitted', () => {
    const expectedList = Array.from({ length: 30 }, (_, index) => `ITEM-${index}`)
    const result = runScorer('list_recall', runView({ output: [] }), null, {
      source: 'config',
      value: JSON.stringify(expectedList),
    })
    expect(result.passed).toBe(false)
    expect(result.score).toBe(0)
    const evidence = result.evidence as { missing: Json[]; missingOmitted?: number }
    expect(evidence.missing).toHaveLength(25)
    expect(evidence.missingOmitted).toBe(5)
  })

  it('passes empty expected lists, handles negate centrally, and skips on invalid/missing inputs', () => {
    expect(
      runScorer('list_recall', runView({ output: ['anything'] }), null, {
        source: 'config',
        value: '[]',
      }),
    ).toMatchObject({ passed: true, score: 1, evidence: { recall: 1, matched: 0, total: 0, missing: [] } })

    expect(
      runScorer('list_recall', runView({ output: ['a'] }), null, {
        source: 'config',
        value: '["a","b"]',
        minRecall: 0.8,
        negate: true,
      }),
    ).toMatchObject({ passed: true, score: 0.5 })

    expect(
      runScorer('list_recall', runView({ output: ['a'] }), null, { source: 'expected' }).evidence,
    ).toMatchObject({ reason: SKIP_REASON.noExpected })

    expect(
      runScorer('list_recall', runView({ output: ['a'] }), null, { source: 'config' }).evidence,
    ).toMatchObject({ reason: SKIP_REASON.invalidConfig })

    expect(
      runScorer('list_recall', runView({ output: ['a'] }), null, { source: 'config', value: '{bad' }).evidence,
    ).toMatchObject({ reason: SKIP_REASON.invalidConfig })

    expect(
      runScorer('list_recall', runView({ output: ['a'] }), null, { source: 'config', value: '{"not":"array"}' })
        .evidence,
    ).toMatchObject({ reason: SKIP_REASON.invalidConfig })

    expect(
      runScorer('list_recall', runView({ output: ['a'] }), { items: 'not-an-array' }, {
        source: 'expected',
        path: 'items',
      }).evidence,
    ).toMatchObject({ reason: SKIP_REASON.invalidConfig })
  })
})

describe('input_quote_match scorer', () => {
  it('verifies wildcard quotes against run.input with whitespace and case normalization', () => {
    const input = {
      contractText: 'Section 4:\n  Either party may   terminate with "30 days"\n  prior written notice.',
      metadata: { title: 'Master Services Agreement' },
    }
    const output = {
      findings: [
        { quote: 'either party may terminate with "30 days" prior written notice.' },
        { quote: 'master services agreement' },
      ],
    }

    const result = runScorer('input_quote_match', runView({ input, output }), null, {
      path: 'findings[*].quote',
    })
    expect(result).toMatchObject({
      passed: true,
      score: 1,
      evidence: { matched: 2, total: 2, ratio: 1, minMatchRatio: 1, missingQuotes: [] },
    })

    const strictWhitespace = runScorer('input_quote_match', runView({ input, output }), null, {
      path: 'findings[*].quote',
      normalizeWhitespace: false,
    })
    expect(strictWhitespace).toMatchObject({
      passed: false,
      score: 0.5,
      evidence: {
        matched: 1,
        total: 2,
        missingQuotes: ['either party may terminate with "30 days" prior written notice.'],
      },
    })

    const strictCase = runScorer('input_quote_match', runView({ input, output }), null, {
      path: 'findings[*].quote',
      caseInsensitive: false,
    })
    expect(strictCase).toMatchObject({ passed: false, score: 0 })
  })

  it('supports single string path, string array path, and inputPath narrowing', () => {
    const input = {
      primary: 'Alpha clause governs liability.',
      secondary: 'Beta clause governs indemnity.',
    }

    expect(
      runScorer('input_quote_match', runView({ input, output: { singleQuote: 'governs liability' } }), null, {
        path: 'singleQuote',
        inputPath: 'primary',
      }),
    ).toMatchObject({ passed: true, score: 1 })

    expect(
      runScorer('input_quote_match', runView({ input, output: { singleQuote: 'governs indemnity' } }), null, {
        path: 'singleQuote',
        inputPath: 'primary',
      }),
    ).toMatchObject({
      passed: false,
      score: 0,
      evidence: { missingQuotes: ['governs indemnity'] },
    })

    expect(
      runScorer(
        'input_quote_match',
        runView({ input, output: { quotes: ['Alpha clause', 'Beta clause', 'Hallucinated clause'] } }),
        null,
        { path: 'quotes', minMatchRatio: 0.6 },
      ),
    ).toMatchObject({
      passed: true,
      score: 2 / 3,
      evidence: { matched: 2, total: 3, missingQuotes: ['Hallucinated clause'] },
    })
  })

  it('matches quotes spanning adjacent string fields without JSON-escaping artifacts', () => {
    const input = {
      paragraphs: ['Line "one"\ncontinues', 'and line "two" ends'],
    }
    const output = {
      quote: 'Line "one" continues and line "two" ends',
    }
    expect(
      runScorer('input_quote_match', runView({ input, output }), null, { path: 'quote' }),
    ).toMatchObject({ passed: true, score: 1 })
  })

  it('handles allowEmpty, null input skip, negate, and caps missingQuotes at 25', () => {
    expect(
      runScorer('input_quote_match', runView({ input: null, output: { quote: 'abc' } }), null, { path: 'quote' }),
    ).toMatchObject({ passed: null, score: null, evidence: { reason: SKIP_REASON.notApplicable, detail: { reason: 'no_input' } } })

    expect(
      runScorer('input_quote_match', runView({ input: 'source text', output: { findings: [] } }), null, {
        path: 'findings[*].quote',
      }),
    ).toMatchObject({
      passed: null,
      score: null,
      evidence: { reason: SKIP_REASON.notApplicable, detail: { reason: 'no_quotes_found' } },
    })

    expect(
      runScorer('input_quote_match', runView({ input: 'source text', output: { findings: [] } }), null, {
        path: 'findings[*].quote',
        allowEmpty: true,
      }),
    ).toMatchObject({ passed: true, score: 1, evidence: { matched: 0, total: 0, ratio: 1, missingQuotes: [] } })

    expect(
      runScorer('input_quote_match', runView({ input: 'source text', output: { quote: 'source' } }), null, {
        path: 'quote',
        negate: true,
      }),
    ).toMatchObject({ passed: false, score: 0 })

    const manyMissing = Array.from({ length: 28 }, (_, index) => `missing-quote-${index}`)
    const capped = runScorer('input_quote_match', runView({ input: 'unrelated', output: { quotes: manyMissing } }), null, {
      path: 'quotes',
    })
    const evidence = capped.evidence as { missingQuotes: Json[]; missingOmitted?: number }
    expect(capped.passed).toBe(false)
    expect(evidence.missingQuotes).toHaveLength(25)
    expect(evidence.missingOmitted).toBe(3)
  })
})

describe('custom eval scorer registry API', () => {
  afterEach(() => {
    resetCustomEvalScorersForTests()
  })

  function makeCustomScorer(overrides: Partial<ScorerDefinition<{ minItems: number; negate?: boolean }>> = {}) {
    return {
      scorerKey: 'contracts.min_findings',
      labelKey: 'contracts.eval.min_findings',
      group: 'structured' as const,
      kind: 'deterministic' as const,
      configSchema: z.object({
        minItems: z.number().int().min(1).default(1),
        negate: z.boolean().optional(),
      }),
      fields: [
        {
          name: 'minItems' as const,
          kind: 'number' as const,
          labelKey: 'contracts.eval.min_findings.minItems',
          min: 1,
          default: 1,
        },
      ],
      needsExpected: () => false,
      score: (run: ScorerRunView, _expected: Json | null, config: { minItems: number }) => {
        const count = resolvePathAll(run.output, 'findings[*]').length
        const passed = count >= config.minItems
        return { passed, score: passed ? 1 : 0, evidence: { count, minItems: config.minItems } }
      },
      ...overrides,
    }
  }

  it('re-exports registration helpers from SDK modules', () => {
    expect(registerFromSdk).toBe(registerEvalScorer)
    expect(unregisterFromSdk).toBe(unregisterEvalScorer)
    expect(resetFromSdk).toBe(resetCustomEvalScorersForTests)
    expect(registerFromDefineAgent).toBe(registerEvalScorer)
  })

  it('validates custom scorer keys, kind, collisions, and required fields', () => {
    for (const badKey of ['', 'no_dot', 'Upper.case', '1mod.name', 'mod.', '.name', 'a.' + 'x'.repeat(100)]) {
      expect(() => registerEvalScorer(makeCustomScorer({ scorerKey: badKey }))).toThrow(/invalid eval scorer key/i)
    }

    expect(() => registerEvalScorer(makeCustomScorer({ scorerKey: 'contains' }))).toThrow(/collides with a built-in/i)
    expect(() => registerEvalScorer(makeCustomScorer({ scorerKey: 'list_recall' }))).toThrow(/collides with a built-in/i)
    expect(() => registerEvalScorer(makeCustomScorer({ scorerKey: 'input_quote_match' }))).toThrow(
      /collides with a built-in/i,
    )

    expect(() =>
      registerEvalScorer(makeCustomScorer({ kind: 'llm_judge' as unknown as 'deterministic' })),
    ).toThrow(/kind "deterministic"/i)

    expect(() =>
      registerEvalScorer(makeCustomScorer({ score: undefined as unknown as ScorerDefinition<{ minItems: number }>['score'] })),
    ).toThrow(/score function/i)

    expect(() =>
      registerEvalScorer(
        makeCustomScorer({
          configSchema: null as unknown as ScorerDefinition<{ minItems: number }>['configSchema'],
        }),
      ),
    ).toThrow(/configSchema/i)

    registerEvalScorer(makeCustomScorer())
    expect(() => registerEvalScorer(makeCustomScorer())).toThrow(/duplicate eval scorer/i)
  })

  it('executes custom scorers via runScorer with config validation, needsExpected, and central negate', () => {
    registerEvalScorer(makeCustomScorer())
    expect(getScorerDefinition('contracts.min_findings')).toBeDefined()
    expect(listScorerDefinitions()).toHaveLength(26)

    expect(parseScorerConfig('contracts.min_findings', { minItems: 0 }).ok).toBe(false)
    expect(parseScorerConfig('contracts.min_findings', { minItems: 2 })).toEqual({ ok: true, config: { minItems: 2 } })

    const pass = runScorer('contracts.min_findings', runView({ output: { findings: [{}, {}] } }), null, { minItems: 2 })
    expect(pass).toMatchObject({ passed: true, score: 1, evidence: { count: 2, minItems: 2 } })

    const negated = runScorer('contracts.min_findings', runView({ output: { findings: [{}, {}] } }), null, {
      minItems: 2,
      negate: true,
    })
    expect(negated).toMatchObject({ passed: false, score: 0 })

    registerEvalScorer(
      makeCustomScorer({
        scorerKey: 'contracts.needs_expected_check',
        needsExpected: () => true,
        score: (_run, expected) => (expected === null ? skipped(SKIP_REASON.noExpected) : { passed: true, score: 1 }),
      }),
    )
    expect(runScorer('contracts.needs_expected_check', runView(), null, {}).evidence).toMatchObject({
      reason: SKIP_REASON.noExpected,
    })
    expect(runScorer('contracts.needs_expected_check', runView(), { ok: true }, {}).passed).toBe(true)

    expect(unregisterEvalScorer('contracts.min_findings')).toBe(true)
    expect(unregisterEvalScorer('contracts.min_findings')).toBe(false)
    expect(unregisterEvalScorer('contains')).toBe(false)
    expect(getScorerDefinition('contains')).toBeDefined()
  })

  it('surfaces newly registered custom scorers dynamically in describeScorers() and GET /eval-scorers', async () => {
    const beforeResponse = await GET(new Request('http://localhost/api/agent_orchestrator/eval-scorers'))
    const beforeBody = (await beforeResponse.json()) as { scorers: Array<{ scorerKey: string }> }
    expect(beforeBody.scorers.some((entry) => entry.scorerKey === 'contracts.min_findings')).toBe(false)

    registerEvalScorer(makeCustomScorer())
    expect(describeScorers().some((entry) => entry.scorerKey === 'contracts.min_findings')).toBe(true)

    const afterResponse = await GET(new Request('http://localhost/api/agent_orchestrator/eval-scorers'))
    const afterBody = (await afterResponse.json()) as { scorers: Array<{ scorerKey: string; fields: unknown[] }> }
    const customEntry = afterBody.scorers.find((entry) => entry.scorerKey === 'contracts.min_findings')
    expect(customEntry).toMatchObject({
      scorerKey: 'contracts.min_findings',
      labelKey: 'contracts.eval.min_findings',
      group: 'structured',
      kind: 'deterministic',
    })
    expect(customEntry?.fields).toHaveLength(1)

    unregisterEvalScorer('contracts.min_findings')
    const removedResponse = await GET(new Request('http://localhost/api/agent_orchestrator/eval-scorers'))
    const removedBody = (await removedResponse.json()) as { scorers: Array<{ scorerKey: string }> }
    expect(removedBody.scorers.some((entry) => entry.scorerKey === 'contracts.min_findings')).toBe(false)
  })

  it('list_recall skips with invalidConfig when source is expected with a wildcard path missing or non-array in expected, while passing on genuine empty array', () => {
    const missing = runScorer(
      'list_recall',
      runView({ output: { findings: [] } }),
      { other: [] },
      { source: 'expected', path: 'findings[*].clauseId' },
    )
    expect(missing.passed).toBeNull()
    expect(missing.evidence).toMatchObject({ reason: SKIP_REASON.invalidConfig })

    const nonArray = runScorer(
      'list_recall',
      runView({ output: { findings: [] } }),
      { findings: 'not-an-array' },
      { source: 'expected', path: 'findings[*].clauseId' },
    )
    expect(nonArray.passed).toBeNull()
    expect(nonArray.evidence).toMatchObject({ reason: SKIP_REASON.invalidConfig })

    const genuineEmpty = runScorer(
      'list_recall',
      runView({ output: { findings: [] } }),
      { findings: [] },
      { source: 'expected', path: 'findings[*].clauseId' },
    )
    expect(genuineEmpty).toMatchObject({ passed: true, score: 1 })
  })
})
