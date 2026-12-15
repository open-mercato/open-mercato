import { z } from 'zod'

export const schedulerExecutionBacklogSchema = z.object({
  count: z.number().int().min(0),
  oldestAgeMs: z.number().int().min(0).nullable(),
  stalled: z.boolean(),
})
