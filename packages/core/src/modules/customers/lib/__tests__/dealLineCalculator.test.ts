import { createMoney, restoreMoney, type Money } from '@open-mercato/shared/lib/money'
import { calculateDealLineTotal, fitsDealAmountDigits, isDealLineAmount, type DealLineDiscount } from '../dealLineCalculator'

const money = (amount: string): Money => restoreMoney({ amount, currencyCode: 'EUR', currencyDecimalPlaces: 2 })
const percent = (value: string): DealLineDiscount => ({ type: 'percent', percent: value })
const fixed = (amount: string): DealLineDiscount => ({ type: 'fixed', amount: money(amount) })
const none: DealLineDiscount = { type: 'none' }

describe('calculateDealLineTotal', () => {
  it.each([
    ['3', '0.3333', none, '0.9999'],
    ['3', '0.3333', percent('10'), '0.8999'],
    ['1', '0.0001', percent('50'), '0.0001'],
    ['0.0001', '0.4999', none, '0'],
    ['0.0001', '0.5', none, '0.0001'],
    ['2.5', '10', fixed('5'), '20'],
    ['2', '10', percent('100'), '0'],
    ['2', '10', fixed('20'), '0'],
    ['7', '0', none, '0'],
    ['1000000', '99999999.9999', none, '99999999999900'],
  ])('prices %s × %s with %j as %s', (quantity, unitPrice, discount, expected) => {
    const total = calculateDealLineTotal(quantity, money(unitPrice), discount)
    expect(total).toEqual({ lineTotal: createMoney(expected, money('1').currency) })
  })

  it('compares a fixed discount with the unrounded gross amount', () => {
    expect(calculateDealLineTotal('0.5', money('0.0001'), fixed('0.0001')))
      .toEqual({ field: 'discountAmount', reason: 'discountTooLarge' })
  })

  it('rejects a total above fourteen integer digits', () => {
    expect(calculateDealLineTotal('2', money('50000000000000'), none))
      .toEqual({ field: 'unitPrice', reason: 'totalTooLarge' })
  })
})

describe('deal line amount bounds', () => {
  it.each([
    ['0', true],
    ['99999999999999.9999', true],
    ['100000000000000', false],
    ['1.00001', false],
    ['-1', false],
  ])('checks %s', (amount, valid) => {
    expect(isDealLineAmount(amount)).toBe(valid)
  })

  it('counts integer digits only', () => {
    expect(fitsDealAmountDigits('99999999999999.9999')).toBe(true)
    expect(fitsDealAmountDigits('100000000000000')).toBe(false)
  })
})
