/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { raiseCrudError, readJsonSafe } from '@open-mercato/ui/backend/utils/serverErrors'
import { CycleCountWizardDialog } from '../CycleCountWizardDialog'
import { fetchCycleCountOnHand } from '../inventoryMutationLoaders'

const UUID_WAREHOUSE = '11111111-1111-4111-8111-111111111111'
const UUID_ZONE = '22222222-2222-4222-8222-222222222222'
const UUID_VARIANT = '33333333-3333-4333-8333-333333333333'
const UUID_LOCATION = '55555555-5555-4555-8555-555555555555'
const UUID_USER = '99999999-9999-4999-8999-999999999999'

const REASON_PLACEHOLDER = 'Optional — leave empty to record “Cycle count”'

const mockT = jest.fn((key: string, fallback: string, vars?: Record<string, string | number>) =>
  (fallback ?? key).replace(/\{(\w+)\}/g, (match, name: string) =>
    vars && name in vars ? String(vars[name]) : match,
  ))
jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => mockT,
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

jest.mock('../../../lib/flashMutationError', () => ({
  flashMutationError: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: ({ operation }: { operation: () => Promise<unknown> }) => operation(),
    retryLastMutation: jest.fn(),
  }),
}))

jest.mock('@open-mercato/ui/backend/utils/serverErrors', () => ({
  raiseCrudError: jest.fn(),
  readJsonSafe: jest.fn(async () => null),
}))

jest.mock('@open-mercato/ui/backend/inputs/DateTimePicker', () => ({
  DateTimePicker: ({ placeholder }: { placeholder?: string }) => <input placeholder={placeholder} readOnly />,
}))

jest.mock('@open-mercato/ui/primitives/dialog', () => ({
  Dialog: ({ open, children }: { open: boolean; children: React.ReactNode }) =>
    open ? <div>{children}</div> : null,
  DialogContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogDescription: ({ children }: { children: React.ReactNode }) => <p>{children}</p>,
  DialogFooter: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>,
}))

const mockInvalidateQueries = jest.fn(async () => undefined)

jest.mock('@tanstack/react-query', () => ({
  useQueryClient: () => ({ invalidateQueries: mockInvalidateQueries }),
}))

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
  canAdjust: true,
  canReceive: true,
  canReserve: true,
  canCycleCount: true,
  canImport: true,
  canMove: true,
  canRelease: true,
} as unknown as React.ComponentProps<typeof CycleCountWizardDialog>['access']

async function advanceToReviewStep(countedQuantity = '0', assigneeId?: string): Promise<HTMLTextAreaElement> {
  render(<CycleCountWizardDialog open onOpenChange={jest.fn()} access={access} />)

  if (assigneeId) {
    fireEvent.change(await screen.findByPlaceholderText('Select assignee'), {
      target: { value: assigneeId },
    })
  }

  fireEvent.change(screen.getByPlaceholderText('Select warehouse'), {
    target: { value: UUID_WAREHOUSE },
  })
  fireEvent.change(await screen.findByPlaceholderText('Select zone'), {
    target: { value: UUID_ZONE },
  })
  await waitFor(() => expect(screen.getByDisplayValue('1')).toBeTruthy())
  fireEvent.click(screen.getByRole('button', { name: 'Start counting' }))

  await screen.findByPlaceholderText('Select lot (optional)')
  fireEvent.change(screen.getByPlaceholderText('Search variant or SKU'), {
    target: { value: UUID_VARIANT },
  })
  fireEvent.change(screen.getByPlaceholderText('Select location'), {
    target: { value: UUID_LOCATION },
  })
  fireEvent.change(screen.getByRole('spinbutton'), {
    target: { value: countedQuantity },
  })
  await waitFor(() =>
    expect(
      (screen.getByRole('button', { name: 'Review variances' }) as HTMLButtonElement).disabled,
    ).toBe(false),
  )
  await act(async () => {
    await Promise.resolve()
  })
  fireEvent.click(screen.getByRole('button', { name: 'Review variances' }))

  return (await screen.findByPlaceholderText(REASON_PLACEHOLDER)) as HTMLTextAreaElement
}

