import {
  fulfillmentWaveStatusVariant,
  packingLabelStatusVariant,
  packingTaskStatusVariant,
  pickTaskStatusVariant,
} from '../fulfillmentQueueStatus'

describe('fulfillment queue status tokens', () => {
  it('renders a short pick with the warning token', () => {
    expect(pickTaskStatusVariant('short')).toBe('warning')
    expect(pickTaskStatusVariant('open')).toBe('info')
    expect(pickTaskStatusVariant('done')).toBe('success')
    expect(pickTaskStatusVariant('cancelled')).toBe('neutral')
  })

  it('keeps packing and label states on semantic tokens', () => {
    expect(packingTaskStatusVariant('shipped')).toBe('success')
    expect(packingLabelStatusVariant('failed')).toBe('error')
    expect(packingLabelStatusVariant('none')).toBe('neutral')
    expect(fulfillmentWaveStatusVariant('in_progress')).toBe('info')
    expect(fulfillmentWaveStatusVariant(null)).toBe('neutral')
  })
})
