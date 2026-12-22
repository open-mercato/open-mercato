/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import WebSearchSettingsPage from '../page'

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
  withScopedApiRequestHeaders: (_headers: unknown, run: () => unknown) => run(),
}))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))
jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChrome: () => ({ payload: { grantedFeatures: ['agent_orchestrator.*'] } }),
}))
jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({ runMutation: ({ operation }: { operation: () => Promise<unknown> }) => operation() }),
}))
jest.mock('../WebSearchPreview', () => ({ WebSearchPreview: () => null }))
jest.mock('@open-mercato/ui/primitives/select', () => {
  const react = jest.requireActual<typeof React>('react')
  const SelectContext = react.createContext<{ value: string; onValueChange: (next: string) => void }>({
    value: '',
    onValueChange: () => {},
  })
  return {
    Select: ({ children, value, onValueChange }: { children: React.ReactNode; value: string; onValueChange: (next: string) => void }) => (
      <SelectContext.Provider value={{ value, onValueChange }}>
        <div role="listbox">{children}</div>
      </SelectContext.Provider>
    ),
    SelectTrigger: ({ 'aria-label': label }: { 'aria-label'?: string }) => <span role="combobox" aria-expanded={false} aria-controls="options" aria-label={label} />,
    SelectValue: () => null,
    SelectContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
    SelectItem: ({ children, value }: { children: React.ReactNode; value: string }) => {
      const select = react.useContext(SelectContext)
      return (
        <button type="button" role="option" aria-selected={select.value === value} onClick={() => select.onValueChange(value)}>
          {children}
        </button>
      )
    },
  }
})

const apiCallMock = apiCall as jest.Mock

const FIELDS = [
  { name: 'apiKey', kind: 'string', required: false, secret: true },
  { name: 'searchDepth', kind: 'enum', required: false, secret: false, choices: ['basic', 'advanced'], default: 'basic' },
  { name: 'includeContent', kind: 'boolean', required: false, secret: false, default: true },
  { name: 'safeMode', kind: 'boolean', required: false, secret: false },
  { name: 'region', kind: 'enum', required: true, secret: false, choices: ['eu', 'us', '__om_option_default__', 'default'] },
]

function settings(options: Record<string, unknown>) {
  return {
    policy: {
      settleMode: 'race',
      concurrency: 2,
      minResults: 3,
      minConfidence: 0.5,
      softDeadlineMs: 4000,
      hardDeadlineMs: 15000,
      cacheTtlMs: 60000,
      lastResort: null,
      escalateToBrowser: false,
      content: { enabledByDefault: false, maxPages: 3, maxBytesPerPage: 65536 },
      adapters: [{ id: 'tavily', enabled: true, order: 0, weight: 1 }],
    },
    guardrails: {
      allowDomains: [],
      denyDomains: [],
      allowPrivateHosts: [],
      searchesPerRun: 20,
      fetchesPerRun: 40,
      callsPerTenantPerMinute: 120,
      maxFetchBytes: 65536,
    },
    installed: [{
      id: 'tavily',
      kind: 'api',
      packageName: '@open-mercato/web-research-tavily',
      fields: FIELDS,
      options,
      configured: true,
      configurationHint: null,
    }],
    source: 'tenant',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }
}

const saved: Array<Record<string, unknown>> = []

async function openAdapter(stored: Record<string, unknown>, afterSave: Record<string, unknown> = stored) {
  apiCallMock.mockImplementation(async (url: string, init?: { method?: string; body?: string }) => {
    if (url.includes('/health')) return { ok: true, result: { adapters: [] } }
    if (init?.method !== 'PUT') return { ok: true, result: settings(stored) }
    saved.push(JSON.parse(init.body ?? '{}'))
    return { ok: true, result: settings(afterSave) }
  })
  renderWithProviders(<WebSearchSettingsPage />)
  await screen.findByRole('button', { name: 'Save' })
  fireEvent.click(screen.getByRole('button', { name: /configure/i }))
}

