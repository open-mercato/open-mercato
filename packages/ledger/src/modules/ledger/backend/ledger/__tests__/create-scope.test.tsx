/** @jest-environment jsdom */
import { render } from '@testing-library/react'
import type { CrudFormProps } from '@open-mercato/ui/backend/CrudForm'
import { createCrud } from '@open-mercato/ui/backend/utils/crud'
import CreateAccountTypePage from '../account-types/create/page'
import CreateAccountPage from '../accounts/create/page'

let mockForm: CrudFormProps<Record<string, unknown>>
jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn() }) }))
jest.mock('@open-mercato/shared/lib/i18n/context', () => ({ useT: () => (key: string) => key }))
jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeDetail: () => ({ organizationId: null, tenantId: null }),
}))
jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: React.PropsWithChildren) => children,
  PageBody: ({ children }: React.PropsWithChildren) => children,
}))
jest.mock('@open-mercato/ui/backend/CrudForm', () => ({
  CrudForm: (props: CrudFormProps<Record<string, unknown>>) => {
    mockForm = props
    return null
  },
}))
jest.mock('@open-mercato/ui/backend/utils/crud', () => ({ createCrud: jest.fn() }))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))

it.each([
  { resource: 'account types', Page: CreateAccountTypePage },
  { resource: 'accounts', Page: CreateAccountPage },
])('omits unresolved scope when creating $resource', async ({ Page }) => {
  jest.mocked(createCrud).mockClear()
  render(<Page />)
  await mockForm.onSubmit?.({ number: '456', name: 'QA Materials', normalBalance: 'DEBIT', accountTypeId: 'type' })
  const [, payload] = jest.mocked(createCrud).mock.calls[0]
  const body = JSON.parse(JSON.stringify(payload))
  expect(body).not.toHaveProperty('tenantId')
  expect(body).not.toHaveProperty('organizationId')
})
