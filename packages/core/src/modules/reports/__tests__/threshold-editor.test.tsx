/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { ThresholdEditor } from '../backend/reports/dashboards/[id]/ThresholdEditor'
import { TileSettingsDialog, type TileDraft } from '../backend/reports/dashboards/[id]/TileSettingsDialog'
import type { Threshold } from '../lib/dashboard-tiles'

const mockConfirm = jest.fn(async () => true)

jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: mockConfirm, ConfirmDialogElement: null }),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(async () => ({ ok: true, result: {} })),
}))

type HarnessProps = {
  initial: Threshold[]
  bounds?: { min: number; max: number }
  onChange: jest.Mock
  onValidityChange?: jest.Mock
}

function Harness({ initial, bounds, onChange, onValidityChange }: HarnessProps) {
  const [value, setValue] = React.useState<Threshold[]>(initial)
  return (
    <ThresholdEditor
      value={value}
      bounds={bounds}
      onValidityChange={onValidityChange}
      onChange={(next) => {
        onChange(next)
        setValue(next)
      }}
    />
  )
}

function sorted(thresholds: Threshold[]): Threshold[] {
  return [...thresholds].sort((a, b) => (a.upTo === null ? 1 : b.upTo === null ? -1 : a.upTo - b.upTo))
}

function lastCall(mock: jest.Mock): Threshold[] {
  return mock.mock.calls[mock.mock.calls.length - 1][0]
}

function endInputs(): HTMLInputElement[] {
  return screen.queryAllByLabelText(/^End of band \d+$/) as HTMLInputElement[]
}

