import {
  describeScorers,
  getScorerDefinition,
  listScorerDefinitions,
  parseScorerConfig,
  resolveScorerKey,
  runScorer,
} from '../lib/eval/registry'
import type { ScorerRunView } from '../lib/eval/types'

function runView(overrides: Partial<ScorerRunView> = {}): ScorerRunView {
  return {
    input: null,
    output: { answer: 'ok' },
    resultKind: 'research',
    confidence: 0.9,
    status: 'completed',
    latencyMs: 1000,
    costMinor: 10,
    inputTokens: 100,
    outputTokens: 50,
    toolCalls: [],
    stepCount: 0,
    disposition: null,
    guardrailChecks: [],
    ...overrides,
  }
}

describe('scorer registry — catalog', () => {
  it('registers 25 definitions: 24 deterministic + 1 judge', () => {
    const definitions = listScorerDefinitions()
    expect(definitions).toHaveLength(25)
    expect(definitions.filter((definition) => definition.kind === 'deterministic')).toHaveLength(24)
    expect(definitions.filter((definition) => definition.kind === 'llm_judge')).toHaveLength(1)
  })

  it('registers list_recall and input_quote_match with expected metadata and invariants', () => {
    const listRecall = getScorerDefinition('list_recall')
    expect(listRecall?.group).toBe('structured')
    expect(listRecall?.kind).toBe('deterministic')
    expect(listRecall?.fields.map((field) => field.name)).toEqual([
      'source',
      'value',
      'path',
      'keyField',
      'caseInsensitive',
      'minRecall',
    ])

    const quoteMatch = getScorerDefinition('input_quote_match')
    expect(quoteMatch?.group).toBe('text')
    expect(quoteMatch?.kind).toBe('deterministic')
    expect(quoteMatch?.fields.map((field) => field.name)).toEqual([
      'path',
      'inputPath',
      'normalizeWhitespace',
      'caseInsensitive',
      'minMatchRatio',
      'allowEmpty',
    ])
  })

  it('exposes unique scorer keys and a fields array on every definition', () => {
    const definitions = listScorerDefinitions()
    const keys = definitions.map((definition) => definition.scorerKey)
    expect(new Set(keys).size).toBe(keys.length)
    for (const definition of definitions) {
      expect(Array.isArray(definition.fields)).toBe(true)
      expect(typeof definition.needsExpected).toBe('function')
    }
  })

  it('projects one serializable descriptor per registered scorer', () => {
    const described = describeScorers()
    // Descriptors cross the network to the browser: no functions, no zod schemas.
    expect(JSON.parse(JSON.stringify(described))).toEqual(described)
    expect(described.map((entry) => entry.scorerKey)).toEqual(listScorerDefinitions().map((definition) => definition.scorerKey))
    expect(described.find((entry) => entry.scorerKey === 'min_confidence')).toBeUndefined()
  })

  it('resolves llm_judge as a first-class member so the form can render it', () => {
    const judge = getScorerDefinition('llm_judge')
    expect(judge?.group).toBe('judge')
    expect(judge?.fields.map((field) => field.name)).toContain('promptTemplate')
  })
})

describe('scorer registry — key resolution', () => {
  it('reads the scorer_key column', () => {
    expect(resolveScorerKey({ scorerKey: 'no_pii' })).toBe('no_pii')
  })

  it('no longer resolves the retired min_confidence alias', () => {
    expect(getScorerDefinition('min_confidence')).toBeUndefined()
    expect(runScorer('min_confidence', runView(), null, {}).evidence).toMatchObject({ reason: 'unknown_scorer' })
  })
})

