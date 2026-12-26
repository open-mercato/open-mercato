import { isValidDealProbabilityInput, parseDealAmount, parseDealProbability, sanitizeAmount } from '../dealNumericInput'

describe('sanitizeAmount', () => {
  it('strips non-numeric characters', () => {
    expect(sanitizeAmount('12abc')).toBe('12')
    expect(sanitizeAmount('a1b2c3')).toBe('123')
  })
  it('keeps a single decimal point and drops extra dots', () => {
    expect(sanitizeAmount('12.5')).toBe('12.5')
    expect(sanitizeAmount('1.2.3')).toBe('1.23')
  })
  it('strips the minus sign so amounts cannot go negative', () => {
    expect(sanitizeAmount('-5')).toBe('5')
  })
  it('allows an empty value', () => {
    expect(sanitizeAmount('')).toBe('')
  })

  it.each(['pl', 'de', 'es'])('reads a comma as the decimal separator in %s', (locale) => {
    expect(sanitizeAmount('12,50', locale)).toBe('12.50')
    expect(sanitizeAmount('12,', locale)).toBe('12.')
  })

  it('still accepts a decimal point in a comma locale', () => {
    expect(sanitizeAmount('12.50', 'pl')).toBe('12.50')
  })

  it('drops grouping from a pasted amount in a comma locale', () => {
    expect(sanitizeAmount('1\u00a0250,50', 'pl')).toBe('1250.50')
    expect(sanitizeAmount('1.250,50', 'de')).toBe('1250.50')
    expect(sanitizeAmount('1.234.567,8', 'de')).toBe('1234567.8')
  })

  it('does not turn a decimal into a larger amount when a stray comma follows it', () => {
    expect(sanitizeAmount('12.50,', 'pl')).toBe('12.50')
    expect(sanitizeAmount('1,5,5', 'pl')).toBe('1.55')
  })

  it.each(['en', 'ko', undefined])('keeps the comma as grouping in %s', (locale) => {
    expect(sanitizeAmount('1,250', locale)).toBe('1250')
    expect(sanitizeAmount('1,250.50', locale)).toBe('1250.50')
  })

  it.each(['de', 'es', 'pl'])('treats dot-grouped thousands as integer thousands in %s (#9072)', (locale) => {
    expect(sanitizeAmount('15.000', locale)).toBe('15000')
    expect(sanitizeAmount('1.250.000', locale)).toBe('1250000')
    expect(sanitizeAmount('1.250.000,50', locale)).toBe('1250000.50')
    expect(sanitizeAmount('0.125', locale)).toBe('0.125')
  })

  it('keeps single-dot numbers as decimals in English (#9072)', () => {
    expect(sanitizeAmount('15.000', 'en')).toBe('15.000')
  })
})

describe('parseDealAmount (#9072)', () => {
  it.each(['de', 'es', 'pl'])('parses dot-grouped thousands in %s while preserving negative values for validation', (locale) => {
    expect(parseDealAmount('15.000', locale)).toBe('15000')
    expect(parseDealAmount('1.250.000', locale)).toBe('1250000')
    expect(parseDealAmount('1.250,50', locale)).toBe('1250.5')
    expect(parseDealAmount('12,50', locale)).toBe('12.5')
    expect(parseDealAmount('0.125', locale)).toBe('0.125')
    expect(parseDealAmount('-1', locale)).toBe('-1')
  })

  it('keeps English decimal semantics', () => {
    expect(parseDealAmount('15.000', 'en')).toBe('15')
    expect(parseDealAmount('15,000', 'en')).toBe('15000')
  })
})

describe('parseDealProbability (#9307)', () => {
  it('returns undefined for empty or missing input', () => {
    expect(parseDealProbability('')).toBeUndefined()
    expect(parseDealProbability('   ')).toBeUndefined()
    expect(parseDealProbability(null)).toBeUndefined()
    expect(parseDealProbability(undefined)).toBeUndefined()
  })

  it('accepts whole numbers from 0 to 100 as strings or numbers', () => {
    expect(parseDealProbability('0')).toBe(0)
    expect(parseDealProbability('33')).toBe(33)
    expect(parseDealProbability(' 42 ')).toBe(42)
    expect(parseDealProbability('100')).toBe(100)
    expect(parseDealProbability(0)).toBe(0)
    expect(parseDealProbability(33)).toBe(33)
    expect(parseDealProbability(100)).toBe(100)
  })

  it.each([
    '7.5',
    '7,5',
    '0.5',
    '0,5',
    '33.5',
    '33,5',
    '7.0',
    '7,0',
    '12.0000000000000001',
    '12,0000000000000001',
    '7.',
    '7,',
    '-5',
    '101',
    '150',
    '1e2',
    '5a0',
    'abc',
    7.5,
    0.5,
    33.5,
    -1,
    101,
    Number.NaN,
    Number.POSITIVE_INFINITY,
  ])('rejects invalid probability input %p without rewriting it', (input) => {
    expect(parseDealProbability(input)).toBeNull()
    expect(isValidDealProbabilityInput(input)).toBe(false)
  })

  it('reports empty and valid whole numbers as valid input', () => {
    expect(isValidDealProbabilityInput('')).toBe(true)
    expect(isValidDealProbabilityInput('0')).toBe(true)
    expect(isValidDealProbabilityInput('33')).toBe(true)
    expect(isValidDealProbabilityInput('100')).toBe(true)
  })
})
