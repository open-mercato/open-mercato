import {
  buildMocksFromDraft,
  createMockRow,
  createMocksDraft,
  draftHasSecretKey,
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

  it('flags secret-shaped keys without blocking', () => {
    const draft = createMocksDraft({ tools: [{ tool: 'a', match: 'any', output: { nested: { apiKey: 'x' } } }] })
    expect(draftHasSecretKey(draft, isSecretKey)).toBe(true)
    expect(buildMocksFromDraft(draft).ok).toBe(true)
  })
})
