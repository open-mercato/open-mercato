/** @jest-environment jsdom */
import { webcrypto } from 'node:crypto'
import { TextEncoder } from 'node:util'
import { render } from '@testing-library/react'
import type { CrudFormProps } from '@open-mercato/ui/backend/CrudForm'
import { createCrud } from '@open-mercato/ui/backend/utils/crud'
import CreateAccountTypePage from '../account-types/create/page'
import CreateAccountPage from '../accounts/create/page'

let mockForm: CrudFormProps<Record<string, unknown>> | undefined
let mockSelectedOrganizationId: string | null | undefined
const mockScope = { organizationId: null as string | null, tenantId: null as string | null }
const mockParameters = jest.fn()
jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn() }) }))
jest.mock('@open-mercato/shared/lib/i18n/context', () => ({ useT: () => (key: string) => key }))
jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeDetail: () => mockScope,
}))
jest.mock('../../lib/selectedOrganization', () => ({
  useSelectedOrganizationId: () => mockSelectedOrganizationId,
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
jest.mock('@open-mercato/ui/backend/utils/crud', () => ({ createCrud: jest.fn().mockResolvedValue({ result: { id: 'created' } }) }))
jest.mock('@open-mercato/ui/backend/utils/useCurrentUserId', () => ({ useCurrentUserId: () => 'user' }))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => mockParameters(...args),
}))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))

const pages = [
  { resource: 'account types', Page: CreateAccountTypePage },
  { resource: 'accounts', Page: CreateAccountPage },
]

beforeEach(() => {
  mockForm = undefined
  mockSelectedOrganizationId = 'org-1'
  jest.clearAllMocks()
  localStorage.clear()
  mockScope.organizationId = null
  mockScope.tenantId = null
  Object.defineProperty(globalThis, 'TextEncoder', { value: TextEncoder, configurable: true })
  Object.defineProperty(crypto, 'subtle', { value: webcrypto.subtle, configurable: true })
  mockParameters.mockResolvedValue({ ok: true, result: { keyRequired: false, issueDate: '2026-03-01', epoch: '1' } })
})

it.each(pages)('omits an unresolved tenant when creating $resource', async ({ Page }) => {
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

it('reuses the pending key after a lost response and reload, but starts a fresh intent after acknowledgement', async () => {
  mockScope.organizationId = 'org'
  mockScope.tenantId = 'tenant'
  mockSelectedOrganizationId = 'org'
  mockParameters.mockResolvedValue({ ok: true, result: { keyRequired: true, issueDate: '2026-03-01', epoch: '7' } })
  jest.mocked(createCrud)
    .mockRejectedValueOnce(new TypeError('Failed to fetch'))
    .mockRejectedValueOnce({ status: 401, error: 'Unauthorized' })
  const submit = () => mockForm?.onSubmit?.({ number: ' 456 ', accountTypeId: 'type', description: 'Private description' })
  const first = render(<CreateAccountPage />)
  await expect(submit()).rejects.toThrow('ledger.idempotency.errors.outcomeUnknown')
  expect(JSON.stringify(localStorage)).not.toContain('Private description')
  first.unmount()
  const second = render(<CreateAccountPage />)
  await expect(submit()).rejects.toMatchObject({ status: 401 })
  second.unmount()

  render(<CreateAccountPage />)
  await submit()
  expect(mockParameters).toHaveBeenCalledTimes(1)
  await submit()
  const keys = jest.mocked(createCrud).mock.calls.map(([, , options]) =>
    (options?.headers as Record<string, string>)['Idempotency-Key'])
  expect(keys[0]).toMatch(/^7\.2026-03-01\.[a-f0-9]{32}$/)
  expect(keys[1]).toBe(keys[0])
  expect(keys[2]).toBe(keys[0])
  expect(keys[3]).not.toBe(keys[0])
})

it('retains the key on a missing response body and reconciles the original account ID after expiry', async () => {
  mockScope.organizationId = 'org'
  mockScope.tenantId = 'tenant'
  mockSelectedOrganizationId = 'org'
  jest.mocked(createCrud)
    .mockResolvedValueOnce({ ok: true, status: 201, response: {} as Response, result: null, cacheStatus: null })
    .mockRejectedValueOnce({ status: 409, error: 'idempotency_key_expired', outcome: { status: 201, reference: 'created' } })
  render(<CreateAccountPage />)
  const submit = () => mockForm?.onSubmit?.({ number: '456', accountTypeId: 'type' })
  await expect(submit()).rejects.toThrow('ledger.idempotency.errors.outcomeUnknown')
  mockParameters.mockResolvedValueOnce({ ok: true, result: { items: [{ id: 'created', ...mockScope }] } })
  await submit()
  expect(mockParameters).toHaveBeenLastCalledWith('/api/ledger/accounts?id=created', { cache: 'no-store' })
  expect(jest.mocked(createCrud).mock.calls[1][2]).toEqual(jest.mocked(createCrud).mock.calls[0][2])
  expect(localStorage.length).toBe(0)
})

it('does not send a keyless request when keys are required and scope is unresolved', async () => {
  mockParameters.mockResolvedValue({ ok: true, result: { keyRequired: true, issueDate: '2026-03-01', epoch: '1' } })
  render(<CreateAccountPage />)
  await expect(mockForm?.onSubmit?.({ number: '456', accountTypeId: 'type' })).rejects.toThrow('ledger.idempotency.errors.storageUnavailable')
  expect(createCrud).not.toHaveBeenCalled()
})
