"use client"

import * as React from 'react'
import { readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'

type LabelMap = Record<string, string>

const emptyLabels: LabelMap = {}

/**
 * Resolves display names for a page's worth of foreign ids in one batched
 * request via the CRUD factory's generic `?ids=` narrowing (see
 * `packages/core/AGENTS.md` § API Interceptors) instead of one lookup per row.
 */
export function useBatchLabels(
  path: string | readonly string[] | undefined,
  ids: string[],
  mapItem: (item: Record<string, unknown>) => { id: string; label: string } | null,
): LabelMap {
  const [labels, setLabels] = React.useState<LabelMap>({})
  const pathsKey = Array.isArray(path)
    ? path.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0).join('\0')
    : (typeof path === 'string' && path.length > 0 ? path : '')
  const key = React.useMemo(
    () =>
      Array.from(new Set(ids.filter((id): id is string => typeof id === 'string' && id.length > 0)))
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
        .join(','),
    [ids],
  )

  React.useEffect(() => {
    if (!pathsKey || !key) return
    const activePaths = pathsKey.split('\0')
    let cancelled = false
    async function load() {
      const idCount = key.split(',').length
      const query = `?ids=${encodeURIComponent(key)}&pageSize=${Math.min(100, idCount)}`
      const settled = await Promise.allSettled(
        activePaths.map((activePath) =>
          readApiResultOrThrow<{ items?: Array<Record<string, unknown>> }>(
            `${activePath}${query}`,
            undefined,
            { fallback: { items: [] } },
          ),
        ),
      )
      if (cancelled) return
      const next: LabelMap = {}
      for (const result of settled) {
        if (result.status !== 'fulfilled') continue
        const items = Array.isArray(result.value.items) ? result.value.items : []
        for (const item of items) {
          const mapped = mapItem(item)
          if (mapped && !(mapped.id in next)) next[mapped.id] = mapped.label
        }
      }
      if (Object.keys(next).length > 0) {
        setLabels((prev) => ({ ...prev, ...next }))
      }
    }
    void load()
    return () => {
      cancelled = true
    }
  }, [key, pathsKey, mapItem])

  return pathsKey ? labels : emptyLabels
}
