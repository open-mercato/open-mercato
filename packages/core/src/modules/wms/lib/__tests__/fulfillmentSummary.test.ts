import { EMPTY_FULFILLMENT_SUMMARY, projectFulfillmentSummary } from '../fulfillmentSummary'

describe('projectFulfillmentSummary', () => {
  it('returns zeros and no wave when the order has no live work', () => {
    expect(
      projectFulfillmentSummary({
        picks: [],
        waveStatusById: new Map(),
        packingTasks: [],
        lines: [],
      }),
    ).toEqual(EMPTY_FULFILLMENT_SUMMARY)
  })

  it('sums non-cancelled picks and ignores cancelled quantity', () => {
    const summary = projectFulfillmentSummary({
      picks: [
        { status: 'done', quantityPicked: '3', waveId: 'wave-1' },
        { status: 'short', quantityPicked: '2.5', waveId: 'wave-1' },
        { status: 'cancelled', quantityPicked: '9', waveId: 'wave-cancelled' },
      ],
      waveStatusById: new Map([
        ['wave-1', 'in_progress'],
        ['wave-cancelled', 'cancelled'],
      ]),
      packingTasks: [{ id: 'pack-1', status: 'done', waveId: 'wave-1' }],
      lines: [{ packingTaskId: 'pack-1', quantityPacked: '2' }],
    })

    expect(summary).toEqual({
      waveStatus: 'in_progress',
      pickedQuantity: '5.5',
      packedQuantity: '2',
      shippedQuantity: '0',
    })
  })

  it('counts shipped lines in both packed and shipped quantities', () => {
    const summary = projectFulfillmentSummary({
      picks: [{ status: 'done', quantityPicked: '4', waveId: 'wave-1' }],
      waveStatusById: new Map([['wave-1', 'completed']]),
      packingTasks: [{ id: 'pack-1', status: 'shipped', waveId: 'wave-1' }],
      lines: [{ packingTaskId: 'pack-1', quantityPacked: '4' }],
    })

    expect(summary.packedQuantity).toBe('4')
    expect(summary.shippedQuantity).toBe('4')
    expect(summary.waveStatus).toBe('completed')
  })

  it('prefers an in-progress wave over a completed sibling wave', () => {
    const summary = projectFulfillmentSummary({
      picks: [
        { status: 'done', quantityPicked: '1', waveId: 'wave-done' },
        { status: 'in_progress', quantityPicked: '0', waveId: 'wave-open' },
      ],
      waveStatusById: new Map([
        ['wave-done', 'completed'],
        ['wave-open', 'in_progress'],
      ]),
      packingTasks: [],
      lines: [],
    })

    expect(summary.waveStatus).toBe('in_progress')
    expect(summary.pickedQuantity).toBe('1')
  })
})
