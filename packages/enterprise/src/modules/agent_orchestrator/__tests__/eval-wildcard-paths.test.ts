import { runScorer } from '../lib/eval/registry'
import { hasWildcardPath, resolvePath, resolvePathAll } from '../lib/eval/registry/shared'
import type { Json, ScorerRunView } from '../lib/eval/types'

function runView(output: Json | null): ScorerRunView {
  return {
    input: null,
    output,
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
  }
}

describe('eval path resolvers — wildcard & safety', () => {
  it('detects valid wildcard paths via hasWildcardPath', () => {
    expect(hasWildcardPath('findings[*].clauseId')).toBe(true)
    expect(hasWildcardPath('matrix[*][*].id')).toBe(true)
    expect(hasWildcardPath('[*].name')).toBe(true)
    expect(hasWildcardPath('[*]')).toBe(true)

    expect(hasWildcardPath('a.b[0].c')).toBe(false)
    expect(hasWildcardPath('findings[0].clauseId')).toBe(false)
    expect(hasWildcardPath('')).toBe(false)
    expect(hasWildcardPath(null)).toBe(false)
    expect(hasWildcardPath(undefined)).toBe(false)
    expect(hasWildcardPath('__proto__[*].x')).toBe(false)
    expect(hasWildcardPath('a[*][bad]')).toBe(false)
  })

  it('preserves fixed-index single-value resolution for resolvePath', () => {
    const data = {
      a: {
        b: [{ c: 'first', flag: false, zero: 0, empty: '' }, { c: 'second' }],
      },
      explicitNull: null,
    }
    expect(resolvePath(data, undefined)).toBe(data)
    expect(resolvePath(data, null)).toBe(data)
    expect(resolvePath(data, '')).toBe(data)
    expect(resolvePath(data, 'a.b[0].c')).toBe('first')
    expect(resolvePath(data, 'a.b[1].c')).toBe('second')
    expect(resolvePath(data, 'a.b[0].flag')).toBe(false)
    expect(resolvePath(data, 'a.b[0].zero')).toBe(0)
    expect(resolvePath(data, 'a.b[0].empty')).toBe('')
    expect(resolvePath(data, 'a.b[5].c')).toBeNull()
    expect(resolvePath(data, 'a.missing')).toBeNull()
    expect(resolvePath(data, 'explicitNull')).toBeNull()
    expect(resolvePath([{ id: 'root-0' }], '[0].id')).toBe('root-0')
  })

  it('traverses single, nested, and leading wildcards with concrete paths', () => {
    const findingsPayload = {
      findings: [
        { clauseId: 'CL-1', quote: 'first quote' },
        { clauseId: 'CL-2', quote: 'second quote' },
      ],
    }
    expect(resolvePathAll(findingsPayload, 'findings[*].clauseId')).toEqual([
      { value: 'CL-1', concretePath: 'findings[0].clauseId' },
      { value: 'CL-2', concretePath: 'findings[1].clauseId' },
    ])
    expect(resolvePath(findingsPayload, 'findings[*].clauseId')).toEqual(['CL-1', 'CL-2'])

    const matrixPayload = {
      matrix: [[{ id: 1 }, { id: 2 }], [], [{ id: 3 }]],
    }
    expect(resolvePathAll(matrixPayload, 'matrix[*][*].id')).toEqual([
      { value: 1, concretePath: 'matrix[0][0].id' },
      { value: 2, concretePath: 'matrix[0][1].id' },
      { value: 3, concretePath: 'matrix[2][0].id' },
    ])
    expect(resolvePath(matrixPayload, 'matrix[*][*].id')).toEqual([1, 2, 3])

    const rootList = [{ name: 'alpha' }, { name: 'beta' }]
    expect(resolvePathAll(rootList, '[*].name')).toEqual([
      { value: 'alpha', concretePath: '[0].name' },
      { value: 'beta', concretePath: '[1].name' },
    ])
    expect(resolvePath(rootList, '[*].name')).toEqual(['alpha', 'beta'])
  })

  it('handles empty arrays, non-array intermediates, missing keys, and explicit null values', () => {
    expect(resolvePathAll({ items: [] }, 'items[*].id')).toEqual([])
    expect(resolvePath({ items: [] }, 'items[*].id')).toEqual([])

    expect(resolvePathAll({ items: 'not-an-array' }, 'items[*].id')).toEqual([])
    expect(resolvePath({ items: 'not-an-array' }, 'items[*].id')).toEqual([])

    expect(resolvePathAll({ items: { id: 1 } }, 'items[*].id')).toEqual([])
    expect(resolvePath({ items: { id: 1 } }, 'items[*].id')).toEqual([])

    const mixed = {
      items: [{ id: 'a' }, { id: null }, {}, { id: 'b' }],
    }
    expect(resolvePathAll(mixed, 'items[*].id')).toEqual([
      { value: 'a', concretePath: 'items[0].id' },
      { value: null, concretePath: 'items[1].id' },
      { value: 'b', concretePath: 'items[3].id' },
    ])
    expect(resolvePath(mixed, 'items[*].id')).toEqual(['a', null, 'b'])
  })

  it('rejects prototype-chain segments and malformed bracket syntax without throwing', () => {
    const data = { items: [{ id: 1 }] }
    const unsafeAndMalformed = [
      '__proto__.polluted',
      'items[*].__proto__',
      '__proto__[*].id',
      'items.constructor.prototype',
      'items[*].constructor',
      'items[*].prototype',
      'items[]',
      'items[-1].id',
      'items[*.id',
      'items*].id',
      'items[foo].id',
      'items.[*].id',
      '.items[*].id',
      'items[*].',
      'items..id',
      'items[0]extra',
    ]

    for (const badPath of unsafeAndMalformed) {
      expect(() => resolvePathAll(data, badPath)).not.toThrow()
      expect(() => resolvePath(data, badPath)).not.toThrow()
      expect(resolvePathAll(data, badPath)).toEqual([])
      expect(resolvePath(data, badPath)).toBeNull()
    }
  })

  it('does not leak inherited Object.prototype properties such as hasOwnProperty', () => {
    const data = { items: [{ id: 1 }] }
    expect(resolvePath(data, 'hasOwnProperty')).toBeNull()
    expect(resolvePathAll(data, 'hasOwnProperty')).toEqual([])
    expect(resolvePath(data, 'items[*].hasOwnProperty')).toEqual([])
    expect(resolvePathAll(data, 'items[*].hasOwnProperty')).toEqual([])
    expect(resolvePath(data, 'toString')).toBeNull()
    expect(resolvePath(data, 'items[*].toString')).toEqual([])
  })
})