describe('scorer registry — skipped verdicts never fail a gate', () => {
  it('skips instead of failing on an unknown scorer', () => {
    const verdict = runScorer('does_not_exist', runView(), null, {})
    expect(verdict.passed).toBeNull()
    expect(verdict.score).toBeNull()
    expect(verdict.evidence).toMatchObject({ reason: 'unknown_scorer' })
  })

  // Only for scorers with no pre-registry behaviour to preserve. A scorer that
  // USED to evaluate a given config must keep evaluating it — see the
  // gate-fails-open regression below.
  it('skips instead of failing on an unusable config for a new scorer', () => {
    const verdict = runScorer('regex', runView(), null, {})
    expect(verdict.passed).toBeNull()
    expect(verdict.evidence).toMatchObject({ reason: 'invalid_config' })
  })

  it('skips a comparison scorer when the case has no expected value', () => {
    const verdict = runScorer('json_match', runView(), null, { source: 'expected' })
    expect(verdict.passed).toBeNull()
    expect(verdict.evidence).toMatchObject({ reason: 'no_expected' })
  })

  it('holds the invariant score === null ⟺ passed === null across every scorer', () => {
    for (const definition of listScorerDefinitions()) {
      const verdict = runScorer(definition.scorerKey, runView(), null, {})
      expect(verdict.score === null).toBe(verdict.passed === null)
    }
  })
})

describe('registry regression — Phase 1 must not move an online verdict', () => {
  it('confidence_threshold FAILS closed on null confidence for proposal and null resultKind, and SKIPS for research and artifact (G24-B)', () => {
    for (const resultKind of ['proposal', null] as const) {
      const failed = runScorer('confidence_threshold', runView({ resultKind, confidence: null }), null, {
        threshold: 0.5,
      })
      expect(failed.passed).toBe(false)
      expect(failed.score).toBe(0)
    }

    for (const resultKind of ['research', 'artifact'] as const) {
      const skippedVerdict = runScorer('confidence_threshold', runView({ resultKind, confidence: null }), null, {
        threshold: 0.5,
      })
      expect(skippedVerdict.passed).toBeNull()
      expect(skippedVerdict.score).toBeNull()
      expect(skippedVerdict.evidence).toMatchObject({ reason: 'not_applicable' })
    }

    expect(
      runScorer('confidence_threshold', runView({ resultKind: 'research', confidence: 0.8 }), null, { threshold: 0.5 })
        .passed,
    ).toBe(true)
    expect(
      runScorer('confidence_threshold', runView({ resultKind: 'research', confidence: 0.3 }), null, { threshold: 0.5 })
        .passed,
    ).toBe(false)
  })

  // MANDATED FIXTURE (a): required_keys is not folded into json_match precisely
  // because the online plane has no expected value at all.
  it('required_keys still scores with no expected value present', () => {
    const verdict = runScorer('required_keys', runView({ output: { a: 1 } }), null, { requiredKeys: ['a', 'b'] })
    expect(verdict.passed).toBe(false)
    expect(verdict.score).toBe(0.5)
    expect(verdict.evidence).toMatchObject({ missing: ['b'] })
  })

  it.each([
    ['output_present', { output: {} }, false],
    ['output_present', { output: { a: 1 } }, true],
    ['no_pii', { output: { note: 'reach me at a@b.co' } }, false],
    ['no_pii', { output: { note: 'nothing personal' } }, true],
  ] as const)('%s reproduces its pre-registry verdict', (scorerKey, overrides, expected) => {
    expect(runScorer(scorerKey, runView(overrides), null, {}).passed).toBe(expected)
  })

  it('validates the threshold with one strict schema at write and evaluation time', () => {
    expect(parseScorerConfig('confidence_threshold', { threshold: 85 }).ok).toBe(false)
    expect(parseScorerConfig('confidence_threshold', { threshold: '0.7' }).ok).toBe(false)
    expect(parseScorerConfig('confidence_threshold', {})).toEqual({ ok: true, config: { threshold: 0.5, direction: 'gte' } })
    expect(runScorer('confidence_threshold', runView({ confidence: 0.9 }), null, { threshold: 85 }).evidence).toMatchObject({
      reason: 'invalid_config',
    })
  })

  it('tolerates a malformed requiredKeys instead of skipping', () => {
    const verdict = runScorer('required_keys', runView({ output: { a: 1 } }), null, { requiredKeys: 'not-an-array' })
    expect(verdict.passed).toBe(true)
    expect(verdict.score).toBe(1)
  })

})