describe('ThresholdEditor', () => {
  beforeEach(() => mockConfirm.mockClear())

  it('lists bands as ascending ranges and re-sorts only on blur', () => {
    const onChange = jest.fn()
    renderWithProviders(
      <Harness
        initial={[{ upTo: null, tone: 'success' }, { upTo: 60, tone: 'warning' }, { upTo: 20, tone: 'error' }]}
        bounds={{ min: 0, max: 100 }}
        onChange={onChange}
      />,
    )
    expect(endInputs().map((input) => input.value)).toEqual(['20', '60'])
    expect(screen.getAllByTestId('reports-band-start').map((node) => node.textContent)).toEqual(['From 0', 'From 20', 'From 60'])
    expect(screen.getAllByTestId('reports-band-end').map((node) => node.textContent)).toEqual(['100'])

    fireEvent.change(screen.getByLabelText('End of band 1'), { target: { value: '80' } })
    expect(endInputs().map((input) => input.value)).toEqual(['80', '60'])
    expect(screen.getByText('Must be above 80')).toBeTruthy()

    fireEvent.blur(screen.getByLabelText('End of band 1'))
    expect(endInputs().map((input) => input.value)).toEqual(['60', '80'])
    expect(screen.queryByText(/Must be/)).toBeNull()
    expect(sorted(lastCall(onChange))).toEqual([{ upTo: 60, tone: 'warning' }, { upTo: 80, tone: 'error' }, { upTo: null, tone: 'success' }])
  })

  it('adds two gauge bands split at the midpoint when there are none', () => {
    const onChange = jest.fn()
    renderWithProviders(<Harness initial={[]} bounds={{ min: 0, max: 100 }} onChange={onChange} />)
    fireEvent.click(screen.getByRole('button', { name: 'Add band' }))
    expect(lastCall(onChange)).toEqual([{ upTo: 50, tone: 'warning' }, { upTo: null, tone: 'success' }])
  })

  it('splits the widest gauge range at its midpoint', () => {
    const onChange = jest.fn()
    renderWithProviders(
      <Harness initial={[{ upTo: 20, tone: 'error' }, { upTo: null, tone: 'success' }]} bounds={{ min: 0, max: 100 }} onChange={onChange} />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Add band' }))
    expect(lastCall(onChange)).toEqual([{ upTo: 20, tone: 'error' }, { upTo: 60, tone: 'warning' }, { upTo: null, tone: 'success' }])
  })

  it('adds an open metric band, then appends previous + 1 when no range is bounded', () => {
    const onChange = jest.fn()
    renderWithProviders(<Harness initial={[]} onChange={onChange} />)
    fireEvent.click(screen.getByRole('button', { name: 'Add threshold' }))
    expect(lastCall(onChange)).toEqual([{ upTo: null, tone: 'success' }])
    expect(screen.getByTestId('reports-band-end').textContent).toBe('and above')
    expect(screen.getByTestId('reports-band-start').textContent).toBe('From lowest')

    fireEvent.click(screen.getByRole('button', { name: 'Add threshold' }))
    expect(lastCall(onChange)).toEqual([{ upTo: 1, tone: 'warning' }, { upTo: null, tone: 'success' }])

    fireEvent.click(screen.getByRole('button', { name: 'Add threshold' }))
    expect(lastCall(onChange)).toEqual([{ upTo: 1, tone: 'warning' }, { upTo: 2, tone: 'warning' }, { upTo: null, tone: 'success' }])
  })

  it('keeps bands when the gauge maximum shrinks and flags the out-of-range end', () => {
    const onChange = jest.fn()
    const onValidityChange = jest.fn()
    const initial: Threshold[] = [{ upTo: 80, tone: 'warning' }, { upTo: null, tone: 'success' }]
    const { rerender } = renderWithProviders(
      <Harness initial={initial} bounds={{ min: 0, max: 100 }} onChange={onChange} onValidityChange={onValidityChange} />,
    )
    expect(onValidityChange).toHaveBeenLastCalledWith(true)
    rerender(<Harness initial={initial} bounds={{ min: 0, max: 50 }} onChange={onChange} onValidityChange={onValidityChange} />)
    expect(screen.getByText('Must be below 50')).toBeTruthy()
    expect(endInputs().map((input) => input.value)).toEqual(['80'])
    expect(onValidityChange).toHaveBeenLastCalledWith(false)
    expect(onChange).not.toHaveBeenCalled()
  })

  it('shows a legacy final band ending at the maximum as the open last band and saves it as open-ended', () => {
    const onChange = jest.fn()
    renderWithProviders(
      <Harness initial={[{ upTo: 100, tone: 'success' }, { upTo: 50, tone: 'warning' }]} bounds={{ min: 0, max: 100 }} onChange={onChange} />,
    )
    expect(endInputs().map((input) => input.value)).toEqual(['50'])
    expect(screen.getByTestId('reports-band-end').textContent).toBe('100')
    expect(lastCall(onChange)).toEqual([{ upTo: 50, tone: 'warning' }, { upTo: null, tone: 'success' }])
  })

  it('draws the preview bar with one segment per range', () => {
    renderWithProviders(
      <Harness initial={[{ upTo: 25, tone: 'error' }, { upTo: null, tone: 'success' }]} bounds={{ min: 0, max: 100 }} onChange={jest.fn()} />,
    )
    const bar = screen.getByRole('img')
    expect(bar.getAttribute('aria-label')).toBe('Band preview: 0 to 25: error, 25 to 100: success')
    const segments = Array.from(bar.children) as HTMLElement[]
    expect(segments.map((segment) => segment.style.width)).toEqual(['25%', '75%'])
  })

  it('applies presets, asking before replacing existing bands', async () => {
    const onChange = jest.fn()
    renderWithProviders(<Harness initial={[]} bounds={{ min: 0, max: 100 }} onChange={onChange} />)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Higher is better' }))
    })
    expect(mockConfirm).not.toHaveBeenCalled()
    expect(lastCall(onChange)).toEqual([{ upTo: 33, tone: 'error' }, { upTo: 67, tone: 'warning' }, { upTo: null, tone: 'success' }])

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Lower is better' }))
    })
    expect(mockConfirm).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(lastCall(onChange)).toEqual([{ upTo: 33, tone: 'success' }, { upTo: 67, tone: 'warning' }, { upTo: null, tone: 'error' }]))
  })

  it('keeps the bands when the preset confirmation is cancelled', async () => {
    mockConfirm.mockResolvedValueOnce(false)
    const onChange = jest.fn()
    renderWithProviders(
      <Harness initial={[{ upTo: 40, tone: 'error' }, { upTo: null, tone: 'success' }]} bounds={{ min: 0, max: 100 }} onChange={onChange} />,
    )
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Lower is better' }))
    })
    expect(mockConfirm).toHaveBeenCalledTimes(1)
    expect(onChange).not.toHaveBeenCalled()
  })
})

describe('TileSettingsDialog band validity', () => {
  it('disables Apply while a gauge band is out of range', () => {
    const tile: TileDraft = {
      id: 'tile-1',
      kind: 'gauge',
      reportId: null,
      gauge: { measure: 'total', min: 0, max: 100, bands: [{ upTo: 40, tone: 'error' }, { upTo: null, tone: 'success' }] },
    } as unknown as TileDraft
    renderWithProviders(
      <TileSettingsDialog
        open
        onOpenChange={jest.fn()}
        tile={tile}
        reportDefinition={null}
        reportDatasetId={null}
        filters={[]}
        mapping={{}}
        onApply={jest.fn()}
      />,
    )
    const apply = screen.getByRole('button', { name: 'Apply' }) as HTMLButtonElement
    expect(apply.disabled).toBe(false)
    fireEvent.change(screen.getByLabelText('End of band 1'), { target: { value: '120' } })
    expect(screen.getByText('Must be below 100')).toBeTruthy()
    expect(apply.disabled).toBe(true)
  })
})
