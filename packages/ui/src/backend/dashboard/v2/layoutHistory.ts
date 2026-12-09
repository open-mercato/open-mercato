import type { DashboardLayoutItem } from '@open-mercato/shared/modules/dashboard/widgets'

export const LAYOUT_HISTORY_LIMIT = 50

export type LayoutHistory = {
  past: DashboardLayoutItem[][]
  future: DashboardLayoutItem[][]
}

export function emptyLayoutHistory(): LayoutHistory {
  return { past: [], future: [] }
}

export function pushLayoutHistory(history: LayoutHistory, snapshot: DashboardLayoutItem[]): LayoutHistory {
  const past = [...history.past, snapshot]
  if (past.length > LAYOUT_HISTORY_LIMIT) past.shift()
  return { past, future: [] }
}

export function undoLayoutHistory(
  history: LayoutHistory,
  current: DashboardLayoutItem[],
): { history: LayoutHistory; items: DashboardLayoutItem[] } | null {
  const previous = history.past[history.past.length - 1]
  if (!previous) return null
  return {
    history: { past: history.past.slice(0, -1), future: [...history.future, current] },
    items: previous,
  }
}

export function redoLayoutHistory(
  history: LayoutHistory,
  current: DashboardLayoutItem[],
): { history: LayoutHistory; items: DashboardLayoutItem[] } | null {
  const next = history.future[history.future.length - 1]
  if (!next) return null
  return {
    history: { past: [...history.past, current], future: history.future.slice(0, -1) },
    items: next,
  }
}
