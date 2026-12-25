/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { QueryClient } from '@tanstack/react-query'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { McpToolsPolicyPageClient, type McpPoliciesResponse } from '../McpToolsPolicyPageClient'

const apiCallMock = jest.fn()
const withScopedApiRequestHeadersMock = jest.fn((_headers: unknown, run: () => unknown) => run())
const surfaceRecordConflictMock = jest.fn(() => false)
const flashMock = jest.fn()
const confirmDialogMock = jest.fn(async () => true)
const searchParamsGetMock = jest.fn((_key: string): string | null => null)

jest.mock('next/navigation', () => ({
  useSearchParams: () => ({
    get: (key: string) => searchParamsGetMock(key),
  }),
}))

jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeVersion: () => 1,
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
  withScopedApiRequestHeaders: (headers: unknown, run: () => unknown) =>
    withScopedApiRequestHeadersMock(headers, run),
}))

jest.mock('@open-mercato/ui/backend/conflicts', () => ({
  surfaceRecordConflict: (...args: unknown[]) => surfaceRecordConflictMock(...args),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: (...args: unknown[]) => flashMock(...args),
}))

jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({
    confirm: confirmDialogMock,
    ConfirmDialogElement: null,
  }),
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: async ({ operation }: { operation: () => Promise<unknown> }) => operation(),
  }),
}))

jest.mock('@open-mercato/ui/backend/detail', () => ({
  LoadingMessage: ({ label }: { label: string }) => <div>{label}</div>,
  ErrorMessage: ({ label, action }: { label: string; action?: React.ReactNode }) => (
    <div role="alert">
      {label}
      {action}
    </div>
  ),
}))

function makePoliciesResponse(overrides: Partial<McpPoliciesResponse> = {}): McpPoliciesResponse {
  return {
    scope: {
      kind: 'organization',
      organizationId: 'org-1',
      organizationName: 'Acme Corp',
    },
    envDefault: 'approval',
    envDefaultSource: 'default',
    envCeiling: null,
    envCeilingSource: null,
    envCeilingInvalid: false,
    allowlist: null,
    denylist: [],
    agentToolsEnabled: true,
    canManage: true,
    updatedAt: '2026-12-23T10:00:00.000Z',
    counts: {
      direct: 0,
      directDestructive: 0,
      approval: 2,
      deny: 0,
      hiddenByExposure: 0,
      readOnly: 1,
    },
    tools: [
      {
        name: 'catalog.delete_product',
        displayName: 'Delete product',
        description: 'Permanently delete a product',
        module: 'catalog',
        isMutation: true,
        isDestructive: true,
        approvalRefused: false,
        explicitDirectOnly: false,
        externalWriteEligible: false,
        requiredFeatures: ['catalog.products.manage'],
        agentRef: null,
        exposed: true,
        hiddenReason: null,
        effectiveMutationMode: 'approval',
        storedOverride: null,
        mutationModeSource: 'default',
        cappedByCeiling: false,
        allowedMutationModes: ['deny', 'approval', 'direct'],
      },
      {
        name: 'staff.start_timer',
        displayName: 'Start timer',
        description: 'Start a work timer for staff',
        module: 'staff',
        isMutation: true,
        isDestructive: false,
        approvalRefused: false,
        explicitDirectOnly: false,
        externalWriteEligible: true,
        requiredFeatures: ['staff.timers.manage'],
        agentRef: null,
        exposed: true,
        hiddenReason: null,
        effectiveMutationMode: 'approval',
        storedOverride: null,
        mutationModeSource: 'default',
        cappedByCeiling: false,
        allowedMutationModes: ['deny', 'approval', 'direct'],
      },
      {
        name: 'customers.list_people',
        displayName: 'List people',
        description: 'Search customer contacts',
        module: 'customers',
        isMutation: false,
        isDestructive: false,
        approvalRefused: false,
        explicitDirectOnly: false,
        externalWriteEligible: false,
        requiredFeatures: ['customers.people.view'],
        agentRef: null,
        exposed: true,
        hiddenReason: null,
        effectiveMutationMode: null,
        storedOverride: null,
        mutationModeSource: null,
        cappedByCeiling: false,
        allowedMutationModes: [],
      },
    ],
    ...overrides,
  }
}

function renderPage() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  return renderWithProviders(<McpToolsPolicyPageClient />, { queryClient })
}

