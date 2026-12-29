/** @jest-environment jsdom */
import * as React from 'react'
import { act, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import type { Locale } from '@open-mercato/shared/lib/i18n/config'
import enDict from '../../../i18n/en.json'
import plDict from '../../../i18n/pl.json'
import deDict from '../../../i18n/de.json'
import esDict from '../../../i18n/es.json'
import CustomersPeoplePage from '../people/page'

type BulkAction = {
  id: string
  label: string
  onExecute: (rows: Array<{ id: string; name: string }>) => Promise<unknown>
}

let capturedBulkActions: BulkAction[] | undefined
const mockConfirm = jest.fn()
const mockFlash = jest.fn()
const mockCoalesceLastOperations = jest.fn()
const mockApiCallOrThrow = jest.fn()
const mockEmitProgressUpdate = jest.fn()

jest.mock('next/navigation', () => ({
  useRouter: () => ({ replace: jest.fn(), push: jest.fn() }),
  usePathname: () => '/backend/customers/people',
  useSearchParams: () => new URLSearchParams(),
}))
jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeVersion: () => 0,
}))
jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChrome: () => ({
    payload: { grantedFeatures: ['customers.people.manage', 'customers.people.view'] },
  }),
  useCurrentOrganization: () => ({ id: 'org-1' }),
}))
jest.mock('@open-mercato/ui/backend/modules/useModuleEnabled', () => ({
  useModuleEnabled: () => false,
}))
jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({
    confirm: (...args: unknown[]) => mockConfirm(...args),
    ConfirmDialogElement: null,
  }),
}))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: (...args: unknown[]) => mockFlash(...args),
}))
jest.mock('@open-mercato/ui/backend/operations/store', () => ({
  coalesceLastOperations: (...args: unknown[]) => mockCoalesceLastOperations(...args),
}))
jest.mock('@open-mercato/shared/lib/frontend/progressEvents', () => ({
  emitProgressUpdate: (...args: unknown[]) => mockEmitProgressUpdate(...args),
}))
jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: async ({ operation }: { operation: () => Promise<unknown> }) => operation(),
    retryLastMutation: jest.fn(),
  }),
}))
jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  withDataTableNamespaces: <TRecord,>(record: TRecord) => record,
  DataTableWithFieldDefinitions: (props: { bulkActions?: BulkAction[] }) => {
    capturedBulkActions = props.bulkActions
    return null
  },
}))
jest.mock('@open-mercato/ui/backend/filters/AdvancedFilterPanel', () => ({
  AdvancedFilterPanel: () => null,
}))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: async () => ({ ok: true, result: { items: [], total: 0, totalPages: 1 } }),
  apiCallOrThrow: (...args: unknown[]) => mockApiCallOrThrow(...args),
  readApiResultOrThrow: async () => ({ items: [] }),
}))
jest.mock('@open-mercato/ui/backend/utils/customFieldDefs', () => ({
  useCustomFieldDefinitionsPayload: () => ({ data: { items: [] }, isLoading: false, refetch: jest.fn() }),
}))
jest.mock('@open-mercato/ui/backend/utils/useCurrentUserId', () => ({ useCurrentUserId: () => 'user-1' }))
jest.mock('@open-mercato/core/modules/customers/lib/assignableStaff', () => ({
  ensureCurrentUserFilterOption: (options: unknown[]) => options,
  fetchAssignableStaffMembers: async () => [],
  mapAssignableStaffToFilterOptions: () => [],
}))

function makeRows(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    id: `person-${index + 1}`,
    name: `Person ${index + 1}`,
  }))
}

async function renderPeoplePage(locale: Locale, dict: Record<string, string>) {
  capturedBulkActions = undefined
  renderWithProviders(<CustomersPeoplePage />, { locale, dict })
  await waitFor(() => {
    expect(capturedBulkActions).toBeDefined()
  })
  const deleteAction = capturedBulkActions!.find((action) => action.id === 'delete')
  expect(deleteAction).toBeDefined()
  return deleteAction!
}

