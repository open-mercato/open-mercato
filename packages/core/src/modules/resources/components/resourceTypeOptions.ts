"use client"

import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'

type Page<T> = { items?: T[]; totalPages?: number }

export async function fetchResourceTypeOptions<T extends { id?: unknown }>(cancelled: () => boolean): Promise<T[]> {
  const records = new Map<string, T>()
  for (let page = 1; !cancelled(); page++) {
    const params = new URLSearchParams({ page: String(page), pageSize: '100' })
    const { result, ok } = await apiCall<Page<T>>(`/api/resources/resource-types?${params}`)
    if (!ok) throw new Error('[internal] Failed to load resource type options')
    const previousSize = records.size
    for (const item of result?.items ?? []) {
      if (typeof item.id === 'string') records.set(item.id, item)
    }
    if (records.size === previousSize || page >= (result?.totalPages ?? 1)) break
  }
  return Array.from(records.values())
}
