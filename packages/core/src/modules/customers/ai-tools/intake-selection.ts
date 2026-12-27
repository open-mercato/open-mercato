import { z } from 'zod'

export const selectedCustomerIds = z.array(z.string().uuid().toLowerCase())
  .min(1).max(100)
  .overwrite((ids) => [...new Set(ids)])
  .optional()
  .describe('Review a selected group of 1–100 customer entity IDs. Intersects with all other filters.')

type CustomerPage<T> = {
  items?: T[]
  total?: number
  totalIsCapped?: boolean
}

// CRM pages start at multiples of pageSize. An arbitrary offset can span
// two adjacent pages. Keep the route's total and never fetch a third page.
export async function readCustomerPage<T>(
  read: (page: number) => Promise<CustomerPage<T>>,
  offset: number,
  limit: number,
): Promise<CustomerPage<T>> {
  const page = Math.floor(offset / limit) + 1
  const skip = offset % limit
  const first = await read(page)
  if (!skip) return first
  const rows = first.items ?? []
  const items = rows.slice(skip)
  if (rows.length === limit && (first.totalIsCapped || first.total === undefined || page * limit < first.total)) {
    const second = await read(page + 1)
    items.push(...(second.items ?? []).slice(0, skip))
  }
  return { ...first, items }
}