describe('CustomersPeoplePage bulk delete localization & plural forms (#12620)', () => {
  beforeEach(() => {
    mockConfirm.mockReset().mockResolvedValue(true)
    mockFlash.mockReset()
    mockCoalesceLastOperations.mockReset()
    mockApiCallOrThrow.mockReset().mockResolvedValue({ ok: true })
    mockEmitProgressUpdate.mockReset()
  })

  it.each([
    {
      count: 1,
      title: 'Usunąć 1 osobę?',
      progressDescription: 'Wybrano 1 osobę do usunięcia',
      success: 'Usunięto 1 osobę',
      operationLabel: null,
    },
    {
      count: 2,
      title: 'Usunąć 2 osoby?',
      progressDescription: 'Wybrano 2 osoby do usunięcia',
      success: 'Usunięto 2 osoby',
      operationLabel: 'Usuń 2 osoby',
    },
    {
      count: 4,
      title: 'Usunąć 4 osoby?',
      progressDescription: 'Wybrano 4 osoby do usunięcia',
      success: 'Usunięto 4 osoby',
      operationLabel: 'Usuń 4 osoby',
    },
    {
      count: 5,
      title: 'Usunąć 5 osób?',
      progressDescription: 'Wybrano 5 osób do usunięcia',
      success: 'Usunięto 5 osób',
      operationLabel: 'Usuń 5 osób',
    },
    {
      count: 21,
      title: 'Usunąć 21 osób?',
      progressDescription: 'Wybrano 21 osób do usunięcia',
      success: 'Usunięto 21 osób',
      operationLabel: 'Usuń 21 osób',
    },
    {
      count: 22,
      title: 'Usunąć 22 osoby?',
      progressDescription: 'Wybrano 22 osoby do usunięcia',
      success: 'Usunięto 22 osoby',
      operationLabel: 'Usuń 22 osoby',
    },
  ])('formats Polish plural forms for $count selected people', async ({
    count,
    title,
    progressDescription,
    success,
    operationLabel,
  }) => {
    const deleteAction = await renderPeoplePage('pl', plDict)

    await act(async () => {
      await deleteAction.onExecute(makeRows(count))
    })

    expect(mockConfirm).toHaveBeenCalledWith(expect.objectContaining({ title }))
    expect(mockEmitProgressUpdate).toHaveBeenCalledWith(expect.objectContaining({ description: progressDescription }))
    expect(mockFlash).toHaveBeenCalledWith(success, 'success')
    if (operationLabel) {
      expect(mockCoalesceLastOperations).toHaveBeenCalledWith(
        count,
        expect.objectContaining({ actionLabel: operationLabel }),
      )
    } else {
      expect(mockCoalesceLastOperations).not.toHaveBeenCalled()
    }
  })

  it.each([
    {
      locale: 'en' as const,
      dict: enDict,
      count: 1,
      title: 'Delete 1 person?',
      success: '1 person deleted',
      operationLabel: null,
    },
    {
      locale: 'en' as const,
      dict: enDict,
      count: 2,
      title: 'Delete 2 people?',
      success: '2 people deleted',
      operationLabel: 'Delete 2 people',
    },
    {
      locale: 'de' as const,
      dict: deDict,
      count: 1,
      title: '1 Person löschen?',
      success: '1 Person gelöscht',
      operationLabel: null,
    },
    {
      locale: 'de' as const,
      dict: deDict,
      count: 2,
      title: '2 Personen löschen?',
      success: '2 Personen gelöscht',
      operationLabel: '2 Personen löschen',
    },
    {
      locale: 'es' as const,
      dict: esDict,
      count: 1,
      title: '¿Eliminar 1 persona?',
      success: '1 persona eliminada',
      operationLabel: null,
    },
    {
      locale: 'es' as const,
      dict: esDict,
      count: 2,
      title: '¿Eliminar 2 personas?',
      success: '2 personas eliminadas',
      operationLabel: 'Eliminar 2 personas',
    },
  ])('formats $locale singular/plural forms for $count selected people', async ({
    locale,
    dict,
    count,
    title,
    success,
    operationLabel,
  }) => {
    const deleteAction = await renderPeoplePage(locale, dict)

    await act(async () => {
      await deleteAction.onExecute(makeRows(count))
    })

    expect(mockConfirm).toHaveBeenCalledWith(expect.objectContaining({ title }))
    expect(mockFlash).toHaveBeenCalledWith(success, 'success')
    if (operationLabel) {
      expect(mockCoalesceLastOperations).toHaveBeenCalledWith(
        count,
        expect.objectContaining({ actionLabel: operationLabel }),
      )
    }
  })

  it('surfaces localized Polish not-found toast on single and grouped stale-delete failures', async () => {
    const deleteAction = await renderPeoplePage('pl', plDict)

    // 1 deleted + 1 already deleted in another tab -> single failure toast shows Polish message directly
    mockApiCallOrThrow
      .mockResolvedValueOnce({ ok: true })
      .mockRejectedValueOnce(new Error('Nie znaleziono osoby'))

    await act(async () => {
      await deleteAction.onExecute(makeRows(2))
    })

    expect(mockFlash).toHaveBeenCalledWith('Usunięto 1 z 2 osób; 1 nie powiodło się', 'warning')
    expect(mockFlash).toHaveBeenCalledWith('Nie znaleziono osoby', 'error')

    // 2 already deleted -> grouped failure uses pluralized failedGroup key
    mockFlash.mockReset()
    mockApiCallOrThrow.mockReset().mockRejectedValue(new Error('Nie znaleziono osoby'))

    await act(async () => {
      await deleteAction.onExecute(makeRows(2))
    })

    expect(mockFlash).toHaveBeenCalledWith('Nie udało się usunąć 2 osób: Nie znaleziono osoby', 'error')
  })
})