function postedPayloads(): Array<Record<string, unknown>> {
  return (apiCall as jest.Mock).mock.calls.filter(
    ([url]) => url === '/api/wms/inventory/cycle-count',
  ).map(([, init]: [string, { body: string }]) => JSON.parse(init.body) as Record<string, unknown>)
}

function postedPayload(): Record<string, unknown> {
  const payloads = postedPayloads()
  expect(payloads).toHaveLength(1)
  return payloads[0]
}

describe('CycleCountWizardDialog reason field (issue #11174)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    ;(apiCall as jest.Mock).mockResolvedValue({
      ok: true,
      result: { ok: true, adjustmentDelta: '0', movementId: null },
      response: { ok: true, status: 200 },
    })
  })

  it('localizes incomplete setup validation instead of showing raw zod messages', async () => {
    render(<CycleCountWizardDialog open onOpenChange={jest.fn()} access={access} />)
    await act(async () => { await Promise.resolve() })

    fireEvent.submit(screen.getByRole('button', { name: 'Start counting' }).closest('form')!)

    expect(await screen.findByText('Select a warehouse first.')).toBeTruthy()
    expect(screen.getByText('Select zone')).toBeTruthy()
    expect(screen.getByText('Enter a whole number of at least one.')).toBeTruthy()
    expect(screen.queryByText(/Invalid UUID|Too small/)).toBeNull()
  })

  it('does not pre-fill the Reason field with the internal cycle_count code', async () => {
    const reasonField = await advanceToReviewStep()
    expect(reasonField.value).not.toBe('cycle_count')
    expect(reasonField.value).toBe('')
  })

  it('records the stable cycle_count reason when the Reason field is left empty', async () => {
    await advanceToReviewStep()
    fireEvent.click(screen.getByRole('button', { name: 'Commit & count next' }))

    await waitFor(() => expect(postedPayload().reason).toBe('cycle_count'))
  })

  it('records the stable cycle_count reason when the Reason field holds only whitespace', async () => {
    const reasonField = await advanceToReviewStep()
    fireEvent.change(reasonField, { target: { value: '   ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Commit & count next' }))

    await waitFor(() => expect(postedPayload().reason).toBe('cycle_count'))
  })

  it('sends the reason the operator typed', async () => {
    const reasonField = await advanceToReviewStep()
    fireEvent.change(reasonField, { target: { value: '  Recount after damaged pallet  ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Commit & count next' }))

    await waitFor(() => expect(postedPayload().reason).toBe('Recount after damaged pallet'))
  })

  it('clears the Reason field again for the next line after a commit', async () => {
    const reasonField = await advanceToReviewStep()
    fireEvent.change(reasonField, { target: { value: 'Recount' } })
    fireEvent.click(screen.getByRole('button', { name: 'Commit & count next' }))
    await waitFor(() => expect(postedPayload().reason).toBe('Recount'))

    await screen.findByPlaceholderText('Select lot (optional)')
    fireEvent.change(screen.getByPlaceholderText('Search variant or SKU'), {
      target: { value: UUID_VARIANT },
    })
    fireEvent.change(screen.getByPlaceholderText('Select location'), {
      target: { value: UUID_LOCATION },
    })
    fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '0' } })
    await waitFor(() =>
      expect(
        (screen.getByRole('button', { name: 'Review variances' }) as HTMLButtonElement).disabled,
      ).toBe(false),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Review variances' }))

    const nextReasonField = (await screen.findByPlaceholderText(REASON_PLACEHOLDER)) as HTMLTextAreaElement
    expect(nextReasonField.value).toBe('')
  })

  it('keeps the reviewed balance fixed and requires a fresh review after a stale refusal', async () => {
    const loadOnHand = jest.mocked(fetchCycleCountOnHand)
    loadOnHand.mockResolvedValueOnce('10').mockResolvedValueOnce('10').mockResolvedValue('15')
    try {
      await advanceToReviewStep('7')
      expect(screen.getByText('-3', { exact: true })).toBeTruthy()
      expect(loadOnHand).toHaveBeenCalledTimes(2)
      ;(apiCall as jest.Mock).mockResolvedValueOnce({
        ok: false,
        response: { status: 409, clone: jest.fn() },
      })
      jest.mocked(readJsonSafe).mockResolvedValueOnce({ error: 'stale_balance' })
      jest.mocked(raiseCrudError).mockRejectedValueOnce(new Error('stale_balance'))

      fireEvent.click(screen.getByRole('button', { name: 'Commit & count next' }))
      const reviewButton = await screen.findByRole('button', { name: 'Review variances' })
      expect(postedPayload()).toMatchObject({ countedQuantity: 7, expectedOnHand: '10' })
      expect(screen.queryByRole('button', { name: 'Commit & count next' })).toBeNull()
      expect((screen.getByRole('spinbutton') as HTMLInputElement).value).toBe('7')
      expect(flash).toHaveBeenCalledWith(
        'Stock changed after review. Review the updated variance before posting.',
        'error',
      )
      expect(flash).not.toHaveBeenCalledWith(expect.anything(), 'success')

      await waitFor(() => expect((reviewButton as HTMLButtonElement).disabled).toBe(false))
      fireEvent.click(reviewButton)
      const commitButton = await screen.findByRole('button', { name: 'Commit & count next' })
      expect(screen.getByText('-8', { exact: true })).toBeTruthy()
      expect(postedPayloads()).toHaveLength(1)

      fireEvent.click(commitButton)
      await waitFor(() => expect(postedPayloads()).toHaveLength(2))
      expect(postedPayloads()[1]).toMatchObject({ countedQuantity: 7, expectedOnHand: '15' })
    } finally {
      loadOnHand.mockResolvedValue('0')
    }
  })
})

