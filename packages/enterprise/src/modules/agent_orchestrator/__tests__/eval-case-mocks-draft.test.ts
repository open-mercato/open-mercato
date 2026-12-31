import {
  buildMocksFromDraft,
  createMockRow,
  createMocksDraft,
  draftHasSecretKey,
  retargetMockRow,
  switchMocksMode,
} from '../lib/eval/caseMocksDraft'
import { isSecretKey } from '../lib/trace/redactToolSummary'

const stored = {
  tools: [
    { id: 'a#0', tool: 'a', match: 'any', output: null, required: false },
    { id: 'a#1', tool: 'a', match: 'strict', args: { q: 1 }, error: 'boom', required: true },
  ],
}

describe('case mocks editor draft', () => {
  it('round-trips stored mocks, including a null output', () => {
    expect(buildMocksFromDraft(createMocksDraft(stored))).toEqual({ ok: true, mocks: stored })
    expect(buildMocksFromDraft(createMocksDraft(null))).toEqual({ ok: true, mocks: null })
  })

  it('gives new rows ids that do not collide after a row is removed or moved', () => {
    const draft = createMocksDraft(stored)
    if (draft.mode !== 'visual') throw new Error('expected rows')
    const rows = [createMockRow({ tool: 'a', match: 'any' }), draft.rows[1]]
    const result = buildMocksFromDraft({ mode: 'visual', rows })
    if (!result.ok) throw new Error('expected a valid draft')
    expect(result.mocks?.tools.map((mock) => mock.id)).toEqual(['a#0', 'a#1'])
  })

  it('reports invalid JSON and missing fields by path', () => {
    const rows = [createMockRow({ argsText: '{', outputText: 'nope' })]
    expect(buildMocksFromDraft({ mode: 'visual', rows })).toEqual({
      ok: false,
      errors: [
        { path: 'tools.0.tool', code: 'required' },
        { path: 'tools.0.args', code: 'invalid_json' },
        { path: 'tools.0.output', code: 'invalid_json' },
      ],
    })
    expect(buildMocksFromDraft({ mode: 'json', text: '{"tools":[{"tool":"a","output":1}]}' })).toEqual({
      ok: false,
      errors: [{ path: 'tools.0.args', code: 'strict_args_required' }],
    })
  })

  it('blocks leaving JSON mode while the JSON is invalid', () => {
    expect(switchMocksMode({ mode: 'json', text: '{' }, 'visual').ok).toBe(false)
    const switched = switchMocksMode(createMocksDraft(stored), 'json')
    expect(switched.ok && switched.draft.mode).toBe('json')
  })

  it.each([
    ['an unknown mock key', { tools: [{ tool: 'a', match: 'any', output: 1, requried: true }] }],
    ['an unknown top-level key', { api: 1, tools: [{ tool: 'a', match: 'any', output: 1 }] }],
    ['an unknown match mode', { tools: [{ tool: 'a', match: 'ordred', output: 1 }] }],
    ['a non-boolean required', { tools: [{ tool: 'a', match: 'any', output: 1, required: 'true' }] }],
    ['a non-string error', { tools: [{ tool: 'a', match: 'any', error: { code: 500 } }] }],
    ['both output and error', { tools: [{ tool: 'a', match: 'any', output: 1, error: 'x' }] }],
    ['a strict mock without args', { tools: [{ tool: 'a', output: 1 }] }],
  ])('stays in JSON mode on %s', (_name, value) => {
    expect(switchMocksMode({ mode: 'json', text: JSON.stringify(value) }, 'visual').ok).toBe(false)
  })

  it('carries an unfinished row through JSON mode', () => {
    const rows = [createMockRow({ resultType: 'error' })]
    const json = switchMocksMode({ mode: 'visual', rows }, 'json')
    if (!json.ok) throw new Error('expected JSON mode')
    expect(switchMocksMode(json.draft, 'visual').ok).toBe(true)
  })

  it('drops a generated id when the tool changes and keeps an authored one', () => {
    expect(retargetMockRow(createMockRow({ id: 'a#0', tool: 'a' }), 'b').id).toBe('')
    expect(retargetMockRow(createMockRow({ id: '#0', tool: '' }), 'b').id).toBe('')
    expect(retargetMockRow(createMockRow({ id: 'lookup', tool: 'a' }), 'b').id).toBe('lookup')
    expect(retargetMockRow(createMockRow({ id: 'a#0', tool: 'a' }), 'a ').id).toBe('a#0')
  })

  it('flags secret-shaped keys without blocking', () => {
    const draft = createMocksDraft({ tools: [{ tool: 'a', match: 'any', output: { nested: { apiKey: 'x' } } }] })
    expect(draftHasSecretKey(draft, isSecretKey)).toBe(true)
    expect(buildMocksFromDraft(draft).ok).toBe(true)
  })
})
