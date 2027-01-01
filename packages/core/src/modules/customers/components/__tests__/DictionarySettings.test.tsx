/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { QueryClient } from '@tanstack/react-query'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import DictionarySettings from '../DictionarySettings'
import DictionarySortSettings from '../DictionarySortSettings'
import { customerDictionaryQueryKey } from '../detail/hooks/useCustomerDictionary'
import { CUSTOMER_DICTIONARY_ORGANIZATION_REQUIRED_CODE } from '../../lib/dictionaries'
import de from '../../i18n/de.json'
import en from '../../i18n/en.json'

const apiCallOrThrowMock = jest.fn()
const readApiResultOrThrowMock = jest.fn()
const confirmMock = jest.fn()
const runMutationMock = jest.fn(async ({ operation }: { operation: () => Promise<unknown> }) => operation())
let mockScopeVersion = 0

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCallOrThrow: (...args: unknown[]) => apiCallOrThrowMock(...args),
  readApiResultOrThrow: (...args: unknown[]) => readApiResultOrThrowMock(...args),
  withScopedApiRequestHeaders: (_headers: unknown, fn: () => Promise<unknown>) => fn(),
}))

jest.mock('@open-mercato/ui/backend/utils/optimisticLock', () => ({
  buildOptimisticLockHeader: () => ({}),
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: (...args: unknown[]) => runMutationMock(...(args as [{ operation: () => Promise<unknown> }])),
    retryLastMutation: jest.fn(),
  }),
}))

jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeVersion: () => mockScopeVersion,
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({
    confirm: (...args: unknown[]) => confirmMock(...args),
    ConfirmDialogElement: null,
  }),
}))

jest.mock('@open-mercato/core/modules/dictionaries/components/DictionaryForm', () => ({
  DictionaryForm: ({
    initialValues,
    onSubmit,
  }: {
    initialValues: { value: string; label: string; color: string | null; icon: string | null }
    onSubmit: (values: { value: string; label: string; color: string | null; icon: string | null }) => Promise<void>
  }) => (
    <div>
      <output data-testid="dictionary-form-label">{initialValues.label}</output>
      <button type="button" onClick={() => { void onSubmit({ ...initialValues, color: '#112233' }) }}>
        submit-color-change
      </button>
    </div>
  ),
}))

jest.mock('../ActivityTypeEditor', () => ({
  ActivityTypeEditor: ({ title }: { title: string }) => <div>{title}</div>,
}))

jest.mock('@open-mercato/core/modules/dictionaries/components/DictionaryTable', () => ({
  DictionaryTable: ({
    entries,
    canManage,
    onEdit,
    onDelete,
    translations,
  }: {
    entries: Array<Record<string, unknown>>
    canManage?: boolean
    onEdit?: (entry: Record<string, unknown>) => void
    onDelete?: (entry: Record<string, unknown>) => void
    translations: { title: string; emptyLabel: string }
  }) => {
    const firstEntry = entries[0]
    return (
      <div>
        <div>{translations.title}</div>
        {canManage ? null : <span>{`read-only-${translations.title}`}</span>}
        {firstEntry ? null : <span>{translations.emptyLabel}</span>}
        {firstEntry ? (
          <>
            <span>{`${translations.title}-label-${String(firstEntry.label)}`}</span>
            {canManage ? (
              <>
                <button type="button" onClick={() => onEdit?.(firstEntry)}>
                  {`edit-${translations.title}`}
                </button>
                <button type="button" onClick={() => onDelete?.(firstEntry)}>
                  {`delete-${translations.title}`}
                </button>
              </>
            ) : null}
          </>
        ) : null}
      </div>
    )
  },
}))