describe('McpToolsPolicyPageClient', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    searchParamsGetMock.mockReturnValue(null)
    surfaceRecordConflictMock.mockReturnValue(false)
  })

  it('renders scope badge, KPI cards, and default Write segment; switches to Read-only when empty on search', async () => {
    apiCallMock.mockResolvedValue({ ok: true, status: 200, result: makePoliciesResponse() })
    renderPage()

    expect(await screen.findByText('staff.start_timer')).toBeTruthy()
    expect(screen.getByText('Organization: Acme Corp')).toBeTruthy()
    expect(screen.queryByText('customers.list_people')).toBeNull()

    const searchInput = screen.getByRole('searchbox')
    fireEvent.change(searchInput, { target: { value: 'list_people' } })

    expect(screen.getByText('No matching MCP tools')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Show 1 read-only matches' }))
    expect(screen.getByText('customers.list_people')).toBeTruthy()
  })

  it('saves a non-destructive per-tool Direct change as a merge patch with optimistic lock header', async () => {
    const initial = makePoliciesResponse()
    const updated = makePoliciesResponse({
      updatedAt: '2026-12-23T10:05:00.000Z',
      counts: { ...initial.counts, direct: 1, approval: 1 },
    })
    apiCallMock
      .mockResolvedValueOnce({ ok: true, status: 200, result: initial })
      .mockResolvedValueOnce({ ok: true, status: 200, result: updated })

    renderPage()
    await screen.findByText('staff.start_timer')

    const staffRow = screen.getByText('staff.start_timer').closest('li')!
    const directRadio = staffRow.querySelector('button[value="direct"]') as HTMLElement
    fireEvent.click(directRadio)

    expect(screen.getByText('1 unsaved change(s)')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))

    await waitFor(() => {
      expect(apiCallMock).toHaveBeenCalledWith(
        '/api/ai_assistant/mcp-policies',
        expect.objectContaining({
          method: 'PUT',
          body: JSON.stringify({ overrides: { 'staff.start_timer': 'direct' } }),
        }),
      )
    })
    expect(withScopedApiRequestHeadersMock).toHaveBeenCalledWith(
      { 'x-om-ext-optimistic-lock-expected-updated-at': '2026-12-23T10:00:00.000Z' },
      expect.any(Function),
    )
    expect(flashMock).toHaveBeenCalledWith('MCP tool policies saved.', 'success')
  })

  it('requires destructive risk confirmation before staging Direct for a destructive tool', async () => {
    const initial = makePoliciesResponse()
    apiCallMock
      .mockResolvedValueOnce({ ok: true, status: 200, result: initial })
      .mockResolvedValueOnce({ ok: true, status: 200, result: initial })

    renderPage()
    await screen.findByText('catalog.delete_product')

    const deleteRow = screen.getByText('catalog.delete_product').closest('li')!
    const directRadio = deleteRow.querySelector('button[value="direct"]') as HTMLElement
    fireEvent.click(directRadio)

    expect(await screen.findByText('Allow direct execution for a high-risk tool?')).toBeTruthy()
    const confirmBtn = screen.getByRole('button', { name: 'Allow Direct' }) as HTMLButtonElement
    expect(confirmBtn.disabled).toBe(true)

    fireEvent.click(screen.getByRole('checkbox'))
    expect(confirmBtn.disabled).toBe(false)
    fireEvent.click(confirmBtn)

    expect(screen.getByText('1 unsaved change(s)')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))

    await waitFor(() => {
      expect(apiCallMock).toHaveBeenCalledWith(
        '/api/ai_assistant/mcp-policies',
        expect.objectContaining({
          method: 'PUT',
          body: JSON.stringify({
            overrides: { 'catalog.delete_product': 'direct' },
            confirmDestructiveDirect: ['catalog.delete_product'],
          }),
        }),
      )
    })
  })

  it('shows read-only notice and implicit deny ceiling banner when locked down', async () => {
    apiCallMock.mockResolvedValue({
      ok: true,
      status: 200,
      result: makePoliciesResponse({
        canManage: false,
        envDefault: 'deny',
        envCeiling: 'deny',
        envCeilingSource: 'env_deny_implicit',
      }),
    })

    renderPage()
    expect(await screen.findByText('Hard read-only ceiling active (OM_MCP_MUTATION_MODE=deny)')).toBeTruthy()
    expect(
      screen.getByText(
        'View-only mode. Changing per-tool write modes requires the ai_assistant.mcp_policies.manage permission.',
      ),
    ).toBeTruthy()
  })

  it('delegates 409 conflict responses to surfaceRecordConflict', async () => {
    const initial = makePoliciesResponse()
    surfaceRecordConflictMock.mockReturnValue(true)
    apiCallMock
      .mockResolvedValueOnce({ ok: true, status: 200, result: initial })
      .mockResolvedValueOnce({
        ok: false,
        status: 409,
        result: { error: 'record_modified', code: 'optimistic_lock_conflict' },
      })

    renderPage()
    await screen.findByText('staff.start_timer')

    const staffRow = screen.getByText('staff.start_timer').closest('li')!
    fireEvent.click(staffRow.querySelector('button[value="deny"]') as HTMLElement)
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))

    await waitFor(() => {
      expect(surfaceRecordConflictMock).toHaveBeenCalledWith(
        expect.objectContaining({ status: 409 }),
        expect.any(Function),
        expect.objectContaining({ onRefresh: expect.any(Function) }),
      )
    })
  })

  it('renders loading state, error state with retry action, and handles rejected save promises', async () => {
    let resolveFirst!: (value: unknown) => void
    const pendingPromise = new Promise((resolve) => {
      resolveFirst = resolve
    })
    apiCallMock
      .mockImplementationOnce(() => pendingPromise)
      .mockResolvedValueOnce({ ok: true, status: 200, result: makePoliciesResponse() })
      .mockRejectedValueOnce(new Error('Network unavailable'))

    renderPage()
    expect(screen.getByText('Loading MCP tool policies...')).toBeTruthy()

    resolveFirst({ ok: false, status: 500, result: null })
    expect(await screen.findByText('Failed to load MCP tool policies.')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await screen.findByText('staff.start_timer')

    const staffRow = screen.getByText('staff.start_timer').closest('li')!
    fireEvent.click(staffRow.querySelector('button[value="deny"]') as HTMLElement)
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))

    await waitFor(() => {
      expect(flashMock).toHaveBeenCalledWith('Network unavailable', 'error')
    })
  })

  it('supports Escape cancel and Cmd/Ctrl+Enter submit in the destructive confirmation dialog', async () => {
    apiCallMock.mockResolvedValue({ ok: true, status: 200, result: makePoliciesResponse() })

    renderPage()
    await screen.findByText('catalog.delete_product')

    const deleteRow = screen.getByText('catalog.delete_product').closest('li')!
    fireEvent.click(deleteRow.querySelector('button[value="direct"]') as HTMLElement)
    expect(await screen.findByText('Allow direct execution for a high-risk tool?')).toBeTruthy()

    // Escape closes dialog without staging a change
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
    await waitFor(() => {
      expect(screen.queryByText('Allow direct execution for a high-risk tool?')).toBeNull()
    })
    expect(screen.queryByText('1 unsaved change(s)')).toBeNull()

    // Reopen, acknowledge, and confirm with Ctrl+Enter
    fireEvent.click(deleteRow.querySelector('button[value="direct"]') as HTMLElement)
    expect(await screen.findByText('Allow direct execution for a high-risk tool?')).toBeTruthy()
    fireEvent.click(screen.getByRole('checkbox'))
    fireEvent.keyDown(window, { key: 'Enter', ctrlKey: true })

    await waitFor(() => {
      expect(screen.getByText('1 unsaved change(s)')).toBeTruthy()
    })
  })

  it('disables row and bulk controls while a PUT save is in flight and re-enables them after completion', async () => {
    const initial = makePoliciesResponse()
    const updated = makePoliciesResponse({
      updatedAt: '2026-12-23T10:05:00.000Z',
      counts: { ...initial.counts, direct: 1, approval: 1 },
      tools: initial.tools.map((tool) =>
        tool.name === 'staff.start_timer'
          ? {
              ...tool,
              effectiveMutationMode: 'direct',
              storedOverride: 'direct',
              mutationModeSource: 'tool_override',
            }
          : tool,
      ),
    })

    let resolvePut!: (value: unknown) => void
    const pendingPut = new Promise((resolve) => {
      resolvePut = resolve
    })

    apiCallMock
      .mockResolvedValueOnce({ ok: true, status: 200, result: initial })
      .mockImplementationOnce(() => pendingPut)

    renderPage()
    await screen.findByText('staff.start_timer')

    const staffRow = screen.getByText('staff.start_timer').closest('li')!
    const catalogRow = screen.getByText('catalog.delete_product').closest('li')!
    const staffBulkTrigger = document.querySelector('[data-mcp-policy-bulk="staff"]') as HTMLButtonElement
    const catalogBulkTrigger = document.querySelector('[data-mcp-policy-bulk="catalog"]') as HTMLButtonElement

    fireEvent.click(staffRow.querySelector('button[value="direct"]') as HTMLElement)
    expect(screen.getByText('1 unsaved change(s)')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))

    // While PUT is pending, row controls, row reset button, bulk triggers, and save bar controls are disabled
    await waitFor(() => {
      expect((catalogRow.querySelector('button[value="deny"]') as HTMLButtonElement).disabled).toBe(true)
    })
    expect((staffRow.querySelector('button[value="deny"]') as HTMLButtonElement).disabled).toBe(true)
    expect((staffRow.querySelector('[data-mcp-policy-reset-tool="staff.start_timer"]') as HTMLButtonElement).disabled).toBe(true)
    expect(staffBulkTrigger.disabled).toBe(true)
    expect(catalogBulkTrigger.disabled).toBe(true)
    expect((screen.getByRole('button', { name: 'Discard' }) as HTMLButtonElement).disabled).toBe(true)

    // Attempt to edit tool B while tool A's PUT is in flight — must be ignored so no edit is silently dropped
    fireEvent.click(catalogRow.querySelector('button[value="deny"]') as HTMLElement)
    expect(screen.getByText('1 unsaved change(s)')).toBeTruthy()

    resolvePut({ ok: true, status: 200, result: updated })

    await waitFor(() => {
      expect(flashMock).toHaveBeenCalledWith('MCP tool policies saved.', 'success')
    })
    expect(screen.queryByText('1 unsaved change(s)')).toBeNull()

    // Controls re-enable once the PUT finishes and editing tool B works cleanly
    await waitFor(() => {
      expect((catalogRow.querySelector('button[value="deny"]') as HTMLButtonElement).disabled).toBe(false)
    })
    expect(catalogBulkTrigger.disabled).toBe(false)
    fireEvent.click(catalogRow.querySelector('button[value="deny"]') as HTMLElement)
    expect(screen.getByText('1 unsaved change(s)')).toBeTruthy()
  })

  it('disables row and bulk controls while a DELETE reset is in flight', async () => {
    const initial = makePoliciesResponse({
      tools: makePoliciesResponse().tools.map((tool) =>
        tool.name === 'staff.start_timer'
          ? {
              ...tool,
              effectiveMutationMode: 'direct',
              storedOverride: 'direct',
              mutationModeSource: 'tool_override',
            }
          : tool,
      ),
    })
    const afterReset = makePoliciesResponse({
      updatedAt: '2026-12-23T10:10:00.000Z',
    })

    let resolveDelete!: (value: unknown) => void
    const pendingDelete = new Promise((resolve) => {
      resolveDelete = resolve
    })

    apiCallMock
      .mockResolvedValueOnce({ ok: true, status: 200, result: initial })
      .mockImplementationOnce(() => pendingDelete)
      .mockResolvedValueOnce({ ok: true, status: 200, result: afterReset })

    renderPage()
    await screen.findByText('staff.start_timer')

    const catalogRow = screen.getByText('catalog.delete_product').closest('li')!
    const catalogBulkTrigger = document.querySelector('[data-mcp-policy-bulk="catalog"]') as HTMLButtonElement

    fireEvent.click(screen.getByRole('button', { name: 'Reset overrides' }))

    await waitFor(() => {
      expect((catalogRow.querySelector('button[value="deny"]') as HTMLButtonElement).disabled).toBe(true)
    })
    expect(catalogBulkTrigger.disabled).toBe(true)

    resolveDelete({ ok: true, status: 200, result: { ok: true, cleared: 1 } })

    await waitFor(() => {
      expect(flashMock).toHaveBeenCalledWith('All MCP tool overrides were reset.', 'success')
    })
    await waitFor(() => {
      expect((catalogRow.querySelector('button[value="deny"]') as HTMLButtonElement).disabled).toBe(false)
    })
    expect(catalogBulkTrigger.disabled).toBe(false)
  })
})
