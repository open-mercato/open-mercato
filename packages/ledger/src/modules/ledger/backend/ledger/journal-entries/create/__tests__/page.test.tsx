/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'

const apiCallMock = jest.fn()
const pushMock = jest.fn()
const flashMock = jest.fn()
const confirmMock = jest.fn()
const mockComboboxLoaders: Record<string, (query?: string) => Promise<Array<{ value: string; label: string }>>> = {}
let grantedFeatures: string[] = ['ledger.entries.view', 'ledger.entries.post', 'ledger.accounts.view', 'currencies.view']
let currentOrganization: { id: string; name: string } | null = { id: 'org-a', name: 'Acme PL' }

jest.mock('next/navigation', () => ({ useRouter: () => ({ push: pushMock }) }))
jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a>,
}))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
}))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: (...args: unknown[]) => flashMock(...args) }))
jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: (...args: unknown[]) => confirmMock(...args), ConfirmDialogElement: null }),
}))
jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChrome: () => ({ payload: { grantedFeatures, currentOrganization } }),
}))
jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageBody: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageHeader: ({ title, description }: { title: string; description?: string }) => (
    <header>
      <h1>{title}</h1>
      <p>{description}</p>
    </header>
  ),
}))
jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: async ({ operation }: { operation: () => Promise<unknown> }) => operation(),
    retryLastMutation: async () => true,
  }),
}))
jest.mock('@open-mercato/ui/primitives/date-picker', () => ({
  DatePicker: ({ id, value, onChange }: { id?: string; value?: Date | null; onChange: (value: Date | null) => void }) => (
    <input
      data-testid={id}
      value={value ? `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}` : ''}
      onChange={(event) => {
        const [year, month, day] = event.target.value.split('-').map(Number)
        onChange(event.target.value ? new Date(year, month - 1, day) : null)
      }}
    />
  ),
}))
jest.mock('@open-mercato/ui/backend/inputs/ComboboxInput', () => ({
  ComboboxInput: ({
    id,
    value,
    onChange,
    loadSuggestions,
  }: {
    id?: string
    value: string
    onChange: (next: string) => void
    loadSuggestions?: (query?: string) => Promise<Array<{ value: string; label: string }>>
  }) => {
    if (id && loadSuggestions) mockComboboxLoaders[id] = loadSuggestions
    return <input data-testid={id} value={value} onChange={(event) => onChange(event.target.value)} />
  },
}))
jest.mock('../../../../lib/idempotencyKey', () => ({
  ...jest.requireActual('../../../../lib/idempotencyKey'),
  acquireIdempotencyKey: jest.fn(async () => 'key-1'),
  releaseIdempotencyKey: jest.fn(),
}))

import { AUTH_IDENTITY_USER_STORAGE_KEY } from '@open-mercato/ui/backend/AuthSessionGuard'
import CreateManualJournalEntryPage from '../page'
import { releaseIdempotencyKey } from '../../../../lib/idempotencyKey'

type PostCall = { url: string; init: { method: string; headers: Record<string, string>; body: string } }

function postCalls(): PostCall[] {
  return apiCallMock.mock.calls
    .filter(([url, init]) => url === '/api/ledger/journal-entries' && (init as { method?: string } | undefined)?.method === 'POST')
    .map(([url, init]) => ({ url: url as string, init: init as PostCall['init'] }))
}

function change(testId: string, value: string) {
  fireEvent.change(screen.getByTestId(testId), { target: { value } })
}

function changeById(id: string, value: string) {
  const element = document.getElementById(id)
  if (!element) throw new Error(`no element #${id}`)
  fireEvent.change(element, { target: { value } })
}

function fillBalancedEntry() {
  changeById('manual-entry-description', 'Opening cash')
  change('manual-entry-line-0-account', 'acc-1')
  changeById('manual-entry-line-0-debit', '1 234,50')
  change('manual-entry-line-1-account', 'acc-2')
  changeById('manual-entry-line-1-credit', '1234.5')
}

