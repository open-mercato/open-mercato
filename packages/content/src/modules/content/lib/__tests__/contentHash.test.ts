import { canonicalizeJson, computeLegalDocumentContentHash } from '../contentHash'

describe('contentHash', () => {
  it('canonicalizes objects with recursively sorted keys regardless of insertion order', () => {
    const a = canonicalizeJson({ b: 2, a: { z: 1, y: [3, 2, 1] } })
    const b = canonicalizeJson({ a: { y: [3, 2, 1], z: 1 }, b: 2 })
    expect(a).toBe(b)
    expect(a).toBe('{"a":{"y":[3,2,1],"z":1},"b":2}')
  })

  it('produces a deterministic sha256-prefixed golden digest', () => {
    const hashA = computeLegalDocumentContentHash({
      kind: 'terms',
      version: 1,
      locales: {
        pl: { markdown: 'Warunki', title: 'Regulamin' },
        en: { title: 'Terms of Service', markdown: '# Terms\n\nBody' },
      },
    })
    const hashB = computeLegalDocumentContentHash({
      kind: 'terms',
      version: 1,
      locales: {
        en: { markdown: '# Terms\n\nBody', title: 'Terms of Service' },
        pl: { title: 'Regulamin', markdown: 'Warunki' },
      },
    })
    expect(hashA).toBe(hashB)
    expect(hashA).toMatch(/^sha256:[0-9a-f]{64}$/)
    // Golden vector pinned so canonical payload layout changes are detected immediately
    expect(hashA).toBe('sha256:b4beb7ee7ff17f338f13bace0bf7bbc6e14547277fce32c8c9911021abdbbc22')
  })
})
