/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { GroupPickerField, SalesTaxRateGroupPickerField } from '../GroupPickerField'

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (_key: string, fallback?: string, params?: Record<string, string | number>) => {
    const template = fallback ?? _key
    if (!params) return template
    return Object.entries(params).reduce(
      (acc, [paramKey, paramValue]) => acc.replaceAll(`{${paramKey}}`, String(paramValue)),
      template,
    )
  },
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  readApiResultOrThrow: jest.fn(),
}))

const mockedReadApiResultOrThrow = readApiResultOrThrow as jest.MockedFunction<typeof readApiResultOrThrow>

const DELETED_GROUP_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ACTIVE_GROUP_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

describe('GroupPickerField', () => {
  beforeEach(() => {
    mockedReadApiResultOrThrow.mockReset()
  })

  it('never displays the raw UUID for a soft-deleted group, renders the unknown tag, and lets the user clear it', async () => {
    let resolveLookup: (value: { items: Array<Record<string, unknown>> }) => void = () => {}
    mockedReadApiResultOrThrow.mockReturnValue(
      new Promise((resolve) => {
        resolveLookup = resolve
      }),
    )

    const onChange = jest.fn()
    function ControlledHost() {
      const [val, setVal] = React.useState<string | null>(DELETED_GROUP_ID)
      return (
        <GroupPickerField
          context={{}}
          value={val}
          onChange={(next) => {
            onChange(next)
            setVal(next as string | null)
          }}
        />
      )
    }

    render(<ControlledHost />)

    const input = screen.getByRole('combobox') as HTMLInputElement
    // While lookup is pending, do not flash the raw UUID in the input
    expect(input.disabled).toBe(true)
    expect(input.value).toBe('')
    expect(input.value).not.toContain(DELETED_GROUP_ID)

    await act(async () => {
      resolveLookup({ items: [] })
    })

    await waitFor(() => {
      expect(input.disabled).toBe(false)
      expect(input.value).toBe('Deleted or unknown group')
    })
    expect(input.value).not.toContain(DELETED_GROUP_ID)
    expect(screen.getByText(`Unknown group (${DELETED_GROUP_ID})`)).toBeTruthy()
    expect(mockedReadApiResultOrThrow).toHaveBeenCalledTimes(1)

    const clearButton = screen.getByRole('button', { name: 'Clear value' })
    fireEvent.click(clearButton)

    expect(onChange).toHaveBeenCalledWith(null)
    await waitFor(() => expect(input.value).toBe(''))
    expect(screen.queryByText(`Unknown group (${DELETED_GROUP_ID})`)).toBeNull()
  })

  it('allows clearing a soft-deleted group via keyboard emptying and Enter', async () => {
    mockedReadApiResultOrThrow.mockResolvedValue({ items: [] })
    const onChange = jest.fn()

    render(<GroupPickerField context={{}} value={DELETED_GROUP_ID} onChange={onChange} />)

    const input = screen.getByRole('combobox') as HTMLInputElement
    await waitFor(() => expect(input.value).toBe('Deleted or unknown group'))

    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: '' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    expect(onChange).toHaveBeenCalledWith(null)
  })

  it('does not re-query a deleted group id when loading replacement suggestions', async () => {
    mockedReadApiResultOrThrow.mockImplementation(async (url) => {
      if (typeof url === 'string' && url.includes(`ids=${DELETED_GROUP_ID}`)) {
        return { items: [] }
      }
      return {
        items: [{ id: ACTIVE_GROUP_ID, code: 'vip', name: 'VIP', priority: 10 }],
      }
    })

    render(<GroupPickerField context={{}} value={DELETED_GROUP_ID} onChange={jest.fn()} />)
    const input = screen.getByRole('combobox') as HTMLInputElement
    await waitFor(() => expect(input.value).toBe('Deleted or unknown group'))

    fireEvent.focus(input)
    await waitFor(() => {
      expect(mockedReadApiResultOrThrow).toHaveBeenCalledWith(
        expect.stringContaining('pageSize=20'),
        undefined,
        expect.anything(),
      )
    })

    const deletedIdLookups = mockedReadApiResultOrThrow.mock.calls.filter(
      ([url]) => typeof url === 'string' && url.includes(`ids=${DELETED_GROUP_ID}`),
    )
    expect(deletedIdLookups).toHaveLength(1)
  })

  it('resolves an active customer group label in a single lookup and allows clearing', async () => {
    mockedReadApiResultOrThrow.mockResolvedValue({
      items: [{ id: ACTIVE_GROUP_ID, code: 'vip', name: 'VIP', priority: 10 }],
    })
    const onChange = jest.fn()

    render(<GroupPickerField context={{}} value={ACTIVE_GROUP_ID} onChange={onChange} />)

    const input = screen.getByRole('combobox') as HTMLInputElement
    await waitFor(() => expect(input.value).toBe('VIP (vip)'))
    expect(screen.queryByText(/Unknown group/)).toBeNull()
    expect(mockedReadApiResultOrThrow).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: 'Clear value' }))
    expect(onChange).toHaveBeenCalledWith(null)
  })

  it('respects clearable={false} when explicitly passed', async () => {
    mockedReadApiResultOrThrow.mockResolvedValue({
      items: [{ id: ACTIVE_GROUP_ID, code: 'vip', name: 'VIP', priority: 10 }],
    })

    render(<GroupPickerField context={{}} value={ACTIVE_GROUP_ID} onChange={jest.fn()} clearable={false} />)

    const input = screen.getByRole('combobox') as HTMLInputElement
    await waitFor(() => expect(input.value).toBe('VIP (vip)'))
    expect(screen.queryByRole('button', { name: 'Clear value' })).toBeNull()
  })

  it('keeps SalesTaxRateGroupPickerField clearable with the same deleted-group handling', async () => {
    mockedReadApiResultOrThrow.mockResolvedValue({ items: [] })
    const onChange = jest.fn()

    render(<SalesTaxRateGroupPickerField context={{}} value={DELETED_GROUP_ID} onChange={onChange} />)

    const input = screen.getByRole('combobox') as HTMLInputElement
    await waitFor(() => expect(input.value).toBe('Deleted or unknown group'))
    expect(screen.getByText(`Unknown group (${DELETED_GROUP_ID})`)).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Clear value' }))
    expect(onChange).toHaveBeenCalledWith(null)
  })
})
