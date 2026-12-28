import { normalizeReferencedStatements } from '../references'

describe('statement references', () => {
  it('rejects an incomplete reference instead of dropping it when saving', () => {
    expect(() => normalizeReferencedStatements([
      { referenceNumber: 'QA-01' },
      { referenceNumber: '  ', verificationNumber: 'VERIFY' },
    ], 'required')).toThrow(expect.objectContaining({ fieldErrors: { referencedStatements: 'required' } }))
  })

  it('preserves complete references and accepts optional verification numbers', () => {
    expect(normalizeReferencedStatements([
      { referenceNumber: ' QA-01 ', verificationNumber: ' VERIFY ' },
      { referenceNumber: 'QA-02', verificationNumber: ' ' },
    ], 'required')).toEqual([
      { referenceNumber: 'QA-01', verificationNumber: 'VERIFY' },
      { referenceNumber: 'QA-02' },
    ])
  })
})
