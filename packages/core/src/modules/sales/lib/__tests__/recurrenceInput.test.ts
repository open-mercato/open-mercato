import { recurringCancelPreviewSchema, recurringCancelRequestSchema } from '../recurrenceInput'

describe('recurring cancel effective date', () => {
  it.each(['2026-12-21', '9998-12-31'])('accepts %s', (effectiveOn) => {
    expect(recurringCancelPreviewSchema.safeParse({ effectiveOn }).success).toBe(true)
  })

  it.each(['9999-01-01', '9999-12-31', '2026-02-30', '1899-12-31', 'garbage'])('rejects %s with the effective date message', (effectiveOn) => {
    const result = recurringCancelRequestSchema.safeParse({ effectiveOn, idempotencyKey: 'key', scheduleVersion: 1 })
    expect(result.success).toBe(false)
    if (!result.success) expect(result.error.issues[0]?.message).toBe('sales.recurring.errors.invalidEffectiveOn')
  })
})
