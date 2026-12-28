/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { DealsSection } from '../DealsSection'

const readApiResultOrThrowMock = jest.fn()
const headersMock = jest.fn()
const createCrudMock = jest.fn()
const updateCrudMock = jest.fn()
const deleteCrudMock = jest.fn()
const confirmMock = jest.fn()
const flashMock = jest.fn()

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  withScopedApiRequestHeaders: (headers: Record<string, string>, run: () => Promise<unknown>) => {
    headersMock(headers)
    return run()
  },
  readApiResultOrThrow: (...args: unknown[]) => readApiResultOrThrowMock(...args),
}))

jest.mock('@open-mercato/ui/backend/utils/crud', () => ({
  createCrud: (...args: unknown[]) => createCrudMock(...args),
  updateCrud: (...args: unknown[]) => updateCrudMock(...args),
  deleteCrud: (...args: unknown[]) => deleteCrudMock(...args),
}))

jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({
    confirm: (...args: unknown[]) => confirmMock(...args),
    ConfirmDialogElement: null,
  }),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: (...args: unknown[]) => flashMock(...args),
}))

jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeVersion: () => 'scope-v1',
}))

jest.mock(
  '#generated/entities.ids.generated',
  () => ({
    E: {
      customers: {
        customer_deal: 'customers:customer_deal',
      },
    },
  }),
  { virtual: true },
)

type DictionaryMapMock = Record<string, { value: string; label: string; color: string | null; icon: string | null }>

const dictionaryStore: {
  maps: Record<string, DictionaryMapMock | undefined>
  listeners: Set<() => void>
} = { maps: {}, listeners: new Set() }

function setDictionaryMap(kind: string, map: DictionaryMapMock | undefined) {
  dictionaryStore.maps = { ...dictionaryStore.maps, [kind]: map }
  dictionaryStore.listeners.forEach((listener) => listener())
}

function makeDictionaryMap(entries: Record<string, string>): DictionaryMapMock {
  return Object.fromEntries(
    Object.entries(entries).map(([value, label]) => [value, { value, label, color: null, icon: null }]),
  )
}

jest.mock('../hooks/useCustomerDictionary', () => {
  const ReactModule = jest.requireActual<typeof import('react')>('react')
  return {
    useCustomerDictionary: (kind: string) => {
      const map = ReactModule.useSyncExternalStore(
        (listener: () => void) => {
          dictionaryStore.listeners.add(listener)
          return () => dictionaryStore.listeners.delete(listener)
        },
        () => dictionaryStore.maps[kind],
      )
      return { data: map ? { map } : undefined }
    },
  }
})

jest.mock('../../hooks/useDealStatusVocabulary', () => ({
  useDealStatusVocabulary: () => ({
    vocabulary: jest.requireActual('../../../lib/dealStatus').DEFAULT_DEAL_STATUS_VOCABULARY,
    source: 'default', updatedAt: null, isLoading: false, isError: false,
  }),
}))

jest.mock('../hooks/useCurrencyDictionary', () => ({
  useCurrencyDictionary: jest.fn(),
}))

jest.mock('../hooks/useCustomFieldDisplay', () => ({
  useCustomFieldDisplay: () => ({
    definitions: [],
    dictionaryMapsByKey: {},
    isLoading: false,
    error: null,
  }),
}))

jest.mock('../CustomFieldValuesList', () => ({
  CustomFieldValuesList: () => null,
}))

jest.mock('../DealDialog', () => ({
  DealDialog: ({ open, onSubmit }: { open: boolean; onSubmit: (payload: unknown) => Promise<void> }) => open ? (
    <button type="button" onClick={() => void onSubmit({
      base: { title: 'New deal', companyIds: ['company-1'] }, custom: {},
    })}>Create deal dialog</button>
  ) : null,
}))

jest.mock('@open-mercato/ui/backend/detail', () => ({
  LoadingMessage: ({ label }: { label: string }) => <div>{label}</div>,
  TabEmptyState: ({ title, action }: { title: string; action?: { label: string } }) => (
    <div>
      {title}
      {action ? <button type="button">{action.label}</button> : null}
    </div>
  ),
}))