describe('eval text scorers — wildcard & fixed-index paths', () => {
  const output = {
    findings: [
      { clauseId: 'CL-101', quote: 'Termination for convenience', tag: 'risk' },
      { clauseId: 'CL-202', quote: 'Indemnity cap applies', tag: 'risk' },
    ],
  }

  it('contains (source: config) passes when any wildcard match contains the target', () => {
    const hit = runScorer('contains', runView(output), null, {
      source: 'config',
      path: 'findings[*].quote',
      value: 'Indemnity',
    })
    expect(hit).toMatchObject({
      passed: true,
      score: 1,
      evidence: { actual: ['Termination for convenience', 'Indemnity cap applies'], target: 'Indemnity' },
    })

    const ciHit = runScorer('contains', runView(output), null, {
      source: 'config',
      path: 'findings[*].quote',
      value: 'indemnity',
      caseInsensitive: true,
    })
    expect(ciHit.passed).toBe(true)

    const miss = runScorer('contains', runView(output), null, {
      source: 'config',
      path: 'findings[*].quote',
      value: 'non-compete',
    })
    expect(miss).toMatchObject({ passed: false, score: 0 })

    const negated = runScorer('contains', runView(output), null, {
      source: 'config',
      path: 'findings[*].quote',
      value: 'non-compete',
      negate: true,
    })
    expect(negated).toMatchObject({ passed: true, score: 1 })

    const empty = runScorer('contains', runView({ findings: [] }), null, {
      source: 'config',
      path: 'findings[*].quote',
      value: 'anything',
    })
    expect(empty).toMatchObject({ passed: false, score: 0, evidence: { actual: [], target: 'anything' } })
  })

  it('equals and starts_with (source: config) require all wildcard matches and emit partial scores', () => {
    const eqAll = runScorer('equals', runView(output), null, {
      source: 'config',
      path: 'findings[*].tag',
      value: 'RISK',
      caseInsensitive: true,
    })
    expect(eqAll).toMatchObject({
      passed: true,
      score: 1,
      evidence: { actual: ['risk', 'risk'], target: 'RISK', matched: 2, total: 2 },
    })

    const eqPartial = runScorer('equals', runView(output), null, {
      source: 'config',
      path: 'findings[*].clauseId',
      value: 'CL-101',
    })
    expect(eqPartial).toMatchObject({
      passed: false,
      score: 0.5,
      evidence: { actual: ['CL-101', 'CL-202'], target: 'CL-101', matched: 1, total: 2 },
    })

    const eqPartialNegated = runScorer('equals', runView(output), null, {
      source: 'config',
      path: 'findings[*].clauseId',
      value: 'CL-101',
      negate: true,
    })
    expect(eqPartialNegated).toMatchObject({ passed: true, score: 0.5 })

    const swAll = runScorer('starts_with', runView(output), null, {
      source: 'config',
      path: 'findings[*].clauseId',
      value: 'cl-',
      caseInsensitive: true,
    })
    expect(swAll).toMatchObject({ passed: true, score: 1, evidence: { matched: 2, total: 2 } })

    const swEmpty = runScorer('starts_with', runView({ findings: [] }), null, {
      source: 'config',
      path: 'findings[*].clauseId',
      value: 'CL-',
    })
    expect(swEmpty).toMatchObject({ passed: false, score: 0, evidence: { actual: [], matched: 0, total: 0 } })
  })

  it('text scorers with source: expected compare wildcard-resolved arrays cleanly', () => {
    const expected = {
      findings: [{ clauseId: 'CL-101' }, { clauseId: 'CL-202' }],
    }
    expect(
      runScorer('equals', runView(output), expected, { source: 'expected', path: 'findings[*].clauseId' }).passed,
    ).toBe(true)
    expect(
      runScorer('equals', runView(output), { findings: [{ clauseId: 'CL-999' }] }, {
        source: 'expected',
        path: 'findings[*].clauseId',
      }).passed,
    ).toBe(false)
  })

  it('preserves fixed-index text scorer behavior', () => {
    expect(
      runScorer('equals', runView(output), null, {
        source: 'config',
        path: 'findings[0].clauseId',
        value: 'CL-101',
      }),
    ).toMatchObject({ passed: true, score: 1, evidence: { actual: 'CL-101', target: 'CL-101' } })
    expect(
      runScorer('starts_with', runView(output), null, {
        source: 'config',
        path: 'findings[1].quote',
        value: 'Indemnity',
      }).passed,
    ).toBe(true)
  })

  it('regex evaluates every wildcard match with partial score, empty fail, and invalid-pattern skip', () => {
    const allMatch = runScorer('regex', runView(output), null, {
      path: 'findings[*].clauseId',
      pattern: '^cl-\\d{3}$',
      caseInsensitive: true,
    })
    expect(allMatch).toMatchObject({
      passed: true,
      score: 1,
      evidence: { pattern: '^cl-\\d{3}$', matched: 2, total: 2 },
    })

    const partialMatch = runScorer('regex', runView(output), null, {
      path: 'findings[*].clauseId',
      pattern: '^CL-1',
    })
    expect(partialMatch).toMatchObject({
      passed: false,
      score: 0.5,
      evidence: { pattern: '^CL-1', matched: 1, total: 2 },
    })

    const empty = runScorer('regex', runView({ findings: [] }), null, {
      path: 'findings[*].clauseId',
      pattern: '^CL-',
    })
    expect(empty).toMatchObject({ passed: false, score: 0, evidence: { pattern: '^CL-', matched: 0, total: 0 } })

    const invalidOnEmpty = runScorer('regex', runView({ findings: [] }), null, {
      path: 'findings[*].clauseId',
      pattern: '[',
    })
    expect(invalidOnEmpty).toMatchObject({ passed: null, score: null, evidence: { reason: 'invalid_config' } })

    const fixedIndex = runScorer('regex', runView(output), null, {
      path: 'findings[0].clauseId',
      pattern: '^CL-101$',
    })
    expect(fixedIndex).toMatchObject({ passed: true, score: 1, evidence: { pattern: '^CL-101$' } })
  })
})