let postResponse: { ok: boolean; status: number; result: unknown }

const ACCOUNTS = [
  { id: 'acc-1', number: '100', description: 'Kasa', organizationId: 'org-a' },
  { id: 'acc-2', number: '130', description: 'Bank', organizationId: 'org-a' },
  { id: 'acc-3', number: '700', description: 'Sprzedaż', organizationId: 'org-a' },
]
const ACCOUNT_OUTSIDE_FIRST_PAGE = { id: 'acc-9', number: '201', description: 'Rozrachunki', organizationId: 'org-a' }

function recentKey(userId: string) {
  return `om.ledger.recentAccounts.org-a.${userId}`
}

function storedRecent(userId: string): unknown {
  const raw = window.localStorage.getItem(recentKey(userId))
  return raw === null ? null : JSON.parse(raw)
}

async function suggestionsFor(query = '') {
  const load = mockComboboxLoaders['manual-entry-line-0-account']
  if (!load) throw new Error('no account suggestions loader')
  return (await load(query)).map((option) => option.value)
}

async function submitForm() {
  await act(async () => {
    fireEvent.submit(screen.getByTestId('ledger-manual-entry-form'))
  })
}

beforeEach(() => {
  grantedFeatures = ['ledger.entries.view', 'ledger.entries.post', 'ledger.accounts.view', 'currencies.view']
  currentOrganization = { id: 'org-a', name: 'Acme PL' }
  pushMock.mockReset()
  flashMock.mockReset()
  confirmMock.mockReset()
  confirmMock.mockResolvedValue(true)
  ;(releaseIdempotencyKey as jest.Mock).mockReset()
  postResponse = { ok: true, status: 201, result: { journalEntryId: 'je-1', sequenceNumber: 7 } }
  apiCallMock.mockReset()
  window.localStorage.clear()
  jest.restoreAllMocks()
  for (const id of Object.keys(mockComboboxLoaders)) delete mockComboboxLoaders[id]
  apiCallMock.mockImplementation(async (url: string, init?: { method?: string }) => {
    if (url.startsWith('/api/ledger/accounts?')) {
      const ids = new URLSearchParams(url.split('?')[1]).get('ids')
      if (ids) {
        const wanted = ids.split(',')
        return { ok: true, status: 200, result: { items: [...ACCOUNTS, ACCOUNT_OUTSIDE_FIRST_PAGE].filter((account) => wanted.includes(account.id)) } }
      }
      return { ok: true, status: 200, result: { items: ACCOUNTS } }
    }
    if (url.startsWith('/api/currencies/currencies?')) {
      return { ok: true, status: 200, result: { items: [
        { id: 'c-b', code: 'EUR', decimalPlaces: 2, organizationId: 'org-b' },
        { id: 'c-a', code: 'PLN', decimalPlaces: 2, organizationId: 'org-a' },
      ] } }
    }
    if (url === '/api/ledger/journal-entries' && init?.method === 'POST') return postResponse
    return { ok: true, status: 200, result: { items: [] } }
  })
})