describe('CycleCountWizardDialog success flash (issue #11692)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    ;(fetchCycleCountOnHand as jest.Mock).mockResolvedValue('0')
  })

  async function commitAndReadSuccessFlash(): Promise<string> {
    fireEvent.click(screen.getByRole('button', { name: 'Commit & count next' }))
    await waitFor(() =>
      expect((flash as jest.Mock).mock.calls.some(([, kind]) => kind === 'success')).toBe(true),
    )
    return String((flash as jest.Mock).mock.calls.find(([, kind]) => kind === 'success')?.[0])
  }

  it('shows the adjustment the server recorded when it differs from the loaded variance', async () => {
    ;(apiCall as jest.Mock).mockResolvedValue({
      ok: true,
      result: { ok: true, adjustmentDelta: '-4', movementId: 'movement-1' },
      response: { ok: true, status: 200 },
    })
    await advanceToReviewStep()

    expect(await commitAndReadSuccessFlash()).toBe('Cycle count posted (-4)')
  })

  it('falls back to the loaded variance when the response has no adjustment', async () => {
    ;(fetchCycleCountOnHand as jest.Mock).mockResolvedValue('2')
    ;(apiCall as jest.Mock).mockResolvedValue({
      ok: true,
      result: { ok: true },
      response: { ok: true, status: 200 },
    })
    await advanceToReviewStep()

    expect(await commitAndReadSuccessFlash()).toBe('Cycle count posted (-2)')
  })
})

