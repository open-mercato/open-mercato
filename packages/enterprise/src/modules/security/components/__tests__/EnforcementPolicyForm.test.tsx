/** @jest-environment jsdom */
import * as React from 'react'
import '@testing-library/jest-dom'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import { apiCall, readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import EnforcementPolicyForm from '../EnforcementPolicyForm'

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn() }),
  usePathname: () => '/backend/security/enforcement/create',
  useSearchParams: () => null,
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/utils/apiCall'),
  apiCall: jest.fn(),
  readApiResultOrThrow: jest.fn(),
}))

const tenantId = '87457716-6271-4094-bbd1-c939d413be52'
const organizationId = 'a7d34a51-7187-4c84-982d-ea564650837e'

function renderForm(isSuperAdmin: boolean) {
  const onSubmit = jest.fn()
  jest.mocked(apiCall).mockResolvedValue({
    ok: true,
    status: 200,
    result: { tenantId, isSuperAdmin, tenants: [] },
    response: {} as Response,
    cacheStatus: null,
  })
  render(
    <I18nProvider locale="en" dict={{ 'ui.forms.actions.save': 'Save' }}>
      <EnforcementPolicyForm backHref="/backend/security/enforcement" submitting={false} onSubmit={onSubmit} onCancel={jest.fn()} />
    </I18nProvider>,
  )
  return onSubmit
}

beforeEach(() => {
  jest.clearAllMocks()
  globalThis.ResizeObserver = class implements ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
})

it('allows a tenant admin to use their authenticated tenant for an organization policy', async () => {
  jest.mocked(readApiResultOrThrow).mockResolvedValue({ items: [{ id: organizationId, name: 'Allowed organization' }] })
  const onSubmit = renderForm(false)
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'organisation' } })

  const tenantOption = await screen.findByRole('option', { name: tenantId })
  expect(tenantOption).toHaveValue(tenantId)
  fireEvent.change(tenantOption.closest('select')!, { target: { value: tenantId } })

  await waitFor(() => expect(readApiResultOrThrow).toHaveBeenCalledWith(
    `/api/directory/organizations?view=tree&tenantId=${tenantId}&status=all`,
    undefined,
    expect.anything(),
  ))
  const organizationOption = await screen.findByRole('option', { name: 'Allowed organization' })
  const organizationSelect = organizationOption.closest('select')!
  expect(organizationSelect).toBeEnabled()
  fireEvent.change(organizationSelect, { target: { value: organizationId } })
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))

  await waitFor(() => expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({
    scope: 'organisation', tenantId, organizationId,
  })))
  expect(readApiResultOrThrow).not.toHaveBeenCalledWith(expect.stringContaining('/api/directory/tenants'), undefined, expect.anything())
})

it('keeps the directory tenant picker for a platform administrator', async () => {
  jest.mocked(readApiResultOrThrow).mockResolvedValue({ items: [{ id: tenantId, name: 'Directory tenant' }] })
  renderForm(true)
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'tenant' } })

  expect(await screen.findByRole('option', { name: 'Directory tenant' })).toHaveValue(tenantId)
  expect(readApiResultOrThrow).toHaveBeenCalledWith(expect.stringContaining('/api/directory/tenants?'), undefined, expect.anything())
})
