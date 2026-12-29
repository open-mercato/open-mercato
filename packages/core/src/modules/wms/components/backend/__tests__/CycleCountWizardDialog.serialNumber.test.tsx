/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { CycleCountWizardDialog } from '../CycleCountWizardDialog'
import {
  buildCycleCountScopeQueue,
  fetchCycleCountOnHand,
  loadInventoryProfileForVariant,
} from '../inventoryMutationLoaders'

const UUID_WAREHOUSE = '11111111-1111-4111-8111-111111111111'
const UUID_ZONE = '22222222-2222-4222-8222-222222222222'
const UUID_VARIANT = '33333333-3333-4333-8333-333333333333'
const UUID_LOCATION = '55555555-5555-4555-8555-555555555555'
const UUID_OTHER_LOCATION = '66666666-6666-4666-8666-666666666666'
const UUID_USER = '99999999-9999-4999-8999-999999999999'

const SERIAL_REQUIRED_PLACEHOLDER = 'Enter serial number'
const REASON_PLACEHOLDER = 'Optional — leave empty to record “Cycle count”'

const mockT = (key: string, fallback: string, values?: Record<string, unknown>) =>
  (fallback ?? key).replace(/\{(\w+)\}/g, (original, field: string) => String(values?.[field] ?? original))
jest.mock('@open-mercato/shared/lib/i18n/context', () => ({ useT: () => mockT }))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))
jest.mock('../../../lib/flashMutationError', () => ({ flashMutationError: jest.fn() }))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({ apiCall: jest.fn() }))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: ({ operation }: { operation: () => Promise<unknown> }) => operation(),
    retryLastMutation: jest.fn(),
  }),
}))

jest.mock('@open-mercato/ui/backend/utils/serverErrors', () => ({ raiseCrudError: jest.fn(), readJsonSafe: jest.fn(async () => null) }))

jest.mock('@open-mercato/ui/backend/inputs/DateTimePicker', () => ({
  DateTimePicker: ({ placeholder }: { placeholder?: string }) => <input placeholder={placeholder} readOnly />,
}))

jest.mock('@open-mercato/ui/primitives/dialog', () => ({
  Dialog: ({ open, children }: { open: boolean; children: React.ReactNode }) =>
    open ? <div>{children}</div> : null,
  DialogContent: ({ children, onKeyDown }: React.HTMLAttributes<HTMLDivElement>) => <div onKeyDown={onKeyDown}>{children}</div>,
  DialogDescription: ({ children }: { children: React.ReactNode }) => <p>{children}</p>,
  DialogFooter: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>,
}))

jest.mock('@tanstack/react-query', () => ({ useQueryClient: () => ({ invalidateQueries: jest.fn(async () => undefined) }) }))

jest.mock('@open-mercato/ui/backend/inputs/ComboboxInput', () => ({
  ComboboxInput: ({
    placeholder,
    value,
    onChange,
  }: {
    placeholder: string
    value: string
    onChange: (next: string) => void
  }) => <input placeholder={placeholder} value={value} onChange={(event) => onChange(event.target.value)} />,
}))

jest.mock('../inventoryMutationLoaders', () => {
  const actual = jest.requireActual('../inventoryMutationLoaders')
  return {
    ...actual,
    loadWarehouseOptions: jest.fn(async () => []),
    loadZoneOptions: jest.fn(async () => []),
    loadBinLocationOptions: jest.fn(async () => []),
    loadLocationOptions: jest.fn(async () => []),
    loadAllLocations: jest.fn(async () => []),
    loadAssigneeOptions: jest.fn(async () => ({ options: [], canListUsers: true })),
    loadCatalogVariantOptions: jest.fn(async () => []),
    loadLotOptionsForBalanceLocation: jest.fn(async () => []),
    loadInventoryProfileForVariant: jest.fn(async () => null),
    resolveWarehouseLabel: jest.fn(async () => null),
    resolveZoneLabel: jest.fn(async () => null),
    resolveLocationLabel: jest.fn(async () => null),
    resolveCatalogVariantLabel: jest.fn(async () => null),
    resolveLotLabel: jest.fn(async () => null),
    resolveAssigneeLabel: jest.fn(async () => null),
    fetchCycleCountScopeEstimate: jest.fn(async () => ({ expectedSkus: 1, binCount: 1 })),
    fetchCycleCountOnHand: jest.fn(async () => '0'),
    buildCycleCountScopeQueue: jest.fn(async () => []),
  }
})

