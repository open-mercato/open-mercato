/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { AdjustInventoryDialog } from '../AdjustInventoryDialog'
import { ReceiveInventoryDialog } from '../ReceiveInventoryDialog'
import { resolveLotNumberFromId } from '../inventoryMutationLoaders'
import type { WmsInventoryMutationAccess } from '../useWmsInventoryMutationAccess'

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (_key: string, fallback: string) => fallback ?? _key,
  useLocale: () => 'en-US',
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({ apiCall: jest.fn() }))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({ runMutation: jest.fn(), retryLastMutation: jest.fn() }),
}))

jest.mock('@open-mercato/ui/backend/utils/serverErrors', () => ({ raiseCrudError: jest.fn() }))

jest.mock('@tanstack/react-query', () => ({
  useQueryClient: () => ({ invalidateQueries: jest.fn() }),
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
  }) => (
    <input placeholder={placeholder} value={value} onChange={(event) => onChange(event.target.value)} />
  ),
}))

jest.mock('../inventoryMutationLoaders', () => ({
  BalanceLookupError: class BalanceLookupError extends Error {},
  InventoryLotMutationError: class InventoryLotMutationError extends Error {},
  ensureLotIdForInventoryMutation: jest.fn(async () => null),
  fetchBalanceOnHand: jest.fn(async () => 10),
  fetchVariantReorderPoint: jest.fn(async () => 0),
  findLotIdByNumber: jest.fn(async () => null),
  loadCatalogVariantOptions: jest.fn(async () => []),
  loadInventoryProfileForVariant: jest.fn(async () => null),
  loadLocationOptions: jest.fn(async () => []),
  loadLotNumberOptions: jest.fn(async () => []),
  loadWarehouseOptions: jest.fn(async () => []),
  resolveCatalogVariantLabel: jest.fn(async () => null),
  resolveLocationLabel: jest.fn(async () => null),
  resolveLotNumberFromId: jest.fn(),
  resolveWarehouseLabel: jest.fn(async () => null),
}))

const ORIGINAL_VARIANT_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_VARIANT_ID = '22222222-2222-4222-8222-222222222222'
const LOT_ID = '33333333-3333-4333-8333-333333333333'
const LOT_NUMBER = 'LOT-ORIGINAL'
const ENTERED_LOT_NUMBER = 'LOT-ENTERED'

const access: WmsInventoryMutationAccess = {
  loading: false,
  organizationId: 'org-1',
  tenantId: 'tenant-1',
  userId: 'user-1',
  scopeReady: true,
  canAdjust: true,
  canManage: true,
  canReceive: true,
  canCycleCount: true,
  canImport: true,
  canMove: true,
  canRelease: true,
  canReserve: true,
  canAllocate: true,
  canManageLocations: true,
  canManageWarehouses: true,
  canManageZones: true,
  canManageLots: true,
}

const resolveLotNumberMock = jest.mocked(resolveLotNumberFromId)

function deferLotLookup() {
  let resolveLookup: (lotNumber: string | null) => void = () => {}
  resolveLotNumberMock.mockReturnValue(
    new Promise((resolve) => {
      resolveLookup = resolve
    }),
  )
  return async (lotNumber: string | null) => {
    await act(async () => {
      resolveLookup(lotNumber)
    })
  }
}

describe.each([
  ['AdjustInventoryDialog', AdjustInventoryDialog],
  ['ReceiveInventoryDialog', ReceiveInventoryDialog],
])('%s opened for a lot', (_name, Dialog) => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  async function openDialog() {
    await act(async () => {
      render(
        <Dialog
          open
          onOpenChange={jest.fn()}
          access={access}
          initialCatalogVariantId={ORIGINAL_VARIANT_ID}
          initialLotId={LOT_ID}
        />,
      )
    })
    return {
      variantInput: screen.getByPlaceholderText<HTMLInputElement>('Search variant or SKU'),
      lotInput: screen.getByPlaceholderText<HTMLInputElement>(/lot/i),
    }
  }

  it('fills in the lot number when the variant is unchanged', async () => {
    const finishLotLookup = deferLotLookup()
    const { lotInput } = await openDialog()

    await finishLotLookup(LOT_NUMBER)

    expect(lotInput.value).toBe(LOT_NUMBER)
  })

  it('ignores the lot number that resolves after the variant was changed', async () => {
    const finishLotLookup = deferLotLookup()
    const { variantInput, lotInput } = await openDialog()

    await act(async () => {
      fireEvent.change(variantInput, { target: { value: OTHER_VARIANT_ID } })
    })
    await finishLotLookup(LOT_NUMBER)

    expect(variantInput.value).toBe(OTHER_VARIANT_ID)
    expect(lotInput.value).toBe('')
  })

  it('keeps the lot number entered for the same variant before the lookup resolves', async () => {
    const finishLotLookup = deferLotLookup()
    const { variantInput, lotInput } = await openDialog()

    await act(async () => {
      fireEvent.change(lotInput, { target: { value: ENTERED_LOT_NUMBER } })
    })
    await finishLotLookup(LOT_NUMBER)

    expect(variantInput.value).toBe(ORIGINAL_VARIANT_ID)
    expect(lotInput.value).toBe(ENTERED_LOT_NUMBER)
  })
})
