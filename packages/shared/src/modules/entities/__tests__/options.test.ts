import { normalizeCustomFieldOptions } from '../options'

describe('normalizeCustomFieldOptions', () => {
  it('preserves numeric static choices as API and form option strings', () => {
    expect(normalizeCustomFieldOptions([5, 10])).toEqual([
      { value: '5', label: '5' },
      { value: '10', label: '10' },
    ])
  })

  it('preserves zero while rejecting non-finite and malformed choices', () => {
    expect(normalizeCustomFieldOptions([0, Number.NaN, Number.POSITIVE_INFINITY, true, null])).toEqual([
      { value: '0', label: '0' },
    ])
  })

  it('retains existing string trimming and authored labels', () => {
    expect(normalizeCustomFieldOptions([' open ', { value: ' closed ', label: ' Closed ' }, ''])).toEqual([
      { value: 'open', label: 'open' },
      { value: 'closed', label: 'Closed' },
    ])
  })
})
