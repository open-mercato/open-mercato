/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { CycleCountWizardDialog } from '../CycleCountWizardDialog'

const UUID_WAREHOUSE = '11111111-1111-4111-8111-111111111111'
const UUID_ZONE = '22222222-2222-4222-8222-222222222222'
const UUID_VARIANT = '33333333-3333-4333-8333-333333333333'
const UUID_LOCATION = '55555555-5555-4555-8555-555555555555'
const UUID_USER = '99999999-9999-4999-8999-999999999999'

const REASON_PLACEHOLDER = 'Optional — leave empty to record “Cycle count”'

const mockT = (key: string, fallback: string, vars?: Record<string, string | number>) =>
  (fallback ?? key).replace(/\{(\w+)\}/g, (match, name: string) =>
    vars && name in vars ? String(vars[name]) : match,
  )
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

jest.mock('@tanstack/react-query', () => ({
  useQueryClient: () => ({ invalidateQueries: jest.fn(async () => undefined) }),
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
    resolveWarehouseLabel: jest.fn(async () => null),
    resolveZoneLabel: jest.fn(async () => null),
    resolveLocationLabel: jest.fn(async () => null),
    resolveCatalogVariantLabel: jest.fn(async () => null),
    resolveLotLabel: jest.fn(async () => null),
    resolveAssigneeLabel: jest.fn(async () => null),
    fetchCycleCountScopeEstimate: jest.fn(async () => ({ expectedSkus: 1, binCount: 1 })),
    fetchBalanceOnHand: jest.fn(async () => 0),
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

async function advanceToReviewStep(): Promise<void> {
  render(<CycleCountWizardDialog open onOpenChange={jest.fn()} access={access} />)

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
}

function mockCycleCountResponse(result: Record<string, unknown>) {
  ;(apiCall as jest.Mock).mockResolvedValue({
    ok: true,
    result,
    response: { ok: true, status: 200 },
  })
}

async function commitAndReadSuccessFlash(): Promise<string> {
  fireEvent.click(screen.getByRole('button', { name: 'Commit & count next' }))
  await waitFor(() =>
    expect((flash as jest.Mock).mock.calls.some(([, kind]) => kind === 'success')).toBe(true),
  )
  const successCall = (flash as jest.Mock).mock.calls.find(([, kind]) => kind === 'success')
  return String(successCall?.[0])
}

describe('CycleCountWizardDialog success flash (issue #11692)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('shows the adjustment the server recorded when it differs from the loaded variance', async () => {
    mockCycleCountResponse({ ok: true, adjustmentDelta: '-4', movementId: 'movement-1' })
    await advanceToReviewStep()

    expect(await commitAndReadSuccessFlash()).toBe('Cycle count posted (-4)')
  })

  it('signs a positive recorded adjustment', async () => {
    mockCycleCountResponse({ ok: true, adjustmentDelta: '3', movementId: 'movement-2' })
    await advanceToReviewStep()

    expect(await commitAndReadSuccessFlash()).toBe('Cycle count posted (+3)')
  })

  it('falls back to the loaded variance when the response has no adjustment', async () => {
    mockCycleCountResponse({ ok: true })
    await advanceToReviewStep()

    expect(await commitAndReadSuccessFlash()).toBe('Cycle count posted (0)')
  })
})
