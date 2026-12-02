import * as React from 'react'

export const MAX_CURSOR_PAGES = 1000

type CursorPagerState = {
  cursors: Array<string | null>
  pageIndex: number
  hasMore: boolean
}

export type CursorPager = {
  cursor: string | null
  pageNumber: number
  canGoPrevious: boolean
  canGoNext: boolean
  goPrevious: () => void
  goNext: () => void
  reset: () => void
  recordPage: (input: { hasMore: boolean; nextCursor: string | null }) => void
}

const INITIAL_STATE: CursorPagerState = { cursors: [null], pageIndex: 0, hasMore: false }

export function useCursorPager(): CursorPager {
  const [state, setState] = React.useState<CursorPagerState>(INITIAL_STATE)

  const recordPage = React.useCallback((input: { hasMore: boolean; nextCursor: string | null }) => {
    setState((prev) => {
      const nextIndex = prev.pageIndex + 1
      const kept = prev.cursors.slice(0, nextIndex)
      const hasNext = input.hasMore && typeof input.nextCursor === 'string' && input.nextCursor.length > 0
      const cursors = hasNext && nextIndex < MAX_CURSOR_PAGES ? [...kept, input.nextCursor] : kept
      const hasMore = hasNext && nextIndex < MAX_CURSOR_PAGES
      if (
        hasMore === prev.hasMore
        && cursors.length === prev.cursors.length
        && cursors.every((cursor, index) => cursor === prev.cursors[index])
      ) {
        return prev
      }
      return { ...prev, cursors, hasMore }
    })
  }, [])

  const goNext = React.useCallback(() => {
    setState((prev) => {
      const nextIndex = prev.pageIndex + 1
      if (!prev.hasMore || nextIndex >= prev.cursors.length) return prev
      return { ...prev, pageIndex: nextIndex, hasMore: false }
    })
  }, [])

  const goPrevious = React.useCallback(() => {
    setState((prev) => {
      if (prev.pageIndex === 0) return prev
      return { ...prev, pageIndex: prev.pageIndex - 1, hasMore: false }
    })
  }, [])

  const reset = React.useCallback(() => {
    setState(INITIAL_STATE)
  }, [])

  return {
    cursor: state.cursors[state.pageIndex] ?? null,
    pageNumber: state.pageIndex + 1,
    canGoPrevious: state.pageIndex > 0,
    canGoNext: state.hasMore && state.pageIndex + 1 < state.cursors.length,
    goPrevious,
    goNext,
    reset,
    recordPage,
  }
}