describe('eval structured scorers — wildcard & fixed-index paths', () => {
  const output = {
    findings: [
      { clauseId: 'CL-1', severity: 'high', score: 0.8, tags: ['legal', 'gdpr'], payload: '{"ok":true}' },
      { clauseId: 'CL-2', severity: 'medium', score: 0.6, tags: ['finance'], payload: '{"ok":false}' },
    ],
  }

  it('json_path_compare supports contains on wildcard paths (exact element & nested array)', () => {
    expect(
      runScorer('json_path_compare', runView(output), null, {
        path: 'findings[*].clauseId',
        operator: 'contains',
        value: 'CL-2',
      }),
    ).toMatchObject({
      passed: true,
      score: 1,
      evidence: { actual: ['CL-1', 'CL-2'], operator: 'contains', value: 'CL-2' },
    })

    // Exact element match rather than substring inside a single clauseId
    expect(
      runScorer('json_path_compare', runView({ findings: [{ clauseId: 'CL-10' }] }), null, {
        path: 'findings[*].clauseId',
        operator: 'contains',
        value: 'CL-1',
      }).passed,
    ).toBe(false)

    // Nested arrays at wildcard leaves
    expect(
      runScorer('json_path_compare', runView(output), null, {
        path: 'findings[*].tags',
        operator: 'contains',
        value: 'gdpr',
      }).passed,
    ).toBe(true)

    expect(
      runScorer('json_path_compare', runView({ findings: [] }), null, {
        path: 'findings[*].clauseId',
        operator: 'contains',
        value: 'CL-1',
      }),
    ).toMatchObject({ passed: false, score: 0, evidence: { actual: [], operator: 'contains', value: 'CL-1' } })
  })

  it('json_path_compare supports eq, ne, gt, gte, lt, lte, in on wildcard paths with partial scores', () => {
    expect(
      runScorer('json_path_compare', runView(output), null, {
        path: 'findings[*].severity',
        operator: 'in',
        value: 'low, medium, high',
      }),
    ).toMatchObject({ passed: true, score: 1, evidence: { matched: 2, total: 2 } })

    expect(
      runScorer('json_path_compare', runView(output), null, {
        path: 'findings[*].clauseId',
        operator: 'eq',
        value: 'CL-1',
      }),
    ).toMatchObject({ passed: false, score: 0.5, evidence: { matched: 1, total: 2 } })

    expect(
      runScorer('json_path_compare', runView(output), null, {
        path: 'findings[*].severity',
        operator: 'ne',
        value: 'critical',
      }),
    ).toMatchObject({ passed: true, score: 1, evidence: { matched: 2, total: 2 } })

    expect(
      runScorer('json_path_compare', runView(output), null, {
        path: 'findings[*].score',
        operator: 'gt',
        value: '0.5',
      }),
    ).toMatchObject({ passed: true, score: 1, evidence: { matched: 2, total: 2 } })

    expect(
      runScorer('json_path_compare', runView(output), null, {
        path: 'findings[*].score',
        operator: 'gte',
        value: '0.7',
      }),
    ).toMatchObject({ passed: false, score: 0.5, evidence: { matched: 1, total: 2 } })

    expect(
      runScorer('json_path_compare', runView(output), null, {
        path: 'findings[*].score',
        operator: 'lt',
        value: '0.9',
      }),
    ).toMatchObject({ passed: true, score: 1 })

    expect(
      runScorer('json_path_compare', runView(output), null, {
        path: 'findings[*].score',
        operator: 'lte',
        value: '0.8',
      }),
    ).toMatchObject({ passed: true, score: 1 })

    // Empty wildcard result fails even for `ne`
    expect(
      runScorer('json_path_compare', runView({ findings: [] }), null, {
        path: 'findings[*].severity',
        operator: 'ne',
        value: 'critical',
      }),
    ).toMatchObject({ passed: false, score: 0, evidence: { actual: [], operator: 'ne', value: 'critical' } })

    // Negate still works centrally
    expect(
      runScorer('json_path_compare', runView(output), null, {
        path: 'findings[*].severity',
        operator: 'in',
        value: 'low, medium, high',
        negate: true,
      }),
    ).toMatchObject({ passed: false, score: 0 })
  })

  it('json_path_compare preserves fixed-index behavior', () => {
    expect(
      runScorer('json_path_compare', runView(output), null, {
        path: 'findings[0].clauseId',
        operator: 'eq',
        value: 'CL-1',
      }),
    ).toMatchObject({ passed: true, score: 1, evidence: { actual: 'CL-1', operator: 'eq', value: 'CL-1' } })

    expect(
      runScorer('json_path_compare', runView(output), null, {
        path: 'findings[0].tags',
        operator: 'contains',
        value: 'gdpr',
      }).passed,
    ).toBe(true)
  })

  it('json_valid, json_schema, and json_match work cleanly with wildcard paths', () => {
    expect(
      runScorer('json_valid', runView(output), null, { path: 'findings[*].payload' }),
    ).toMatchObject({ passed: true, score: 1 })

    expect(
      runScorer('json_valid', runView({ findings: [{ payload: '{"ok":true}' }, { payload: '{broken' }] }), null, {
        path: 'findings[*].payload',
      }),
    ).toMatchObject({ passed: false, score: 0.5, evidence: { matched: 1, total: 2 } })

    expect(
      runScorer('json_valid', runView({ findings: [] }), null, { path: 'findings[*].payload' }),
    ).toMatchObject({ passed: false, score: 0 })

    const itemSchema = JSON.stringify({
      type: 'object',
      required: ['clauseId', 'severity'],
      properties: { clauseId: { type: 'string' }, severity: { type: 'string' } },
    })
    expect(
      runScorer('json_schema', runView(output), null, { path: 'findings[*]', schema: itemSchema }),
    ).toMatchObject({ passed: true, score: 1 })

    const schemaFail = runScorer(
      'json_schema',
      runView({ findings: [{ clauseId: 'CL-1', severity: 'high' }, { clauseId: 'CL-2' }] }),
      null,
      { path: 'findings[*]', schema: itemSchema },
    )
    expect(schemaFail).toMatchObject({
      passed: false,
      score: 0.5,
      evidence: {
        problems: ['findings[1]: missing required "severity"'],
        matched: 1,
        total: 2,
      },
    })

    expect(
      runScorer(
        'json_match',
        runView(output),
        { findings: [{ clauseId: 'CL-1' }, { clauseId: 'CL-2' }] },
        { path: 'findings[*].clauseId' },
      ),
    ).toMatchObject({ passed: true, score: 1 })

    expect(
      runScorer('json_match', runView(output), null, {
        source: 'config',
        path: 'findings[*].clauseId',
        value: '["CL-1","CL-2"]',
        mode: 'exact',
      }),
    ).toMatchObject({ passed: true, score: 1 })
  })
})
