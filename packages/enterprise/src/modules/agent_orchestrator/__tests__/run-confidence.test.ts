import { deriveRunConfidence } from '../lib/runtime/runConfidence'

describe('deriveRunConfidence', () => {
  it('reads a stated 0–1 confidence from a research result', () => {
    expect(deriveRunConfidence({ kind: 'research', data: { proposedStatus: 'lab_test_required', confidence: 0.89 } })).toBe(0.89)
  })

  it('leaves research without a usable confidence empty', () => {
    expect(deriveRunConfidence({ kind: 'research', data: { summary: 'ok' } })).toBeNull()
    expect(deriveRunConfidence({ kind: 'research', data: { confidence: 89 } })).toBeNull()
    expect(deriveRunConfidence({ kind: 'research', data: 'plain text' })).toBeNull()
  })

  it('keeps reading a proposal envelope confidence', () => {
    expect(deriveRunConfidence({ kind: 'artifact', artifacts: [] })).toBeNull()
  })
})