const access = {
  loading: false,
  organizationId: 'org-uuid-1',
  tenantId: 'tenant-uuid-1',
  userId: UUID_USER,
  scopeReady: true,
  canCycleCount: true,
} as unknown as React.ComponentProps<typeof CycleCountWizardDialog>['access']

async function startCounting(options: { fromBin?: string; expectError?: boolean } = {}) {
  render(<CycleCountWizardDialog open onOpenChange={jest.fn()} access={access} />)

  fireEvent.change(screen.getByPlaceholderText('Select warehouse'), {
    target: { value: UUID_WAREHOUSE },
  })
  fireEvent.change(await screen.findByPlaceholderText('Select zone'), {
    target: { value: UUID_ZONE },
  })
  if (options.fromBin) {
    fireEvent.change(screen.getByPlaceholderText('Start bin'), {
      target: { value: options.fromBin },
    })
  }
  await waitFor(() => expect(screen.getByDisplayValue('1')).toBeTruthy())
  fireEvent.click(screen.getByRole('button', { name: 'Start counting' }))
  if (!options.expectError) await screen.findByPlaceholderText('Select lot (optional)')
}

async function reviewAndCommit() {
  fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '0' } })
  await waitFor(() =>
    expect(
      (screen.getByRole('button', { name: 'Review variances' }) as HTMLButtonElement).disabled,
    ).toBe(false),
  )
  await act(async () => {
    await Promise.resolve()
  })
  fireEvent.click(screen.getByRole('button', { name: 'Review variances' }))
  await screen.findByPlaceholderText(REASON_PLACEHOLDER)
  fireEvent.click(screen.getByRole('button', { name: 'Commit & count next' }))
}

async function postedPayload(): Promise<Record<string, unknown>> {
  let calls: unknown[][] = []
  await waitFor(() => {
    calls = (apiCall as jest.Mock).mock.calls.filter(([url]) => url === '/api/wms/inventory/cycle-count')
    expect(calls).toHaveLength(1)
  })
  const init = calls[0][1] as { body: string }
  return JSON.parse(init.body) as Record<string, unknown>
}

function balanceLookups(): Array<Parameters<typeof fetchCycleCountOnHand>[0]> {
  return (fetchCycleCountOnHand as jest.Mock).mock.calls.map(([input]) => input as Parameters<typeof fetchCycleCountOnHand>[0])
}

