/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'

const apiCallMock = jest.fn()
type FormField = { id: string; loadOptions?: (query?: string) => Promise<Array<{ value: string; label: string }>> }
type FormProps = { groups: Array<{ fields: FormField[] }> }
const formProps: FormProps[] = []
let currentOrganization: { id: string } | null = { id: 'A' }

jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn() }) }))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
}))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))
jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChrome: () => ({ payload: { grantedFeatures: [], currentOrganization } }),
}))
jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageBody: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))
jest.mock('@open-mercato/ui/backend/CrudForm', () => ({
  CrudForm: (props: FormProps) => {
    formProps.push(props)
    return <div data-testid="crud-form" />
  },
}))

import CreateLedgerAccountPage from '../page'
import CreateLedgerAccountTypePage from '../../../account-types/create/page'
import EditLedgerAccountPage from '../../[id]/page'

function field(id: string): FormField {
  const last = formProps[formProps.length - 1]
  const found = last.groups.flatMap((group) => group.fields).find((entry) => entry.id === id)
  if (!found) throw new Error(`field ${id} not found`)
  return found
}

beforeEach(() => {
  formProps.length = 0
  currentOrganization = { id: 'A' }
  apiCallMock.mockReset()
  apiCallMock.mockImplementation(async (url: string) => {
    if (url.startsWith('/api/ledger/accounts?id=')) {
      return { ok: true, status: 200, result: { items: [{ id: 'acc', number: '101-1', accountTypeId: 'tb', description: null, organizationId: 'B', tenantId: 't', updatedAt: null }] } }
    }
    if (url.startsWith('/api/ledger/account-types?')) {
      return { ok: true, status: 200, result: { items: [
        { id: 'ta', number: '101', name: 'Kasa', organizationId: 'A' },
        { id: 'tb', number: '101', name: 'Kasa', organizationId: 'B' },
      ] } }
    }
    if (url.startsWith('/api/ledger/account-groups?')) {
      return { ok: true, status: 200, result: { items: [
        { id: 'ga', code: '1', name: 'Aktywa trwałe', organizationId: 'A' },
        { id: 'gb', code: '1', name: 'Aktywa trwałe', organizationId: 'B' },
      ] } }
    }
    return { ok: true, status: 200, result: { items: [] } }
  })
})

describe('ledger forms and the organization', () => {
  it('offers the account types of the selected organization on a new account', async () => {
    renderWithProviders(<CreateLedgerAccountPage />)
    await waitFor(() => expect(formProps.length).toBeGreaterThan(0))
    await expect(field('accountTypeId').loadOptions?.()).resolves.toEqual([{ value: 'ta', label: 'Kasa (101)' }])
  })

  it('offers the account groups of the selected organization on a new account type', async () => {
    renderWithProviders(<CreateLedgerAccountTypePage />)
    await waitFor(() => expect(formProps.length).toBeGreaterThan(0))
    await expect(field('accountGroupId').loadOptions?.()).resolves.toEqual([{ value: 'ga', label: '1 — Aktywa trwałe' }])
  })

  it('asks for one organization instead of the create forms under all organizations', () => {
    currentOrganization = null
    renderWithProviders(<CreateLedgerAccountPage />)
    expect(screen.getByTestId('ledger-account-create-organization-required')).toBeTruthy()
    renderWithProviders(<CreateLedgerAccountTypePage />)
    expect(screen.getByTestId('ledger-account-type-create-organization-required')).toBeTruthy()
    expect(formProps).toHaveLength(0)
  })

  it('offers the account types of the account organization when editing it', async () => {
    renderWithProviders(<EditLedgerAccountPage params={{ id: 'acc' }} />)
    await waitFor(() => expect(formProps.length).toBeGreaterThan(0))
    await expect(field('accountTypeId').loadOptions?.()).resolves.toEqual([{ value: 'tb', label: 'Kasa (101)' }])
  })
})