function optionList(label: string) {
  let node: HTMLElement = screen.getByText(label)
  while (!within(node).queryByRole('listbox')) node = node.parentElement as HTMLElement
  return within(within(node).getByRole('listbox'))
}

function pick(label: string, choice: string) {
  fireEvent.click(optionList(label).getByRole('option', { name: choice }))
}

function selected(label: string) {
  return optionList(label).getByRole('option', { selected: true }).textContent
}

async function save() {
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(saved).toHaveLength(1))
  return saved[0].adapterOptions
}

function expectClean() {
  expect(screen.queryByText('Unsaved changes')).toBeNull()
  expect(screen.getByRole('button', { name: 'Save' })).toHaveProperty('disabled', true)
}

function expectDirty() {
  expect(screen.getByText('Unsaved changes')).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Save' })).toHaveProperty('disabled', false)
}

describe('web search adapter option defaults', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    saved.length = 0
  })

  it('shows the effective default of an option with no stored value', async () => {
    await openAdapter({})
    expect(selected('Include content')).toBe('Default (On)')
    expect(selected('Search depth')).toBe('Default (basic)')
    expect(selected('Safe mode')).toBe('Default')
    expectClean()
  })

  it('offers no default for a required option and names every select', async () => {
    await openAdapter({})
    expect(optionList('Region').getAllByRole('option').map((option) => option.textContent)).toEqual(['eu', 'us', '__om_option_default__', 'default'])
    expect(screen.getByRole('combobox', { name: 'Include content' })).toBeTruthy()
    expect(screen.getByRole('combobox', { name: 'Region' })).toBeTruthy()
  })

  it.each([
    ['Include content', 'Off'],
    ['Include content', 'On'],
    ['Search depth', 'advanced'],
    ['Search depth', 'basic'],
  ])('is clean again after %s is set to %s and returned to default', async (label, choice) => {
    await openAdapter({})
    pick(label, choice)
    expectDirty()
    pick(label, label === 'Search depth' ? 'Default (basic)' : 'Default (On)')
    expectClean()
  })

  it.each([
    ['Include content', 'Off', { includeContent: false }],
    ['Search depth', 'basic', { searchDepth: 'basic' }],
  ])('stores an explicit %s of %s in one save', async (label, choice, expected) => {
    await openAdapter({}, expected)
    pick(label, choice)
    expect(await save()).toEqual({ tavily: expected })
  })

  it.each(['__om_option_default__', 'default'])('stores %s as a literal enum choice', async (value) => {
    await openAdapter({}, { region: value })
    pick('Region', value)
    expect(await save()).toEqual({ tavily: { region: value } })
  })

  it('leaves the key out of the save when a stored option returns to default', async () => {
    await openAdapter({ includeContent: false, searchDepth: 'advanced' }, { searchDepth: 'advanced' })
    expect(selected('Include content')).toBe('Off')
    pick('Include content', 'Default (On)')
    expect(await save()).toEqual({ tavily: { searchDepth: 'advanced' } })
  })

  it('is clean when a stored option is returned to default and then set back', async () => {
    await openAdapter({ includeContent: false, searchDepth: 'advanced' })
    pick('Include content', 'Default (On)')
    expectDirty()
    pick('Include content', 'Off')
    expectClean()
  })

  it('stays clean after a saved API key field is cleared', async () => {
    await openAdapter({}, { apiKey: '__om_secret_unchanged__' })
    const input = () => document.querySelector('input[name="om-adapter-apiKey"]') as HTMLInputElement
    fireEvent.change(input(), { target: { value: 'new-key' } })
    await save()
    await waitFor(() => expect(input().value).toBe(''))
    fireEvent.change(input(), { target: { value: 'x' } })
    fireEvent.change(input(), { target: { value: '' } })
    expectClean()
  })
})