describe('scorer registry — new catalog behaviour', () => {
  it('negate flips a verdict centrally', () => {
    const plain = runScorer('output_present', runView({ output: { a: 1 } }), null, {})
    const negated = runScorer('output_present', runView({ output: { a: 1 } }), null, { negate: true })
    expect(plain.passed).toBe(true)
    expect(negated.passed).toBe(false)
    expect(negated.score).toBe(1 - (plain.score as number))
  })

  it('never flips a skipped verdict', () => {
    const verdict = runScorer('json_match', runView(), null, { source: 'expected', negate: true })
    expect(verdict.passed).toBeNull()
  })

  it('scores a diverging subtree by its leaves, not as a single mismatch', () => {
    const verdict = runScorer('json_match', runView({ output: { a: 5 } }), { a: { x: 1, y: 2, z: 3 } }, {})
    expect(verdict.passed).toBe(false)
    expect(verdict.score).toBe(0)
  })

  it('does not traverse the prototype chain from a config path', () => {
    const verdict = runScorer('json_path_compare', runView({ output: { a: 1 } }), null, {
      path: '__proto__.constructor',
      operator: 'eq',
      value: 'x',
    })
    expect(verdict.passed).toBe(false)
  })

  it('never lets a blank sequence step match every tool', () => {
    const view = runView({ toolCalls: [{ toolName: 'search', args: null, status: 'ok', sequence: 0 }], stepCount: 1 })
    // Rejected by the schema before it can reach the matcher; the matcher itself
    // also returns false for an empty pattern, so neither layer can pass it.
    expect(runScorer('tool_sequence', view, null, { steps: [''] }).passed).toBeNull()
    expect(runScorer('tool_sequence', view, null, { steps: ['search', ''] }).passed).toBeNull()
  })

  it('json_match defaults to subset so extra output fields are tolerated', () => {
    const verdict = runScorer('json_match', runView({ output: { a: 1, extra: true } }), { a: 1 }, {})
    expect(verdict.passed).toBe(true)
  })

  it('json_match exact mode rejects extra fields', () => {
    const verdict = runScorer('json_match', runView({ output: { a: 1, extra: true } }), { a: 1 }, { mode: 'exact' })
    expect(verdict.passed).toBe(false)
  })

  it('json_match evidence carries expected vs actual per diverging path', () => {
    const verdict = runScorer(
      'json_match',
      runView({ output: { legalForm: 'GmbH', amlStatus: null } }),
      { legalForm: 'sp. z o.o.', amlStatus: 'cleared' },
      {},
    )
    expect(verdict.passed).toBe(false)
    expect(verdict.evidence).toMatchObject({
      mismatches: ['legalForm', 'amlStatus'],
      diff: [
        { path: 'legalForm', expected: 'sp. z o.o.', actual: 'GmbH' },
        { path: 'amlStatus', expected: 'cleared', actual: null },
      ],
    })
  })

  it('json_match exact mode reports both sides, not just "values differ"', () => {
    const verdict = runScorer('json_match', runView({ output: { a: 2 } }), { a: 1 }, { mode: 'exact' })
    expect(verdict.evidence).toMatchObject({ expected: { a: 1 }, actual: { a: 2 } })
  })

  it('truncates an oversized mismatch value instead of storing it whole', () => {
    const long = 'x'.repeat(500)
    const verdict = runScorer('json_match', runView({ output: { note: long } }), { note: 'short' }, {})
    const diff = (verdict.evidence as { diff: Array<{ actual: string }> }).diff
    expect(diff[0].actual.length).toBeLessThan(long.length)
    expect(diff[0].actual.endsWith('…')).toBe(true)
  })

  it('compares against a fixed config value on the online plane', () => {
    const verdict = runScorer('contains', runView({ output: 'hello world' }), null, {
      source: 'config',
      value: 'world',
    })
    expect(verdict.passed).toBe(true)
  })

  it('latency uses an explicit direction rather than an implied maximum', () => {
    expect(runScorer('latency', runView({ latencyMs: 500 }), null, { threshold: 1000 }).passed).toBe(true)
    expect(runScorer('latency', runView({ latencyMs: 5000 }), null, { threshold: 1000 }).passed).toBe(false)
    expect(runScorer('latency', runView({ latencyMs: 5000 }), null, { threshold: 1000, direction: 'gte' }).passed).toBe(true)
  })

  it('scores tool trajectories', () => {
    const view = runView({
      toolCalls: [
        { toolName: 'search_products', args: { q: 'shoes' }, status: 'ok', sequence: 0 },
        { toolName: 'get_product', args: { id: '1' }, status: 'ok', sequence: 1 },
      ],
      stepCount: 2,
    })
    expect(runScorer('tool_used', view, null, { name: 'get_product' }).passed).toBe(true)
    expect(runScorer('tool_used', view, null, { pattern: 'search*' }).passed).toBe(true)
    expect(runScorer('tool_used', view, null, { name: 'delete_product' }).passed).toBe(false)
    expect(runScorer('tool_sequence', view, null, { steps: ['search_products', 'get_product'] }).passed).toBe(true)
    expect(runScorer('tool_sequence', view, null, { steps: ['get_product', 'search_products'] }).passed).toBe(false)
    expect(runScorer('tool_args_match', view, null, { name: 'search_products', args: '{"q":"shoes"}' }).passed).toBe(true)
  })

  it('asserts escalation to a human, and skips when there is no proposal', () => {
    const escalated = runView({ disposition: 'user_task' })
    expect(runScorer('disposition_equals', escalated, null, { expected: 'user_task' }).passed).toBe(true)
    expect(runScorer('disposition_equals', escalated, null, { expected: 'auto_approved' }).passed).toBe(false)
    expect(runScorer('disposition_equals', runView(), null, { expected: 'user_task' }).passed).toBeNull()
  })
})

