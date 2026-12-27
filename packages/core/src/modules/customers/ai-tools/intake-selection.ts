import { z } from 'zod'

export const selectedCustomerIds = z.array(z.string().uuid().toLowerCase())
  .min(1).max(100)
  .overwrite((ids) => [...new Set(ids)])
  .optional()
  .describe('Review a selected group of 1–100 customer entity IDs. Intersects with all other filters.')
