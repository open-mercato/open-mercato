/** @jest-environment jsdom */
import * as React from 'react'
import { act, fireEvent } from '@testing-library/react'
import { renderToString } from 'react-dom/server'
import { hydrateRoot, type Root } from 'react-dom/client'
import { FilterBar } from '../FilterBar'

jest.mock('../FilterOverlay', () => ({ FilterOverlay: () => null }))
jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}))

describe('FilterBar search during page load', () => {
  let container: HTMLDivElement
  let root: Root | undefined
  beforeEach(() => {
    jest.useFakeTimers()
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(async () => {
    await act(async () => root?.unmount())
    root = undefined
    container.remove()
    jest.useRealTimers()
  })

  it.each([
    ['', 'sample0'],
    ['saved', 'edited'],
    ['saved', ''],
  ])('keeps edits from %j to %j through hydration and the first table update', async (initial, typed) => {
    const onSearchChange = jest.fn()
    const bar = (searchValue: string) => (
      <React.StrictMode>
        <FilterBar searchValue={searchValue} onSearchChange={onSearchChange} />
      </React.StrictMode>
    )
    container.innerHTML = renderToString(bar(initial))
    const input = container.querySelector<HTMLInputElement>('input[type=search]')!
    input.focus()
    fireEvent.input(input, { target: { value: typed } })
    expect(input).toHaveValue(typed)

    const onRecoverableError = jest.fn()
    await act(async () => { root = hydrateRoot(container, bar(initial), { onRecoverableError }) })
    await act(async () => { root?.render(bar(initial)) })
    expect(onRecoverableError).not.toHaveBeenCalled()
    expect(input).toHaveFocus()
    expect(input).toHaveValue(typed)
    act(() => { jest.advanceTimersByTime(999) })
    expect(onSearchChange).not.toHaveBeenCalled()
    act(() => { jest.advanceTimersByTime(1) })
    expect(onSearchChange).toHaveBeenCalledTimes(1)
    expect(onSearchChange).toHaveBeenCalledWith(typed)

    await act(async () => { root?.render(bar('external')) })
    expect(input).toHaveValue('external')
    act(() => { jest.advanceTimersByTime(1000) })
    expect(onSearchChange).toHaveBeenCalledTimes(1)
  })

  it('keeps the prefix typed before hydration when the user finishes typing afterwards', async () => {
    const onSearchChange = jest.fn()
    const bar = <FilterBar searchValue="" onSearchChange={onSearchChange} />
    container.innerHTML = renderToString(bar)
    const input = container.querySelector<HTMLInputElement>('input[type=search]')!
    input.focus()
    fireEvent.input(input, { target: { value: 'sample' } })
    await act(async () => { root = hydrateRoot(container, bar) })
    await act(async () => { root?.render(<FilterBar searchValue="" onSearchChange={onSearchChange} />) })
    act(() => { jest.advanceTimersByTime(500) })
    fireEvent.change(input, { target: { value: input.value + '0' } })
    act(() => { jest.advanceTimersByTime(1000) })
    expect(onSearchChange).toHaveBeenCalledTimes(1)
    expect(onSearchChange).toHaveBeenCalledWith('sample0')
  })

  it('does not reapply a saved query and still debounces later edits', async () => {
    const onSearchChange = jest.fn()
    const bar = <FilterBar searchValue="saved" onSearchChange={onSearchChange} />
    container.innerHTML = renderToString(bar)
    const input = container.querySelector<HTMLInputElement>('input[type=search]')!
    await act(async () => { root = hydrateRoot(container, bar) })
    act(() => { jest.advanceTimersByTime(1000) })
    expect(input).toHaveValue('saved')
    expect(onSearchChange).not.toHaveBeenCalled()

    fireEvent.change(input, { target: { value: 'sample' } })
    act(() => { jest.advanceTimersByTime(500) })
    fireEvent.change(input, { target: { value: 'sample0' } })
    act(() => { jest.advanceTimersByTime(1000) })
    expect(onSearchChange).toHaveBeenCalledTimes(1)
    expect(onSearchChange).toHaveBeenCalledWith('sample0')
  })
})