describe('CycleCountWizardDialog serial number (issue #11339)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    ;(apiCall as jest.Mock).mockResolvedValue({
      ok: true,
      result: { ok: true, adjustmentDelta: '-1', movementId: null },
      response: { ok: true, status: 200 },
    })
    ;(loadInventoryProfileForVariant as jest.Mock).mockResolvedValue({ track_lot: false, track_serial: true })
    ;(fetchCycleCountOnHand as jest.Mock).mockResolvedValue('1')
    ;(buildCycleCountScopeQueue as jest.Mock).mockResolvedValue([])
  })

  it('counts the serial the operator types and drops it when the location changes', async () => {
    await startCounting()
    fireEvent.change(screen.getByPlaceholderText('Search variant or SKU'), { target: { value: UUID_VARIANT } })
    fireEvent.change(screen.getByPlaceholderText('Select location'), { target: { value: UUID_OTHER_LOCATION } })
    const serialInput = (await screen.findByPlaceholderText(SERIAL_REQUIRED_PLACEHOLDER)) as HTMLInputElement
    fireEvent.change(serialInput, { target: { value: 'SN-OTHER' } })
    fireEvent.change(screen.getByPlaceholderText('Select location'), { target: { value: UUID_LOCATION } })
    expect(serialInput.value).toBe('')
    fireEvent.change(serialInput, { target: { value: ' SN-2 ' } })

    await reviewAndCommit()

    const payload = await postedPayload()
    expect(payload.serialNumber).toBe('SN-2')
    expect(payload).not.toHaveProperty('lotId')
    expect(balanceLookups()).toContainEqual(expect.objectContaining({
      locationId: UUID_LOCATION,
      catalogVariantId: UUID_VARIANT,
      serialNumber: 'SN-2',
    }))
  })

  it('prefills and posts the serial of the scope-queue line being counted', async () => {
    ;(buildCycleCountScopeQueue as jest.Mock).mockResolvedValue([
      {
        locationId: UUID_LOCATION,
        locationCode: 'BIN-1',
        catalogVariantId: UUID_VARIANT,
        lotId: null,
        serialNumber: 'SN-Q1',
        expectedOnHand: 1,
      },
    ])
    await startCounting({ fromBin: UUID_LOCATION })

    const serialInput = (await screen.findByPlaceholderText(SERIAL_REQUIRED_PLACEHOLDER)) as HTMLInputElement
    await waitFor(() => expect(serialInput.value).toBe('SN-Q1'))

    await reviewAndCommit()

    const payload = await postedPayload()
    expect(payload.serialNumber).toBe('SN-Q1')
    expect(balanceLookups()).toContainEqual(expect.objectContaining({ serialNumber: 'SN-Q1' }))
    await screen.findByText('All 1 items counted — session complete')
    expect(screen.queryByRole('button', { name: 'Review variances' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Close session' })).toBeTruthy()
  })

  const queuedItem = {
    locationId: UUID_LOCATION, locationCode: 'BIN-1', catalogVariantId: UUID_VARIANT,
    lotId: null, serialNumber: 'SN-1', expectedOnHand: 1,
  }

  it('warns about the other serial for the same SKU until both are posted', async () => {
    jest.mocked(buildCycleCountScopeQueue).mockResolvedValue([queuedItem, { ...queuedItem, serialNumber: 'SN-2' }])
    await startCounting({ fromBin: UUID_LOCATION })
    await screen.findByDisplayValue('SN-1')
    await reviewAndCommit()
    await screen.findByDisplayValue('SN-2')
    expect((screen.getByRole('spinbutton') as HTMLInputElement).value).toBe('')
    expect(screen.getByText('Item 2 of 2')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Finish session (1)' }))
    expect(screen.getByText('1 item(s) still in scope — confirm to finish early.')).toBeTruthy()
    await reviewAndCommit()
    await screen.findByText('All 2 items counted — session complete')
    expect(screen.queryByRole('button', { name: 'Confirm finish' })).toBeNull()
  })

  it('does not mark the suggested bucket as counted when a different serial was posted', async () => {
    jest.mocked(buildCycleCountScopeQueue).mockResolvedValue([queuedItem])
    await startCounting({ fromBin: UUID_LOCATION })
    const serial = await screen.findByDisplayValue('SN-1')
    fireEvent.change(serial, { target: { value: 'SN-OTHER' } })
    await reviewAndCommit()
    expect((await postedPayload()).serialNumber).toBe('SN-OTHER')
    await screen.findByDisplayValue('SN-1')
    expect(screen.getByText('Item 1 of 1')).toBeTruthy()
  })

  it('keeps the same serial pending on a failed post', async () => {
    jest.mocked(buildCycleCountScopeQueue).mockResolvedValue([queuedItem])
    jest.mocked(apiCall).mockRejectedValueOnce(new Error('[internal] Network unavailable'))
    await startCounting({ fromBin: UUID_LOCATION })
    await screen.findByDisplayValue('SN-1')
    await reviewAndCommit()
    await postedPayload()
    await waitFor(() => expect((screen.getByRole('button', { name: 'Back' }) as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(screen.getByText('Item 1 of 1')).toBeTruthy()
    expect(screen.getByDisplayValue('SN-1')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Finish session/ })).toBeNull()
  })

  it('distinguishes an empty range from manual entry', async () => {
    await startCounting({ fromBin: UUID_LOCATION })
    expect(screen.getByText('No items found in range — enter location manually.')).toBeTruthy()
    expect(screen.queryByText(/session complete/)).toBeNull()
  })

  it('blocks counting until a failed range lookup is corrected', async () => {
    jest.mocked(buildCycleCountScopeQueue).mockRejectedValue(new Error('[internal] Range incomplete'))
    await startCounting({ fromBin: UUID_LOCATION, expectError: true })
    await screen.findByText('Could not load the complete range. Go back and check the selected bins.')
    expect(screen.queryByRole('button', { name: 'Review variances' })).toBeNull()
    expect(screen.queryByPlaceholderText('Select location')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    jest.mocked(buildCycleCountScopeQueue).mockResolvedValue([queuedItem])
    fireEvent.click(screen.getByRole('button', { name: 'Start counting' }))
    await screen.findByDisplayValue('SN-1')
  })

  it('blocks continuing to review a serial-tracked variant with a blank serial', async () => {
    await startCounting()
    fireEvent.change(screen.getByPlaceholderText('Search variant or SKU'), { target: { value: UUID_VARIANT } })
    fireEvent.change(screen.getByPlaceholderText('Select location'), { target: { value: UUID_LOCATION } })
    await screen.findByPlaceholderText(SERIAL_REQUIRED_PLACEHOLDER)
    fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '0' } })

    await waitFor(() =>
      expect(
        (screen.getByRole('button', { name: 'Review variances' }) as HTMLButtonElement).disabled,
      ).toBe(false),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Review variances' }))

    await screen.findByText('Serial number is required for this variant.')
    expect(screen.queryByPlaceholderText(REASON_PLACEHOLDER)).toBeNull()
    expect(apiCall).not.toHaveBeenCalledWith('/api/wms/inventory/cycle-count', expect.anything())
  })

  it('requires an explicit count, including on keyboard submit, and posts an intentional zero', async () => {
    jest.mocked(buildCycleCountScopeQueue).mockResolvedValue([{ ...queuedItem, serialNumber: null, expectedOnHand: 12 }])
    jest.mocked(loadInventoryProfileForVariant).mockResolvedValue(null)
    jest.mocked(fetchCycleCountOnHand).mockResolvedValue('12')
    await startCounting({ fromBin: UUID_LOCATION })
    const count = screen.getByRole('spinbutton') as HTMLInputElement
    const review = screen.getByRole('button', { name: 'Review variances' }) as HTMLButtonElement
    await waitFor(() => expect(count.disabled).toBe(false))
    expect(count.value).toBe('')
    expect(review.disabled).toBe(true)
    fireEvent.change(count, { target: { value: '12' } })
    await waitFor(() => expect(review.disabled).toBe(false))
    for (const value of ['', '-1', '0.00001']) {
      fireEvent.change(count, { target: { value } })
      expect(review.disabled).toBe(true)
      if (value) expect(screen.getByText('Enter zero or a positive quantity with up to four decimal places.')).toBeTruthy()
      fireEvent.keyDown(count, { key: 'Enter', ctrlKey: true })
      fireEvent.keyDown(count, { key: 'Enter', metaKey: true })
      fireEvent.submit(count.closest('form') as HTMLFormElement)
      expect(screen.queryByPlaceholderText(REASON_PLACEHOLDER)).toBeNull()
    }
    expect(apiCall).not.toHaveBeenCalled()
    fireEvent.change(count, { target: { value: '0' } })
    fireEvent.keyDown(count, { key: 'Enter', ctrlKey: true })
    fireEvent.click(await screen.findByRole('button', { name: 'Commit & count next' }))
    expect(await postedPayload()).toMatchObject({ countedQuantity: 0, expectedOnHand: '12' })
  })

  it('preserves the entered scale when stepping a fractional count', async () => {
    jest.mocked(buildCycleCountScopeQueue).mockResolvedValue([{ ...queuedItem, serialNumber: null }])
    jest.mocked(loadInventoryProfileForVariant).mockResolvedValue(null)
    jest.mocked(fetchCycleCountOnHand).mockResolvedValue('0.1')
    await startCounting({ fromBin: UUID_LOCATION })
    const count = screen.getByRole('spinbutton') as HTMLInputElement
    await waitFor(() => expect(count.disabled).toBe(false))
    fireEvent.change(count, { target: { value: '1.3' } })
    await waitFor(() => expect((screen.getByRole('button', { name: 'Review variances' }) as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(screen.getByRole('button', { name: 'Decrease quantity' }))
    expect(count.value).toBe('0.3')
    fireEvent.click(screen.getByRole('button', { name: 'Review variances' }))
    const commit = await screen.findByRole('button', { name: 'Commit & count next' })
    expect(screen.getByText('+0.2', { exact: true })).toBeTruthy()
    fireEvent.click(commit)
    expect(await postedPayload()).toMatchObject({ countedQuantity: 0.3 })
  })

  it('shows the serial field for a variant that only inherits serial tracking from its product-level profile', async () => {
    const actualLoaders = jest.requireActual('../inventoryMutationLoaders')
    ;(loadInventoryProfileForVariant as jest.Mock).mockImplementation(actualLoaders.loadInventoryProfileForVariant)
    ;(apiCall as jest.Mock).mockImplementation(async (url: string) => {
      if (url.startsWith('/api/wms/inventory-profiles') && url.includes('catalogVariantId=')) {
        return { ok: true, result: { items: [] }, response: { ok: true, status: 200 } }
      }
      if (url.startsWith('/api/catalog/variants') || url.startsWith('/api/wms/catalog-variant-labels')) {
        return {
          ok: true,
          result: { items: [{ id: UUID_VARIANT, product_id: 'product-uuid-1' }] },
          response: { ok: true, status: 200 },
        }
      }
      if (url.startsWith('/api/wms/inventory-profiles') && url.includes('catalogProductId=')) {
        return {
          ok: true,
          result: { items: [{ track_lot: false, track_serial: true }] },
          response: { ok: true, status: 200 },
        }
      }
      return { ok: true, result: { items: [] }, response: { ok: true, status: 200 } }
    })

    await startCounting()
    fireEvent.change(screen.getByPlaceholderText('Search variant or SKU'), { target: { value: UUID_VARIANT } })

    await screen.findByPlaceholderText(SERIAL_REQUIRED_PLACEHOLDER)
  })

  it('debounces balance lookups while typing a serial number instead of firing on every keystroke', async () => {
    jest.useFakeTimers()
    try {
      await startCounting()
      fireEvent.change(screen.getByPlaceholderText('Search variant or SKU'), { target: { value: UUID_VARIANT } })
      fireEvent.change(screen.getByPlaceholderText('Select location'), { target: { value: UUID_LOCATION } })
      const serialInput = (await screen.findByPlaceholderText(SERIAL_REQUIRED_PLACEHOLDER)) as HTMLInputElement

      ;(fetchCycleCountOnHand as jest.Mock).mockClear()
      fireEvent.change(serialInput, { target: { value: 'S' } })
      fireEvent.change(serialInput, { target: { value: 'SN' } })
      fireEvent.change(serialInput, { target: { value: 'SN-123' } })

      await act(async () => {
        jest.advanceTimersByTime(200)
      })
      expect(fetchCycleCountOnHand).not.toHaveBeenCalled()

      await act(async () => {
        jest.advanceTimersByTime(150)
      })
      await waitFor(() =>
        expect(balanceLookups()).toEqual([
          expect.objectContaining({
            locationId: UUID_LOCATION,
            catalogVariantId: UUID_VARIANT,
            serialNumber: 'SN-123',
          }),
        ]),
      )
    } finally {
      jest.useRealTimers()
    }
  })
})