describe('manual journal entry page', () => {
  it('asks for one organization under All organizations and renders no form', () => {
    currentOrganization = null
    renderWithProviders(<CreateManualJournalEntryPage />)
    expect(screen.getByTestId('ledger-manual-entry-organization-required')).toBeTruthy()
    expect(screen.queryByTestId('ledger-manual-entry-form')).toBeNull()
  })

  it('renders no form without ledger.entries.post', () => {
    grantedFeatures = ['ledger.entries.view']
    renderWithProviders(<CreateManualJournalEntryPage />)
    expect(screen.getByTestId('ledger-manual-entry-forbidden')).toBeTruthy()
    expect(screen.queryByTestId('ledger-manual-entry-form')).toBeNull()
  })

  it('renders no form with ledger.entries.post but without ledger.accounts.view, since no account could be chosen', () => {
    grantedFeatures = ['ledger.entries.view', 'ledger.entries.post']
    renderWithProviders(<CreateManualJournalEntryPage />)
    expect(screen.getByTestId('ledger-manual-entry-forbidden')).toBeTruthy()
    expect(screen.queryByTestId('ledger-manual-entry-form')).toBeNull()
    expect(apiCallMock).not.toHaveBeenCalled()
  })

  it('requires both features in the page metadata', async () => {
    const { metadata } = await import('../page.meta')
    expect(metadata.requireFeatures).toEqual(['ledger.entries.post', 'ledger.accounts.view'])
  })

  it('names the selected organization and its base currency', async () => {
    renderWithProviders(<CreateManualJournalEntryPage />)
    expect(screen.getByText(/Acme PL/)).toBeTruthy()
    await waitFor(() => expect(screen.getByText('Debit PLN')).toBeTruthy())
  })

  it('does not call the currencies API without currencies.view and still lets the entry be posted', async () => {
    grantedFeatures = ['ledger.entries.view', 'ledger.entries.post', 'ledger.accounts.view']
    renderWithProviders(<CreateManualJournalEntryPage />)
    fillBalancedEntry()
    expect(screen.getByText('Debit')).toBeTruthy()
    expect(apiCallMock.mock.calls.some(([url]) => String(url).startsWith('/api/currencies/'))).toBe(false)
    expect((screen.getByTestId('ledger-manual-entry-post') as HTMLButtonElement).disabled).toBe(false)
  })

  it('keeps Post disabled until the entry balances and shows totals and the difference', async () => {
    renderWithProviders(<CreateManualJournalEntryPage />)
    const post = screen.getByTestId('ledger-manual-entry-post') as HTMLButtonElement
    expect(post.disabled).toBe(true)
    changeById('manual-entry-description', 'Opening cash')
    change('manual-entry-line-0-account', 'acc-1')
    changeById('manual-entry-line-0-debit', '100')
    change('manual-entry-line-1-account', 'acc-2')
    changeById('manual-entry-line-1-credit', '99.99')
    expect(post.disabled).toBe(true)
    expect(screen.getByTestId('ledger-manual-entry-balance').textContent).toBe('Not balanced')
    expect(screen.getByTestId('ledger-manual-entry-blockers').textContent).toContain('0.01')
    expect(screen.getByTestId('ledger-manual-entry-total-debit').textContent).toBe('100.00')
    changeById('manual-entry-line-1-credit', '100')
    expect(post.disabled).toBe(false)
    expect(screen.getByTestId('ledger-manual-entry-total-credit').textContent).toBe('100.00')
  })

  it('posts once with an Idempotency-Key and opens the posted entry', async () => {
    renderWithProviders(<CreateManualJournalEntryPage />)
    fillBalancedEntry()
    const form = screen.getByTestId('ledger-manual-entry-form')
    await act(async () => {
      fireEvent.submit(form)
      fireEvent.submit(form)
    })
    await waitFor(() => expect(pushMock).toHaveBeenCalledWith('/backend/ledger/journal-entries/je-1'))
    const calls = postCalls()
    expect(calls).toHaveLength(1)
    expect(calls[0].init.headers['Idempotency-Key']).toBe('key-1')
    const body = JSON.parse(calls[0].init.body)
    expect(body).toEqual({
      operationDate: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
      description: 'Opening cash',
      lines: [
        { accountId: 'acc-1', debit: '1234.50' },
        { accountId: 'acc-2', credit: '1234.50' },
      ],
    })
    expect(body).not.toHaveProperty('organizationId')
    expect(body).not.toHaveProperty('currencyId')
    expect(releaseIdempotencyKey).toHaveBeenCalledWith('ledger.journal_entries.post')
    expect(flashMock).toHaveBeenCalledWith(expect.stringContaining('7'), 'success')
  })

  it('asks for confirmation before posting and posts once confirmed', async () => {
    renderWithProviders(<CreateManualJournalEntryPage />)
    fillBalancedEntry()
    await act(async () => {
      fireEvent.submit(screen.getByTestId('ledger-manual-entry-form'))
    })
    await waitFor(() => expect(pushMock).toHaveBeenCalledWith('/backend/ledger/journal-entries/je-1'))
    expect(confirmMock).toHaveBeenCalledTimes(1)
    expect(confirmMock).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Post the journal entry?',
      text: 'The entry will be posted to the general ledger. This cannot be undone; it can only be corrected by a reversal.',
      confirmText: 'Post',
    }))
    expect(postCalls()).toHaveLength(1)
  })

  it('posts nothing when the confirmation is cancelled and lets the user post again', async () => {
    confirmMock.mockResolvedValue(false)
    renderWithProviders(<CreateManualJournalEntryPage />)
    fillBalancedEntry()
    await act(async () => {
      fireEvent.submit(screen.getByTestId('ledger-manual-entry-form'))
    })
    await waitFor(() => expect(confirmMock).toHaveBeenCalledTimes(1))
    expect(postCalls()).toHaveLength(0)
    expect(pushMock).not.toHaveBeenCalled()
    expect((screen.getByTestId('ledger-manual-entry-post') as HTMLButtonElement).disabled).toBe(false)
    expect((document.getElementById('manual-entry-description') as HTMLTextAreaElement).value).toBe('Opening cash')

    confirmMock.mockResolvedValue(true)
    await act(async () => {
      fireEvent.submit(screen.getByTestId('ledger-manual-entry-form'))
    })
    await waitFor(() => expect(postCalls()).toHaveLength(1))
    expect(confirmMock).toHaveBeenCalledTimes(2)
  })

  it('shows no blockers card on an untouched form', () => {
    renderWithProviders(<CreateManualJournalEntryPage />)
    expect(screen.queryByTestId('ledger-manual-entry-blockers')).toBeNull()
  })

  it('lists why the entry cannot be posted, naming the line of each line problem', async () => {
    renderWithProviders(<CreateManualJournalEntryPage />)
    await waitFor(() => expect(screen.getByText('Debit PLN')).toBeTruthy())
    change('manual-entry-line-0-account', 'acc-1')
    changeById('manual-entry-line-0-debit', '100')
    changeById('manual-entry-line-1-credit', '99.99')
    const card = screen.getByTestId('ledger-manual-entry-blockers')
    const items = Array.from(card.querySelectorAll('li')).map((item) => item.textContent)
    expect(items).toEqual([
      'Enter a description.',
      'Debits and credits differ by 0.01 PLN.',
      'Line 2: Choose an account.',
    ])
    expect((screen.getByTestId('ledger-manual-entry-post') as HTMLButtonElement).disabled).toBe(true)
  })

  it('names the difference without a currency code when the base currency cannot be read', () => {
    grantedFeatures = ['ledger.entries.view', 'ledger.entries.post', 'ledger.accounts.view']
    renderWithProviders(<CreateManualJournalEntryPage />)
    change('manual-entry-line-0-account', 'acc-1')
    changeById('manual-entry-line-0-debit', '100')
    changeById('manual-entry-line-1-credit', '99.99')
    const items = Array.from(screen.getByTestId('ledger-manual-entry-blockers').querySelectorAll('li')).map((item) => item.textContent)
    expect(items).toContain('Debits and credits differ by 0.01.')
  })

  it('lists the header problems after a submit attempt on an empty form', async () => {
    renderWithProviders(<CreateManualJournalEntryPage />)
    await act(async () => {
      fireEvent.submit(screen.getByTestId('ledger-manual-entry-form'))
    })
    const items = Array.from(screen.getByTestId('ledger-manual-entry-blockers').querySelectorAll('li')).map((item) => item.textContent)
    expect(items).toEqual(['Enter a description.', 'Add at least two lines.'])
  })

  it('removes the blockers card once the entry can be posted', async () => {
    renderWithProviders(<CreateManualJournalEntryPage />)
    fillBalancedEntry()
    expect(screen.queryByTestId('ledger-manual-entry-blockers')).toBeNull()
    expect((screen.getByTestId('ledger-manual-entry-post') as HTMLButtonElement).disabled).toBe(false)
  })

  it('does not ask for confirmation while the entry is incomplete', async () => {
    renderWithProviders(<CreateManualJournalEntryPage />)
    await act(async () => {
      fireEvent.submit(screen.getByTestId('ledger-manual-entry-form'))
    })
    expect(confirmMock).not.toHaveBeenCalled()
    expect(postCalls()).toHaveLength(0)
  })

  it('shows 400 details next to the description and the line they name', async () => {
    postResponse = { ok: false, status: 400, result: {
      error: 'Invalid entry',
      details: [
        { path: ['description'], message: 'Server says description' },
        { path: ['lines', 1, 'credit'], message: 'Server says credit' },
      ],
    } }
    renderWithProviders(<CreateManualJournalEntryPage />)
    fillBalancedEntry()
    await act(async () => {
      fireEvent.submit(screen.getByTestId('ledger-manual-entry-form'))
    })
    await waitFor(() => expect(screen.getByText('Server says description')).toBeTruthy())
    expect(screen.getByTestId('ledger-manual-entry-line-1-errors').textContent).toContain('Server says credit')
    expect(pushMock).not.toHaveBeenCalled()
    expect((screen.getByTestId('ledger-manual-entry-post') as HTMLButtonElement).disabled).toBe(false)
  })

  it('clears the 400 details once a field is edited', async () => {
    postResponse = { ok: false, status: 400, result: {
      error: 'Invalid entry',
      details: [
        { path: ['description'], message: 'Server says description' },
        { path: ['lines', 1, 'credit'], message: 'Server says credit' },
      ],
    } }
    renderWithProviders(<CreateManualJournalEntryPage />)
    fillBalancedEntry()
    await act(async () => {
      fireEvent.submit(screen.getByTestId('ledger-manual-entry-form'))
    })
    await waitFor(() => expect(screen.getByText('Server says description')).toBeTruthy())
    changeById('manual-entry-line-1-credit', '100.00')
    expect(screen.queryByText('Server says description')).toBeNull()
    expect(screen.queryByTestId('ledger-manual-entry-line-1-errors')).toBeNull()
  })

  it('keeps the filled form and shows the server text of a 422', async () => {
    postResponse = { ok: false, status: 422, result: { error: 'The fiscal period is locked' } }
    renderWithProviders(<CreateManualJournalEntryPage />)
    fillBalancedEntry()
    await act(async () => {
      fireEvent.submit(screen.getByTestId('ledger-manual-entry-form'))
    })
    await waitFor(() => expect(screen.getByTestId('ledger-manual-entry-error').textContent).toBe('The fiscal period is locked'))
    expect((document.getElementById('manual-entry-description') as HTMLTextAreaElement).value).toBe('Opening cash')
  })

  it('keeps the key for a retry when the outcome is unknown', async () => {
    postResponse = { ok: false, status: 503, result: { error: 'idempotency_outcome_unknown' } }
    renderWithProviders(<CreateManualJournalEntryPage />)
    fillBalancedEntry()
    await act(async () => {
      fireEvent.submit(screen.getByTestId('ledger-manual-entry-form'))
    })
    await waitFor(() => expect(screen.getByTestId('ledger-manual-entry-error')).toBeTruthy())
    expect(releaseIdempotencyKey).not.toHaveBeenCalled()
  })
})

