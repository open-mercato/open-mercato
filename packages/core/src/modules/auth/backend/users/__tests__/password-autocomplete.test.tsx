/**
 * @jest-environment jsdom
 *
 * Regression coverage for #10088: browser password managers autofill the
 * signed-in admin's saved password into the staff user create/edit password
 * field when `autoComplete` is omitted, silently overwriting the edited user's
 * password on a routine save (such as changing roles or display name).
 */
import * as React from 'react'
import { act, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'

type CapturedField = {
  id: string
  type: string
  autoComplete?: string
}

type SubmittedUserValues = {
  email: string
  name: string
  password: string
  tenantId: string | null
  organizationId: string | null
  roles: string[]
  isConfirmed?: boolean
}

type CapturedCrudFormProps = {
  fields?: CapturedField[]
  onSubmit?: (values: SubmittedUserValues) => Promise<void>
}

const crudFormPropsCapture: {
  current: CapturedCrudFormProps | null
} = { current: null }
const apiCallMock = jest.fn()
const updateCrudMock = jest.fn()

jest.mock('#generated/entities.ids.generated', () => ({ E: { auth: { user: 'auth:user' } } }), { virtual: true })

jest.mock('next/navigation', () => ({
  usePathname: () => '/backend/users/user-1/edit',
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  useSearchParams: () => ({ get: () => null }),
}))

jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageBody: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

jest.mock('@open-mercato/ui/backend/CrudForm', () => ({
  CrudForm: (props: CapturedCrudFormProps) => {
    crudFormPropsCapture.current = props
    return <div>form</div>
  },
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
  withScopedApiRequestHeaders: (_headers: unknown, run: () => unknown) => run(),
}))

jest.mock('@open-mercato/ui/primitives/button', () => ({
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => <button {...props}>{children}</button>,
}))
jest.mock('@open-mercato/ui/primitives/spinner', () => ({ Spinner: () => <span>loading</span> }))
jest.mock('@open-mercato/ui/primitives/radio', () => ({ RadioGroup: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }))
jest.mock('@open-mercato/ui/primitives/radio-field', () => ({ RadioField: () => <div /> }))
jest.mock('@open-mercato/ui/backend/detail', () => ({
  RecordNotFoundState: () => <div>not-found</div>,
  ErrorMessage: ({ label }: { label?: string }) => <div>{label}</div>,
  LoadingMessage: ({ label }: { label?: string }) => <div>{label}</div>,
}))
jest.mock('@open-mercato/ui/backend/utils/crud', () => ({
  createCrud: jest.fn(),
  updateCrud: (...args: unknown[]) => updateCrudMock(...args),
  deleteCrud: jest.fn(),
}))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))
jest.mock('@open-mercato/core/modules/auth/components/AclEditor', () => ({ AclEditor: () => <div>acl</div> }))
jest.mock('@open-mercato/core/modules/auth/components/UserConsentsPanel', () => ({ UserConsentsPanel: () => <div>consents</div> }))
jest.mock('@open-mercato/core/modules/directory/components/OrganizationSelect', () => ({ OrganizationSelect: () => <div>org</div> }))
jest.mock('@open-mercato/core/modules/directory/components/TenantSelect', () => ({ TenantSelect: () => <div>tenant</div> }))
jest.mock('@open-mercato/core/modules/dashboards/components/WidgetVisibilityEditor', () => ({
  WidgetVisibilityEditor: React.forwardRef(function WidgetVisibilityEditor(_props: unknown, _ref: unknown) {
    return <div>widgets</div>
  }),
}))
jest.mock('@open-mercato/core/modules/auth/backend/users/roleOptions', () => ({ fetchRoleOptions: jest.fn(async () => []) }))
jest.mock('@open-mercato/ui/backend/injection/recordContext', () => ({
  buildRecordInjectionContext: () => ({}),
  useSetCurrentRecordInjectionContext: () => undefined,
}))

import EditUserPage from '../[id]/edit/page'
import CreateUserPage from '../create/page'

function mockUsersResponse(user: Record<string, unknown>) {
  apiCallMock.mockImplementation(async (url: string) => {
    if (typeof url === 'string' && url.startsWith('/api/auth/users?')) {
      return { ok: true, status: 200, result: { items: [user], isSuperAdmin: false }, response: new Response() }
    }
    return { ok: true, status: 200, result: { items: [] }, response: new Response() }
  })
}

