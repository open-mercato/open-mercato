import { parseNotificationRecipients } from '../actionValidation'

describe('NOTIFY recipients', () => {
  it.each(['', ' ', ' , , '])('drops empty input %j', (input) => {
    expect(parseNotificationRecipients(input)).toEqual([])
  })

  it('removes empty entries and trims each recipient', () => {
    expect(parseNotificationRecipients(' aa , , bb, ')).toEqual(['aa', 'bb'])
  })
})
