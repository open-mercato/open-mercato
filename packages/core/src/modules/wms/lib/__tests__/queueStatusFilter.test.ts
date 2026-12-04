import { PACKING_TASK_STATUSES, PICK_TASK_STATUSES, buildListedStatusFilter } from '../queueStatusFilter'

describe('buildListedStatusFilter', () => {
  it('keeps a single status as equality', () => {
    expect(buildListedStatusFilter('short', PICK_TASK_STATUSES)).toEqual({ $eq: 'short' })
  })

  it('accepts a comma-separated queue', () => {
    expect(buildListedStatusFilter('open,in_progress,short', PICK_TASK_STATUSES)).toEqual({
      $in: ['open', 'in_progress', 'short'],
    })
  })

  it('drops tokens that are not part of the allowed set', () => {
    expect(buildListedStatusFilter('open,cancelled', PACKING_TASK_STATUSES)).toEqual({ $eq: 'open' })
  })

  it('returns undefined when nothing is allowed', () => {
    expect(buildListedStatusFilter('cancelled', PACKING_TASK_STATUSES)).toBeUndefined()
    expect(buildListedStatusFilter('  ', PICK_TASK_STATUSES)).toBeUndefined()
  })
})
