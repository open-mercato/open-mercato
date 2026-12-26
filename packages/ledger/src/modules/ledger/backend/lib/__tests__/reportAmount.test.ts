import { readReportAmount } from '../reportAmount'

describe('readReportAmount', () => {
  it('reads the amount of a report Money value', () => {
    expect(readReportAmount({ amount: '70.1233', currencyCode: 'PLN' })).toBe('70.1233')
    expect(readReportAmount({ amount: '-0.5000', currencyCode: 'EUR' })).toBe('-0.5000')
  })

  it('refuses anything that is not a report Money value', () => {
    expect(readReportAmount('70.1233')).toBeNull()
    expect(readReportAmount(70.1233)).toBeNull()
    expect(readReportAmount(null)).toBeNull()
    expect(readReportAmount({ amount: 70.1233, currencyCode: 'PLN' })).toBeNull()
    expect(readReportAmount({ amount: '70.12', currencyCode: 'PLN' })).toBeNull()
    expect(readReportAmount({ currencyCode: 'PLN' })).toBeNull()
  })
})