describe('recently used accounts', () => {
  it('keeps the suggestion order and stores nothing without the signed-in user marker', async () => {
    renderWithProviders(<CreateManualJournalEntryPage />)
    expect(await suggestionsFor()).toEqual(['acc-1', 'acc-2', 'acc-3'])
    fillBalancedEntry()
    await submitForm()
    await waitFor(() => expect(pushMock).toHaveBeenCalledWith('/backend/ledger/journal-entries/je-1'))
    expect(Object.keys(window.localStorage).filter((key) => key.startsWith('om.ledger.recentAccounts'))).toEqual([])
  })

  it('remembers the accounts of a posted entry and suggests them first, also one outside the first page', async () => {
    window.localStorage.setItem(AUTH_IDENTITY_USER_STORAGE_KEY, 'user-1')
    window.localStorage.setItem(recentKey('user-1'), JSON.stringify(['acc-9', 'acc-3']))
    renderWithProviders(<CreateManualJournalEntryPage />)
    expect(await suggestionsFor()).toEqual(['acc-9', 'acc-3', 'acc-1', 'acc-2'])
    fillBalancedEntry()
    await submitForm()
    await waitFor(() => expect(pushMock).toHaveBeenCalled())
    expect(storedRecent('user-1')).toEqual(['acc-1', 'acc-2', 'acc-9', 'acc-3'])
  })

  it('does not reorder the suggestions for a typed query', async () => {
    window.localStorage.setItem(AUTH_IDENTITY_USER_STORAGE_KEY, 'user-1')
    window.localStorage.setItem(recentKey('user-1'), JSON.stringify(['acc-3']))
    renderWithProviders(<CreateManualJournalEntryPage />)
    expect(await suggestionsFor('1')).toEqual(['acc-1', 'acc-2', 'acc-3'])
  })

  it('stores nothing after a 400 or a cancelled confirmation', async () => {
    window.localStorage.setItem(AUTH_IDENTITY_USER_STORAGE_KEY, 'user-1')
    postResponse = { ok: false, status: 400, result: { error: 'Invalid entry' } }
    renderWithProviders(<CreateManualJournalEntryPage />)
    fillBalancedEntry()
    await submitForm()
    await waitFor(() => expect(postCalls()).toHaveLength(1))
    confirmMock.mockResolvedValue(false)
    await submitForm()
    expect(postCalls()).toHaveLength(1)
    expect(storedRecent('user-1')).toBeNull()
  })

  it('uses the user marker as it is when the suggestions open and when the entry is posted, not when the page rendered', async () => {
    window.localStorage.setItem(AUTH_IDENTITY_USER_STORAGE_KEY, 'user-1')
    window.localStorage.setItem(recentKey('user-1'), JSON.stringify(['acc-3']))
    window.localStorage.setItem(recentKey('user-2'), JSON.stringify(['acc-2']))
    renderWithProviders(<CreateManualJournalEntryPage />)
    window.localStorage.setItem(AUTH_IDENTITY_USER_STORAGE_KEY, 'user-2')
    expect(await suggestionsFor()).toEqual(['acc-2', 'acc-1', 'acc-3'])
    fillBalancedEntry()
    await submitForm()
    await waitFor(() => expect(pushMock).toHaveBeenCalled())
    expect(storedRecent('user-2')).toEqual(['acc-1', 'acc-2'])
    expect(storedRecent('user-1')).toEqual(['acc-3'])
  })

  it('still posts and opens the entry when local storage throws', async () => {
    window.localStorage.setItem(AUTH_IDENTITY_USER_STORAGE_KEY, 'user-1')
    jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError')
    })
    renderWithProviders(<CreateManualJournalEntryPage />)
    expect(await suggestionsFor()).toEqual(['acc-1', 'acc-2', 'acc-3'])
    fillBalancedEntry()
    await submitForm()
    await waitFor(() => expect(pushMock).toHaveBeenCalledWith('/backend/ledger/journal-entries/je-1'))
  })
})
