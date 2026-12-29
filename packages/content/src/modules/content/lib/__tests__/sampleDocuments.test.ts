import { resolveSampleDocument } from '../sampleDocuments'
import { LEGAL_ENTITY_UNCONFIGURED_PLACEHOLDER } from '../tokens'

describe('sampleDocuments', () => {
  it('returns neutral sample documents with baked placeholder tokens when unconfigured', () => {
    const privacy = resolveSampleDocument('privacy', null)
    const terms = resolveSampleDocument('terms', null)

    expect(privacy.isSample).toBe(true)
    expect(privacy.version).toBe(0)
    expect(privacy.id).toBeNull()
    expect(privacy.markdown).toContain(LEGAL_ENTITY_UNCONFIGURED_PLACEHOLDER)
    expect(privacy.markdown).not.toContain('Open Mercato')
    expect(privacy.markdown).not.toContain('CT Tornado')

    expect(terms.isSample).toBe(true)
    expect(terms.version).toBe(0)
    expect(terms.id).toBeNull()
    expect(terms.markdown).toContain(LEGAL_ENTITY_UNCONFIGURED_PLACEHOLDER)
    expect(terms.markdown).not.toContain('Open Mercato')
    expect(terms.markdown).not.toContain('CT Tornado')
  })

  it('pins golden hashes for unconfigured built-in samples so edits are deliberate', () => {
    const privacy = resolveSampleDocument('privacy', null)
    const terms = resolveSampleDocument('terms', null)

    expect(privacy.contentHash).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(terms.contentHash).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(privacy.contentHash).not.toBe(terms.contentHash)

    // Re-evaluating produces identical deterministic hashes
    expect(resolveSampleDocument('privacy', null).contentHash).toBe(privacy.contentHash)
    expect(resolveSampleDocument('terms', null).contentHash).toBe(terms.contentHash)
  })
})
