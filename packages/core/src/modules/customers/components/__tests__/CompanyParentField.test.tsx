/** @jest-environment jsdom */

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (_key: string, fallback?: string) => fallback ?? _key,
}))

const mockReadApiResultOrThrow = jest.fn()
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  readApiResultOrThrow: (...args: unknown[]) => mockReadApiResultOrThrow(...args),
}))

import * as React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { CompanyParentField } from '../CompanyParentField'

const SELF_ID = '11111111-1111-4111-8111-111111111111'
const PARENT_ID = '22222222-2222-4222-8222-222222222222'
const ARCHIVED_ID = '33333333-3333-4333-8333-333333333333'

beforeEach(() => {
  mockReadApiResultOrThrow.mockReset()
  mockReadApiResultOrThrow.mockImplementation(async (url: string) => {
    if (url.includes(`id=${PARENT_ID}`)) return { items: [{ id: PARENT_ID, display_name: 'Holding SA', is_active: true }] }
    return {
      items: [
        { id: SELF_ID, display_name: 'Self Co', is_active: true },
        { id: PARENT_ID, display_name: 'Holding SA', is_active: true },
        { id: ARCHIVED_ID, display_name: 'Archived Group', is_active: false },
      ],
    }
  })
})

describe('CompanyParentField', () => {
  it('searches companies, hides the company being edited and labels inactive ones', async () => {
    const onChange = jest.fn()
    const { container } = render(<CompanyParentField value={null} onChange={onChange} excludeCompanyId={SELF_ID} />)
    const input = container.querySelector('input') as HTMLInputElement
    fireEvent.change(input, { target: { value: 'gr' } })
    expect(await screen.findByText('Archived Group')).toBeTruthy()
    expect(screen.getByText('Holding SA')).toBeTruthy()
    expect(screen.queryByText('Self Co')).toBeNull()
    expect(screen.getByText('Inactive')).toBeTruthy()
    expect(mockReadApiResultOrThrow.mock.calls.at(-1)?.[0]).toBe('/api/customers/companies?pageSize=20&sortField=name&sortDir=asc&search=gr')
    fireEvent.click(screen.getByText('Holding SA'))
    expect(onChange).toHaveBeenCalledWith(PARENT_ID)
  })

  it('shows the stored parent by name and clears it to null', async () => {
    const onChange = jest.fn()
    render(<CompanyParentField value={PARENT_ID} onChange={onChange} excludeCompanyId={SELF_ID} />)
    await waitFor(() => expect(screen.getAllByText('Holding SA').length).toBeGreaterThan(0))
    expect(document.body.textContent ?? '').not.toContain(PARENT_ID)
    fireEvent.click(screen.getByRole('button', { name: 'Remove parent company' }))
    expect(onChange).toHaveBeenCalledWith(null)
  })

  it('says so when the stored parent cannot be loaded', async () => {
    mockReadApiResultOrThrow.mockRejectedValue(new Error('offline'))
    render(<CompanyParentField value={PARENT_ID} onChange={jest.fn()} excludeCompanyId={SELF_ID} />)
    expect((await screen.findByRole('alert')).textContent).toBe('Failed to load companies.')
  })
})