describe('DictionarySettings', () => {
  const originalHash = window.location.hash
  const originalScrollIntoView = Element.prototype.scrollIntoView

  beforeEach(() => {
    jest.clearAllMocks()
    mockScopeVersion = 0
    window.location.hash = originalHash
    confirmMock.mockResolvedValue(false)
    readApiResultOrThrowMock.mockImplementation(async (path: string) => {
      if (path === '/api/customers/dictionaries/person-company-roles?labels=base') {
        return {
          items: [
            {
              id: 'role-1',
              value: 'renewal_owner',
              label: 'Renewal Owner',
              usageCount: 3,
            },
          ],
        }
      }
      return { items: [] }
    })
  })

  afterEach(() => {
    window.location.hash = originalHash
    if (originalScrollIntoView) {
      Element.prototype.scrollIntoView = originalScrollIntoView
    } else {
      delete (Element.prototype as Partial<Element>).scrollIntoView
    }
  })

  it('blocks deleting role types that are already in use before sending the request', async () => {
    renderWithProviders(<DictionarySettings />)

    await waitFor(() => {
      expect(readApiResultOrThrowMock).toHaveBeenCalledWith(
        '/api/customers/dictionaries/person-company-roles?labels=base',
        undefined,
        expect.any(Object),
      )
    })

    fireEvent.click(await screen.findByRole('button', { name: 'delete-Role types' }))

    expect(confirmMock).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Role type is in use',
        description: 'This role type is assigned to 3 records. Remove or replace those assignments before deleting it.',
        confirmText: false,
      }),
    )
    expect(apiCallOrThrowMock).not.toHaveBeenCalled()
  })

  it('loads the deal types management section under its localized heading', async () => {
    renderWithProviders(<DictionarySettings />, { locale: 'de', dict: de })

    expect(await screen.findByRole('heading', { name: de['customers.config.dictionaries.sections.dealTypes.title'] })).toBeVisible()
    expect(readApiResultOrThrowMock).toHaveBeenCalledWith(
      '/api/customers/dictionaries/deal_types?labels=base', undefined, expect.any(Object),
    )
  })

  it('loads the health dictionary after deal types under its translated heading', async () => {
    renderWithProviders(<DictionarySettings />, {
      locale: 'de',
      dict: { ...de, 'customers.relationshipHealth.label': 'Beziehungsstatus' },
    })
    const heading = await screen.findByRole('heading', { name: 'Beziehungsstatus' })
    expect(heading).toBeVisible()
    const previous = screen.getByRole('heading', { name: de['customers.config.dictionaries.sections.dealTypes.title'] })
    expect(previous.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(readApiResultOrThrowMock).toHaveBeenCalledWith(
      '/api/customers/dictionaries/relationship_health?labels=base', undefined, expect.any(Object),
    )
  })

  it('shows the configured sort mode for deal types', async () => {
    readApiResultOrThrowMock.mockResolvedValue({ dictionarySortModes: { deal_types: 'created_at_desc' } })
    renderWithProviders(<DictionarySortSettings />, { locale: 'de', dict: de })

    expect(await screen.findByText(de['customers.config.dictionaries.sections.dealTypes.title'])).toBeVisible()
    expect(screen.getByText('Newest first')).toBeVisible()
  })

  it('renders the Interaction statuses management section', async () => {
    renderWithProviders(<DictionarySettings />)

    expect((await screen.findAllByText('Interaction statuses')).length).toBeGreaterThan(0)
    await waitFor(() => {
      expect(readApiResultOrThrowMock).toHaveBeenCalledWith(
        '/api/customers/dictionaries/interaction-statuses?labels=base',
        undefined,
        expect.any(Object),
      )
    })
  })

  it('scrolls the linked customer dictionary section after rendering', async () => {
    const scrollIntoView = jest.fn()
    Element.prototype.scrollIntoView = scrollIntoView
    window.location.hash = '#customer-dictionary-job-titles'

    renderWithProviders(<DictionarySettings />)

    const target = document.getElementById('customer-dictionary-job-titles')
    expect(target).toBeTruthy()

    await waitFor(() => {
      expect(scrollIntoView).toHaveBeenCalledWith({ block: 'start' })
    })
    expect(scrollIntoView.mock.contexts).toContain(target)
  })

  it('drops the previous organization entries and their actions when the reload for a new organization fails', async () => {
    readApiResultOrThrowMock.mockImplementation(async (path: string) => path === '/api/customers/dictionaries/statuses?labels=base'
      ? { items: [{ id: 'status-1', value: 'active', label: 'Active' }] }
      : { items: [] })
    const view = renderWithProviders(<DictionarySettings />)
    expect(await screen.findByRole('button', { name: 'edit-Statuses' })).toBeTruthy()
    readApiResultOrThrowMock.mockRejectedValue(new Error('[internal] reload failed'))
    mockScopeVersion = 1
    view.rerender(<DictionarySettings />)
    await waitFor(() => expect(screen.queryByText('Statuses-label-Active')).toBeNull())
    expect(screen.queryByRole('button', { name: 'edit-Statuses' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'delete-Statuses' })).toBeNull()
  })

  it('routes a confirmed dictionary delete through the guarded mutation runner', async () => {
    confirmMock.mockResolvedValue(true)
    apiCallOrThrowMock.mockResolvedValue(undefined)
    readApiResultOrThrowMock.mockImplementation(async (path: string) => {
      if (path === '/api/customers/dictionaries/statuses?labels=base') {
        return {
          items: [
            {
              id: 'status-1',
              value: 'active',
              label: 'Active',
              updatedAt: '2026-01-01T00:00:00.000Z',
            },
          ],
        }
      }
      return { items: [] }
    })

    renderWithProviders(<DictionarySettings />)

    fireEvent.click(await screen.findByRole('button', { name: 'delete-Statuses' }))

    await waitFor(() => {
      expect(runMutationMock).toHaveBeenCalledTimes(1)
    })
    expect(runMutationMock).toHaveBeenCalledWith(
      expect.objectContaining({
        context: expect.objectContaining({
          resourceKind: 'customers.dictionary',
          retryLastMutation: expect.any(Function),
        }),
        mutationPayload: expect.objectContaining({ action: 'delete', id: 'status-1', kind: 'statuses' }),
      }),
    )
    expect(apiCallOrThrowMock).toHaveBeenCalledWith(
      '/api/customers/dictionaries/statuses/status-1',
      { method: 'DELETE' },
      expect.any(Object),
    )
  })

  it('shows an organization hint instead of a load error when deal types need a concrete organization', async () => {
    readApiResultOrThrowMock.mockImplementation(async (path: string) => {
      if (path === '/api/customers/dictionaries/deal_types?labels=base') {
        throw Object.assign(new Error('Organization context is required'), { code: CUSTOMER_DICTIONARY_ORGANIZATION_REQUIRED_CODE })
      }
      return { items: [] }
    })

    renderWithProviders(<DictionarySettings />, { dict: en })

    expect(await screen.findByText(en['customers.config.dictionaries.organizationRequired'])).toBeVisible()
    expect(screen.getByText('read-only-Deal types')).toBeInTheDocument()
    expect(screen.queryByText('read-only-Statuses')).not.toBeInTheDocument()
    expect(flash).not.toHaveBeenCalledWith(expect.anything(), 'error')
  })

  it('keeps a dictionary read-only until the current organization scope has loaded', async () => {
    let resolveDealTypes: (value: { items: unknown[] }) => void = () => {}
    readApiResultOrThrowMock.mockImplementation((path: string) => path === '/api/customers/dictionaries/deal_types?labels=base'
      ? new Promise((resolve) => { resolveDealTypes = resolve })
      : Promise.resolve({ items: [] }))

    renderWithProviders(<DictionarySettings />, { dict: en })

    await waitFor(() => expect(screen.queryByText('read-only-Statuses')).not.toBeInTheDocument())
    expect(screen.getByText('read-only-Deal types')).toBeInTheDocument()

    resolveDealTypes({ items: [{ id: 'type-1', value: 'renewal', label: 'Renewal' }] })

    await waitFor(() => expect(screen.queryByText('read-only-Deal types')).not.toBeInTheDocument())
    expect(screen.getByRole('button', { name: 'edit-Deal types' })).toBeInTheDocument()
  })

  it('keeps a dictionary read-only when its initial read fails', async () => {
    readApiResultOrThrowMock.mockImplementation((path: string) => path === '/api/customers/dictionaries/deal_types?labels=base'
      ? Promise.reject(new Error('Server error'))
      : Promise.resolve({ items: [] }))

    renderWithProviders(<DictionarySettings />, { dict: en })

    await waitFor(() => expect(screen.queryByText('read-only-Statuses')).not.toBeInTheDocument())
    await waitFor(() => expect(jest.mocked(flash)).toHaveBeenCalled())
    expect(screen.getByText('read-only-Deal types')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'edit-Deal types' })).not.toBeInTheDocument()
  })

  it('invalidates cached deal type pickers after deleting an entry', async () => {
    confirmMock.mockResolvedValue(true)
    apiCallOrThrowMock.mockResolvedValue(undefined)
    readApiResultOrThrowMock.mockImplementation(async (path: string) => path === '/api/customers/dictionaries/deal_types?labels=base'
      ? { items: [{ id: 'type-1', value: 'renewal', label: 'Renewal', updatedAt: '2026-01-01T00:00:00.000Z' }] }
      : { items: [] })
    const queryClient = new QueryClient()
    const pickerKey = customerDictionaryQueryKey('deal_types', 0, 'org-1')
    const statusKey = customerDictionaryQueryKey('statuses', 0)
    queryClient.setQueryData(pickerKey, { entries: [], map: {} })
    queryClient.setQueryData(statusKey, { entries: [], map: {} })

    renderWithProviders(<DictionarySettings />, { dict: en, queryClient })
    fireEvent.click(await screen.findByRole('button', { name: 'delete-Deal types' }))

    await waitFor(() => expect(queryClient.getQueryState(pickerKey)?.isInvalidated).toBe(true))
    expect(queryClient.getQueryState(statusKey)?.isInvalidated).toBe(false)
  })

  it('edits the stored base label under a non-English locale', async () => {
    apiCallOrThrowMock.mockResolvedValue(undefined)
    readApiResultOrThrowMock.mockImplementation(async (path: string) => {
      if (path === '/api/customers/dictionaries/statuses?labels=base') {
        return {
          items: [
            {
              id: 'status-1',
              value: 'active',
              label: 'Active',
              color: '#3366ff',
              icon: null,
              updatedAt: '2026-01-01T00:00:00.000Z',
            },
          ],
        }
      }
      if (path === '/api/customers/dictionaries/statuses') {
        return { items: [{ id: 'status-1', value: 'active', label: 'Aktywny', color: '#3366ff', icon: null }] }
      }
      return { items: [] }
    })

    renderWithProviders(<DictionarySettings />, { locale: 'pl' })

    expect(await screen.findByText('Statuses-label-Active')).toBeInTheDocument()
    expect(readApiResultOrThrowMock).not.toHaveBeenCalledWith(
      '/api/customers/dictionaries/statuses',
      undefined,
      expect.any(Object),
    )

    fireEvent.click(screen.getByRole('button', { name: 'edit-Statuses' }))
    expect(screen.getByTestId('dictionary-form-label')).toHaveTextContent('Active')

    fireEvent.click(screen.getByRole('button', { name: 'submit-color-change' }))

    await waitFor(() => {
      expect(apiCallOrThrowMock).toHaveBeenCalledWith(
        '/api/customers/dictionaries/statuses/status-1',
        expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ color: '#112233' }) }),
        expect.any(Object),
      )
    })
  })
})
