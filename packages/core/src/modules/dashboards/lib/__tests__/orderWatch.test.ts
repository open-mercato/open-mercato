import { isOrderWatchGoal, requestedWatchHours } from '../orderWatch'

describe('order watch intent', () => {
  it.each([
    'Które opłacone zamówienia czekają na wysyłkę ponad 48 godzin?',
    'Show paid orders awaiting shipment for 24 hours',
    '결제 완료 후 72시간 이상 발송 대기 중인 주문',
  ])('recognizes paid order shipment questions: %s', (goal) => {
    expect(isOrderWatchGoal(goal)).toBe(true)
  })
  it.each(['Orders not paid and not yet shipped', 'Nieopłacone zamówienia czekające na wysyłkę', 'Sales by product'])('does not watch an unrelated result: %s', (goal) => {
    expect(isOrderWatchGoal(goal)).toBe(false)
  })
  it('retains an explicit waiting period', () => {
    expect(requestedWatchHours('ponad 72 godziny')).toBe(72)
  })
})
