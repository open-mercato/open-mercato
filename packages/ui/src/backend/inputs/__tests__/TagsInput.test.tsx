/** @jest-environment jsdom */
import * as React from 'react'
import { act, fireEvent, screen } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../../../primitives/dialog'
import { TagsInput } from '../TagsInput'

const escapeSuggestions = [{ value: 'user-admin', label: 'admin@acme.com' }]

describe('TagsInput', () => {
  afterEach(() => {
    jest.useRealTimers()
  })

  it('does not add the typed query when selecting a suggestion', () => {
    function Harness() {
      const [value, setValue] = React.useState<string[]>([])

      return (
        <div>
          <TagsInput
            value={value}
            onChange={setValue}
            suggestions={[
              {
                value: 'catalog.product.deleted',
                label: 'Product Deleted',
              },
            ]}
          />
          <output data-testid="value">{JSON.stringify(value)}</output>
        </div>
      )
    }

    renderWithProviders(<Harness />)

    const input = screen.getByRole('textbox')
    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: 'prod' } })

    const suggestion = screen.getByRole('button', { name: /Product Deleted/i })
    fireEvent.mouseDown(suggestion)
    fireEvent.blur(input)
    fireEvent.click(suggestion)

    expect(screen.getByTestId('value')).toHaveTextContent('["catalog.product.deleted"]')
    expect(screen.queryByText('prod')).not.toBeInTheDocument()
  })

  it('keeps a picked async suggestion label after the suggestion list refreshes', async () => {
    jest.useFakeTimers()

    const firstPageRoles = Array.from({ length: 20 }, (_, index) => ({
      value: `role-${index}`,
      label: `Role ${index}`,
    }))
    const searchResults = [{ value: 'role-uuid-1', label: 'Warehouse Supervisor' }, ...firstPageRoles]
    const loadSuggestions = jest.fn().mockImplementation((query?: string) => {
      const queryTrimmed = query?.trim() ?? ''
      return Promise.resolve(queryTrimmed ? searchResults : firstPageRoles)
    })

    function Harness() {
      const [value, setValue] = React.useState<string[]>([])

      return (
        <div>
          <TagsInput value={value} onChange={setValue} loadSuggestions={loadSuggestions} />
          <output data-testid="value">{JSON.stringify(value)}</output>
        </div>
      )
    }

    renderWithProviders(<Harness />)

    const input = screen.getByRole('textbox')
    await act(async () => {
      fireEvent.focus(input)
      jest.advanceTimersByTime(300)
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })

    await act(async () => {
      fireEvent.change(input, { target: { value: 'ware' } })
      jest.advanceTimersByTime(300)
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    fireEvent.click(screen.getByRole('button', { name: /Warehouse Supervisor/ }))

    expect(screen.getByTestId('value')).toHaveTextContent('["role-uuid-1"]')
    expect(screen.getByText('Warehouse Supervisor')).toBeInTheDocument()

    // Picking cleared the query, so the debounced load refreshes back to the
    // first page, which no longer contains the picked role.
    await act(async () => {
      jest.advanceTimersByTime(300)
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(screen.getByText('Warehouse Supervisor')).toBeInTheDocument()
    expect(screen.queryByText('role-uuid-1')).not.toBeInTheDocument()

    jest.useRealTimers()
  })

  it('drops an unselected async option from the suggestions once a later refresh no longer returns it', async () => {
    jest.useFakeTimers()

    const firstResults = [
      { value: 'role-uuid-1', label: 'Warehouse Supervisor' },
      { value: 'role-uuid-2', label: 'Warehouse Manager' },
    ]
    const laterResults = [{ value: 'role-uuid-3', label: 'Warehouse Clerk' }]
    const loadSuggestions = jest.fn()
      .mockResolvedValueOnce(firstResults)
      .mockResolvedValue(laterResults)

    function Harness() {
      const [value, setValue] = React.useState<string[]>([])

      return (
        <div>
          <TagsInput value={value} onChange={setValue} loadSuggestions={loadSuggestions} />
          <output data-testid="value">{JSON.stringify(value)}</output>
        </div>
      )
    }

    renderWithProviders(<Harness />)

    const input = screen.getByRole('textbox')
    await act(async () => {
      fireEvent.focus(input)
      jest.advanceTimersByTime(300)
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })

    await act(async () => {
      fireEvent.change(input, { target: { value: 'ware' } })
      jest.advanceTimersByTime(300)
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(screen.getByRole('button', { name: /Warehouse Supervisor/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Warehouse Manager/ })).toBeInTheDocument()

    // Picking the manager clears the query, so the debounced refresh returns
    // neither the picked option nor the unselected Warehouse Supervisor.
    fireEvent.click(screen.getByRole('button', { name: /Warehouse Manager/ }))

    expect(screen.getByTestId('value')).toHaveTextContent('["role-uuid-2"]')
    expect(screen.getByText('Warehouse Manager')).toBeInTheDocument()

    await act(async () => {
      jest.advanceTimersByTime(300)
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })

    // The unselected option from the previous query must not linger in the
    // suggestions, while the picked option keeps its label.
    expect(screen.getByRole('button', { name: 'Warehouse Clerk' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Warehouse Supervisor' })).not.toBeInTheDocument()
    expect(screen.getByText('Warehouse Manager')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Warehouse Manager' })).not.toBeInTheDocument()

    jest.useRealTimers()
  })

  it('preserves rapid consecutive inserts before the parent rerenders', () => {
    jest.useFakeTimers()

    function Harness() {
      const [value, setValue] = React.useState<string[]>([])

      const handleChange = React.useCallback((next: string[]) => {
        window.setTimeout(() => {
          setValue(next)
        }, 10)
      }, [])

      return (
        <div>
          <TagsInput value={value} onChange={handleChange} />
          <output data-testid="value">{JSON.stringify(value)}</output>
        </div>
      )
    }

    renderWithProviders(<Harness />)

    const input = screen.getByRole('textbox')
    act(() => {
      fireEvent.change(input, { target: { value: 'first-tag' } })
      fireEvent.keyDown(input, { key: 'Enter' })
      fireEvent.change(input, { target: { value: 'second-tag' } })
      fireEvent.keyDown(input, { key: 'Enter' })
      jest.runAllTimers()
    })

    expect(screen.getByTestId('value')).toHaveTextContent('["first-tag","second-tag"]')

    jest.useRealTimers()
  })

  it('skips loading suggestions on the first programmatic focus when suppressed', async () => {
    jest.useFakeTimers()

    const loadSuggestions = jest.fn().mockResolvedValue([
      { value: 'catalog.product.deleted', label: 'Product Deleted' },
    ])

    function Harness() {
      const [value, setValue] = React.useState<string[]>([])

      return (
        <TagsInput
          value={value}
          onChange={setValue}
          autoFocus
          suppressInitialSuggestionsOnFocus
          loadSuggestions={loadSuggestions}
        />
      )
    }

    const { getByRole } = renderWithProviders(<Harness />)
    const input = getByRole('textbox')

    await act(async () => {
      jest.advanceTimersByTime(300)
      await Promise.resolve()
    })

    expect(loadSuggestions).not.toHaveBeenCalled()

    expect(loadSuggestions).not.toHaveBeenCalled()

    jest.useRealTimers()
  })

  it('lets a long suggestion label wrap instead of widening the page', () => {
    const longLabel = 'warehouse_supervisor_with_an_extremely_long_unbroken_role_name'
    renderWithProviders(
      <TagsInput
        value={[]}
        onChange={jest.fn()}
        suggestions={[{ value: 'role-long', label: longLabel, description: longLabel }]}
      />,
    )

    fireEvent.focus(screen.getByRole('textbox'))

    const suggestion = screen.getByRole('button', { name: new RegExp(longLabel) })
    expect(suggestion).toHaveClass('whitespace-normal', 'h-auto', 'min-w-0')
    expect(suggestion).not.toHaveClass('whitespace-nowrap', 'h-8')
    for (const text of screen.getAllByText(longLabel)) {
      expect(text).toHaveClass('wrap-anywhere', 'max-w-full')
    }
  })

  describe('closeSuggestionsOnSelect', () => {
    const pickSuggestions = [
      { value: 'cat-1', label: 'Category One' },
      { value: 'cat-2', label: 'Category Two' },
    ]

    function PickHarness({ closeSuggestionsOnSelect }: { closeSuggestionsOnSelect?: boolean }) {
      const [value, setValue] = React.useState<string[]>([])
      return (
        <TagsInput
          value={value}
          onChange={setValue}
          suggestions={pickSuggestions}
          closeSuggestionsOnSelect={closeSuggestionsOnSelect}
        />
      )
    }

    it('keeps the remaining suggestions open after a pick by default', () => {
      renderWithProviders(<PickHarness />)
      const input = screen.getByRole('textbox')
      fireEvent.focus(input)
      fireEvent.click(screen.getByRole('button', { name: /Category One/ }))

      expect(screen.getByRole('button', { name: /Category Two/ })).toBeInTheDocument()
    })

    it('dismisses the suggestions after a pick when opted in and reopens them on the next interaction', () => {
      renderWithProviders(<PickHarness closeSuggestionsOnSelect />)
      const input = screen.getByRole('textbox')
      fireEvent.focus(input)
      fireEvent.click(screen.getByRole('button', { name: /Category One/ }))

      expect(screen.queryByRole('button', { name: /Category Two/ })).not.toBeInTheDocument()

      fireEvent.mouseDown(input)

      expect(screen.getByRole('button', { name: /Category Two/ })).toBeInTheDocument()
    })
  })

  describe('Escape on the suggestions list', () => {
    it('closes only the suggestions and keeps Escape away from the host', () => {
      const onHostKeyDown = jest.fn()

      renderWithProviders(
        <div onKeyDown={onHostKeyDown}>
          <TagsInput value={[]} onChange={jest.fn()} suggestions={escapeSuggestions} />
        </div>,
      )

      const input = screen.getByRole('textbox')
      fireEvent.change(input, { target: { value: 'adm' } })
      expect(screen.getByRole('button', { name: /admin@acme\.com/ })).toBeInTheDocument()

      fireEvent.keyDown(input, { key: 'Escape' })

      expect(screen.queryByRole('button', { name: /admin@acme\.com/ })).not.toBeInTheDocument()
      expect(onHostKeyDown).not.toHaveBeenCalled()
      expect(input).toHaveValue('adm')
    })

    it('lets Escape reach the host once the suggestions are closed', () => {
      const onHostKeyDown = jest.fn()

      renderWithProviders(
        <div onKeyDown={(event) => onHostKeyDown(event.key)}>
          <TagsInput value={[]} onChange={jest.fn()} suggestions={escapeSuggestions} />
        </div>,
      )

      const input = screen.getByRole('textbox')
      fireEvent.change(input, { target: { value: 'adm' } })
      fireEvent.keyDown(input, { key: 'Escape' })
      fireEvent.keyDown(input, { key: 'Escape' })

      expect(onHostKeyDown).toHaveBeenCalledTimes(1)
      expect(onHostKeyDown).toHaveBeenCalledWith('Escape')
    })

    it('reopens the suggestions when the user keeps typing', () => {
      renderWithProviders(
        <TagsInput value={[]} onChange={jest.fn()} suggestions={escapeSuggestions} />,
      )

      const input = screen.getByRole('textbox')
      fireEvent.change(input, { target: { value: 'adm' } })
      fireEvent.keyDown(input, { key: 'Escape' })
      fireEvent.change(input, { target: { value: 'admi' } })

      expect(screen.getByRole('button', { name: /admin@acme\.com/ })).toBeInTheDocument()
    })

    it('keeps an enclosing dialog open', () => {
      const onOpenChange = jest.fn()

      renderWithProviders(
        <Dialog open onOpenChange={onOpenChange}>
          <DialogContent>
            <DialogTitle>Compose</DialogTitle>
            <DialogDescription>Compose a message.</DialogDescription>
            <TagsInput value={[]} onChange={jest.fn()} suggestions={escapeSuggestions} />
          </DialogContent>
        </Dialog>,
      )

      const input = screen.getByRole('textbox')
      fireEvent.change(input, { target: { value: 'adm' } })
      fireEvent.keyDown(input, { key: 'Escape' })

      expect(screen.queryByRole('button', { name: /admin@acme\.com/ })).not.toBeInTheDocument()
      expect(onOpenChange).not.toHaveBeenCalled()

      fireEvent.keyDown(input, { key: 'Escape' })

      expect(onOpenChange).toHaveBeenCalledWith(false)
    })
  })

  it('lets a long tag label wrap inside the input instead of widening the page', () => {
    const longLabel = 'qa_9521_warehouse_lead_with_a_very_long_role_name_that_has_no_spaces'
    renderWithProviders(<TagsInput value={[longLabel]} onChange={() => {}} />)

    const label = screen.getByText(longLabel)
    expect(label).toHaveClass('wrap-anywhere')
    expect(label).not.toHaveClass('whitespace-nowrap')
    expect(label.closest('[data-slot="tag"]')).toHaveClass('max-w-full')
  })
})
