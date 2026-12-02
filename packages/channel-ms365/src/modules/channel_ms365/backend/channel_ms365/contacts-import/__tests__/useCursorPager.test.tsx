/**
 * @jest-environment jsdom
 */
import { act, renderHook } from '@testing-library/react'
import { useCursorPager } from '../useCursorPager'

describe('useCursorPager', () => {
  it('starts on the first page without a cursor', () => {
    const { result } = renderHook(() => useCursorPager())
    expect(result.current.cursor).toBeNull()
    expect(result.current.pageNumber).toBe(1)
    expect(result.current.canGoPrevious).toBe(false)
    expect(result.current.canGoNext).toBe(false)
  })

  it('walks forward with the recorded nextCursor and back to the stored cursor', () => {
    const { result } = renderHook(() => useCursorPager())

    act(() => result.current.recordPage({ hasMore: true, nextCursor: 'cursor-2' }))
    expect(result.current.canGoNext).toBe(true)

    act(() => result.current.goNext())
    expect(result.current.cursor).toBe('cursor-2')
    expect(result.current.pageNumber).toBe(2)
    expect(result.current.canGoPrevious).toBe(true)
    expect(result.current.canGoNext).toBe(false)

    act(() => result.current.recordPage({ hasMore: true, nextCursor: 'cursor-3' }))
    act(() => result.current.goNext())
    expect(result.current.cursor).toBe('cursor-3')
    expect(result.current.pageNumber).toBe(3)

    act(() => result.current.recordPage({ hasMore: false, nextCursor: null }))
    expect(result.current.canGoNext).toBe(false)

    act(() => result.current.goPrevious())
    expect(result.current.cursor).toBe('cursor-2')
    expect(result.current.pageNumber).toBe(2)

    act(() => result.current.goPrevious())
    expect(result.current.cursor).toBeNull()
    expect(result.current.canGoPrevious).toBe(false)
  })

  it('ignores goNext until the current page reports more results', () => {
    const { result } = renderHook(() => useCursorPager())
    act(() => result.current.goNext())
    expect(result.current.pageNumber).toBe(1)

    act(() => result.current.recordPage({ hasMore: true, nextCursor: '' }))
    expect(result.current.canGoNext).toBe(false)
    act(() => result.current.goNext())
    expect(result.current.pageNumber).toBe(1)
  })

  it('drops forward cursors when a revisited page reports a different next cursor', () => {
    const { result } = renderHook(() => useCursorPager())
    act(() => result.current.recordPage({ hasMore: true, nextCursor: 'cursor-2' }))
    act(() => result.current.goNext())
    act(() => result.current.recordPage({ hasMore: true, nextCursor: 'cursor-3' }))
    act(() => result.current.goPrevious())
    act(() => result.current.recordPage({ hasMore: true, nextCursor: 'cursor-2b' }))
    act(() => result.current.goNext())
    expect(result.current.cursor).toBe('cursor-2b')
    expect(result.current.canGoNext).toBe(false)
  })

  it('resets to the first page', () => {
    const { result } = renderHook(() => useCursorPager())
    act(() => result.current.recordPage({ hasMore: true, nextCursor: 'cursor-2' }))
    act(() => result.current.goNext())
    act(() => result.current.reset())
    expect(result.current.cursor).toBeNull()
    expect(result.current.pageNumber).toBe(1)
  })
})
