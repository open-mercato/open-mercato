/** @jest-environment jsdom */

import * as React from 'react'

jest.mock('@open-mercato/shared/lib/i18n/context', () => {
  const translate = (_key: string, fallback?: string, params?: Record<string, unknown>) =>
    (fallback ?? _key).replace(/\{\{(\w+)\}\}/g, (match, name) => (params && name in params ? String(params[name]) : match))
  return { useT: () => translate }
})

let mockScopeVersion = 0
jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeVersion: () => mockScopeVersion,
}))

const mockReadApiResultOrThrow = jest.fn()
const mockApiCall = jest.fn()
const mockWithScopedApiRequestHeaders = jest.fn()
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  readApiResultOrThrow: (...args: unknown[]) => mockReadApiResultOrThrow(...args),
  apiCall: (...args: unknown[]) => mockApiCall(...args),
  withScopedApiRequestHeaders: (...args: unknown[]) => mockWithScopedApiRequestHeaders(...args),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/utils/serverErrors', () => ({
  raiseCrudError: jest.fn(async () => {
    throw new Error('request failed')
  }),
}))

jest.mock('@open-mercato/ui/backend/conflicts', () => ({
  surfaceRecordConflict: () => false,
}))

jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: jest.fn(async () => true), ConfirmDialogElement: null }),
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: async ({ operation }: { operation: () => Promise<unknown> }) => operation(),
    retryLastMutation: async () => true,
  }),
}))

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import CompanyLinkTypeSettings from '../CompanyLinkTypeSettings'

const PARTNER = {
  id: 'type-partner',
  name: 'Partner',
  dependencyType: 'equal',
  parentLabel: null,
  childLabel: null,
  updatedAt: '2026-12-01T09:00:00.000Z',
  usageCount: 0,
}
const FRANCHISE = {
  id: 'type-franchise',
  name: 'Franchise',
  dependencyType: 'parent_child',
  parentLabel: 'Franchisor',
  childLabel: 'Franchisee',
  updatedAt: '2026-12-01T10:00:00.000Z',
  usageCount: 4,
}

function editButton(typeId: string): HTMLElement {
  const row = screen.getByTestId(`company-link-type-row-${typeId}`)
  const button = Array.from(row.querySelectorAll('button')).find((element) => element.textContent === 'Edit')
  if (!button) throw new Error('[internal] edit button missing')
  return button
}

beforeEach(() => {
  jest.clearAllMocks()
  mockScopeVersion = 0
  mockReadApiResultOrThrow.mockResolvedValue({ items: [PARTNER, FRANCHISE] })
  mockApiCall.mockResolvedValue({ ok: true, response: new Response('{}') })
  mockWithScopedApiRequestHeaders.mockImplementation(async (_headers: unknown, run: () => Promise<unknown>) => run())
})

