import {
  formatAutoApproveMaxAmountInput,
  parseAutoApproveMaxAmountInput,
} from '../lib/autoApproveMaxAmount'

describe('autoApproveMaxAmount locale decimal helpers (#9430)', () => {
  describe('parseAutoApproveMaxAmountInput', () => {
    it('returns null for empty or whitespace-only input', () => {
      expect(parseAutoApproveMaxAmountInput('', 'pl')).toEqual({ ok: true, value: null })
      expect(parseAutoApproveMaxAmountInput('   ', 'en')).toEqual({ ok: true, value: null })
      expect(parseAutoApproveMaxAmountInput(null, 'pl')).toEqual({ ok: true, value: null })
    })

    it('parses Polish decimal commas and dots without losing or inflating precision', () => {
      expect(parseAutoApproveMaxAmountInput('150,5', 'pl')).toEqual({ ok: true, value: '150.5' })
      expect(parseAutoApproveMaxAmountInput('15,99', 'pl')).toEqual({ ok: true, value: '15.99' })
      expect(parseAutoApproveMaxAmountInput('1234,56', 'pl-PL')).toEqual({ ok: true, value: '1234.56' })
      expect(parseAutoApproveMaxAmountInput('1 234,56', 'pl-PL')).toEqual({ ok: true, value: '1234.56' })
      expect(parseAutoApproveMaxAmountInput('2500000,13', 'pl')).toEqual({ ok: true, value: '2500000.13' })
      expect(parseAutoApproveMaxAmountInput('15.99', 'pl')).toEqual({ ok: true, value: '15.99' })
      expect(parseAutoApproveMaxAmountInput('0', 'pl')).toEqual({ ok: true, value: '0' })
    })

    it('parses English decimal dots, commas, and valid thousands grouping', () => {
      expect(parseAutoApproveMaxAmountInput('15.99', 'en')).toEqual({ ok: true, value: '15.99' })
      expect(parseAutoApproveMaxAmountInput('15,99', 'en')).toEqual({ ok: true, value: '15.99' })
      expect(parseAutoApproveMaxAmountInput('1,234.56', 'en-US')).toEqual({ ok: true, value: '1234.56' })
      expect(parseAutoApproveMaxAmountInput('150.5', 'en-US')).toEqual({ ok: true, value: '150.5' })
    })

    it('preserves exact decimal precision beyond IEEE-754 float limits', () => {
      expect(parseAutoApproveMaxAmountInput('12345678901234,123456789012345678', 'pl')).toEqual({
        ok: true,
        value: '12345678901234.123456789012345678',
      })
      expect(parseAutoApproveMaxAmountInput('0,000000000000000001', 'pl')).toEqual({
        ok: true,
        value: '0.000000000000000001',
      })
    })

    it('rejects negative, malformed, and out-of-range inputs', () => {
      expect(parseAutoApproveMaxAmountInput('-5', 'pl')).toEqual({ ok: false })
      expect(parseAutoApproveMaxAmountInput('-1,5', 'pl')).toEqual({ ok: false })
      expect(parseAutoApproveMaxAmountInput('abc', 'pl')).toEqual({ ok: false })
      expect(parseAutoApproveMaxAmountInput('15,99abc', 'pl')).toEqual({ ok: false })
      expect(parseAutoApproveMaxAmountInput('1,2,3', 'pl')).toEqual({ ok: false })
      expect(parseAutoApproveMaxAmountInput('1 2', 'pl')).toEqual({ ok: false })
      expect(parseAutoApproveMaxAmountInput('1e500', 'pl')).toEqual({ ok: false })
    })
  })

  describe('formatAutoApproveMaxAmountInput', () => {
    it('returns empty string when value and exact are absent', () => {
      expect(formatAutoApproveMaxAmountInput(null, null, 'pl')).toBe('')
      expect(formatAutoApproveMaxAmountInput(undefined, undefined, 'en')).toBe('')
    })

    it('formats stored decimals using the active locale separator and prefers the exact string', () => {
      expect(formatAutoApproveMaxAmountInput(150.5, '150.5', 'pl')).toBe('150,5')
      expect(formatAutoApproveMaxAmountInput(150.5, '150.50', 'pl')).toBe('150,5')
      expect(formatAutoApproveMaxAmountInput(150.5, '150.5', 'en')).toBe('150.5')
      expect(formatAutoApproveMaxAmountInput(150.5, null, 'pl')).toBe('150,5')
      expect(formatAutoApproveMaxAmountInput(0, '0', 'pl')).toBe('0')
      expect(
        formatAutoApproveMaxAmountInput(
          12345678901234.123,
          '12345678901234.123456789012345678',
          'pl',
        ),
      ).toBe('12345678901234,123456789012345678')
    })

    it('round-trips formatted values back through parseAutoApproveMaxAmountInput', () => {
      const exact = '1234.56'
      const plFormatted = formatAutoApproveMaxAmountInput(1234.56, exact, 'pl')
      expect(plFormatted).toBe('1234,56')
      expect(parseAutoApproveMaxAmountInput(plFormatted, 'pl')).toEqual({ ok: true, value: exact })

      const enFormatted = formatAutoApproveMaxAmountInput(1234.56, exact, 'en')
      expect(enFormatted).toBe('1234.56')
      expect(parseAutoApproveMaxAmountInput(enFormatted, 'en')).toEqual({ ok: true, value: exact })
    })
  })
})