describe('users forms — password autocomplete safety (#10088)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    crudFormPropsCapture.current = null
    updateCrudMock.mockResolvedValue({ ok: true, result: { ok: true } })
  })

  it('sets autoComplete="new-password" on the edit page password field for users with an existing password', async () => {
    mockUsersResponse({ id: 'user-1', email: 'engineer@acme.com', roles: [], roleIds: [], hasPassword: true, isConfirmed: true })

    renderWithProviders(<EditUserPage params={{ id: 'user-1' }} />)

    await waitFor(() => expect(crudFormPropsCapture.current?.fields).toBeTruthy())
    const passwordField = crudFormPropsCapture.current!.fields!.find((field) => field.id === 'password')
    expect(passwordField).toMatchObject({
      id: 'password',
      type: 'password',
      autoComplete: 'new-password',
    })
  })

  it('sets autoComplete="new-password" on the edit page password field for invited users without a password', async () => {
    mockUsersResponse({ id: 'user-2', email: 'invited@acme.com', roles: [], roleIds: [], hasPassword: false, isConfirmed: true })

    renderWithProviders(<EditUserPage params={{ id: 'user-2' }} />)

    await waitFor(() => expect(crudFormPropsCapture.current?.fields).toBeTruthy())
    const passwordField = crudFormPropsCapture.current!.fields!.find((field) => field.id === 'password')
    expect(passwordField).toMatchObject({
      id: 'password',
      type: 'password',
      autoComplete: 'new-password',
    })
  })

  it('omits password from the update payload when empty or whitespace-only', async () => {
    mockUsersResponse({ id: 'user-1', email: 'engineer@acme.com', name: 'Engineer', roles: [], roleIds: [], hasPassword: true, isConfirmed: true })

    renderWithProviders(<EditUserPage params={{ id: 'user-1' }} />)

    await waitFor(() => expect(crudFormPropsCapture.current?.onSubmit).toBeDefined())

    for (const password of ['', '   ']) {
      updateCrudMock.mockClear()
      await act(async () => {
        await crudFormPropsCapture.current!.onSubmit!({
          email: 'engineer@acme.com',
          name: 'Engineer Renamed',
          password,
          tenantId: null,
          organizationId: 'org-1',
          roles: ['role-1'],
          isConfirmed: true,
        })
      })
      expect(updateCrudMock).toHaveBeenCalledWith(
        'auth/users',
        expect.objectContaining({
          id: 'user-1',
          name: 'Engineer Renamed',
          password: undefined,
          roles: ['role-1'],
        }),
      )
    }
  })

  it('preserves an explicit new password in the update payload', async () => {
    mockUsersResponse({ id: 'user-1', email: 'engineer@acme.com', name: 'Engineer', roles: [], roleIds: [], hasPassword: true, isConfirmed: true })

    renderWithProviders(<EditUserPage params={{ id: 'user-1' }} />)

    await waitFor(() => expect(crudFormPropsCapture.current?.onSubmit).toBeDefined())

    await act(async () => {
      await crudFormPropsCapture.current!.onSubmit!({
        email: 'engineer@acme.com',
        name: 'Engineer',
        password: 'NewStrongPassword!1',
        tenantId: null,
        organizationId: 'org-1',
        roles: [],
        isConfirmed: true,
      })
    })
    expect(updateCrudMock).toHaveBeenCalledWith(
      'auth/users',
      expect.objectContaining({
        id: 'user-1',
        password: 'NewStrongPassword!1',
      }),
    )
  })

  it('sets autoComplete="new-password" on the create page password field', async () => {
    mockUsersResponse({ id: 'admin-1', email: 'admin@acme.com', roles: [], roleIds: [] })

    renderWithProviders(<CreateUserPage />)

    await waitFor(() => expect(crudFormPropsCapture.current?.fields).toBeTruthy())
    const passwordField = crudFormPropsCapture.current!.fields!.find((field) => field.id === 'password')
    expect(passwordField).toMatchObject({
      id: 'password',
      type: 'password',
      autoComplete: 'new-password',
    })
  })
})
