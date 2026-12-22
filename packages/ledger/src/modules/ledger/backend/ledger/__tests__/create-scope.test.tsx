/** @jest-environment jsdom */
import { render } from '@testing-library/react'
import type { CrudFormProps } from '@open-mercato/ui/backend/CrudForm'
import { createCrud } from '@open-mercato/ui/backend/utils/crud'
import CreateAccountTypePage from '../account-types/create/page'
import CreateAccountPage from '../accounts/create/page'

let mockForm: CrudFormProps<Record<string, unknown>> | undefined
let mockSelectedOrganizationId: string | null | undefined
jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn() }) }))
jest.mock('@open-mercato/shared/lib/i18n/context', () => ({ useT: () => (key: string) => key }))
jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeDetail: () => ({ organizationId: null, tenantId: null }),
}))
jest.mock('../../lib/selectedOrganization', () => ({
  useSelectedOrganizationId: () => mockSelectedOrganizationId,
}))
jest.mock('../../lib/idempotencyKey', () => ({
  ...jest.requireActual('../../lib/idempotencyKey'),
  acquireIdempotencyKey: jest.fn(async () => 'qa-key'),
  releaseIdempotencyKey: jest.fn(),
}))
jest.mock('../../lib/OrganizationRequiredNotice', () => ({ OrganizationRequiredNotice: () => null }))
jest.mock('@open-mercato/ui/primitives/DataLoader', () => ({ DataLoader: () => null }))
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

const pages = [
  { resource: 'account types', Page: CreateAccountTypePage },
  { resource: 'accounts', Page: CreateAccountPage },
]

beforeEach(() => {
  mockForm = undefined
  jest.mocked(createCrud).mockClear()
})

it.each(pages)('omits an unresolved tenant when creating $resource', async ({ Page }) => {
  mockSelectedOrganizationId = 'org-1'
  render(<Page />)
  await mockForm?.onSubmit?.({ number: '456', name: 'QA Materials', normalBalance: 'DEBIT', accountTypeId: 'type' })
  const [, payload] = jest.mocked(createCrud).mock.calls[0]
  const body = JSON.parse(JSON.stringify(payload))
  expect(body).not.toHaveProperty('tenantId')
  expect(body.organizationId).toBe('org-1')
})

it.each(pages)('does not offer the $resource form without one selected organization', ({ Page }) => {
  for (const selected of [null, undefined]) {
    mockSelectedOrganizationId = selected
    render(<Page />)
    expect(mockForm).toBeUndefined()
  }
  expect(createCrud).not.toHaveBeenCalled()
})