describe('CycleCountWizardDialog reference id per posted line (issue #11344)', () => {
  const commit = () => fireEvent.click(screen.getByRole('button', { name: 'Commit & count next' }))
  const postedReferenceIds = () =>
    (apiCall as jest.Mock).mock.calls
      .filter(([url]) => url === '/api/wms/inventory/cycle-count')
      .map(([, init]) => (JSON.parse((init as { body: string }).body) as { referenceId?: string }).referenceId)

  beforeEach(() => {
    jest.clearAllMocks()
    ;(apiCall as jest.Mock).mockResolvedValue({
      ok: true,
      result: { ok: true, adjustmentDelta: '0', movementId: null },
      response: { ok: true, status: 200 },
    })
  })

  it('keeps the reference id across a failed post and sends a new one for the next line', async () => {
    ;(apiCall as jest.Mock).mockRejectedValueOnce(new Error('network'))
    await advanceToReviewStep()
    commit()
    await waitFor(() => expect(postedReferenceIds()).toHaveLength(1))
    await waitFor(() =>
      expect((screen.getByRole('button', { name: 'Commit & count next' }) as HTMLButtonElement).disabled).toBe(false),
    )
    commit()
    await waitFor(() => expect(postedReferenceIds()).toHaveLength(2))

    await screen.findByPlaceholderText('Select lot (optional)')
    fireEvent.change(screen.getByPlaceholderText('Search variant or SKU'), { target: { value: UUID_VARIANT } })
    fireEvent.change(screen.getByPlaceholderText('Select location'), { target: { value: UUID_LOCATION } })
    fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '0' } })
    await waitFor(() =>
      expect((screen.getByRole('button', { name: 'Review variances' }) as HTMLButtonElement).disabled).toBe(false),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Review variances' }))
    await screen.findByPlaceholderText(REASON_PLACEHOLDER)
    commit()
    await waitFor(() => expect(postedReferenceIds()).toHaveLength(3))

    const [failed, retried, nextLine] = postedReferenceIds()
    expect(retried).toBe(failed)
    expect(nextLine).not.toBe(retried)
  })
})

describe('CycleCountWizardDialog success flash (issue #11344)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('reports the server adjustmentDelta from a replay, not the preview variance', async () => {
    ;(apiCall as jest.Mock).mockResolvedValue({
      ok: true,
      result: { ok: true, adjustmentDelta: '2', movementId: 'movement-replayed' },
      response: { ok: true, status: 200 },
    })

    await advanceToReviewStep('5')
    fireEvent.click(screen.getByRole('button', { name: 'Commit & count next' }))

    await waitFor(() =>
      expect(mockT).toHaveBeenCalledWith(
        'wms.backend.inventory.cycleCount.flash.success',
        'Cycle count posted ({delta})',
        { delta: '+2' },
      ),
    )
    expect(flash).toHaveBeenCalledWith('Cycle count posted (+2)', 'success')
  })
})

describe('CycleCountWizardDialog performedBy', () => {
  const UUID_ASSIGNEE = '88888888-8888-4888-8888-888888888888'

  beforeEach(() => {
    jest.clearAllMocks()
    ;(apiCall as jest.Mock).mockResolvedValue({
      ok: true,
      result: { ok: true, adjustmentDelta: '0', movementId: null },
      response: { ok: true, status: 200 },
    })
  })

  it('AC-1: posts the signed-in user as performedBy and keeps a different assignee only in the setup metadata', async () => {
    await advanceToReviewStep('0', UUID_ASSIGNEE)
    fireEvent.click(screen.getByRole('button', { name: 'Commit & count next' }))

    await waitFor(() => expect(postedPayloads()).toHaveLength(1))
    const payload = postedPayload()
    expect(payload.performedBy).toBe(UUID_USER)
    expect((payload.metadata as { setup?: { assigneeId?: string } } | undefined)?.setup?.assigneeId).toBe(UUID_ASSIGNEE)
  })

  it('invalidates inventory console, SKU, location, and lot detail queries after posting a cycle count', async () => {
    await advanceToReviewStep('3')
    fireEvent.click(screen.getByRole('button', { name: 'Commit & count next' }))

    await waitFor(() => expect(mockInvalidateQueries).toHaveBeenCalledTimes(4))
    expect(mockInvalidateQueries).toHaveBeenCalledWith({ queryKey: ['wms-inventory-console'] })
    expect(mockInvalidateQueries).toHaveBeenCalledWith({ queryKey: ['wms-sku-detail'] })
    expect(mockInvalidateQueries).toHaveBeenCalledWith({ queryKey: ['wms-location-detail'] })
    expect(mockInvalidateQueries).toHaveBeenCalledWith({ queryKey: ['wms-lot-detail'] })
  })
})