describe('review regressions — fail-open and scoring accuracy', () => {
  // required_keys' schema was `z.array(z.string()).catch([])`. One non-string
  // element failed the WHOLE array, `.catch` substituted an empty list, and an
  // empty list passes vacuously — so a stored gate silently flipped fail → pass.
  it('keeps a stored gate FAILING when requiredKeys holds a non-string element', () => {
    const verdict = runScorer('required_keys', runView({ output: { status: 'ok' } }), null, {
      requiredKeys: ['status', 1],
    })
    expect(verdict.passed).toBe(false)
    expect(verdict.evidence).toMatchObject({ missing: ['1'] })
  })

  // The denominator was the TARGET's leaf count while the numerator counted
  // comparisons, and `walk` treats an array as one unit — so a total mismatch of a
  // 10-element array scored 0.9.
  it('scores a totally mismatched array as 0, not near-perfect', () => {
    const verdict = runScorer(
      'json_match',
      runView({ output: { items: [] } }),
      { items: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] },
      {},
    )
    expect(verdict.passed).toBe(false)
    expect(verdict.score).toBe(0)
  })

  it('excludes ignored paths from the score denominator', () => {
    const verdict = runScorer('json_match', runView({ output: { a: 9, b: 2 } }), { a: 1, b: 2 }, { ignore: ['b'] })
    // Only `a` was compared, and it mismatched.
    expect(verdict.score).toBe(0)
  })

  it('rejects a structurally broken judge rubric', () => {
    const broken = { promptTemplate: '', scoring: { kind: 'choice', choices: [] } }
    expect(parseScorerConfig('llm_judge', broken).ok).toBe(false)
    expect(parseScorerConfig('llm_judge', {}).ok).toBe(false)
    expect(parseScorerConfig('llm_judge', { rubric: 'Rate helpfulness.' }).ok).toBe(true)
  })
})
