import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'

type TranslateFn = (key: string, fallback?: string) => string

export function assertTimeEntrySegmentRangeOrdered(
  startedAt: Date,
  endedAt: Date | null | undefined,
  field: 'startedAt' | 'endedAt',
  translate: TranslateFn,
): void {
  if (!endedAt || endedAt.getTime() >= startedAt.getTime()) return
  const message = translate('staff.timesheets.errors.segmentEndBeforeStart', 'A segment cannot end before it starts.')
  throw new CrudHttpError(400, { code: 'segment_end_before_start', error: message, fieldErrors: { [field]: message } })
}