describe('DealsSection', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    dictionaryStore.maps = {}
  })

  const makeDeal = (overrides: Record<string, unknown> = {}) => ({
    id: 'deal-1',
    title: 'Test Deal',
    status: 'open',
    pipelineStage: null,
    valueAmount: 1000,
    valueCurrency: 'USD',
    probability: 50,
    expectedCloseAt: null,
    description: null,
    personIds: ['person-1', 'person-2'],
    companyIds: ['company-1'],
    people: [
      { id: 'person-1', label: 'Alice' },
      { id: 'person-2', label: 'Bob' },
    ],
    companies: [{ id: 'company-1', label: 'Acme' }],
    customValues: null,
    customFields: [],
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    ...overrides,
  })

  it.each(['person', 'company'] as const)('keeps the %s add action in the section without duplicating it in the tab header', async (kind) => {
    readApiResultOrThrowMock.mockResolvedValue({ items: [makeDeal()], totalPages: 1 })
    const onActionChange = jest.fn()
    const { unmount } = renderWithProviders(
      <DealsSection
        scope={{ kind, entityId: `${kind}-1` }}
        addActionLabel="Add deal"
        emptyLabel="—"
        emptyState={{ title: 'No deals', actionLabel: 'Create deal' }}
        onActionChange={onActionChange}
        runGuardedMutation={(operation) => operation()}
      />,
    )

    await screen.findByText('Test Deal')
    expect(onActionChange).toHaveBeenCalledWith(null)
    expect(onActionChange.mock.calls.every(([action]) => action === null)).toBe(true)
    expect(screen.getAllByRole('button', { name: 'Add deal', exact: true })).toHaveLength(1)
    expect(screen.getByRole('button', { name: 'Link existing deal' })).toBeEnabled()

    fireEvent.click(screen.getByRole('button', { name: 'Add deal', exact: true }))
    expect(screen.getByText('Create deal dialog')).toBeInTheDocument()

    onActionChange.mockClear()
    unmount()
    expect(onActionChange).toHaveBeenCalledWith(null)
  })

  it('returns focus to Link existing deal after Escape closes the dialog', async () => {
    readApiResultOrThrowMock.mockResolvedValue({ items: [], totalPages: 1 })
    renderWithProviders(
      <DealsSection
        scope={{ kind: 'company', entityId: 'company-1' }}
        addActionLabel="Add deal"
        emptyLabel="—"
        emptyState={{ title: 'No deals', actionLabel: 'Create deal' }}
        runGuardedMutation={(operation) => operation()}
      />,
    )

    await screen.findByText('No deals')
    const opener = screen.getByRole('button', { name: 'Link existing deal' })
    opener.focus()
    fireEvent.click(opener)

    const dialog = await screen.findByRole('dialog', { name: 'Link deal' })
    const search = within(dialog).getByRole('textbox', { name: 'Search all deals…' })
    expect(search).toHaveFocus()
    fireEvent.keyDown(search, { key: 'Escape' })

    await waitFor(() => {
      expect(dialog).not.toBeInTheDocument()
      expect(opener).toHaveFocus()
    })
  })

  it('renders deals after loading', async () => {
    readApiResultOrThrowMock.mockResolvedValueOnce({
      items: [makeDeal()],
      totalPages: 1,
    })

    renderWithProviders(
      <DealsSection
        scope={{ kind: 'person', entityId: 'person-1' }}
        addActionLabel="Add deal"
        emptyLabel="—"
        emptyState={{ title: 'No deals', actionLabel: 'Create deal' }}
        runGuardedMutation={(operation) => operation()}
      />,
    )

    await waitFor(() => {
      expect(screen.getByText('Test Deal')).toBeInTheDocument()
    })
  })

  it.each([true, false])('omits deal write actions for viewers when linked deals exist: %s', async (hasLinkedDeals) => {
    readApiResultOrThrowMock.mockResolvedValue({
      items: hasLinkedDeals ? [makeDeal()] : [],
      totalPages: 1,
    })

    renderWithProviders(
      <DealsSection
        scope={{ kind: 'person', entityId: 'person-1' }}
        canManage={false}
        addActionLabel="Add deal"
        emptyLabel="—"
        emptyState={{ title: 'No deals', actionLabel: 'Create deal' }}
        runGuardedMutation={(operation) => operation()}
      />,
    )

    if (hasLinkedDeals) {
      expect(await screen.findByRole('link', { name: 'Test Deal' })).toHaveAttribute('href', '/backend/customers/deals/deal-1')
    } else {
      expect(await screen.findByText('No deals')).toBeInTheDocument()
    }
    expect(screen.queryByRole('button', { name: /^(add deal|link existing deal|create deal|unlink)$/i })).toBeNull()
    expect(updateCrudMock).not.toHaveBeenCalled()
  })

  it('formats the deal value and its expected-close date in the app locale', async () => {
    // The company page renders these cards directly under `CompanyKpiBar`, which formats in the
    // application locale. A runtime-default value label put `210 000 USD` above `$210,000.00` on
    // one screen — the same mixed-convention regression this PR fixed on the sales document page
    // (#5182 review, minor 4). Pinning a non-English locale makes a revert fail loudly.
    //
    // Value and expected-close render as adjacent `<dd>` entries in one `<dl>` on the same card, so
    // they are asserted together: threading the locale into only one of them left a single card
    // mixing conventions two rows apart — a tighter instance of the very defect this PR exists to
    // remove (#5182 re-review, minor 1).
    //
    // The date literal is offset-less on purpose. An instant lands on a different calendar day at
    // the timezone extremes, which is the machine-dependence this PR removes rather than adds.
    readApiResultOrThrowMock.mockResolvedValueOnce({
      items: [makeDeal({ expectedCloseAt: '2026-06-09T12:00:00' })],
      totalPages: 1,
    })

    renderWithProviders(
      <DealsSection
        scope={{ kind: 'person', entityId: 'person-1' }}
        addActionLabel="Add deal"
        emptyLabel="—"
        emptyState={{ title: 'No deals', actionLabel: 'Create deal' }}
        runGuardedMutation={(operation) => operation()}
      />,
      { locale: 'pl-PL' },
    )

    // `Intl` separates the amount from the currency code with a non-breaking space.
    const valueLabel = await screen.findByText(/1000,00/)
    expect(valueLabel.textContent?.replace(/[  ]/g, ' ')).toBe('1000,00 USD')

    // `9 cze 2026`, not the en-US `Jun 9, 2026` the runtime default would produce. Asserting the
    // absence of the en-US shape too means a component that silently stops threading the locale
    // fails here instead of merely looking plausible.
    expect(screen.getByText('9 cze 2026')).toBeInTheDocument()
    expect(screen.queryByText('Jun 9, 2026')).not.toBeInTheDocument()
  })

  it('clamps a long deal description so one card cannot flood the page', async () => {
    const description = Array.from({ length: 200 }, (_, index) => `Call note line ${index}`).join('\n')
    readApiResultOrThrowMock.mockResolvedValueOnce({
      items: [makeDeal({ description })],
      totalPages: 1,
    })

    renderWithProviders(
      <DealsSection
        scope={{ kind: 'person', entityId: 'person-1' }}
        addActionLabel="Add deal"
        emptyLabel="—"
        emptyState={{ title: 'No deals', actionLabel: 'Create deal' }}
        runGuardedMutation={(operation) => operation()}
      />,
    )

    const article = (await screen.findByText('Test Deal')).closest('article')!
    const paragraph = Array.from(article.querySelectorAll('p')).find(
      (element) => element.textContent === description,
    )
    expect(paragraph?.className).toContain('line-clamp-3')
  })

  it('links one person using the deal version without replacing unseen associations', async () => {
    readApiResultOrThrowMock.mockResolvedValueOnce({ items: [], totalPages: 1 })
    readApiResultOrThrowMock.mockImplementation(async (path: string) =>
      path === '/api/customers/deals/deal-2'
        ? { deal: makeDeal({ id: 'deal-2', updatedAt: '2026-02-01T00:00:00Z' }) }
        : { items: [makeDeal({ id: 'deal-2' })], total: 1, totalPages: 1 },
    )
    renderWithProviders(
      <DealsSection
        scope={{ kind: 'person', entityId: 'person-1' }}
        addActionLabel="Add deal"
        emptyLabel="—"
        emptyState={{ title: 'No deals', actionLabel: 'Create deal' }}
      />,
    )
    await screen.findByText('No deals')
    fireEvent.click(screen.getByRole('button', { name: 'Link existing deal' }))
    const dialog = within(await screen.findByRole('dialog', { name: 'Link deal' }))
    fireEvent.click(await dialog.findByRole('button', { name: /Test Deal/ }))
    fireEvent.click(dialog.getByRole('button', { name: /Link deal/ }))

    await waitFor(() => expect(updateCrudMock).toHaveBeenCalledWith(
      'customers/deals',
      { id: 'deal-2', linkChange: { kind: 'person', entityId: 'person-1', action: 'link' } },
      expect.any(Object),
    ))
    expect(headersMock).toHaveBeenCalledWith({ 'x-om-ext-optimistic-lock-expected-updated-at': '2026-02-01T00:00:00Z' })
  })

  it('calls updateCrud to unlink deal from person (not deleteCrud)', async () => {
    readApiResultOrThrowMock.mockResolvedValueOnce({
      items: [makeDeal()],
      totalPages: 1,
    })

    confirmMock.mockResolvedValue(true)
    updateCrudMock.mockResolvedValue({ result: { id: 'deal-1' } })

    renderWithProviders(
      <DealsSection
        scope={{ kind: 'person', entityId: 'person-1' }}
        addActionLabel="Add deal"
        emptyLabel="—"
        emptyState={{ title: 'No deals', actionLabel: 'Create deal' }}
        runGuardedMutation={(operation) => operation()}
      />,
    )

    await waitFor(() => {
      expect(screen.getByText('Test Deal')).toBeInTheDocument()
    })

    const article = screen.getByText('Test Deal').closest('article')!
    const removeButton = within(article).getAllByRole('button').at(-1)!
    await act(async () => {
      fireEvent.click(removeButton)
    })

    // HEAD's handleUnlink uses the default confirm variant (not destructive)
    expect(confirmMock).toHaveBeenCalled()

    await waitFor(() => {
      expect(updateCrudMock).toHaveBeenCalledWith(
        'customers/deals',
        { id: 'deal-1', linkChange: { kind: 'person', entityId: 'person-1', action: 'unlink' } },
        expect.any(Object),
      )
      expect(headersMock).toHaveBeenCalledWith(
        { 'x-om-ext-optimistic-lock-expected-updated-at': '2026-01-01T00:00:00.000Z' },
      )
    })

    expect(deleteCrudMock).not.toHaveBeenCalled()
  })

  it('reads the server version before unlinking a newly created company deal', async () => {
    const updatedAt = '2026-01-02T03:04:05.001Z'
    readApiResultOrThrowMock.mockImplementation(async (path: string) =>
      path === '/api/customers/deals/new-deal' ? { deal: { updatedAt } } : { items: [], totalPages: 1 },
    )
    createCrudMock.mockResolvedValueOnce({ result: { id: 'new-deal' } })
    confirmMock.mockResolvedValueOnce(true)
    renderWithProviders(
      <DealsSection
        scope={{ kind: 'company', entityId: 'company-1' }}
        addActionLabel="Add deal"
        emptyLabel="—"
        emptyState={{ title: 'No deals', actionLabel: 'Create deal' }}
      />,
    )
    await screen.findByText('No deals')
    fireEvent.click(screen.getByRole('button', { name: 'Add deal' }))
    fireEvent.click(screen.getByRole('button', { name: 'Create deal dialog' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Unlink' }))
    await waitFor(() => expect(updateCrudMock).toHaveBeenCalledWith(
      'customers/deals',
      { id: 'new-deal', linkChange: { kind: 'company', entityId: 'company-1', action: 'unlink' } },
      expect.any(Object),
    ))
    expect(readApiResultOrThrowMock).toHaveBeenCalledWith('/api/customers/deals/new-deal')
    expect(headersMock).toHaveBeenCalledWith({ 'x-om-ext-optimistic-lock-expected-updated-at': updatedAt })
  })

  it('calls updateCrud to unlink deal from company (not deleteCrud)', async () => {
    readApiResultOrThrowMock.mockResolvedValueOnce({
      items: [makeDeal()],
      totalPages: 1,
    })

    confirmMock.mockResolvedValue(true)
    updateCrudMock.mockResolvedValue({ result: { id: 'deal-1' } })

    renderWithProviders(
      <DealsSection
        scope={{ kind: 'company', entityId: 'company-1' }}
        addActionLabel="Add deal"
        emptyLabel="—"
        emptyState={{ title: 'No deals', actionLabel: 'Create deal' }}
        runGuardedMutation={(operation) => operation()}
      />,
    )

    await waitFor(() => {
      expect(screen.getByText('Test Deal')).toBeInTheDocument()
    })

    const article = screen.getByText('Test Deal').closest('article')!
    const removeButton = within(article).getAllByRole('button').at(-1)!
    await act(async () => {
      fireEvent.click(removeButton)
    })

    await waitFor(() => {
      expect(updateCrudMock).toHaveBeenCalledWith(
        'customers/deals',
        { id: 'deal-1', linkChange: { kind: 'company', entityId: 'company-1', action: 'unlink' } },
        expect.any(Object),
      )
      expect(headersMock).toHaveBeenCalledWith(
        { 'x-om-ext-optimistic-lock-expected-updated-at': '2026-01-01T00:00:00.000Z' },
      )
    })

    expect(deleteCrudMock).not.toHaveBeenCalled()
  })

  it('does not unlink when user cancels confirmation', async () => {
    readApiResultOrThrowMock.mockResolvedValueOnce({
      items: [makeDeal()],
      totalPages: 1,
    })

    confirmMock.mockResolvedValue(false)

    renderWithProviders(
      <DealsSection
        scope={{ kind: 'person', entityId: 'person-1' }}
        addActionLabel="Add deal"
        emptyLabel="—"
        emptyState={{ title: 'No deals', actionLabel: 'Create deal' }}
        runGuardedMutation={(operation) => operation()}
      />,
    )

    await waitFor(() => {
      expect(screen.getByText('Test Deal')).toBeInTheDocument()
    })

    const article = screen.getByText('Test Deal').closest('article')!
    const removeButton = within(article).getAllByRole('button').at(-1)!
    await act(async () => {
      fireEvent.click(removeButton)
    })

    expect(updateCrudMock).not.toHaveBeenCalled()
    expect(deleteCrudMock).not.toHaveBeenCalled()
  })

  it('shows flash message on successful removal', async () => {
    readApiResultOrThrowMock.mockResolvedValueOnce({
      items: [makeDeal()],
      totalPages: 1,
    })

    confirmMock.mockResolvedValue(true)
    updateCrudMock.mockResolvedValue({ result: { id: 'deal-1' } })

    renderWithProviders(
      <DealsSection
        scope={{ kind: 'person', entityId: 'person-1' }}
        addActionLabel="Add deal"
        emptyLabel="—"
        emptyState={{ title: 'No deals', actionLabel: 'Create deal' }}
        runGuardedMutation={(operation) => operation()}
      />,
    )

    await waitFor(() => {
      expect(screen.getByText('Test Deal')).toBeInTheDocument()
    })

    const article = screen.getByText('Test Deal').closest('article')!
    const removeButton = within(article).getAllByRole('button').at(-1)!
    await act(async () => {
      fireEvent.click(removeButton)
    })

    await waitFor(() => {
      // HEAD's handleUnlink flashes "Deal unlinked." (develop used "removed")
      expect(flashMock).toHaveBeenCalledWith(
        expect.stringContaining('unlinked'),
        'success',
      )
    })
  })

  // `hasMore` used to prefer `nextPage < totalPages` and only fall back to page
  // fullness. A totalPages of 1 next to a full page — an under-reporting or
  // capped total — hid the button and made the remaining deals unreachable.
  describe('load-more termination', () => {
    const makeFullPage = (offset = 0) =>
      Array.from({ length: 10 }, (_, index) =>
        makeDeal({ id: `deal-${offset + index + 1}`, title: `Deal ${offset + index + 1}` }))

    it('offers Load more on a full page even when totalPages reports a single page', async () => {
      readApiResultOrThrowMock.mockResolvedValueOnce({
        items: makeFullPage(),
        totalPages: 1,
        total: 4,
      })

      renderWithProviders(
        <DealsSection
          scope={{ kind: 'person', entityId: 'person-1' }}
          addActionLabel="Add deal"
          emptyLabel="—"
          emptyState={{ title: 'No deals', actionLabel: 'Create deal' }}
          runGuardedMutation={(operation) => operation()}
        />,
      )

      expect(await screen.findByRole('button', { name: 'Load more deals' })).toBeInTheDocument()
    })

    it('hides Load more once a page comes back short', async () => {
      readApiResultOrThrowMock.mockResolvedValueOnce({
        items: [makeDeal()],
        // A large total must not conjure a next page.
        totalPages: 99,
        total: 999,
      })

      renderWithProviders(
        <DealsSection
          scope={{ kind: 'person', entityId: 'person-1' }}
          addActionLabel="Add deal"
          emptyLabel="—"
          emptyState={{ title: 'No deals', actionLabel: 'Create deal' }}
          runGuardedMutation={(operation) => operation()}
        />,
      )

      await waitFor(() => {
        expect(readApiResultOrThrowMock).toHaveBeenCalled()
      })
      await waitFor(() => {
        expect(screen.queryByRole('button', { name: 'Load more deals' })).toBeNull()
      })
    })

    // `/api/customers/deals` is a query-engine list and does not clamp, so the
    // page past the end comes back empty. That is what ends the sequence.
    it('stops on the empty page past the end', async () => {
      readApiResultOrThrowMock
        .mockResolvedValueOnce({ items: makeFullPage(), totalPages: 1, total: 10 })
        .mockResolvedValueOnce({ items: [], totalPages: 1, total: 10 })

      renderWithProviders(
        <DealsSection
          scope={{ kind: 'person', entityId: 'person-1' }}
          addActionLabel="Add deal"
          emptyLabel="—"
          emptyState={{ title: 'No deals', actionLabel: 'Create deal' }}
          runGuardedMutation={(operation) => operation()}
        />,
      )

      fireEvent.click(await screen.findByRole('button', { name: 'Load more deals' }))

      await waitFor(() => {
        expect(screen.queryByRole('button', { name: 'Load more deals' })).toBeNull()
      })
      expect(screen.getByText('Deal 10')).toBeInTheDocument()
    })

    // The served page decides, not the rows left after the append dedupes by
    // id: a full page of already-known deals must still offer the next one.
    it('offers Load more when a full page dedupes away entirely', async () => {
      readApiResultOrThrowMock
        .mockResolvedValueOnce({ items: makeFullPage(), totalPages: 1, total: 10 })
        .mockResolvedValueOnce({ items: makeFullPage(), totalPages: 1, total: 10 })

      renderWithProviders(
        <DealsSection
          scope={{ kind: 'person', entityId: 'person-1' }}
          addActionLabel="Add deal"
          emptyLabel="—"
          emptyState={{ title: 'No deals', actionLabel: 'Create deal' }}
          runGuardedMutation={(operation) => operation()}
        />,
      )

      fireEvent.click(await screen.findByRole('button', { name: 'Load more deals' }))

      await waitFor(() => {
        expect(readApiResultOrThrowMock).toHaveBeenCalledTimes(2)
      })
      expect(screen.getByRole('button', { name: 'Load more deals' })).toBeInTheDocument()
    })
  })


  describe('pipeline stage label', () => {
    const renderSection = (kind: 'person' | 'company') =>
      renderWithProviders(
        <DealsSection
          scope={{ kind, entityId: `${kind}-1` }}
          addActionLabel="Add deal"
          emptyLabel="—"
          emptyState={{ title: 'No deals', actionLabel: 'Create deal' }}
          runGuardedMutation={(operation) => operation()}
        />,
      )

    const findStageValue = async () => {
      const article = (await screen.findByText('Test Deal')).closest('article')!
      const term = within(article).getByText('Pipeline stage')
      return term.parentElement!.querySelector('dd')!
    }

    it.each(['person', 'company'] as const)(
      'shows the dictionary label instead of the stored stage value on the %s Deals tab',
      async (kind) => {
        setDictionaryMap('pipeline-stages', makeDictionaryMap({ sales_qualified_lead: 'Sales Qualified Lead' }))
        readApiResultOrThrowMock.mockResolvedValueOnce({
          items: [makeDeal({ pipelineStage: 'sales_qualified_lead' })],
          totalPages: 1,
        })

        renderSection(kind)

        expect((await findStageValue()).textContent).toBe('Sales Qualified Lead')
        expect(screen.queryByText('sales_qualified_lead')).not.toBeInTheDocument()
      },
    )

    it('resolves the stage from the snake_case pipeline_stage API field', async () => {
      setDictionaryMap('pipeline-stages', makeDictionaryMap({ sales_qualified_lead: 'Sales Qualified Lead' }))
      const { pipelineStage: _omitted, ...deal } = makeDeal()
      readApiResultOrThrowMock.mockResolvedValueOnce({
        items: [{ ...deal, pipeline_stage: 'sales_qualified_lead' }],
        totalPages: 1,
      })

      renderSection('company')

      expect((await findStageValue()).textContent).toBe('Sales Qualified Lead')
    })

    it('renders a custom dictionary label verbatim', async () => {
      setDictionaryMap('pipeline-stages', makeDictionaryMap({ negotiation: 'neg. — final ROUND (EU)' }))
      readApiResultOrThrowMock.mockResolvedValueOnce({
        items: [makeDeal({ pipelineStage: 'negotiation' })],
        totalPages: 1,
      })

      renderSection('company')

      expect((await findStageValue()).textContent).toBe('neg. — final ROUND (EU)')
    })

    it('reads the stage from the pipeline-stages dictionary, not the deal-statuses one', async () => {
      setDictionaryMap('deal-statuses', makeDictionaryMap({ sales_qualified_lead: 'Wrong dictionary' }))
      setDictionaryMap('pipeline-stages', makeDictionaryMap({ sales_qualified_lead: 'Sales Qualified Lead' }))
      readApiResultOrThrowMock.mockResolvedValueOnce({
        items: [makeDeal({ pipelineStage: 'sales_qualified_lead' })],
        totalPages: 1,
      })

      renderSection('company')

      expect((await findStageValue()).textContent).toBe('Sales Qualified Lead')
    })

    it('falls back to the stored value for a stage missing from the dictionary', async () => {
      setDictionaryMap('pipeline-stages', makeDictionaryMap({ sales_qualified_lead: 'Sales Qualified Lead' }))
      readApiResultOrThrowMock.mockResolvedValueOnce({
        items: [makeDeal({ pipelineStage: 'legacy_stage' })],
        totalPages: 1,
      })

      renderSection('company')

      expect((await findStageValue()).textContent).toBe('legacy_stage')
    })

    it('keeps the empty placeholder when the deal has no stage', async () => {
      setDictionaryMap('pipeline-stages', makeDictionaryMap({ sales_qualified_lead: 'Sales Qualified Lead' }))
      readApiResultOrThrowMock.mockResolvedValueOnce({
        items: [makeDeal({ pipelineStage: null })],
        totalPages: 1,
      })

      renderSection('company')

      expect((await findStageValue()).textContent).toBe('—')
    })

    it('switches to the dictionary label once the dictionary loads after the first render', async () => {
      readApiResultOrThrowMock.mockResolvedValueOnce({
        items: [makeDeal({ pipelineStage: 'sales_qualified_lead' })],
        totalPages: 1,
      })

      renderSection('company')

      expect((await findStageValue()).textContent).toBe('sales_qualified_lead')

      act(() => {
        setDictionaryMap('pipeline-stages', makeDictionaryMap({ sales_qualified_lead: 'Sales Qualified Lead' }))
      })

      await waitFor(async () => {
        expect((await findStageValue()).textContent).toBe('Sales Qualified Lead')
      })
    })
  })

})