describe('CompanyLinkTypeSettings', () => {
  it('lists types with their dependency, labels and usage', async () => {
    render(<CompanyLinkTypeSettings />)
    const franchiseRow = await screen.findByTestId('company-link-type-row-type-franchise')
    expect(franchiseRow.textContent).toContain('Parent → child')
    expect(franchiseRow.textContent).toContain('Franchisor / Franchisee')
    expect(franchiseRow.textContent).toContain('Used by 4')
    const partnerRow = screen.getByTestId('company-link-type-row-type-partner')
    expect(partnerRow.textContent).toContain('Equal')
    expect(partnerRow.textContent).not.toContain(' / ')
    expect(mockReadApiResultOrThrow.mock.calls[0][0]).toBe('/api/customers/company-link-types?page=1&pageSize=100')
  })

  it('shows a load error with a retry instead of the empty state', async () => {
    mockReadApiResultOrThrow.mockRejectedValueOnce(new Error('Failed to load relationship types.'))
    render(<CompanyLinkTypeSettings />)
    expect(await screen.findByText('Failed to load relationship types.')).toBeTruthy()
    expect(screen.queryByText('No relationship types yet.')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByTestId('company-link-type-row-type-partner')).toBeTruthy()
    expect(mockReadApiResultOrThrow).toHaveBeenCalledTimes(2)
  })

  it('keeps the types of the latest organization when an earlier load answers late', async () => {
    let answerFirstLoad: (value: unknown) => void = () => {}
    mockReadApiResultOrThrow
      .mockImplementationOnce(() => new Promise((resolve) => { answerFirstLoad = resolve }))
      .mockResolvedValueOnce({ items: [FRANCHISE] })
    const { rerender } = render(<CompanyLinkTypeSettings />)
    mockScopeVersion = 1
    rerender(<CompanyLinkTypeSettings />)
    expect(await screen.findByTestId('company-link-type-row-type-franchise')).toBeTruthy()
    await act(async () => {
      answerFirstLoad({ items: [PARTNER] })
    })
    expect(screen.queryByTestId('company-link-type-row-type-partner')).toBeNull()
    expect(screen.getByTestId('company-link-type-row-type-franchise')).toBeTruthy()
  })

  it('shows the label inputs only for a parent_child type', async () => {
    render(<CompanyLinkTypeSettings />)
    await screen.findByTestId('company-link-type-row-type-partner')
    fireEvent.click(screen.getByRole('button', { name: 'Add relationship type' }))
    await screen.findByLabelText('Name')
    expect(screen.queryByLabelText('Parent label')).toBeNull()
    expect(screen.queryByLabelText('Child label')).toBeNull()
    fireEvent.click(screen.getByRole('radio', { name: 'Parent → child' }))
    expect(await screen.findByLabelText('Parent label')).toBeTruthy()
    expect(screen.getByLabelText('Child label')).toBeTruthy()
  })

  it('locks the dependency control while the type is in use', async () => {
    render(<CompanyLinkTypeSettings />)
    await screen.findByTestId('company-link-type-row-type-franchise')
    fireEvent.click(editButton('type-franchise'))
    expect(await screen.findByText('The dependency cannot change while relationships use this type.')).toBeTruthy()
    expect(screen.getByRole('radio', { name: 'Equal' })).toBeDisabled()
    expect(screen.getByRole('radio', { name: 'Parent → child' })).toBeDisabled()
    expect((screen.getByLabelText('Parent label') as HTMLInputElement).value).toBe('Franchisor')
  })

  it('keeps the dependency control enabled for an unused type', async () => {
    render(<CompanyLinkTypeSettings />)
    await screen.findByTestId('company-link-type-row-type-partner')
    fireEvent.click(editButton('type-partner'))
    await screen.findByLabelText('Name')
    expect(screen.queryByText('The dependency cannot change while relationships use this type.')).toBeNull()
    expect(screen.getByRole('radio', { name: 'Parent → child' })).not.toBeDisabled()
  })

  it('creates a parent_child type with trimmed labels and keeps Save disabled until both labels are set', async () => {
    render(<CompanyLinkTypeSettings />)
    await screen.findByTestId('company-link-type-row-type-partner')
    fireEvent.click(screen.getByRole('button', { name: 'Add relationship type' }))
    fireEvent.change(await screen.findByLabelText('Name'), { target: { value: ' Managed by ' } })
    fireEvent.click(screen.getByRole('radio', { name: 'Parent → child' }))
    fireEvent.change(await screen.findByLabelText('Parent label'), { target: { value: ' Manager ' } })
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    fireEvent.change(screen.getByLabelText('Child label'), { target: { value: 'Managed' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(mockApiCall).toHaveBeenCalled())
    expect(mockApiCall).toHaveBeenCalledWith('/api/customers/company-link-types', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ name: 'Managed by', dependencyType: 'parent_child', parentLabel: 'Manager', childLabel: 'Managed' }),
    }))
    expect(mockWithScopedApiRequestHeaders).not.toHaveBeenCalled()
  })

  it('sends the optimistic-lock header when saving an edit', async () => {
    render(<CompanyLinkTypeSettings />)
    await screen.findByTestId('company-link-type-row-type-partner')
    fireEvent.click(editButton('type-partner'))
    fireEvent.change(await screen.findByLabelText('Name'), { target: { value: 'Alliance' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(mockApiCall).toHaveBeenCalled())
    expect(mockWithScopedApiRequestHeaders.mock.calls[0][0]).toEqual({ [OPTIMISTIC_LOCK_HEADER_NAME]: PARTNER.updatedAt })
    expect(mockApiCall).toHaveBeenCalledWith('/api/customers/company-link-types', expect.objectContaining({
      method: 'PUT',
      body: JSON.stringify({ id: 'type-partner', name: 'Alliance', dependencyType: 'equal', parentLabel: null, childLabel: null }),
    }))
  })
})
